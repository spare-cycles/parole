/**
 * One token bucket per Mattermost server (spec §8).
 *
 * Self-hosted servers ship with rate limiting off, so until a response advertises a limit the bucket
 * runs at `DEFAULT_RATE_PER_SEC`, a pace that is polite to an unlimited server and still under the
 * stock limit (10/s) when it is on. Once `X-Ratelimit-Limit` is seen the bucket adopts it.
 *
 * Priorities: a `background` request (backfill, catch-up) costs two tokens, so background work runs
 * at half the advertised rate and a `live` request (a read the aggregator proxied, a lookup on the
 * live event path) always finds room.
 */
export type RequestPriority = "live" | "background";

export const DEFAULT_RATE_PER_SEC = 10;
const BACKGROUND_COST = 2;
const LIVE_COST = 1;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref();
    }),
};

export class RateLimiter {
  private ratePerSec = DEFAULT_RATE_PER_SEC;
  private tokens = DEFAULT_RATE_PER_SEC;
  private updatedAt: number;
  private blockedUntil = 0;
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
    this.updatedAt = clock.now();
  }

  async acquire(priority: RequestPriority): Promise<void> {
    const cost = priority === "background" ? BACKGROUND_COST : LIVE_COST;
    for (;;) {
      const now = this.clock.now();
      if (now < this.blockedUntil) {
        await this.clock.sleep(this.blockedUntil - now);
        continue;
      }
      this.refill(now);
      if (this.tokens >= cost) {
        this.tokens -= cost;
        return;
      }
      await this.clock.sleep(((cost - this.tokens) / this.ratePerSec) * 1000);
    }
  }

  /** Reads `X-Ratelimit-*` off any response, and honours `Reset` (seconds) on a 429. */
  observe(status: number, headers: Headers): void {
    const limit = Number(headers.get("x-ratelimit-limit"));
    if (Number.isFinite(limit) && limit > 0 && limit !== this.ratePerSec) {
      this.ratePerSec = limit;
      this.tokens = Math.min(this.tokens, limit);
    }
    if (status === 429) {
      const resetSec = Number(headers.get("x-ratelimit-reset"));
      const waitMs =
        Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : 1000;
      this.blockedUntil = Math.max(
        this.blockedUntil,
        this.clock.now() + waitMs,
      );
      this.tokens = 0;
    }
  }

  private refill(now: number): void {
    const elapsedSec = (now - this.updatedAt) / 1000;
    this.updatedAt = now;
    this.tokens = Math.min(
      this.ratePerSec,
      this.tokens + elapsedSec * this.ratePerSec,
    );
  }
}
