import type { Channel, ChannelModel } from "amqplib";

/**
 * The reconnect/session-lifecycle pieces every long-lived connection in this repo needs, owned once
 * (SPC-48). All three of them were written out three times — `nextReconnectDelayMs` byte-for-byte in
 * `amqpPublisher.ts`, the aggregator's `queueConsumer.ts` and the WhatsApp adapter's `socket.ts`;
 * the sleepers trio and the four-listener loss watch twice — with each copy's own comment
 * acknowledging the others ("one reconnect strategy in this repo, not three") and nothing making
 * them agree.
 *
 * This lives in `@parole/standard` for the same reason `shutdown.ts` does: it is cross-service
 * process lifecycle, not anything to do with the wire contract.
 */

// Shared by every reconnect loop in the repo. Exported so a call site can name the ceiling in a
// comment or a test without re-declaring the number.
export const RECONNECT_BASE_DELAY_MS = 1000;
export const RECONNECT_MAX_DELAY_MS = 30_000;
const RECONNECT_BACKOFF_FACTOR = 2;

/**
 * Exponential backoff, capped. `attempt` is 0-based: the first retry waits
 * RECONNECT_BASE_DELAY_MS, and the delay doubles until it reaches RECONNECT_MAX_DELAY_MS.
 */
export function nextReconnectDelayMs(attempt: number): number {
  return Math.min(
    RECONNECT_BASE_DELAY_MS * RECONNECT_BACKOFF_FACTOR ** attempt,
    RECONNECT_MAX_DELAY_MS,
  );
}

export interface Sleepers {
  /** Resolves after `ms`, or immediately when `cancelAll()` lands first. */
  sleep(ms: number): Promise<void>;
  cancelAll(): void;
}

/**
 * Cancellable backoff timers. Every pending one is tracked so a shutdown can cancel it: left alone,
 * a reconnect sleeping on the 30s ceiling keeps Node's event loop alive for 30s after the process
 * asked to exit.
 *
 * `cancelAll()` WAKES every sleeper rather than abandoning it, and that is the load-bearing half —
 * clearing the timer alone would leave the awaiting retry loop holding a promise that can never
 * settle, so the shutdown it was supposed to unblock would hang instead. Every caller re-checks its
 * own `closing` flag the moment it resumes and unwinds.
 */
export function createSleepers(): Sleepers {
  const sleepers = new Map<ReturnType<typeof setTimeout>, () => void>();
  return {
    sleep(ms: number): Promise<void> {
      return new Promise<void>((resolve) => {
        const handle = setTimeout(() => {
          sleepers.delete(handle);
          resolve();
        }, ms);
        sleepers.set(handle, resolve);
      });
    },
    cancelAll(): void {
      for (const [handle, wake] of sleepers) {
        clearTimeout(handle);
        wake();
      }
      sleepers.clear();
    },
  };
}

/**
 * Watches one AMQP session for loss and calls `onLost` exactly once.
 *
 * Both the channel AND the connection are watched, which is the point: a channel-level error (a
 * failed assert, a PRECONDITION_FAILED) closes the channel while leaving the connection up, after
 * which the session is silently useless — no delivery ever arrives again on a consumer, every
 * publish throws on a publisher. Watching only the connection misses exactly that case, and
 * watching neither (which both sides originally did) meant a single `docker compose restart
 * rabbitmq` stopped the pipeline permanently while the process stayed alive and looked healthy.
 *
 * The once-guard is not decoration: a dying connection closes its channel too, so up to all four of
 * these fire for one failure. The guard is per call, so a replacement session installed afterwards
 * gets its own — a stale watch can therefore never fire against a newer session.
 *
 * What is deliberately NOT in the watched list: a nacked publish. amqplib does not close the channel
 * on a basic.nack, it only rejects that publish's confirm callback, so a nack never reaches here.
 */
export function watchSessionLoss(
  connection: ChannelModel,
  channel: Channel,
  onLost: (cause?: unknown) => void,
): void {
  let lost = false;
  const handle = (cause?: unknown) => {
    if (lost) {
      return;
    }
    lost = true;
    onLost(cause);
  };
  connection.on("error", handle);
  connection.on("close", handle);
  channel.on("error", handle);
  channel.on("close", handle);
}
