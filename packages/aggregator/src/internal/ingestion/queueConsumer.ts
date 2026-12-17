import {
  createSleepers,
  EVENTS_EXCHANGE,
  nextReconnectDelayMs,
  StandardEvent,
  upgradeLegacyEvent,
  watchSessionLoss,
} from "@parole/standard";
import amqp, {
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
} from "amqplib";
import {
  countPriorAttempts,
  deriveRetryTopology,
  type RetryTopology,
} from "./retryTopology.js";

export interface QueueConsumerOptions {
  amqpUrl: string;
  queueName: string;
  onEvent(event: StandardEvent): Promise<void>;
}

export interface QueueConsumer {
  start(): Promise<void>;
  stop(): Promise<void>;
}

const BINDING_PATTERN = "#";
// Unlimited (the amqplib/RabbitMQ default) lets the broker push every unacked message to this
// consumer at once, and the consume callback below isn't awaited between deliveries -- so without
// this, two messages for the same entity (e.g. a message.created still awaiting its attachment
// upload, and a reaction.added on that same message) can be handled concurrently and complete out
// of order. upsertMessage/applyReactionAdded rely on messages being inserted before anything that
// references them via a foreign key, so processing must be serialized to one in-flight message at
// a time.
const PREFETCH_COUNT = 1;

// The delay a failed delivery waits in the retry queue before RabbitMQ redelivers it to the main
// queue (SPC-16) -- fixed, not exponential like the connection-reconnect backoff above: a single
// retry queue can only carry one static TTL, and the reconnect backoff above already absorbs a
// broker outage on its own axis. 5 retries * 30s = 2.5 minutes total window before a message is
// dead-lettered -- long enough to ride out a transient DB blip or a briefly out-of-order
// reaction/receipt (see upsert.ts's applyReactionAdded/applyReceipt), short enough that a
// genuinely poison message doesn't occupy prefetch(1)'s single in-flight slot for long.
const RETRY_DELAY_MS = 30_000;
const MAX_RETRY_ATTEMPTS = 5;

// How long stop() waits for an already-running onEvent handler to finish before closing the channel
// out from under it (SPC-36). Exported because it spends a budget it does not own: shutdown.ts
// sequences the HTTP drain and then the TEARDOWN, and MIN_TEARDOWN_HEADROOM_MS (3s) is everything
// the teardown gets. The aggregator's teardown is consumer.stop() THEN endPool(), and stop() itself
// still has channel.close() + connection.close() to pay for after this window elapses -- so half the
// headroom here, half for the rest, asserted rather than asserted-in-a-comment (see
// queueConsumer.test.ts's budget test, the same shape as shutdown.test.ts's).
//
// Overrunning it is NOT data loss: the pre-SPC-36 behaviour -- channel closed under a live handler,
// delivery never acked, broker redelivers it to the next session, every apply path is an idempotent
// upsert -- is exactly what a timed-out drain falls back to. The window buys the common case (a
// handler milliseconds from its ack) a clean exit; it does not promise the slow case anything.
export const INGEST_DRAIN_TIMEOUT_MS = 1_500;

// One live connection and the channel consuming on it. The fire-once/stale-session guard lives in
// watchSessionLoss (@parole/standard's reconnect.ts, SPC-48), so this carries no `dead` flag of its
// own -- unlike the publisher's session, nothing here ever reads one.
// A CONFIRM channel, not a plain one (SPC-47). The only thing this consumer publishes is the
// dead-letter park, and a plain Channel.publish() returns synchronously with nothing but a
// flow-control hint -- there is no way to learn whether the broker ever took the message. That is
// not good enough for the one path where an event permanently leaves the pipeline.
// The consumerTag is carried so stop() can basic.cancel this consumer before draining (SPC-36) --
// see stop() for why that ordering is load-bearing rather than tidy.
interface Session {
  connection: ChannelModel;
  channel: ConfirmChannel;
  consumerTag: string;
}

// Asserts the full topology every session needs: the main exchange/queue/binding this consumer has
// always had, PLUS the retry queue (a 30s TTL + a dead-letter-exchange back to the main exchange --
// RabbitMQ redelivers automatically once the TTL expires, no application-side polling) and the
// durable dead-letter "parking" exchange/queue exhausted retries are explicitly republished to
// (SPC-16). All asserts/binds are idempotent, so re-running this on every reconnect is safe and
// correct -- same convention the pre-existing main-exchange/queue asserts already followed. The
// main queue's deadLetterExchange MUST equal @parole/standard's RETRY_EXCHANGE (via
// deriveRetryTopology) -- every adapter's publisher asserts this SAME queue with that SAME value
// (amqpPublisher.ts, Task 1); a mismatch would make whichever side asserts second on a given boot
// crash with AMQP's 406 PRECONDITION_FAILED instead of agreeing.
async function assertTopology(
  channel: ConfirmChannel,
  queueName: string,
  topology: RetryTopology,
): Promise<void> {
  await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });

  await channel.assertExchange(topology.retryExchange, "topic", {
    durable: true,
  });
  await channel.assertQueue(topology.retryQueue, {
    durable: true,
    deadLetterExchange: EVENTS_EXCHANGE,
    messageTtl: RETRY_DELAY_MS,
  });
  await channel.bindQueue(
    topology.retryQueue,
    topology.retryExchange,
    BINDING_PATTERN,
  );

  await channel.assertExchange(topology.deadExchange, "topic", {
    durable: true,
  });
  await channel.assertQueue(topology.deadQueue, { durable: true });
  await channel.bindQueue(
    topology.deadQueue,
    topology.deadExchange,
    BINDING_PATTERN,
  );

  await channel.assertQueue(queueName, {
    durable: true,
    deadLetterExchange: topology.retryExchange,
  });
  await channel.bindQueue(queueName, EVENTS_EXCHANGE, BINDING_PATTERN);
}

export function createQueueConsumer(
  options: QueueConsumerOptions,
): QueueConsumer {
  let session: Session | undefined;
  let closing = false;

  // Every backoff timer currently pending, so stop() can cancel them (reconnect.ts, SPC-48).
  const { sleep, cancelAll: cancelSleeps } = createSleepers();

  // Every delivery currently being handled, so stop() can wait for it instead of closing the channel
  // mid-upsert (SPC-36). Holds the CAUGHT form of each delivery promise, never the raw one, and that
  // is not defensive style: stop() awaits these, stop() is the aggregator's teardown thunk, and
  // createShutdownHandler treats a rejecting teardown as a failed shutdown (exitCode 1, forced-exit
  // timer left armed). The delivery handler is written never to reject -- every branch goes through
  // settle()/handleFailedDelivery -- but "written never to" is what the process-killing unhandled
  // rejection this used to produce was also relying on, so the rejection is logged here rather than
  // trusted away.
  const inFlight = new Set<Promise<void>>();

  function track(delivery: Promise<void>): Promise<void> {
    const settled = delivery.catch((error: unknown) => {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- before SPC-36 this rejection escaped amqplib's un-awaited consume callback as an unhandled rejection and killed the process; it must not become silent now that something holds it.
      console.error(
        "aggregator: queue consumer delivery handler rejected outside its own guards",
        error,
      );
    });
    inFlight.add(settled);
    // Attached BEFORE drainInFlight()'s Promise.all ever sees `settled`, which is what makes the
    // do/while below terminate: an entry that settles is already out of the Set by the time the
    // await resumes. (Same argument as EventBridge.trackUpsert, SPC-34.)
    void settled.then(() => {
      inFlight.delete(settled);
    });
    return settled;
  }

  async function awaitInFlight(): Promise<"drained"> {
    // Promise.all SNAPSHOTS the Set, so a delivery that starts mid-await would not be waited on --
    // re-read until it stays empty. Reachable in principle: the broker may already have pushed a
    // delivery before its basic.cancel-ok came back.
    do {
      // biome-ignore lint/performance/noAwaitInLoops: a drain loop -- each pass exists only because the previous one left the Set non-empty, so it is sequential by definition.
      await Promise.all([...inFlight]);
    } while (inFlight.size > 0);
    return "drained";
  }

  async function drainInFlight(): Promise<void> {
    if (inFlight.size === 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), INGEST_DRAIN_TIMEOUT_MS);
      // .unref(): the deadline that exists to stop the drain holding the process open must not
      // itself be a reason to stay alive.
      timer.unref();
    });
    try {
      if ((await Promise.race([awaitInFlight(), expired])) === "timeout") {
        // biome-ignore lint/suspicious/noConsole: the one operator-visible signal that a shutdown severed live ingest work -- the delivery is safe (unacked, so redelivered) but a recurring line here means the drain window is too small for this deployment's attachment/S3 latency.
        console.error(
          `aggregator: queue consumer still had ${inFlight.size} in-flight deliver${inFlight.size === 1 ? "y" : "ies"} after ${INGEST_DRAIN_TIMEOUT_MS}ms -- closing anyway, they will be redelivered`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // ack/nack/publish throw if the channel died while onEvent was running. That is not an error
  // worth crashing on -- an unacked delivery stays on the queue and the broker redelivers it to the
  // next session -- but it IS worth surviving: this runs inside amqplib's consume callback, which
  // amqplib never awaits, so a throw here escapes as an unhandled rejection and takes the process
  // down. Reconnect makes a channel dying mid-delivery an ordinary event rather than a terminal
  // one, which is exactly what makes this guard necessary now.
  function settle(run: () => void): void {
    try {
      run();
    } catch (error) {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for an ack/nack/publish on a channel that died mid-delivery.
      console.error(
        "aggregator: queue consumer could not settle a delivery, it will be redelivered",
        error,
      );
    }
  }

  // A failed delivery. Below MAX_RETRY_ATTEMPTS prior attempts (per the main queue's own x-death
  // "rejected" entry -- see retryTopology.ts's countPriorAttempts), nack without requeue: the main
  // queue's dead-letter-exchange (set in assertTopology) routes it to the retry queue, which
  // redelivers it here automatically after RETRY_DELAY_MS. At the limit, this is the one place an
  // event permanently leaves the pipeline -- log loudly (a silently dead-lettered event is the same
  // data loss as a silently dropped one), explicitly republish it to the dead-letter exchange
  // (preserving its original routing key, content and headers -- including its own x-death history,
  // for whoever inspects the parking queue by hand), then ack it off the main queue: we have handled
  // it by moving it elsewhere, so it must not also be redelivered from here.
  // Publishes the parked copy and resolves only once the BROKER has confirmed it (SPC-47). The
  // confirm is the whole point: `channel.publish()` on its own reports flow control, not delivery,
  // so acking straight after it hands the pipeline's last-resort copy to a fire-and-forget write.
  function publishConfirmed(
    channel: ConfirmChannel,
    topology: RetryTopology,
    msg: ConsumeMessage,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      channel.publish(
        topology.deadExchange,
        msg.fields.routingKey,
        msg.content,
        { persistent: true, headers: msg.properties.headers },
        (error: unknown) => {
          if (error) {
            reject(
              error instanceof Error
                ? error
                : new Error("dead-letter publish was not confirmed"),
            );
          } else {
            resolve();
          }
        },
      );
    });
  }

  async function handleFailedDelivery(
    channel: ConfirmChannel,
    topology: RetryTopology,
    msg: ConsumeMessage,
    event: StandardEvent | undefined,
    error: unknown,
  ): Promise<void> {
    const attempts = countPriorAttempts(
      msg.properties.headers,
      options.queueName,
    );
    if (attempts < MAX_RETRY_ATTEMPTS) {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a failed queue-message handler.
      console.error(
        `aggregator: queue consumer onEvent failed (attempt ${attempts + 1}/${MAX_RETRY_ATTEMPTS + 1}), retrying in ${RETRY_DELAY_MS}ms`,
        error,
      );
      settle(() => channel.nack(msg, false, false));
      return;
    }
    // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- a silently dead-lettered event is the same data loss as a silently dropped one.
    console.error(
      `aggregator: queue consumer giving up after ${MAX_RETRY_ATTEMPTS} retries, dead-lettering to ${topology.deadExchange}`,
      { event: event ?? msg.content.toString(), error },
    );
    try {
      await publishConfirmed(channel, topology, msg);
    } catch (parkError) {
      // The park was NOT confirmed, so acking here would drop the event entirely -- no copy in the
      // parking queue, no redelivery, exactly the silent loss the give-up branch exists to avoid.
      // Nack it back through the retry queue instead: it returns in RETRY_DELAY_MS, lands in this
      // same branch (countPriorAttempts only grows), and re-attempts the park. The event is kept
      // at the cost of retrying a hopeless park every 30s -- the right side to err on for the
      // pipeline's last copy of it.
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- the parking queue is the operator's audit trail for permanently-failing events, and this says it did not get one.
      console.error(
        `aggregator: dead-letter park to ${topology.deadExchange} was NOT confirmed by the broker -- keeping the event on the retry pipeline`,
        parkError,
      );
      settle(() => channel.nack(msg, false, false));
      return;
    }
    // Confirmed parked, so it must not ALSO be redelivered from here.
    settle(() => channel.ack(msg));
  }

  // The consume callback, named rather than left inline in openSession (SPC-48) -- every other
  // piece of this module's logic (settle, handleFailedDelivery, reconnectWithBackoff) is already a
  // named function, and this one is the most consequential of the lot: it is the whole per-delivery
  // path. amqplib never awaits what it returns, so an escaping rejection here is an unhandled
  // rejection that takes the process down -- which is why every branch settles the delivery through
  // `settle`/`handleFailedDelivery` rather than throwing.
  function createDeliveryHandler(
    channel: ConfirmChannel,
    topology: RetryTopology,
  ): (msg: ConsumeMessage | null) => Promise<void> {
    async function handle(msg: ConsumeMessage | null): Promise<void> {
      if (!msg) {
        return;
      }
      let event: StandardEvent | undefined;
      try {
        // upgradeLegacyEvent is transitional: it tags events published by the pre-union adapter
        // build that were still queued at deploy time. An event that fails the schema retries and
        // dead-letters like any other failure, with the raw body in the log.
        event = StandardEvent.parse(
          upgradeLegacyEvent(JSON.parse(msg.content.toString())),
        );
        await options.onEvent(event);
      } catch (error) {
        await handleFailedDelivery(channel, topology, msg, event, error);
        return;
      }
      settle(() => channel.ack(msg));
    }
    // track() registers the delivery for stop()'s drain (SPC-36). It must wrap the WHOLE handler,
    // ack included -- a drain that resolved when onEvent resolved would still close the channel out
    // from under the settle(() => channel.ack(msg)) that follows it, which is the exact throw this
    // ticket exists to stop producing.
    return (msg) => track(handle(msg));
  }

  // The reconnect trigger, named for the same reason (SPC-48). watchSessionLoss already guarantees
  // this runs at most once per session; what stays here is the part that is genuinely this
  // consumer's own -- clearing the session slot without ever clearing a NEWER session installed
  // since, and staying quiet when it was stop() that pulled the connection down.
  function createLostHandler(active: Session): (cause?: unknown) => void {
    return (cause) => {
      if (session === active) {
        session = undefined;
      }
      if (closing) {
        return;
      }
      // biome-ignore lint/suspicious/noConsole: a reconnect that logs nothing is nearly as bad as no reconnect -- this is the only signal an operator gets that ingestion stopped, and AMQP is the aggregator's only input.
      console.error(
        "aggregator: queue consumer lost its AMQP session, reconnecting",
        cause,
      );
      void reconnectWithBackoff();
    };
  }

  async function openSession(): Promise<void> {
    // Declared out here so the catch can close it: amqp.connect() may well have SUCCEEDED and a
    // later step thrown (a mismatched assert, a broker mid-shutdown). Without this, a persistently
    // failing reconnect leaks one live TCP connection per attempt, forever.
    let connection: ChannelModel | undefined;
    try {
      connection = await amqp.connect(options.amqpUrl);
      const channel = await connection.createConfirmChannel();
      // Every one of these is re-run on every session, not just the first. A reconnect gets a
      // brand-new channel that carries none of the previous one's setup -- most sharply prefetch,
      // whose loss would silently reintroduce the concurrent-delivery foreign-key race
      // PREFETCH_COUNT exists to prevent. Every assert/bind below is idempotent, so re-running them
      // is both safe and correct.
      await channel.prefetch(PREFETCH_COUNT);
      const topology = deriveRetryTopology(options.queueName);
      await assertTopology(channel, options.queueName, topology);
      const { consumerTag } = await channel.consume(
        options.queueName,
        createDeliveryHandler(channel, topology),
      );

      if (closing) {
        // stop() landed while this attempt was in flight; don't leak the connection.
        await channel.close();
        await connection.close();
        return;
      }

      const active: Session = { connection, channel, consumerTag };
      session = active;
      watchSessionLoss(connection, channel, createLostHandler(active));
    } catch (error) {
      await connection?.close().catch(() => undefined);
      throw error;
    }
  }

  async function reconnectWithBackoff(): Promise<void> {
    for (let attempt = 0; !closing; attempt += 1) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: a retry loop -- each attempt exists only because the previous one failed, so it is sequential by definition.
        await openSession();
        if (closing) {
          return;
        }
        // biome-ignore lint/suspicious/noConsole: the other half of the reconnect signal above -- without it, the log says ingestion stopped and never says it came back.
        console.log("aggregator: queue consumer reconnected");
        return;
      } catch (error) {
        // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a broker that is still down.
        console.error(
          "aggregator: queue consumer reconnect failed, retrying",
          error,
        );
        await sleep(nextReconnectDelayMs(attempt));
      }
    }
  }

  return {
    async start() {
      closing = false;
      // Deliberately NOT the backoff loop: a broker that is unreachable at boot should fail the
      // process loudly (the caller awaits this), exactly as it did before. Backoff is for a broker
      // that goes away from under an already-running consumer, which is the case nothing handled.
      await openSession();
    },
    async stop() {
      closing = true;
      // A reconnect may be mid-backoff; its timer would otherwise hold the event loop open for up
      // to RECONNECT_MAX_DELAY_MS past the point the process wanted to exit.
      cancelSleeps();
      const active = session;
      session = undefined;
      if (!active) {
        return;
      }
      // Cancel BEFORE draining, and drain BEFORE closing (SPC-36). Both orderings are load-bearing:
      //
      //   * Cancel first, or the drain is a no-op under load. prefetch(1) means the broker holds
      //     exactly one unacked delivery; the instant the in-flight handler acks, the next one is
      //     pushed -- so a drain that merely waited for the Set to empty would hand the channel a
      //     brand-new delivery to sever a microtask later. basic.cancel is the only thing that stops
      //     the tap.
      //   * Drain second, because THAT is the actual fix: closing the channel under a live
      //     upsertMessage (attachment fetch + S3 upload) makes its ack throw on a dead channel.
      //
      // Guarded because a cancel on a channel that has already died -- the broker went away between
      // the last delivery and this shutdown -- must not turn a graceful stop into a rejecting
      // teardown. There is nothing to cancel in that case anyway.
      await active.channel.cancel(active.consumerTag).catch(() => undefined);
      await drainInFlight();
      // Closing fires onLost, which -- with `closing` set above -- reconnects nothing.
      await active.channel.close();
      await active.connection.close();
    },
  };
}
