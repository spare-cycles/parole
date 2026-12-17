import { describe, expect, it } from "vitest";
import { readAllowedOrigins } from "./cors.js";

describe("readAllowedOrigins", () => {
  it("is empty when unset or blank, so cross-origin access is off by default", () => {
    expect(readAllowedOrigins({})).toEqual([]);
    expect(readAllowedOrigins({ CORS_ALLOWED_ORIGINS: "  " })).toEqual([]);
  });

  it("splits a comma-separated list and trims each origin", () => {
    expect(
      readAllowedOrigins({
        CORS_ALLOWED_ORIGINS: "http://localhost:5173 , https://parole.example,",
      }),
    ).toEqual(["http://localhost:5173", "https://parole.example"]);
  });

  it.each([
    "*",
    "https://parole.example/",
    "https://parole.example/app",
    "parole.example",
  ])("refuses %s, which is not a bare origin and would never match", (entry) => {
    expect(() => readAllowedOrigins({ CORS_ALLOWED_ORIGINS: entry })).toThrow(
      /CORS_ALLOWED_ORIGINS entries must be bare origins/,
    );
  });
});
