import { describe, expect, it } from "vitest";
import { readPort, requireEnv } from "./env.js";

describe("requireEnv", () => {
  it("returns the value when present", () => {
    expect(requireEnv({ AMQP_URL: "amqp://x" }, "AMQP_URL")).toBe("amqp://x");
  });

  it("throws when absent -- without AMQP_URL every event would be silently discarded", () => {
    expect(() => requireEnv({}, "AMQP_URL")).toThrow(/AMQP_URL/);
  });

  // An empty string is the shape a half-written .env file or a `VAR=` line in a compose file
  // actually produces. It is NOT a value, and treating it as one would boot the process pointed at
  // nothing -- for STATE_DIR that means silently re-seeding the cursors from chat.db's tip on every
  // restart, which is precisely SPC-28 with no error to tell you.
  it("throws on an empty string, not just on undefined", () => {
    expect(() => requireEnv({ STATE_DIR: "" }, "STATE_DIR")).toThrow(
      /STATE_DIR/,
    );
  });
});

describe("readPort", () => {
  it("returns the fallback when PORT is absent", () => {
    expect(readPort({}, 3000)).toBe(3000);
  });

  it("parses a valid port", () => {
    expect(readPort({ PORT: "9999" }, 3000)).toBe(9999);
  });

  // THE reason this function exists. `Number(env.PORT ?? 3000)` -- the obvious one-liner, and what
  // all three servers did before -- is wrong here in a way that is invisible: `??` does not catch the
  // empty string, `Number("")` is 0, and `listen(0)` binds a RANDOM EPHEMERAL PORT. So a bare `PORT=`
  // line in a compose file brings the adapter up on a port nobody knows, the aggregator's
  // ADAPTER_IMESSAGE_URL cannot reach it, and send() fails with a connection-refused that points
  // nowhere near the cause. Silently, and only in production. It is the same shape as SPC-28, in the
  // function whose whole job is to stop that.
  it.each(["", "  "])("treats %j as absent, not as port 0", (value) => {
    expect(readPort({ PORT: value }, 3000)).toBe(3000);
  });

  // A typo would otherwise reach listen() as NaN and throw ERR_SOCKET_BAD_PORT from deep inside
  // serve(), rather than as an env error at the boundary where the mistake actually is.
  it.each(["abc", "0", "-1", "65536", "3000.5"])("rejects %j", (value) => {
    expect(() => readPort({ PORT: value }, 3000)).toThrow(/PORT/);
  });
});
