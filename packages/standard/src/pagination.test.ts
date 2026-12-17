import { describe, expect, it } from "vitest";
import { DEFAULT_HISTORY_LIMIT, resolveLimit } from "./pagination.js";

describe("resolveLimit", () => {
  it("passes a usable page size straight through", () => {
    expect(resolveLimit(10)).toBe(10);
    expect(resolveLimit(1)).toBe(1);
  });

  // Each of these has its own failure mode if it reaches a query -- see the docblock. They are
  // listed one per case rather than as a single "invalid input" test because the reasons differ:
  // 0 breaks the limit+1 pagination probe, negative means "no limit" to SQLite, and a fraction is
  // the one that had already drifted between packages (SPC-46).
  it.each([
    ["zero", 0],
    ["negative", -5],
    ["fractional", 2.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["undefined", undefined],
  ])("falls back on %s", (_label, input) => {
    expect(resolveLimit(input)).toBe(DEFAULT_HISTORY_LIMIT);
  });

  // The fallback is a parameter because imessage-adapter's queryChanges() bounds its backfill
  // chunk at 500, not a page at 50 -- same rejection rules, different default.
  it("honours a caller-supplied fallback", () => {
    expect(resolveLimit(undefined, 500)).toBe(500);
    expect(resolveLimit(0, 500)).toBe(500);
    expect(resolveLimit(10, 500)).toBe(10);
  });

  // database.ts calls this on a limit imessageBackend.ts has already resolved, so a second pass
  // must be a no-op rather than a second chance to change the answer.
  it("is idempotent", () => {
    expect(resolveLimit(resolveLimit(2.5))).toBe(DEFAULT_HISTORY_LIMIT);
    expect(resolveLimit(resolveLimit(10))).toBe(10);
  });
});
