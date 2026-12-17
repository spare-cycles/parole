import { describe, expect, it } from "vitest";
import { RateLimiter } from "./rateLimiter.js";

function clock() {
  const state = { t: 0, slept: [] as number[] };
  return {
    state,
    clock: {
      now: () => state.t,
      sleep: async (ms: number) => {
        state.slept.push(ms);
        state.t += ms;
      },
    },
  };
}

describe("RateLimiter", () => {
  it("lets a burst through then paces at the default rate", async () => {
    const { state, clock: c } = clock();
    const limiter = new RateLimiter(c);
    for (let i = 0; i < 10; i++) await limiter.acquire("live");
    expect(state.slept).toEqual([]);
    await limiter.acquire("live");
    expect(state.t).toBeCloseTo(100, 0);
  });

  it("charges background work double, so it runs at half the rate", async () => {
    const { state, clock: c } = clock();
    const limiter = new RateLimiter(c);
    for (let i = 0; i < 5; i++) await limiter.acquire("background");
    expect(state.slept).toEqual([]);
    await limiter.acquire("background");
    expect(state.t).toBeCloseTo(200, 0);
  });

  it("adopts the advertised limit and waits out X-Ratelimit-Reset on a 429", async () => {
    const { state, clock: c } = clock();
    const limiter = new RateLimiter(c);
    limiter.observe(
      429,
      new Headers({ "x-ratelimit-limit": "2", "x-ratelimit-reset": "3" }),
    );
    await limiter.acquire("live");
    expect(state.t).toBeGreaterThanOrEqual(3000);
  });
});
