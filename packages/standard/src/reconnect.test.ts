import type { Channel, ChannelModel } from "amqplib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSleepers,
  nextReconnectDelayMs,
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  watchSessionLoss,
} from "./reconnect.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("nextReconnectDelayMs", () => {
  // The shape every reconnect loop in the repo now shares (SPC-48): double from the base, then sit
  // on the ceiling. socket.test.ts pins 1000/2000/4000 through the WhatsApp socket's own reconnects
  // and queueConsumer.test.ts pins the 1000ms base through the aggregator's, but neither ever
  // reaches the cap -- a 30s test would be a 30s test.
  it.each([
    { attempt: 0, expected: 1000 },
    { attempt: 1, expected: 2000 },
    { attempt: 2, expected: 4000 },
    { attempt: 3, expected: 8000 },
    { attempt: 4, expected: 16_000 },
    { attempt: 5, expected: 30_000 },
    { attempt: 6, expected: 30_000 },
    { attempt: 40, expected: 30_000 },
  ])("attempt $attempt waits $expected ms", ({ attempt, expected }) => {
    expect(nextReconnectDelayMs(attempt)).toBe(expected);
  });

  it("starts at the base delay and never exceeds the ceiling", () => {
    expect(nextReconnectDelayMs(0)).toBe(RECONNECT_BASE_DELAY_MS);
    expect(nextReconnectDelayMs(1000)).toBe(RECONNECT_MAX_DELAY_MS);
  });
});

describe("createSleepers", () => {
  it("resolves a sleep once its delay elapses", async () => {
    vi.useFakeTimers();
    const sleepers = createSleepers();
    let resolved = false;
    const pending = sleepers.sleep(1000).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toBe(true);
    await pending;
  });

  // The load-bearing half. cancelAll() WAKES each sleeper rather than just dropping its timer: the
  // caller is a retry loop parked on `await sleep(...)`, and a cancel that only cleared the timeout
  // would leave it holding a promise that can never settle -- so the shutdown that called cancelAll()
  // in the first place would hang instead of unwinding.
  it("cancelAll() resolves a pending sleep instead of abandoning it forever", async () => {
    vi.useFakeTimers();
    const sleepers = createSleepers();
    let resolved = false;
    const pending = sleepers.sleep(30_000).then(() => {
      resolved = true;
    });

    sleepers.cancelAll();
    await vi.advanceTimersByTimeAsync(0);

    expect(resolved).toBe(true);
    await pending;
  });

  // The other half: a backoff sleeping on the 30s ceiling keeps Node's event loop alive for 30s
  // past the point the process asked to exit.
  it("cancelAll() clears the pending timers", async () => {
    vi.useFakeTimers();
    const sleepers = createSleepers();
    const first = sleepers.sleep(30_000);
    const second = sleepers.sleep(30_000);
    expect(vi.getTimerCount()).toBe(2);

    sleepers.cancelAll();

    expect(vi.getTimerCount()).toBe(0);
    await Promise.all([first, second]);
  });

  it("keeps each set of sleepers independent, so one owner's cancel cannot strand another's", async () => {
    vi.useFakeTimers();
    const mine = createSleepers();
    const theirs = createSleepers();
    let theirsResolved = false;
    const pending = theirs.sleep(1000).then(() => {
      theirsResolved = true;
    });

    mine.cancelAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(theirsResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(theirsResolved).toBe(true);
    await pending;
  });
});

// amqplib's Connection and Channel are both EventEmitters, and watchSessionLoss does nothing but
// register on four of their events -- so the fake needs to be able to fire them back.
function fakeEmitter() {
  const handlers = new Map<string, ((cause?: unknown) => void)[]>();
  return {
    on(event: string, handler: (cause?: unknown) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return this;
    },
    fire(event: string, cause?: unknown) {
      for (const handler of handlers.get(event) ?? []) {
        handler(cause);
      }
    },
  };
}

type FakeEmitter = ReturnType<typeof fakeEmitter>;

function watch(onLost: (cause?: unknown) => void): {
  connection: FakeEmitter;
  channel: FakeEmitter;
} {
  const connection = fakeEmitter();
  const channel = fakeEmitter();
  watchSessionLoss(
    connection as unknown as ChannelModel,
    channel as unknown as Channel,
    onLost,
  );
  return { connection, channel };
}

describe("watchSessionLoss", () => {
  // Watching only the connection is the bug this exists to prevent: a channel-level error (a failed
  // assert, a PRECONDITION_FAILED) closes the channel while leaving the connection up, after which
  // the session is silently useless -- no delivery ever arrives on a consumer, every publish throws
  // on a publisher -- and nothing at all is emitted at the connection level.
  it.each([
    { target: "connection", event: "error" },
    { target: "connection", event: "close" },
    { target: "channel", event: "error" },
    { target: "channel", event: "close" },
  ] as const)("reports a $target $event", ({ target, event }) => {
    const onLost = vi.fn();
    const emitters = watch(onLost);
    const cause = new Error("broker went away");

    emitters[target].fire(event, cause);

    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledWith(cause);
  });

  // A dying connection closes its channel on the way down, so one real failure fires up to all four
  // of these. Without the guard, a consumer spawns one reconnect chain per event and a publisher
  // rejects its `lost` promise more than once.
  it("calls onLost exactly once even when every watched event fires", () => {
    const onLost = vi.fn();
    const { connection, channel } = watch(onLost);

    connection.fire("error", new Error("broker went away"));
    connection.fire("close");
    channel.fire("error");
    channel.fire("close");

    expect(onLost).toHaveBeenCalledTimes(1);
  });

  // The guard is per call, not per module: a session that died is immediately replaced, and the
  // replacement's own watch has to still be armed. A shared flag would silently make every
  // reconnect after the first the last one.
  it("gives each watched session its own guard", () => {
    const first = vi.fn();
    const second = vi.fn();
    const firstEmitters = watch(first);
    const secondEmitters = watch(second);

    firstEmitters.connection.fire("close");
    secondEmitters.channel.fire("close");

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
