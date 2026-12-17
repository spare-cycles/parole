import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import {
  EVENTS_EXCHANGE,
  INGEST_QUEUE,
  RETRY_EXCHANGE,
  routingKeyFor,
} from "./amqp.js";
import type { StandardEvent } from "./events.js";
import {
  createSleepers,
  nextReconnectDelayMs,
  watchSessionLoss,
} from "./reconnect.js";

// "#" — every routing key. The aggregator wants every event from every platform.
const BINDING_PATTERN = "#";

// Bounds how long close() waits for an ALREADY-live session to actually deliver and confirm what's
// still in the outbox, before falling back to rejecting the remainder -- see close() below.
// Deliberately does NOT cover reconnecting a session that's already down when close() is called;
// see the design doc (SPC-31) for why that's out of scope.
export const CLOSE_FLUSH_TIMEOUT_MS = 1_500;

export interface AmqpPublisher {
  // Resolves only once the broker has confirmed the event. Rejects only if the publisher is
  // closing. Ordering is FIFO across all publish() calls.
  publish(event: StandardEvent): Promise<void>;
  close(): Promise<void>;
}

interface Outboxed {
  event: StandardEvent;
  resolve(): void;
  reject(error: Error): void;
}

// One live connection and its confirm channel. `lost` rejects the moment this session dies, which
// is what lets the drain loop stop waiting on a confirm that may never arrive: amqplib rejects a
// closed channel's unconfirmed callbacks, but only once its own "close" bookkeeping runs, and a
// connection-level "close" can reach us first. Racing the confirm against `lost` means the drain
// loop's liveness never depends on that ordering.
interface Session {
  connection: ChannelModel;
  channel: ConfirmChannel;
  lost: Promise<never>;
  dead: boolean;
}

function asError(cause: unknown, fallback: string): Error {
  return cause instanceof Error ? cause : new Error(fallback, { cause });
}

// Rejects after `ms`, for racing against a flush that might never settle. `.unref()`'d so a
// pending timer never keeps the process alive; Promise.race attaches its own rejection handler to
// this promise (even when the other side wins the race first), so a late timeout firing is never
// an unhandledRejection. Same pattern eventBridge.ts's CHAIN_FLUSH_TIMEOUT_MS bound uses.
function timeoutAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
    timer.unref();
  });
}

export async function connectAmqpPublisher(
  url: string,
): Promise<AmqpPublisher> {
  // FIFO, drained by exactly one loop, so publish order IS wire order — which is what lets an
  // adapter guarantee a chat.upserted reaches the aggregator before any event referencing that
  // chat (otherwise the aggregator's insert hits a foreign-key violation, and the queue consumer
  // turns that into a bounded retry-then-dead-letter (SPC-16) rather than resolving instantly).
  const outbox: Outboxed[] = [];
  let session: Session | undefined;
  let closing = false;
  let draining = false;
  let drainRequested = false;
  // Consecutive failed publishes on a LIVE session (a nack), for the retry backoff below. Reset by
  // the first confirm that lands.
  let publishFailures = 0;
  let retryScheduled = false;
  // The currently-running drain's completion, so a caller that arrives while one is already in
  // flight (close(), or a publish() continuation) can genuinely await it finishing, rather than
  // drain()'s reentrancy guard resolving instantly, before any of that work has happened.
  let currentDrain: Promise<void> | undefined;

  // Every backoff timer currently pending, so close() can cancel them (reconnect.ts, SPC-48).
  const { sleep, cancelAll: cancelSleeps } = createSleepers();

  // A publish can fail WITHOUT killing the session: amqplib answers a basic.nack by rejecting the
  // confirm callback and nothing else (`lib/channel.js`: `this.on('nack', … cb(new Error('message
  // nacked')))` — no close, no "error" event). onLost therefore never fires, so nothing would ever
  // re-enter the drain loop: the head's promise would stay pending forever and the outbox would
  // stall until some unrelated later publish() happened to arrive. In a quiet chat, never.
  function scheduleDrainRetry(): void {
    if (retryScheduled || closing) return;
    retryScheduled = true;
    const delayMs = nextReconnectDelayMs(publishFailures);
    publishFailures += 1;
    void sleep(delayMs).then(() => {
      retryScheduled = false;
      if (closing) return;
      void drain();
    });
  }

  function openSession(
    connection: ChannelModel,
    channel: ConfirmChannel,
  ): void {
    let markLost: (error: Error) => void = () => undefined;
    const lost = new Promise<never>((_resolve, reject) => {
      markLost = reject;
    });
    // Nobody awaits `lost` unless a publish happens to be in flight when the session dies, so keep
    // it permanently handled — an unobserved rejection would otherwise crash the process.
    void lost.catch(() => undefined);

    const active: Session = { connection, channel, lost, dead: false };
    session = active;

    // Fires exactly once per session, on either a channel- or a connection-level failure — see
    // watchSessionLoss (reconnect.ts, SPC-48) for why both are watched and why a nack is not one of
    // them. `dead` stays a field here, unlike on the consumer's side: onPublishFailed reads it to
    // tell a nack (session still alive, nobody else will retry) from a session that died mid-publish
    // (onLost is already reconnecting).
    watchSessionLoss(connection, channel, (cause) => {
      active.dead = true;
      // Must never clear a *newer* session installed since.
      if (session === active) session = undefined;
      markLost(asError(cause, "amqp publisher: connection lost"));
      if (closing) return;
      // Reconnect, then re-enter the drain loop: whatever was mid-flight is still at the head of
      // the outbox, and the events behind it have not been published at all.
      void connectWithBackoff().then(drain);
    });
  }

  async function connectWithBackoff(): Promise<void> {
    for (let attempt = 0; !closing; attempt += 1) {
      // Declared out here so the catch can close it: the connect may well have SUCCEEDED and a
      // later step thrown.
      let connection: ChannelModel | undefined;
      try {
        // biome-ignore lint/performance/noAwaitInLoops: a retry loop — each attempt exists only because the previous one failed, so it is sequential by definition.
        connection = await amqp.connect(url);
        // A confirm channel is the whole point: publish()'s callback fires only when the broker has
        // taken responsibility for the message. A plain channel's publish() is fire-and-forget,
        // which is indistinguishable from silent data loss.
        const channel = await connection.createConfirmChannel();
        await channel.assertExchange(EVENTS_EXCHANGE, "topic", {
          durable: true,
        });
        // The publisher asserts and binds the queue ITSELF. A topic exchange discards messages
        // matching no binding, so leaving the binding to the aggregator would make delivery depend
        // on process startup order — an adapter that started first would publish into a void,
        // silently. Both calls are idempotent, so both sides may do this -- but ONLY because this
        // assert's arguments exactly match the aggregator consumer's own assertQueue call
        // (retryTopology.ts): a mismatched deadLetterExchange would make whichever side asserts
        // SECOND on a given boot crash instead of agreeing. See RETRY_EXCHANGE's own comment in
        // amqp.ts (SPC-16).
        await channel.assertQueue(INGEST_QUEUE, {
          durable: true,
          deadLetterExchange: RETRY_EXCHANGE,
        });
        await channel.bindQueue(INGEST_QUEUE, EVENTS_EXCHANGE, BINDING_PATTERN);
        if (closing) {
          // close() landed while this attempt was in flight; don't leak the connection.
          await channel.close();
          await connection.close();
          return;
        }
        openSession(connection, channel);
        return;
      } catch (error) {
        // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a broker that is down.
        console.error("amqp publisher: connect failed, retrying", error);
        // amqp.connect() may have succeeded and createConfirmChannel/assert*/bindQueue thrown
        // (PRECONDITION_FAILED on mismatched args, ACCESS_REFUSED, a broker mid-shutdown). Without
        // this, a persistently failing assert leaks one live TCP connection per attempt, forever.
        await connection?.close().catch(() => undefined);
        // close() may have landed WHILE amqp.connect() was in flight, with the connect then going
        // on to reject. The loop's own `!closing` test already ran (it is checked at the top of
        // each iteration), and close()'s cancelSleeps() has already drained the sleepers map, so
        // without this check we arm a brand-new backoff timer that nothing is left to cancel --
        // holding Node's event loop open for up to RECONNECT_MAX_DELAY_MS past the point the
        // process asked to exit, then looping round to reconnect a publisher that is closing.
        if (closing) return;
        await sleep(nextReconnectDelayMs(attempt));
      }
    }
  }

  function publishConfirmed(
    active: Session,
    event: StandardEvent,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      active.channel.publish(
        EVENTS_EXCHANGE,
        routingKeyFor(event),
        Buffer.from(JSON.stringify(event)),
        { persistent: true },
        (error: unknown) => {
          if (error) reject(asError(error, "amqp publisher: publish failed"));
          else resolve();
        },
      );
    });
  }

  // A publish failed. Two very different failures land here, and only one of them has anyone else
  // to clean up after it. If the session died, onLost is already reconnecting and re-enters drain()
  // on the far side. If it did NOT die — a nack leaves both channel and connection wide open —
  // nobody ever will, so schedule the retry here, on the same backoff.
  function onPublishFailed(active: Session, error: unknown): void {
    // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for an unconfirmed publish.
    console.error("amqp publisher: publish unconfirmed, will retry", error);
    if (!active.dead) scheduleDrainRetry();
  }

  // A nack during close()'s bounded flush (closing=true, session still alive) gets no
  // scheduleDrainRetry() backoff -- that's deliberately suppressed while closing, so a retry timer
  // never dangles past shutdown. Retry the same head immediately instead: the outer
  // Promise.race([drain(), timeoutAfter(CLOSE_FLUSH_TIMEOUT_MS)]) race in close() is what bounds
  // total retry time here, not a backoff delay -- see SPC-31. Returns whether drainOutbox should
  // retry its current head immediately rather than give up.
  function shouldRetryAfterPublishFailure(active: Session): boolean {
    return closing && !active.dead;
  }

  // One publish-and-confirm attempt against the outbox's current head. Returns `true` once
  // drainOutbox should stop (nothing left, or a failure that isn't an immediate retry); `false` to
  // have drainOutbox loop straight back onto the (possibly still the same) head. Split out of
  // drainOutbox itself to keep that loop's own cognitive complexity under biome's limit.
  async function drainHeadOnce(
    active: Session,
    head: Outboxed,
  ): Promise<boolean> {
    try {
      await Promise.race([publishConfirmed(active, head.event), active.lost]);
    } catch (error) {
      onPublishFailed(active, error);
      return !shouldRetryAfterPublishFailure(active);
    }

    publishFailures = 0;

    // Confirmed. close() may have emptied the outbox while we awaited, so only ever remove OUR
    // head — never blind-shift, which could drop somebody else's event.
    if (outbox[0] === head) {
      outbox.shift();
      head.resolve();
    }
    return false;
  }

  // Publishes the outbox head-first, one at a time, removing an event only once the broker has
  // confirmed it. On any failure the event stays at the head and is republished on the next
  // session: at-least-once, never out of order, never dropped. That is what makes an adapter's
  // announcedChats Set sound — "in the Set" now really does mean "the aggregator will see it".
  //
  // Runs unconditionally, NOT gated on `closing`: close()'s own bounded flush (below) drives this
  // loop too, via drain(), and needs it to keep draining while closing is already true. The loop
  // still stops on its own the moment there's nothing left to do -- no head, no live session, or a
  // failed publish -- so removing the `closing` check doesn't change behavior before close() is
  // ever called, only what happens during it.
  async function drainOutbox(): Promise<void> {
    for (;;) {
      const head = outbox[0];
      if (!head) return;
      const active = session;
      // No session right now: the reconnect in flight re-enters drain() once there is one.
      if (!active) return;

      // biome-ignore lint/performance/noAwaitInLoops: THE ordering guarantee -- see drainHeadOnce.
      const stop = await drainHeadOnce(active, head);
      if (stop) return;
    }
  }

  async function drain(): Promise<void> {
    // A nacked publish is already sleeping on its backoff -- return, and let that timer be the only
    // thing that wakes the loop (SPC-54). Without this, ANY publish() arriving during the wait
    // re-enters from scratch and republishes the same still-failing head immediately, so the delay
    // scheduleDrainRetry computed applies only when the publisher happens to be idle. On a busy
    // chat that is exactly never, which turns the backoff into a hot loop against a broker that is
    // already saying no. Nothing is stranded by returning: the pending retry drains the WHOLE
    // outbox when it fires, including whatever was just pushed.
    //
    // Deliberately not while `closing`: close()'s bounded flush has to be able to retry
    // immediately (SPC-31), and a retry timer that fires after close() does nothing by design --
    // short-circuiting there would leave the flush window doing nothing at all.
    if (retryScheduled && !closing) {
      return;
    }
    if (draining) {
      // A publish, a reconnect, or close()'s own flush asked to drain while a drain was already in
      // flight. Record it — that in-flight loop must re-drain before it exits — and await THAT
      // execution's completion rather than returning immediately: a caller like close() needs to
      // genuinely wait for the work to happen, not just for its own call to resolve.
      drainRequested = true;
      await currentDrain;
      return;
    }
    draining = true;
    currentDrain = (async () => {
      try {
        do {
          drainRequested = false;
          // biome-ignore lint/performance/noAwaitInLoops: exactly one drain may run at a time; a second pass exists only to pick up work that arrived during the first.
          await drainOutbox();
        } while (drainRequested);
      } finally {
        draining = false;
      }
    })();
    await currentDrain;
  }

  await connectWithBackoff();

  return {
    publish(event) {
      if (closing) {
        return Promise.reject(
          new Error("amqp publisher: publisher is closing"),
        );
      }
      return new Promise<void>((resolve, reject) => {
        outbox.push({ event, resolve, reject });
        void drain();
      });
    },
    async close() {
      closing = true;
      // A reconnect (or a nack retry) may be mid-backoff. Its timer would otherwise hold the event
      // loop open for up to RECONNECT_MAX_DELAY_MS past the point the process wanted to exit.
      cancelSleeps();
      const active = session;
      // Give an ALREADY-live session a bounded chance to actually deliver what's queued, instead of
      // rejecting it outright — SPC-31. No live session right now means nothing to flush against:
      // settle immediately, same as before, which is what keeps a parked iMessage poll
      // (Watcher.stop()) unwinding promptly even when the broker is unreachable.
      if (active && outbox.length > 0) {
        try {
          await Promise.race([drain(), timeoutAfter(CLOSE_FLUSH_TIMEOUT_MS)]);
        } catch {
          // The flush timed out — drain() is still potentially in flight, but we proceed to reject
          // whatever's left in the outbox. The drain loop itself will stop the moment there's nothing
          // else to do (no head or no session).
        }
      }
      session = undefined;
      // Anything still unconfirmed once the flush window elapses is lost — the same class of gap as
      // the aggregator's missing dead-letter path, recorded in Known gaps rather than solved here.
      // Rejecting is at least honest: the caller learns the event did not make it, instead of
      // awaiting forever.
      for (const pending of outbox.splice(0)) {
        pending.reject(
          new Error("amqp publisher: closed with unflushed events"),
        );
      }
      if (!active) return;
      // Closing the channel fires onLost, which (with `closing` set) reconnects nothing and
      // unblocks a drain loop still waiting on a confirm.
      //
      // Both calls are guarded, and the connection close does NOT depend on the channel close
      // having succeeded (SPC-44). The flush above is an async gap in which this very session can
      // die underneath us -- a channel-level error, or the connection dropping -- which is exactly
      // what onLost exists for and what `closing` deliberately leaves un-reconnected. Once amqplib
      // has closed a channel, closing it AGAIN rejects: `toClosed()` swaps in a `sendImmediately`
      // that throws IllegalOperationError, and `Channel.close()`'s `closeBecause()` calls it as its
      // first step (verified against the installed amqplib@0.10.9). Unguarded, that rejection
      // escaped close() itself -- breaking its documented resolve-only contract, so a caller
      // orchestrating shutdown took its failure path instead of a clean one -- AND skipped
      // `connection.close()` entirely, leaking a still-open TCP connection in the case where only
      // the channel had died and the connection was still up. `.catch(() => undefined)` is how this
      // file already guards its other teardown (connectWithBackoff's catch); there is nothing
      // useful to do with a failure to close a thing that is being discarded anyway.
      await active.channel.close().catch(() => undefined);
      await active.connection.close().catch(() => undefined);
    },
  };
}
