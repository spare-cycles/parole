import { ConnectionError } from "@parole/standard";
import { describe, expect, it, vi } from "vitest";
import { createSendBudget } from "./sendBudget.js";

// A task that stays pending until the test releases it, so admission order is observable rather
// than a race against real timing.
function gated(): { task: () => Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { task: () => done, release };
}

const budget = (maxBytes: number, acquireTimeoutMs = 50) =>
  createSendBudget({ maxBytes, acquireTimeoutMs });

describe("createSendBudget", () => {
  it("runs a task that fits and returns its value", async () => {
    await expect(budget(100).run(10, async () => "ok")).resolves.toBe("ok");
  });

  it("admits concurrent tasks while they fit", async () => {
    const b = budget(100);
    const first = gated();
    const second = gated();
    const started: string[] = [];

    void b.run(40, async () => {
      started.push("first");
      await first.task();
    });
    void b.run(40, async () => {
      started.push("second");
      await second.task();
    });
    await Promise.resolve();

    expect(started).toEqual(["first", "second"]);
    first.release();
    second.release();
  });

  // The whole point: a text-only send costs ~nothing and must never queue behind a 100 MB upload.
  // A count-based limiter low enough to bound large sends would throttle ordinary chat traffic.
  it("lets a zero-cost task through while the budget is fully occupied", async () => {
    const b = budget(100);
    const big = gated();
    void b.run(100, big.task);
    await Promise.resolve();

    await expect(b.run(0, async () => "text-only")).resolves.toBe("text-only");
    big.release();
  });

  it("makes an over-budget task wait, then admits it once room frees", async () => {
    const b = budget(100, 5000);
    const first = gated();
    let secondStarted = false;

    const firstRun = b.run(80, first.task);
    await Promise.resolve();
    const secondRun = b.run(80, async () => {
      secondStarted = true;
    });
    await Promise.resolve();
    expect(secondStarted).toBe(false);

    first.release();
    await firstRun;
    await secondRun;
    expect(secondStarted).toBe(true);
  });

  it("refuses with a 503-mapped ConnectionError when room never frees in time", async () => {
    const b = budget(100, 10);
    const big = gated();
    void b.run(100, big.task);
    await Promise.resolve();

    await expect(b.run(50, async () => "never")).rejects.toBeInstanceOf(
      ConnectionError,
    );
    big.release();
  });

  // A failing proxy send is exactly when the next request should be admitted. Leaking the
  // reservation on the error path would shrink the budget on every failure until nothing runs.
  it("releases its reservation when the task rejects", async () => {
    const b = budget(100, 5000);
    await expect(
      b.run(100, async () => {
        throw new Error("adapter unreachable");
      }),
    ).rejects.toThrow("adapter unreachable");

    await expect(b.run(100, async () => "room again")).resolves.toBe(
      "room again",
    );
  });

  // Otherwise raising bodyLimit above maxBytes would deadlock every large send -- waiting forever
  // for room that cannot exist -- rather than merely serialising them.
  it("still runs a single task larger than the entire budget", async () => {
    await expect(budget(100).run(1_000, async () => "alone")).resolves.toBe(
      "alone",
    );
  });

  // FIFO, and it must not scan past a waiter that does not fit: letting small requests overtake a
  // large one starves the large one indefinitely under steady load.
  it("does not let a later small task overtake a waiting large one", async () => {
    const b = budget(100, 5000);
    const blocker = gated();
    const order: string[] = [];

    const blockerRun = b.run(100, blocker.task);
    await Promise.resolve();
    const largeRun = b.run(100, async () => {
      order.push("large");
    });
    const smallRun = b.run(1, async () => {
      order.push("small");
    });
    await Promise.resolve();
    expect(order).toEqual([]);

    blocker.release();
    await Promise.all([blockerRun, largeRun, smallRun]);
    expect(order).toEqual(["large", "small"]);
  });

  // A queued send must never be why the process cannot exit. Asserted through the timer handle
  // rather than vi.getTimerCount(), which counts unref'd fake timers the same as any other and so
  // cannot see the difference this is about.
  it("unrefs the admission timer, so a waiting request cannot hold the event loop open", async () => {
    const b = budget(100, 5_000);
    const big = gated();
    void b.run(100, big.task);
    await Promise.resolve();

    const unref = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((handler: () => void, ms?: number) => {
        const handle = realSetTimeout(handler, ms);
        handle.unref = unref;
        return handle;
      });

    const waiting = b.run(100, async () => "queued");
    expect(unref).toHaveBeenCalledOnce();

    spy.mockRestore();
    big.release();
    await expect(waiting).resolves.toBe("queued");
  });
});
