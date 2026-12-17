import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockChannel, mockConnection, connect, emit, resetEventHandlers } =
  vi.hoisted(() => {
    // amqplib's Connection and Channel are both EventEmitters, and every reconnect path under test
    // hangs off their "error"/"close" events — so the mock has to be able to fire them. One
    // registry keyed by `${target}:${event}`; `emit()` is how a test simulates the broker going
    // away underneath a live consumer.
    type LostHandler = (cause?: unknown) => void;
    const handlers = new Map<string, LostHandler[]>();
    const onFor = (target: "connection" | "channel") =>
      vi.fn((event: string, handler: LostHandler) => {
        const key = `${target}:${event}`;
        handlers.set(key, [...(handlers.get(key) ?? []), handler]);
      });
    const emit = (
      target: "connection" | "channel",
      event: string,
      cause?: unknown,
    ) => {
      for (const handler of handlers.get(`${target}:${event}`) ?? []) {
        handler(cause);
      }
    };

    const mockChannel = {
      prefetch: vi.fn(async () => undefined),
      assertExchange: vi.fn(async () => undefined),
      assertQueue: vi.fn(async () => ({ queue: "q1" })),
      bindQueue: vi.fn(async () => undefined),
      // Typed with the real two-arg call shape (queue name, onMessage handler) so that
      // `consume.mock.calls[0]` below is typed as a two-element tuple instead of `[]` -- a bare
      // `vi.fn(async () => undefined)` infers a zero-param signature from its own (unused) body,
      // which then makes indexing into the recorded call args a type error.
      // Returns amqplib's real Replies.Consume shape: stop() reads consumerTag off it to
      // basic.cancel this consumer before draining (SPC-36).
      consume: vi.fn(
        async (
          _queue: string,
          _onMessage: (msg: unknown) => Promise<void>,
        ) => ({
          consumerTag: "ctag-1",
        }),
      ),
      cancel: vi.fn(async (_consumerTag: string) => undefined),
      ack: vi.fn(),
      nack: vi.fn(),
      // A CONFIRM channel's publish (SPC-47): the 5th argument is the broker's confirm callback,
      // and nothing downstream proceeds until it fires. Defaults to confirming; a test drives the
      // unconfirmed case with mockImplementationOnce.
      publish: vi.fn(
        (
          _exchange: string,
          _routingKey: string,
          _content: Buffer,
          _options: unknown,
          confirm?: (error: unknown) => void,
        ) => {
          confirm?.(null);
          return true;
        },
      ),
      on: onFor("channel"),
      // Closing a real channel/connection fires its own "close" event — which is precisely the
      // event that must NOT provoke a reconnect when it was stop() that did the closing. Emitting
      // it here is what keeps "stop() does not reconnect" an honest test rather than a vacuous one.
      close: vi.fn(async () => {
        emit("channel", "close");
      }),
    };
    const mockConnection = {
      createConfirmChannel: vi.fn(async () => mockChannel),
      on: onFor("connection"),
      close: vi.fn(async () => {
        emit("connection", "close");
      }),
    };
    return {
      mockChannel,
      mockConnection,
      emit,
      resetEventHandlers: () => handlers.clear(),
      connect: vi.fn(async () => mockConnection),
    };
  });
vi.mock("amqplib", () => ({ default: { connect } }));

const { createQueueConsumer, INGEST_DRAIN_TIMEOUT_MS } = await import(
  "./queueConsumer.js"
);
const { MIN_TEARDOWN_HEADROOM_MS } = await import("@parole/standard");

// The event every delivery test hands the consumer. typing.started specifically: it is the one
// event the aggregator's apply path persists nothing for, so nothing here depends on a database.
const TEST_EVENT = {
  eventId: "e1",
  platform: "imessage",
  occurredAt: "2026-07-11T12:00:00.000Z",
  type: "typing.started",
  chatId: "imessage:chat:1",
  participantId: "imessage:handle:+1",
};

// Yields to the microtask queue AND the macrotask queue, so an `await`-chained shutdown (cancel ->
// drain -> close, each its own await) gets all the way to wherever it is really going to block.
// `await Promise.resolve()` alone only advances it one link.
const flush = () => new Promise((resolve) => setImmediate(resolve));

// The consumer logs on every reconnect (deliberately — a silent reconnect hides the fact that
// ingestion ever stopped), so any test that provokes one has to silence the sink to keep the
// suite's output clean. Returns the console.error spy, which the reconnect tests also assert on.
//
// Restored by hand in afterEach rather than with vi.restoreAllMocks(), which would also strip the
// implementations off the vi.hoisted() amqplib mocks above and leave connect() returning undefined
// for every test after the first.
const consoleSpies: { mockRestore(): void }[] = [];
function silenceConsole() {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  consoleSpies.push(logSpy, errorSpy);
  return errorSpy;
}

describe("createQueueConsumer", () => {
  // The mocks above are vi.hoisted()'d module-level state, shared across every `it()` in this
  // file — without clearing between tests, mock.calls accumulates and a later test's
  // `consume.mock.calls[0]` would grab an earlier test's handler (bound to that earlier test's
  // own `onEvent`), not the handler this test's own consumer just registered.
  //
  // The event registry needs clearing too, and vi.clearAllMocks() does not touch it: the "close"
  // handlers a previous test's consumer registered on these same singleton mocks would otherwise
  // still be listening, and an emit() here would kick *that* dead consumer into reconnecting.
  beforeEach(() => {
    vi.clearAllMocks();
    resetEventHandlers();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const spy of consoleSpies.splice(0)) {
      spy.mockRestore();
    }
  });

  it("start() sets prefetch(1) before consuming, so deliveries are processed one at a time", async () => {
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    expect(mockChannel.prefetch).toHaveBeenCalledWith(1);
    expect(mockChannel.prefetch.mock.invocationCallOrder[0]).toBeLessThan(
      mockChannel.consume.mock.invocationCallOrder[0] as number,
    );
  });

  it("start() asserts the main exchange/queue (with its dead-letter-exchange pointed at the retry exchange), binds with #, and consumes", async () => {
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent,
    });
    await consumer.start();
    expect(mockChannel.assertExchange).toHaveBeenCalledWith(
      "openmsg.events",
      "topic",
      { durable: true },
    );
    expect(mockChannel.assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      {
        durable: true,
        deadLetterExchange: "openmsg.events.retry",
      },
    );
    expect(mockChannel.bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      "openmsg.events",
      "#",
    );
    expect(mockChannel.consume).toHaveBeenCalled();
  });

  it("start() asserts the retry queue with a 30s TTL and a dead-letter-exchange back to the main exchange (SPC-16)", async () => {
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    expect(mockChannel.assertExchange).toHaveBeenCalledWith(
      "openmsg.events.retry",
      "topic",
      { durable: true },
    );
    expect(mockChannel.assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events.retry",
      {
        durable: true,
        deadLetterExchange: "openmsg.events",
        messageTtl: 30_000,
      },
    );
    expect(mockChannel.bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events.retry",
      "openmsg.events.retry",
      "#",
    );
  });

  it("start() asserts a durable dead-letter parking exchange/queue for exhausted retries (SPC-16)", async () => {
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    expect(mockChannel.assertExchange).toHaveBeenCalledWith(
      "openmsg.events.dead",
      "topic",
      { durable: true },
    );
    expect(mockChannel.assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events.dead",
      { durable: true },
    );
    expect(mockChannel.bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events.dead",
      "openmsg.events.dead",
      "#",
    );
  });

  it("acks after onEvent resolves", async () => {
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const event = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "2026-07-11T12:00:00.000Z",
      type: "typing.started",
      chatId: "imessage:chat:1",
      participantId: "imessage:handle:+1",
    };
    const msg = { content: Buffer.from(JSON.stringify(event)) };
    await handler(msg);
    expect(onEvent).toHaveBeenCalledWith(event);
    expect(mockChannel.ack).toHaveBeenCalledWith(msg);
  });

  it("upgrades an event published by the pre-union adapter build before handing it to onEvent", async () => {
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const legacy = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "2026-07-11T12:00:00.000Z",
      type: "chat.upserted",
      chatId: "imessage:chat:1",
      chat: { id: "imessage:chat:1", isGroup: false, participantIds: [] },
    };
    const msg = { content: Buffer.from(JSON.stringify(legacy)) };
    await handler(msg);
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        chat: expect.objectContaining({ kind: "dm" }),
      }),
    );
    expect(mockChannel.ack).toHaveBeenCalledWith(msg);
  });

  it("never hands onEvent an event that fails the schema: it retries like any failure", async () => {
    silenceConsole();
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const msg = {
      content: Buffer.from(
        JSON.stringify({ eventId: "e1", type: "chat.upserted" }),
      ),
      properties: { headers: {} },
    };
    await handler(msg);
    expect(onEvent).not.toHaveBeenCalled();
    expect(mockChannel.nack).toHaveBeenCalledWith(msg, false, false);
  });

  it("nacks WITHOUT requeue on a failure under the retry limit, routing to the retry queue instead of hammering the same delivery (SPC-16)", async () => {
    const onEvent = vi.fn(async () => {
      throw new Error("db down");
    });
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const msg = {
      content: Buffer.from(JSON.stringify({ type: "typing.started" })),
      fields: { routingKey: "imessage.typing.started" },
      properties: { headers: {} },
    };
    // The queue consumer deliberately logs the failure before nacking — silence it so this
    // expected-failure path doesn't spew noise into otherwise pristine test output.
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    await handler(msg);
    expect(mockChannel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(mockChannel.publish).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("dead-letters (does not nack again) once MAX_RETRY_ATTEMPTS prior attempts are already recorded on the message (SPC-16)", async () => {
    const onEvent = vi.fn(async () => {
      throw new Error("still broken");
    });
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const event = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "2026-07-11T12:00:00.000Z",
      type: "typing.started",
      chatId: "imessage:chat:1",
      participantId: "imessage:handle:+1",
    };
    const msg = {
      content: Buffer.from(JSON.stringify(event)),
      fields: { routingKey: "imessage.typing.started" },
      properties: {
        headers: {
          "x-death": [
            {
              count: 5,
              reason: "rejected",
              queue: "aggregator.openmsg.events",
            },
          ],
        },
      },
    };
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    await handler(msg);
    expect(mockChannel.nack).not.toHaveBeenCalled();
    // The 5th argument is the confirm callback (SPC-47) -- its presence IS the difference between
    // "the broker took this" and "we wrote to a socket and hoped".
    expect(mockChannel.publish).toHaveBeenCalledWith(
      "openmsg.events.dead",
      "imessage.typing.started",
      msg.content,
      { persistent: true, headers: msg.properties.headers },
      expect.any(Function),
    );
    expect(mockChannel.ack).toHaveBeenCalledWith(msg);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  // SPC-47. The give-up branch is the one place an event permanently leaves the pipeline, so the
  // ack that removes it must not happen until the parked copy is confirmed. Acking on an
  // unconfirmed publish means no copy in the parking queue, no redelivery, and no trace -- the
  // silent loss this branch exists to prevent.
  it("does NOT ack when the broker never confirms the dead-letter park (SPC-47)", async () => {
    const onEvent = vi.fn(async () => {
      throw new Error("poison");
    });
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    mockChannel.publish.mockImplementationOnce(
      (
        _exchange: string,
        _routingKey: string,
        _content: Buffer,
        _options: unknown,
        confirm?: (error: unknown) => void,
      ) => {
        confirm?.(new Error("nacked by broker"));
        return true;
      },
    );
    const msg = {
      content: Buffer.from(JSON.stringify({ eventId: "e1" })),
      fields: { routingKey: "imessage.typing.started" },
      properties: {
        headers: {
          "x-death": [
            {
              count: 5,
              reason: "rejected",
              queue: "aggregator.openmsg.events",
            },
          ],
        },
      },
    };
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await handler(msg);

    expect(mockChannel.ack).not.toHaveBeenCalled();
    // Back onto the retry queue instead: it returns in 30s, lands in this same branch (the x-death
    // count only grows) and re-attempts the park. Retrying a hopeless park forever is the right
    // side to err on for the pipeline's last copy of an event.
    expect(mockChannel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(
      errorSpy.mock.calls.some((call) =>
        String(call[0]).includes("NOT confirmed"),
      ),
    ).toBe(true);
    errorSpy.mockRestore();
  });

  it("still retries (does not dead-letter) at exactly one attempt below the limit (SPC-16)", async () => {
    const onEvent = vi.fn(async () => {
      throw new Error("still not working");
    });
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const event = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "2026-07-11T12:00:00.000Z",
      type: "typing.started",
      chatId: "imessage:chat:1",
      participantId: "imessage:handle:+1",
    };
    const msg = {
      content: Buffer.from(JSON.stringify(event)),
      fields: { routingKey: "imessage.typing.started" },
      properties: {
        headers: {
          "x-death": [
            {
              count: 4,
              reason: "rejected",
              queue: "aggregator.openmsg.events",
            },
          ],
        },
      },
    };
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    await handler(msg);
    expect(mockChannel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(mockChannel.publish).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("stop() closes the channel and connection", async () => {
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    await consumer.stop();
    expect(mockChannel.close).toHaveBeenCalled();
    expect(mockConnection.close).toHaveBeenCalled();
  });

  // SPC-36. Before this, stop() closed the channel immediately -- an onEvent still inside
  // upsertMessage (attachment fetch + S3 upload) then tried to ack on a dead channel and threw.
  // Safe, because an unacked delivery is redelivered and every apply path is an idempotent upsert,
  // but it cost one scary error line and one redelivered message per shutdown-during-ingest.
  describe("stop() drains in-flight ingest (SPC-36)", () => {
    it("waits for an in-flight delivery to ack before closing the channel", async () => {
      let release: (() => void) | undefined;
      const onEvent = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const consumer = createQueueConsumer({
        amqpUrl: "amqp://x",
        queueName: "q1",
        onEvent,
      });
      await consumer.start();
      const handler = mockChannel.consume.mock.calls[0]?.[1] as (
        msg: unknown,
      ) => Promise<void>;
      const msg = { content: Buffer.from(JSON.stringify(TEST_EVENT)) };

      // Deliberately not awaited: this delivery is the one that has to still be running when the
      // shutdown starts.
      void handler(msg);
      await flush();
      expect(onEvent).toHaveBeenCalledWith(TEST_EVENT);

      const stopped = consumer.stop();
      await flush();

      // The whole assertion. Drop the drain and the channel is already closed by here.
      expect(mockChannel.ack).not.toHaveBeenCalled();
      expect(mockChannel.close).not.toHaveBeenCalled();
      expect(mockConnection.close).not.toHaveBeenCalled();

      release?.();
      await stopped;

      expect(mockChannel.ack).toHaveBeenCalledWith(msg);
      expect(mockChannel.ack.mock.invocationCallOrder[0]).toBeLessThan(
        mockChannel.close.mock.invocationCallOrder[0] as number,
      );
    });

    // Without the cancel the drain is a no-op under sustained load rather than a fix: prefetch(1)
    // means the broker pushes the next delivery the instant the current one acks, so an emptied
    // Set is immediately refillable and the channel closes on a delivery that started a microtask
    // after the drain resolved.
    it("cancels the consumer before draining, so no new delivery starts mid-shutdown", async () => {
      const consumer = createQueueConsumer({
        amqpUrl: "amqp://x",
        queueName: "q1",
        onEvent: vi.fn(async () => undefined),
      });
      await consumer.start();
      await consumer.stop();

      expect(mockChannel.cancel).toHaveBeenCalledWith("ctag-1");
      expect(mockChannel.cancel.mock.invocationCallOrder[0]).toBeLessThan(
        mockChannel.close.mock.invocationCallOrder[0] as number,
      );
    });

    // Promise.all SNAPSHOTS the Set it is given, so a delivery that starts after the drain began is
    // invisible to that first pass -- which is why the drain re-reads until the Set stays empty
    // (same argument as EventBridge.drainPending, SPC-34). Driven here by starting the second
    // delivery from inside the first one's ack: the drain is already parked on its snapshot of the
    // first by then, exactly the interleave the loop exists for.
    it("waits for a delivery that starts after the drain already began", async () => {
      // Only the FIRST delivery blocks -- it is the one the drain snapshots. The second finishes on
      // its own, but on a MACROTASK (setImmediate), and that is what makes this test bite: a single
      // Promise.all resolves entirely within the microtask queue, so a second delivery that settled
      // in microtasks too would ack before channel.close() either way and prove nothing. This one
      // cannot, so only a drain that re-reads the Set waits for it.
      let release: (() => void) | undefined;
      const onEvent = vi.fn(() =>
        release
          ? new Promise<void>((resolve) => {
              setImmediate(resolve);
            })
          : new Promise<void>((resolve) => {
              release = resolve;
            }),
      );
      const consumer = createQueueConsumer({
        amqpUrl: "amqp://x",
        queueName: "q1",
        onEvent,
      });
      await consumer.start();
      const handler = mockChannel.consume.mock.calls[0]?.[1] as (
        msg: unknown,
      ) => Promise<void>;
      const first = { content: Buffer.from(JSON.stringify(TEST_EVENT)) };
      const second = { content: Buffer.from(JSON.stringify(TEST_EVENT)) };

      // The late arrival: started from inside the first delivery's own ack, i.e. at the one moment
      // the drain is parked on a snapshot that cannot contain it.
      mockChannel.ack.mockImplementationOnce(() => {
        void handler(second);
      });

      void handler(first);
      await flush();
      expect(onEvent).toHaveBeenCalledTimes(1);

      const stopped = consumer.stop();
      await flush();
      expect(mockChannel.close).not.toHaveBeenCalled();

      release?.();
      await stopped;

      // Both acked, and both before the channel closed. Collapse the do/while into a single
      // Promise.all and the second one is severed instead.
      expect(mockChannel.ack).toHaveBeenCalledTimes(2);
      expect(mockChannel.ack).toHaveBeenLastCalledWith(second);
      expect(mockChannel.ack.mock.invocationCallOrder[1]).toBeLessThan(
        mockChannel.close.mock.invocationCallOrder[0] as number,
      );
    });

    // A broker that went away between the last delivery and this shutdown leaves a dead channel,
    // and amqplib rejects a cancel on one. stop() is the aggregator's teardown thunk, and
    // createShutdownHandler answers a rejecting teardown with exitCode 1 and a forced-exit timer it
    // deliberately leaves armed -- so a failed cancel must not be the thing that produces it.
    it("still closes the connection when the cancel itself fails", async () => {
      const consumer = createQueueConsumer({
        amqpUrl: "amqp://x",
        queueName: "q1",
        onEvent: vi.fn(async () => undefined),
      });
      await consumer.start();
      mockChannel.cancel.mockRejectedValueOnce(new Error("channel closed"));

      await expect(consumer.stop()).resolves.toBeUndefined();
      expect(mockChannel.close).toHaveBeenCalled();
      expect(mockConnection.close).toHaveBeenCalled();
    });

    it("gives up after INGEST_DRAIN_TIMEOUT_MS rather than blocking the shutdown budget", async () => {
      vi.useFakeTimers();
      const errorSpy = silenceConsole();
      // Never settles: the handler this window exists to give up on.
      const onEvent = vi.fn(() => new Promise<void>(() => undefined));
      const consumer = createQueueConsumer({
        amqpUrl: "amqp://x",
        queueName: "q1",
        onEvent,
      });
      await consumer.start();
      const handler = mockChannel.consume.mock.calls[0]?.[1] as (
        msg: unknown,
      ) => Promise<void>;
      void handler({ content: Buffer.from(JSON.stringify(TEST_EVENT)) });
      await vi.advanceTimersByTimeAsync(0);

      const stopped = consumer.stop();
      await vi.advanceTimersByTimeAsync(INGEST_DRAIN_TIMEOUT_MS - 1);
      expect(mockChannel.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await stopped;

      expect(mockChannel.close).toHaveBeenCalled();
      expect(mockConnection.close).toHaveBeenCalled();
      // The delivery was never acked, so the broker redelivers it -- the pre-SPC-36 behaviour, which
      // is what the timeout deliberately falls back to. A recurring line here is the operator's
      // signal that this deployment's attachment/S3 latency outgrew the window.
      expect(mockChannel.ack).not.toHaveBeenCalled();
      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[0]).includes("in-flight deliver"),
        ),
      ).toBe(true);
    });

    // The tracked promise is the CAUGHT form, never the raw delivery. Reachable, not hypothetical:
    // a delivery whose `properties` is absent makes handleFailedDelivery's own countPriorAttempts
    // throw, outside every settle() guard. Before SPC-36 that escaped amqplib's un-awaited consume
    // callback as an unhandled rejection (fatal on Node's defaults); now something holds it, so if
    // it were tracked raw it would instead reject stop() -- which createShutdownHandler answers with
    // exitCode 1 and a forced-exit timer it deliberately leaves armed.
    it("logs, rather than rejects stop(), when a delivery fails outside its own guards", async () => {
      const errorSpy = silenceConsole();
      const consumer = createQueueConsumer({
        amqpUrl: "amqp://x",
        queueName: "q1",
        onEvent: vi.fn(async () => undefined),
      });
      await consumer.start();
      const handler = mockChannel.consume.mock.calls[0]?.[1] as (
        msg: unknown,
      ) => Promise<void>;

      await expect(
        handler({ content: Buffer.from("not json") }),
      ).resolves.toBeUndefined();
      await expect(consumer.stop()).resolves.toBeUndefined();

      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[0]).includes("outside its own guards"),
        ),
      ).toBe(true);
      expect(mockChannel.close).toHaveBeenCalled();
    });

    // The same shape as shutdown.test.ts's budget assertion, and for the same reason: this window is
    // spent out of MIN_TEARDOWN_HEADROOM_MS, which stop()'s own channel.close()/connection.close()
    // and then the aggregator's endPool() still have to come out of afterwards. Half and half,
    // fully allocated -- raising the drain window is a real decision, not a one-character edit.
    it("leaves at least as much of the teardown headroom as it takes", () => {
      expect(INGEST_DRAIN_TIMEOUT_MS).toBeLessThanOrEqual(
        MIN_TEARDOWN_HEADROOM_MS - INGEST_DRAIN_TIMEOUT_MS,
      );
    });
  });

  // The bug these cover, seen for real: `docker compose restart rabbitmq` left the aggregator alive
  // and serving HTTP with 34 messages piled up in the queue and *zero* consumers attached to it,
  // logging nothing. AMQP is the only path into the aggregator, so a consumer that does not
  // re-attach is total, silent ingestion loss until a human notices.
  describe.each([
    { target: "connection", event: "close" },
    { target: "connection", event: "error" },
    { target: "channel", event: "close" },
    { target: "channel", event: "error" },
  ] as const)("when the $target emits $event", ({ target, event }) => {
    it("reconnects and re-establishes the consumer", async () => {
      vi.useFakeTimers();
      const errorSpy = silenceConsole();
      const consumer = createQueueConsumer({
        amqpUrl: "amqp://x",
        queueName: "q1",
        onEvent: vi.fn(async () => undefined),
      });
      await consumer.start();
      expect(connect).toHaveBeenCalledTimes(1);

      emit(target, event, new Error("broker went away"));
      await vi.advanceTimersByTimeAsync(0);

      // A fresh session, fully re-established: main exchange/queue/binding, retry
      // exchange/queue/binding, and dead-letter exchange/queue/binding all re-asserted (all
      // idempotent — 3 assertExchange + 3 assertQueue + 3 bindQueue calls per session-open),
      // prefetch(1) re-applied — dropping it on the new channel would silently restore the
      // concurrent-delivery foreign-key race PREFETCH_COUNT exists to prevent — and, the whole
      // point, a consumer re-attached to the queue.
      expect(connect).toHaveBeenCalledTimes(2);
      expect(mockChannel.assertExchange).toHaveBeenCalledTimes(6);
      expect(mockChannel.assertQueue).toHaveBeenCalledTimes(6);
      expect(mockChannel.bindQueue).toHaveBeenCalledTimes(6);
      expect(mockChannel.prefetch).toHaveBeenCalledTimes(2);
      expect(mockChannel.prefetch).toHaveBeenLastCalledWith(1);
      expect(mockChannel.consume).toHaveBeenCalledTimes(2);
      expect(mockChannel.prefetch.mock.invocationCallOrder[1]).toBeLessThan(
        mockChannel.consume.mock.invocationCallOrder[1] as number,
      );
      // Silent recovery from a silent failure is barely better than the failure: the operator has
      // to be able to see that ingestion stopped and restarted.
      expect(errorSpy).toHaveBeenCalled();
    });
  });

  // One broker failure fires several of these: the connection errors, then closes, and closes its
  // channel on the way down. Each one that got through would start its own reconnect chain, so the
  // consumer would end up with several live sessions racing each other onto the same queue --
  // prefetch(1) is per channel, so that also quietly restores the concurrent-delivery foreign-key
  // race it exists to prevent. The fire-once guard now lives in @parole/standard's watchSessionLoss
  // (SPC-48); this is the assertion that it is actually wired up here.
  it("reconnects exactly once when one failure fires every watched event", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    expect(connect).toHaveBeenCalledTimes(1);

    emit("connection", "error", new Error("broker went away"));
    emit("connection", "close");
    emit("channel", "error");
    emit("channel", "close");
    await vi.advanceTimersByTimeAsync(0);

    expect(connect).toHaveBeenCalledTimes(2);
    expect(mockChannel.consume).toHaveBeenCalledTimes(2);
  });

  it("the consumer re-attached on reconnect still acks handled deliveries", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    emit("connection", "close");
    await vi.advanceTimersByTimeAsync(0);

    // The handler registered by the SECOND consume() call — i.e. the post-reconnect one, which is
    // the only one the broker will deliver to from now on.
    const handler = mockChannel.consume.mock.calls[1]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const event = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "2026-07-11T12:00:00.000Z",
      type: "typing.started",
      chatId: "imessage:chat:1",
      participantId: "imessage:handle:+1",
    };
    const msg = { content: Buffer.from(JSON.stringify(event)) };
    await handler(msg);
    expect(onEvent).toHaveBeenCalledWith(event);
    expect(mockChannel.ack).toHaveBeenCalledWith(msg);
  });

  it("retries a failed reconnect on a backoff instead of hammering the broker", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    // The realistic case: the broker is still down when the first reconnect attempt lands.
    connect.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    emit("connection", "close");
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(2);

    // Backoff base is 1000ms (the publisher's, deliberately): no retry before it elapses...
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(2);

    // ...and a full re-establishment once it does.
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(mockChannel.consume).toHaveBeenCalledTimes(2);
    expect(mockChannel.prefetch).toHaveBeenLastCalledWith(1);
  });

  it("stop() does not trigger a reconnect", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();

    // stop() closes the channel and the connection, and a real amqplib fires "close" on both when
    // it does (the mock's close() does the same). A deliberate shutdown must not look like a
    // broker failure and resurrect the consumer we just tore down.
    await consumer.stop();
    emit("connection", "close");
    await vi.advanceTimersByTimeAsync(30_000);

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("stop() cancels a pending reconnect backoff instead of holding the event loop open", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    // Only one rejection is needed: the attempt it fails is the one left sleeping on the backoff
    // that stop() has to cancel. A persistent mockRejectedValue would outlive this test — vi's
    // clearAllMocks() does not strip implementations — and break the next one.
    connect.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    emit("connection", "close");
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    await consumer.stop();

    // No timer left pending — a backoff sleeping on the 30s ceiling would otherwise keep Node's
    // event loop alive for 30s after the process asked to exit — and no further attempts.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
