import { describe, expect, it } from "vitest";
import { readEnvConfig } from "./server.js";

function fullEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    WHATSAPP_AUTH_DIR: "/tmp/wa-auth",
    WHATSAPP_MEDIA_DIR: "/tmp/wa-media",
    AMQP_URL: "amqp://localhost",
    ...overrides,
  };
}

describe("readEnvConfig", () => {
  it("reads every required variable", () => {
    expect(readEnvConfig(fullEnv())).toEqual({
      authDir: "/tmp/wa-auth",
      mediaDir: "/tmp/wa-media",
      amqpUrl: "amqp://localhost",
      port: 3001,
    });
  });

  it("honours PORT when set, and defaults to 3001 when not", () => {
    expect(readEnvConfig(fullEnv({ PORT: "9998" })).port).toBe(9998);
    expect(readEnvConfig(fullEnv()).port).toBe(3001);
  });

  // AMQP_URL especially: with the WS /events stream gone, AMQP is the only way events leave this
  // adapter, so booting without it would silently discard every message forever.
  it.each([
    "WHATSAPP_AUTH_DIR",
    "WHATSAPP_MEDIA_DIR",
    "AMQP_URL",
  ])("refuses to boot without %s", (name) => {
    expect(() => readEnvConfig(fullEnv({ [name]: undefined }))).toThrow(
      new RegExp(name),
    );
  });
});
