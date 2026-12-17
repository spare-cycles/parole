import { ConnectionError } from "@parole/standard";

/**
 * An admission gate for `POST /messages`, measured in BYTES rather than requests (SPC-58).
 *
 * The aggregator's send proxy holds roughly **two** copies of every attachment: one from
 * `c.req.formData()` + `parseSendMessageFormData`'s per-file `Buffer`, and a second from
 * `buildSendMessageFormData`'s re-serialisation for the forward to the owning adapter. That is
 * inherent to the multipart re-forward design SPC-41 chose (true streaming was explicitly out of
 * scope), and on its own it is fine -- what was missing is any ceiling on how many of those can be
 * in flight at once. With a 100 MB per-request `bodyLimit` and no concurrency cap, a handful of
 * simultaneous large sends is enough to OOM the process, taking the durable `/events` stream and
 * every other in-flight request down with it.
 *
 * Bytes, not a request count, because the two are not interchangeable here: a text-only send costs
 * essentially nothing, and a count-based limiter low enough to bound 100 MB uploads would throttle
 * ordinary chat traffic for no reason. Under this gate small sends stream through untouched and
 * only genuinely large ones ever queue behind each other.
 *
 * **What this does not do:** the cost comes from `Content-Length`, which a hostile client can
 * understate. `bodyLimit` still aborts a body that exceeds the real cap, but the accounting here
 * would have under-counted it. This is a capacity guard against honest concurrent load, not a
 * defence against a hostile one -- and the aggregator has no authentication to defeat in the first
 * place, so it is not the place to start.
 */
export interface SendBudget {
  run<T>(costBytes: number, task: () => Promise<T>): Promise<T>;
}

interface Waiter {
  costBytes: number;
  admit: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface SendBudgetOptions {
  maxBytes: number;
  /**
   * How long a request may wait for room before it is refused with a 503.
   *
   * Bounded deliberately, and kept short: `shutdown.ts`'s forced-exit budget is allocated against
   * `MAX_INFLIGHT_REQUEST_MS`, so a request that can sit in a queue for tens of seconds would blow
   * the drain it never accounted for. Fast backpressure is also the more honest answer -- a client
   * learns to retry rather than holding a socket open against a server that is already full.
   */
  acquireTimeoutMs: number;
}

export function createSendBudget(options: SendBudgetOptions): SendBudget {
  const { maxBytes, acquireTimeoutMs } = options;
  const waiters: Waiter[] = [];
  let inFlight = 0;

  // Clamped so a single request larger than the whole budget still runs (alone) instead of waiting
  // for room that can never exist -- otherwise raising bodyLimit above maxBytes would deadlock
  // every large send rather than merely slowing it.
  const costOf = (costBytes: number): number =>
    Math.min(Math.max(costBytes, 0), maxBytes);

  function pump(): void {
    // Strictly FIFO, and it stops at the first waiter that does not fit rather than scanning past
    // it: letting small requests overtake a large one starves the large one indefinitely under
    // steady load.
    while (waiters.length > 0) {
      const next = waiters[0];
      if (!next || inFlight + next.costBytes > maxBytes) {
        return;
      }
      waiters.shift();
      clearTimeout(next.timer);
      inFlight += next.costBytes;
      next.admit();
    }
  }

  function acquire(costBytes: number): Promise<void> {
    const cost = costOf(costBytes);
    if (inFlight + cost <= maxBytes) {
      inFlight += cost;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) {
          waiters.splice(index, 1);
        }
        reject(
          new ConnectionError(
            "aggregate",
            "Too many attachment bytes already in flight; retry shortly",
          ),
        );
      }, acquireTimeoutMs);
      // Never let a queued send be the reason the process cannot exit: the drain will fail this
      // request anyway once the server stops accepting.
      timer.unref();
      waiters.push({ costBytes: cost, admit: resolve, reject, timer });
    });
  }

  return {
    async run(costBytes, task) {
      const cost = costOf(costBytes);
      await acquire(cost);
      try {
        return await task();
      } finally {
        // In a `finally`, so a rejected send releases its room too -- a proxy failure is exactly
        // when the next request should be admitted, not when the budget should leak.
        inFlight -= cost;
        pump();
      }
    },
  };
}
