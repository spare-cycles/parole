import { describe, expect, it } from "vitest";
import { readEnvConfig } from "./server.js";

const required = {
  DISCORD_BOT_TOKEN: "t",
  AMQP_URL: "amqp://x",
  STATE_DIR: "/tmp/s",
};

describe("readEnvConfig", () => {
  it("applies the documented defaults", () => {
    expect(readEnvConfig(required)).toMatchObject({
      port: 3004,
      backfillDays: 90,
      guildMembersIntent: false,
    });
  });

  it("requires the token, the broker and a state directory", () => {
    for (const name of ["DISCORD_BOT_TOKEN", "AMQP_URL", "STATE_DIR"]) {
      const withoutOne: Record<string, string | undefined> = {
        ...required,
        [name]: undefined,
      };
      expect(() => readEnvConfig(withoutOne)).toThrow(name);
    }
  });

  it("rejects a backfill depth that is not a whole number of days", () => {
    expect(() =>
      readEnvConfig({ ...required, DISCORD_BACKFILL_DAYS: "2.5" }),
    ).toThrow("DISCORD_BACKFILL_DAYS");
    expect(
      readEnvConfig({ ...required, DISCORD_BACKFILL_DAYS: "0" }).backfillDays,
    ).toBe(0);
  });
});
