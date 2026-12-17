import { describe, expect, it } from "vitest";
import { readMattermostConfig } from "./config.js";

const servers = JSON.stringify([
  { key: "acme", url: "https://mm.acme.com/", tokenRef: "MM_ACME_TOKEN" },
]);

describe("readMattermostConfig", () => {
  it("resolves each token from the variable tokenRef names and trims the url", () => {
    const config = readMattermostConfig({
      MATTERMOST_SERVERS: servers,
      MM_ACME_TOKEN: "secret",
    });
    expect(config).toEqual({
      servers: [{ key: "acme", url: "https://mm.acme.com", token: "secret" }],
      backfillDays: 90,
    });
  });

  it("names the unset variable but never prints a token", () => {
    expect(() => readMattermostConfig({ MATTERMOST_SERVERS: servers })).toThrow(
      /names MM_ACME_TOKEN, which is not set/,
    );
  });

  it.each([
    [
      "a key that is not a slug",
      [{ key: "Acme!", url: "https://x.io", tokenRef: "T" }],
    ],
    [
      "a literal token instead of a variable name",
      [{ key: "a", url: "https://x.io", tokenRef: "abc-def" }],
    ],
    [
      "a duplicate key",
      [
        { key: "a", url: "https://x.io", tokenRef: "T" },
        { key: "a", url: "https://y.io", tokenRef: "T" },
      ],
    ],
    ["no servers", []],
  ])("rejects %s", (_name, entries) => {
    expect(() =>
      readMattermostConfig({
        MATTERMOST_SERVERS: JSON.stringify(entries),
        T: "x",
      }),
    ).toThrow();
  });

  it("requires MATTERMOST_SERVERS", () => {
    expect(() => readMattermostConfig({})).toThrow(
      "MATTERMOST_SERVERS environment variable is required",
    );
  });

  it.each([
    ["0", 0],
    ["30", 30],
  ])("reads MATTERMOST_BACKFILL_DAYS=%s", (raw, days) => {
    const config = readMattermostConfig({
      MATTERMOST_SERVERS: servers,
      MM_ACME_TOKEN: "t",
      MATTERMOST_BACKFILL_DAYS: raw,
    });
    expect(config.backfillDays).toBe(days);
  });

  it("rejects a negative or fractional MATTERMOST_BACKFILL_DAYS", () => {
    for (const raw of ["-1", "2.5", "abc"]) {
      expect(() =>
        readMattermostConfig({
          MATTERMOST_SERVERS: servers,
          MM_ACME_TOKEN: "t",
          MATTERMOST_BACKFILL_DAYS: raw,
        }),
      ).toThrow(/MATTERMOST_BACKFILL_DAYS/);
    }
  });
});
