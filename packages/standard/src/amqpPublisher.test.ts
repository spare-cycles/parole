import { beforeEach, describe, expect, it, vi } from "vitest";
import { routingKeyFor } from "./amqp.js";
import type { StandardEvent } from "./events.js";
import { makeChatId } from "./ids.js";

// A miniature RabbitMQ. It models the two amqplib behaviours this publisher's correctness hangs on:
//
//   1. a confirm channel's publish() callback fires only when the broker acks the message, and
//   2. when a channel closes, amqplib rejects EVERY still-unconfirmed callback with
//      `new Error("channel closed")` (amqplib 0.10.9, lib/channel.js — `this.on('close', ...)`
//      drains `this.unconfirmed`).
//
// It deliberately lets a test drive those two things independently of each other, because a real
// broker drop does not settle them in a guaranteed order.
const { connect, broker } = vi.hoisted(() => {
  type ConfirmCallback = (error: Error | null) => void;
  type Listener = (arg?: unknown) => void;

  const emit = (
    listeners: Map<string, Listener[]>,
    event: string,
    arg?: unknown,
  ) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(arg);
  };
  const listen =
    (listeners: Map<string, Listener[]>) =>
    (event: string, listener: Listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    };

  let failNextAsserts = 0;

  const makeChannel = () => {
    const listeners = new Map<string, Listener[]>();
    const unconfirmed: ConfirmCallback[] = [];
    // amqplib's third behaviour this publisher's correctness hangs on (SPC-44): a channel that has
    // already closed -- whether by close() or by dying -- REJECTS a second close(). `toClosed()`
    // replaces sendImmediately/sendOrEnqueue with a function that throws IllegalOperationError, and
    // Channel.close()'s closeBecause() calls sendImmediately as its very first step
    // (amqplib@0.10.9, lib/channel.js). Modelled here because without it the mock cheerfully
    // double-closes and the leak SPC-44 describes is invisible to every test.
    const state = { closed: false };
    return {
      listeners,
      unconfirmed,
      state,
      assertExchange: vi.fn(async () => undefined),
      // The step most likely to fail on a live broker with a healthy connection behind it:
      // mismatched durable/args on an existing queue is a PRECONDITION_FAILED.
      assertQueue: vi.fn(async () => {
        if (failNextAsserts > 0) {
          failNextAsserts -= 1;
          throw new Error("PRECONDITION_FAILED");
        }
        return undefined;
      }),
      bindQueue: vi.fn(async () => undefined),
      publish: vi.fn(
        (
          _exchange: string,
          _routingKey: string,
          _content: Buffer,
          _options: unknown,
          callback: ConfirmCallback,
        ) => {
          unconfirmed.push(callback);
          return true;
        },
      ),
      close: vi.fn(async () => {
        if (state.closed) {
          throw new Error("Channel closed"); // amqplib's IllegalOperationError
        }
        state.closed = true;
        for (const callback of unconfirmed.splice(0)) {
          callback(new Error("channel closed"));
        }
        emit(listeners, "close");
      }),
      on: vi.fn(listen(listeners)),
    };
  };

  const makeConnection = () => {
    const listeners = new Map<string, Listener[]>();
    const channel = makeChannel();
    return {
      listeners,
      channel,
      createConfirmChannel: vi.fn(async () => channel),
      close: vi.fn(async () => {
        emit(listeners, "close");
      }),
      on: vi.fn(listen(listeners)),
    };
  };

  const connections: ReturnType<typeof makeConnection>[] = [];
  let failNextConnects = 0;
  // A gate that holds amqp.connect() open, so a test can land close() while a connect is in flight.
  let gate: Promise<void> | undefined;
  let openGate: (() => void) | undefined;

  const connect = vi.fn(async () => {
    if (failNextConnects > 0) {
      failNextConnects -= 1;
      throw new Error("ECONNREFUSED");
    }
    if (gate !== undefined) await gate;
    const connection = makeConnection();
    connections.push(connection);
    return connection;
  });

  const current = () => {
    const connection = connections.at(-1);
    if (!connection) throw new Error("no connection was opened");
    return connection;
  };

  const broker = {
    reset() {
      connections.length = 0;
      failNextConnects = 0;
      failNextAsserts = 0;
      gate = undefined;
      openGate = undefined;
      connect.mockClear();
    },
    failNext(count: number) {
      failNextConnects = count;
    },
    // The connection opens fine; a later channel-setup step blows up. The publisher must not leak
    // the (live) connection it is now abandoning.
    failNextAsserts(count: number) {
      failNextAsserts = count;
    },
    // Freeze amqp.connect() mid-flight, so a test can call close() underneath it.
    pauseConnects() {
      gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
    },
    resumeConnects() {
      openGate?.();
      gate = undefined;
      openGate = undefined;
    },
    connectCount: () => connect.mock.calls.length,
    channel: () => current().channel,
    connection: () => current(),
    connectionAt: (index: number) => {
      const connection = connections[index];
      if (!connection) throw new Error(`no connection #${index} was opened`);
      return connection;
    },
    // Every routing key that reached a broker, across every connection generation.
    routingKeys: () =>
      connections.flatMap((connection) =>
        connection.channel.publish.mock.calls.map((call) => call[1]),
      ),
    confirmLast() {
      const callback = current().channel.unconfirmed.shift();
      if (!callback) throw new Error("nothing is awaiting confirmation");
      callback(null);
    },
    // Confirms only what is unconfirmed on the CURRENT connection. Never resurrects a callback
    // dangling on a dead one — a test that did that would let a publisher stuck waiting on a
    // dead channel's confirm look healthy.
    confirmCurrent() {
      for (const callback of current().channel.unconfirmed.splice(0)) {
        callback(null);
      }
    },
    publishCount: () => current().channel.publish.mock.calls.length,
    // A basic.nack. amqplib rejects the publish's confirm callback and does NOTHING else — verified
    // in amqplib@0.10.9 lib/channel.js:35-38, `this.on('nack', … cb(new Error('message nacked')))`:
    // no close(), no "error" event. The channel and the connection stay wide open, so nothing
    // reconnects and nothing else re-enters the drain loop.
    nackLast() {
      const callback = current().channel.unconfirmed.shift();
      if (!callback) throw new Error("nothing is awaiting confirmation");
      callback(new Error("message nacked"));
    },
    // A broker that goes away: amqplib closes the channel (rejecting the unconfirmed callbacks)
    // AND emits close on the connection.
    drop() {
      const connection = current();
      // A dying connection takes its channels down with it, so the channel is closed for real --
      // not merely emitting an event a listener can ignore.
      connection.channel.state.closed = true;
      for (const callback of connection.channel.unconfirmed.splice(0)) {
        callback(new Error("channel closed"));
      }
      emit(connection.channel.listeners, "close");
      emit(connection.listeners, "close");
    },
    // The nastier shape of the same failure: the connection's close lands first and the in-flight
    // confirm never settles at all. A publisher that simply awaits its confirm callback hangs here
    // forever, outbox in hand, looking healthy.
    dropWithoutSettlingConfirms() {
      emit(current().listeners, "close");
    },
    // A channel-level error (a failed assert, a nacked publish): amqplib kills the channel but
    // leaves the connection up.
    breakChannel() {
      const connection = current();
      // amqplib moves an errored channel to its closed state (toClosed) before telling anyone --
      // the connection, though, stays wide open. That asymmetry is the whole of SPC-44.
      connection.channel.state.closed = true;
      for (const callback of connection.channel.unconfirmed.splice(0)) {
        callback(new Error("channel closed"));
      }
      emit(
        connection.channel.listeners,
        "error",
        new Error("PRECONDITION_FAILED"),
      );
    },
  };

  return { connect, broker };
});
vi.mock("amqplib", () => ({ default: { connect } }));

const { connectAmqpPublisher } = await import("./amqpPublisher.js");

function anEvent(eventId: string, platform = "imessage"): StandardEvent {
  return {
    eventId,
    platform,
    occurredAt: "2026-07-12T00:00:00.000Z",
    type: "message.created",
    chatId: makeChatId(platform, "1"),
    message: {} as never,
  };
}

// Lets the publisher's own async plumbing (reconnect, drain) run to a quiescent point without
// depending on how many microtask hops it happens to take.
async function settle(): Promise<void> {
  // biome-ignore lint/performance/noAwaitInLoops: yielding the microtask queue N times is the whole point; Promise.all would yield once.
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe("connectAmqpPublisher", () => {
  beforeEach(() => {
    broker.reset();
  });

  it("asserts and binds the ingest queue, so publishing never goes into a void", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");

    expect(broker.channel().assertExchange).toHaveBeenCalledWith(
      "openmsg.events",
      "topic",
      { durable: true },
    );
    // deadLetterExchange MUST match the aggregator consumer's own assertQueue call
    // (retryTopology.ts) exactly -- see amqp.ts's RETRY_EXCHANGE comment (SPC-16). A mismatch here
    // is not a cosmetic difference: AMQP rejects a queue redeclare whose arguments differ from an
    // existing queue's, so this test is what pins the two sides staying in sync.
    expect(broker.channel().assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      { durable: true, deadLetterExchange: "openmsg.events.retry" },
    );
    expect(broker.channel().bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      "openmsg.events",
      "#",
    );

    await publisher.close();
  });

  it("uses a confirm channel, not a plain one", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");

    expect(broker.connection().createConfirmChannel).toHaveBeenCalled();

    await publisher.close();
  });

  it("resolves publish() only once the broker confirms", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");

    let settled = false;
    const pending = publisher.publish(anEvent("e1")).then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);

    broker.confirmLast();
    await pending;
    expect(settled).toBe(true);

    await publisher.close();
  });

  it("publishes persistently, with the event's routing key and its JSON body", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const event = anEvent("e1");

    const pending = publisher.publish(event);
    await settle();
    broker.confirmCurrent();
    await pending;

    expect(broker.channel().publish).toHaveBeenCalledWith(
      "openmsg.events",
      "imessage.message.created",
      Buffer.from(JSON.stringify(event)),
      { persistent: true },
      expect.any(Function),
    );

    await publisher.close();
  });

  it("preserves order across publishes", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const eventA = anEvent("a");
    const eventB = anEvent("b", "whatsapp");

    const a = publisher.publish(eventA);
    const b = publisher.publish(eventB);
    // FIFO: the second event must not even reach the wire until the first is confirmed.
    await settle();
    expect(broker.routingKeys()).toEqual([routingKeyFor(eventA)]);

    broker.confirmCurrent();
    await settle();
    broker.confirmCurrent();
    await Promise.all([a, b]);

    expect(broker.routingKeys()).toEqual([
      routingKeyFor(eventA),
      routingKeyFor(eventB),
    ]);

    await publisher.close();
  });

  it("survives a broker drop: reconnects and still delivers the buffered event", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const pending = publisher.publish(anEvent("e1"));
    await settle();

    broker.drop();
    await settle();

    broker.confirmCurrent();
    await expect(pending).resolves.toBeUndefined();

    expect(broker.connectCount()).toBe(2);
    expect(broker.routingKeys()).toEqual([
      "imessage.message.created",
      "imessage.message.created",
    ]);

    await publisher.close();
  });

  it("survives a drop whose in-flight confirm never settles", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const pending = publisher.publish(anEvent("e1"));
    await settle();

    // The connection is gone, but the dead channel's confirm callback is left dangling forever —
    // a publisher that only ever awaits that callback is now wedged, holding the event, with no
    // error anywhere. Only confirming on the NEW connection can settle this publish.
    broker.dropWithoutSettlingConfirms();
    await settle();

    expect(broker.connectCount()).toBe(2);
    expect(broker.publishCount()).toBe(1); // republished on the new channel, not still waiting

    broker.confirmCurrent();
    await expect(pending).resolves.toBeUndefined();

    await publisher.close();
  });

  it("reconnects on a channel-level error, with the connection still up", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const pending = publisher.publish(anEvent("e1"));
    await settle();

    broker.breakChannel();
    await settle();

    expect(broker.connectCount()).toBe(2);
    broker.confirmCurrent();
    await expect(pending).resolves.toBeUndefined();

    await publisher.close();
  });

  it("keeps FIFO order across a reconnect: the unconfirmed head is not overtaken", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const eventA = anEvent("a");
    const eventB = anEvent("b", "whatsapp");

    const a = publisher.publish(eventA);
    const b = publisher.publish(eventB);
    await settle();

    // A dies mid-flight. B is still behind it in the outbox and must stay there.
    broker.drop();
    await settle();
    expect(broker.channel().publish).toHaveBeenCalledTimes(1);
    expect(broker.channel().publish.mock.calls[0]?.[1]).toBe(
      routingKeyFor(eventA),
    );

    broker.confirmCurrent();
    await settle();
    broker.confirmCurrent();
    await Promise.all([a, b]);

    expect(broker.routingKeys()).toEqual([
      routingKeyFor(eventA), // first connection, never confirmed
      routingKeyFor(eventA), // republished after the reconnect
      routingKeyFor(eventB),
    ]);

    await publisher.close();
  });

  it("retries the initial connect with backoff while the broker is down", async () => {
    vi.useFakeTimers();
    try {
      broker.failNext(2);
      const connecting = connectAmqpPublisher("amqp://test");
      let connected = false;
      void connecting.then(() => {
        connected = true;
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(connected).toBe(false);
      expect(broker.connectCount()).toBe(1);

      // 1000ms base delay, then 2000ms (factor 2) — same backoff socket.ts uses.
      await vi.advanceTimersByTimeAsync(1000);
      expect(broker.connectCount()).toBe(2);
      await vi.advanceTimersByTimeAsync(1999);
      expect(broker.connectCount()).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(broker.connectCount()).toBe(3);

      const publisher = await connecting;
      expect(connected).toBe(true);
      await publisher.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("buffers events published while disconnected and delivers them on reconnect", async () => {
    vi.useFakeTimers();
    try {
      const publisher = await connectAmqpPublisher("amqp://test");
      broker.failNext(1); // the first reconnect attempt fails
      broker.drop();
      await vi.advanceTimersByTimeAsync(0);

      // No live channel right now: this must be buffered, not lost.
      const pending = publisher.publish(anEvent("e1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(broker.connectCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(1000);
      expect(broker.connectCount()).toBe(3);
      broker.confirmCurrent();
      await expect(pending).resolves.toBeUndefined();

      await publisher.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("close() closes the channel and the connection", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const channel = broker.channel();
    const connection = broker.connection();

    await publisher.close();

    expect(channel.close).toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalled();
  });

  // SPC-44. close()'s bounded flush is an async gap in which the very session it captured can die,
  // and the shape that bites is a CHANNEL-only death: the TCP connection is still up and still
  // needs closing. amqplib rejects a second close() on an already-closed channel, so unguarded that
  // rejection escaped close() itself AND skipped connection.close() -- leaking a live connection at
  // exactly the moment the process was trying to exit.
  it("close() still closes the connection when only the channel died during the flush (SPC-44)", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const pending = publisher.publish(anEvent("e1"));
    const rejection = expect(pending).rejects.toThrow();
    await settle();
    const connection = broker.connection();

    const closed = publisher.close();
    await settle();
    // The channel errors mid-flush, connection still up. onLost fires and -- with `closing` set --
    // deliberately reconnects nothing, so close()'s captured session is now a dead one.
    broker.breakChannel();
    await settle();

    await expect(closed).resolves.toBeUndefined();
    expect(connection.close).toHaveBeenCalled();
    await rejection;
  });

  // The same guard from the other side: close() must settle cleanly even when the broker's own
  // teardown misbehaves. Its documented contract is resolve-only, and every call site is a shutdown
  // path -- a rejection there sends the process down createShutdownHandler's failure branch
  // (exitCode 1, forced-exit timer left armed) on what was otherwise a clean exit.
  it("close() resolves even when the connection's own close() rejects", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const connection = broker.connection();
    connection.close.mockRejectedValueOnce(new Error("socket already gone"));

    await expect(publisher.close()).resolves.toBeUndefined();
  });

  it("close() flushes an unconfirmed event within the bound instead of rejecting it", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const pending = publisher.publish(anEvent("e1"));
    await settle();

    const closed = publisher.close();
    // The broker confirms it DURING the flush window, not before -- this is the core case
    // SPC-31 exists to fix: an event that just hasn't been confirmed yet, not one that's stuck.
    broker.confirmLast();
    await closed;

    await expect(pending).resolves.toBeUndefined();
  });

  it("close()'s flush retries a nack immediately, within the same bound, instead of giving up on the first attempt", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const pending = publisher.publish(anEvent("e1"));
    await settle();

    const closed = publisher.close();
    // First attempt nacks -- the session is still alive, so this must not be the final word.
    broker.nackLast();
    await settle();
    // Retried immediately (no backoff, since scheduleDrainRetry() is suppressed while closing) and
    // this attempt confirms, within the same 1500ms flush window.
    broker.confirmLast();
    await closed;

    await expect(pending).resolves.toBeUndefined();
    expect(broker.publishCount()).toBe(2); // the nacked attempt, then the immediate retry
  });

  it("close() rejects an event that never confirms once the flush bound elapses", async () => {
    vi.useFakeTimers();
    try {
      const publisher = await connectAmqpPublisher("amqp://test");
      const pending = publisher.publish(anEvent("e1"));
      await vi.advanceTimersByTimeAsync(0);

      const closed = publisher.close();
      const rejection = expect(pending).rejects.toThrow(/unflushed/);
      // Never confirmed -- SPC-31's flush bound (1500ms) must elapse before close() gives up.
      await vi.advanceTimersByTimeAsync(1_500);
      await closed;
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects publish() once closing, and does not reconnect after close()", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    await publisher.close();

    await expect(publisher.publish(anEvent("e1"))).rejects.toThrow(/closing/);
    await settle();
    expect(broker.connectCount()).toBe(1);
  });

  // `await publish(a); await publish(b)` — the most ordinary call pattern there is, and the one the
  // FIFO guarantee invites. head.resolve() settles a's promise from inside the drain loop, so the
  // continuation that publishes b runs while `draining` is still true and hits drain()'s re-entrancy
  // guard. Without the drainRequested re-drain pass, b is enqueued and then never drained: it sits
  // in the outbox forever, its promise never settles, and nothing reschedules a drain. Deadlock.
  it("drains an event enqueued from a confirmed publish()'s own continuation", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");

    const a = publisher.publish(anEvent("a"));
    const chain = a.then(() => publisher.publish(anEvent("b", "whatsapp")));
    await settle();
    expect(broker.publishCount()).toBe(1);

    broker.confirmCurrent(); // confirm A -> its continuation enqueues B, mid-drain
    await settle();
    expect(broker.publishCount()).toBe(2); // 1 without the drainRequested re-drain pass

    broker.confirmCurrent();
    await expect(chain).resolves.toBeUndefined();

    await publisher.close();
  });

  it("retries a nacked publish, which leaves the channel alive and so triggers no reconnect", async () => {
    vi.useFakeTimers();
    try {
      const publisher = await connectAmqpPublisher("amqp://test");
      const pending = publisher.publish(anEvent("e1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(broker.publishCount()).toBe(1);

      broker.nackLast();
      await vi.advanceTimersByTimeAsync(0);
      // Nothing died, so nothing reconnects: onLost never fires and cannot be what recovers this.
      expect(broker.connectCount()).toBe(1);
      expect(broker.publishCount()).toBe(1); // not hot-looped either — the retry is backed off

      // Same backoff constants as the reconnect path.
      await vi.advanceTimersByTimeAsync(1000);
      expect(broker.publishCount()).toBe(2); // republished on the same, still-live channel

      broker.confirmCurrent();
      await expect(pending).resolves.toBeUndefined();

      await publisher.close();
    } finally {
      vi.useRealTimers();
    }
  });

  // SPC-54. The backoff a nack schedules must apply regardless of what else is happening. Before
  // this, drain()'s only short-circuit was `draining` -- which is false while the retry timer
  // sleeps -- so any publish() landing in that window re-entered and republished the same failing
  // head at once. On a busy chat that window is never empty, so the backoff effectively did not
  // exist and the publisher hot-looped against a broker already refusing the message.
  it("honours a nack's backoff even when another publish() arrives during the wait", async () => {
    vi.useFakeTimers();
    try {
      const publisher = await connectAmqpPublisher("amqp://test");
      const first = publisher.publish(anEvent("e1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(broker.publishCount()).toBe(1);

      broker.nackLast();
      await vi.advanceTimersByTimeAsync(0);
      expect(broker.publishCount()).toBe(1); // backing off

      // The second publish must NOT restart the drain loop out from under that backoff.
      const second = publisher.publish(anEvent("e2", "whatsapp"));
      await vi.advanceTimersByTimeAsync(0);
      expect(broker.publishCount()).toBe(1); // 2 without the retryScheduled short-circuit

      // Once the backoff really elapses, the retry drains the whole outbox -- the new event
      // included, so returning early stranded nothing.
      await vi.advanceTimersByTimeAsync(1000);
      expect(broker.publishCount()).toBe(2);
      broker.confirmCurrent();
      await vi.advanceTimersByTimeAsync(0);
      expect(broker.publishCount()).toBe(3);
      broker.confirmCurrent();

      await expect(first).resolves.toBeUndefined();
      await expect(second).resolves.toBeUndefined();
      await publisher.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a connection whose channel setup failed, instead of leaking one per attempt", async () => {
    vi.useFakeTimers();
    try {
      broker.failNextAsserts(1); // connect succeeds; assertQueue then blows up
      const connecting = connectAmqpPublisher("amqp://test");
      await vi.advanceTimersByTimeAsync(0);

      expect(broker.connectCount()).toBe(1);
      expect(broker.connectionAt(0).close).toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1000);
      const publisher = await connecting;
      expect(broker.connectCount()).toBe(2);

      await publisher.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("close() cancels an in-flight reconnect backoff instead of holding the event loop open", async () => {
    vi.useFakeTimers();
    try {
      const publisher = await connectAmqpPublisher("amqp://test");
      broker.failNext(1);
      broker.drop();
      await vi.advanceTimersByTimeAsync(0);
      expect(broker.connectCount()).toBe(2); // the failed reconnect attempt is now backing off
      expect(vi.getTimerCount()).toBe(1);

      await publisher.close();

      expect(vi.getTimerCount()).toBe(0); // 1 — a live 1s..30s timer — if close() ignores it
      await vi.advanceTimersByTimeAsync(60_000);
      expect(broker.connectCount()).toBe(2); // and it never fires a reconnect after close()
    } finally {
      vi.useRealTimers();
    }
  });

  it("tears down a connection that lands after close(), instead of leaking it", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    broker.pauseConnects();
    broker.drop(); // starts a reconnect, whose amqp.connect() now hangs

    await settle();
    await publisher.close(); // close() lands while that connect is still in flight
    broker.resumeConnects();
    await settle();

    expect(broker.connectCount()).toBe(2);
    const late = broker.connection();
    expect(late.channel.close).toHaveBeenCalled();
    expect(late.close).toHaveBeenCalled();
  });

  // Before SPC-31, close() emptied and rejected the outbox SYNCHRONOUSLY, so even an event whose
  // confirm had already landed -- just not yet processed by the drain loop's own continuation --
  // was rejected anyway. SPC-31 replaces that with a bounded flush specifically so this case
  // resolves for real instead: the confirm already happened, there's no reason to throw it away.
  it("close() lets an already-confirmed event resolve for real, instead of rejecting it out from under the drain loop", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const a = publisher.publish(anEvent("a"));
    await settle();

    broker.confirmLast();
    const closed = publisher.close();
    await settle();
    await closed;

    await expect(a).resolves.toBeUndefined();
  });

  it("close()'s flush preserves FIFO: a later event is only attempted once the earlier one settles", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const eventA = anEvent("a");
    const eventB = anEvent("b", "whatsapp");
    const a = publisher.publish(eventA);
    const b = publisher.publish(eventB);
    await settle();

    // A confirms just before close() -- B must not be attempted until A is fully processed.
    broker.confirmLast();
    const closed = publisher.close();
    await settle();
    expect(broker.routingKeys()).toEqual([
      routingKeyFor(eventA),
      routingKeyFor(eventB),
    ]);

    // B, now attempted during the flush window, also confirms within the bound.
    broker.confirmLast();
    await closed;

    await expect(a).resolves.toBeUndefined();
    await expect(b).resolves.toBeUndefined();
  });
});
