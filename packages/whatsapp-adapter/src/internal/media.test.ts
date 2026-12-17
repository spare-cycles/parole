import { describe, expect, it } from "vitest";
import { isExpiredMediaError } from "./media.js";

function boomError(statusCode: number): unknown {
  return Object.assign(
    new Error("Failed to fetch stream from https://example.invalid"),
    {
      isBoom: true,
      output: { statusCode },
    },
  );
}

describe("isExpiredMediaError", () => {
  it("returns true for a Boom error whose output.statusCode is 404", () => {
    expect(isExpiredMediaError(boomError(404))).toBe(true);
  });

  it("returns true for a Boom error whose output.statusCode is 410", () => {
    expect(isExpiredMediaError(boomError(410))).toBe(true);
  });

  it("returns false for a Boom error with an unrelated status code", () => {
    expect(isExpiredMediaError(boomError(400))).toBe(false);
  });

  it("returns false for a plain Error with no isBoom flag", () => {
    expect(isExpiredMediaError(new Error("ECONNRESET"))).toBe(false);
  });

  it("returns false for a non-object or missing thrown value", () => {
    expect(isExpiredMediaError("not an error")).toBe(false);
    expect(isExpiredMediaError(undefined)).toBe(false);
    expect(isExpiredMediaError(null)).toBe(false);
  });
});
