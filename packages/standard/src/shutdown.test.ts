import { describe, expect, it, vi } from "vitest";
import {
  applyKeepAliveTimeout,
  type ClosableServer,
  createShutdownHandler,
  FORCED_EXIT_MS,
  KEEP_ALIVE_TIMEOUT_MS,
  MAX_INFLIGHT_REQUEST_MS,
  MIN_TEARDOWN_HEADROOM_MS,
  type ShutdownConfig,
} from "./shutdown.js";

// A server whose close() callback fires only when the test says so. This is the whole apparatus:
// a fake that confirmed synchronously would make the ordering test below pass even against a
// Promise.all -- which is exactly the bug that shipped.
function deferredServer(): {
  server: ClosableServer;
  closeCalled: () => boolean;
  finishClose: () => void;
} {
  let callback: ((error?: Error) => void) | null = null;
  return {
    server: {
      close(cb) {
        callback = cb;
      },
    },
    closeCalled: () => callback !== null,
    finishClose: () => {
      if (callback === null) {
        throw new Error("finishClose() called before server.close()");
      }
      callback();
    },
  };
}

function makeConfig(overrides: Partial<ShutdownConfig> = {}): {
  config: ShutdownConfig;
  exit: ReturnType<typeof vi.fn>;
  setExitCode: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  scheduled: { fn: () => void; ms: number }[];
} {
  const exit = vi.fn();
  const setExitCode = vi.fn();
  const log = vi.fn();
  const error = vi.fn();
  const scheduled: { fn: () => void; ms: number }[] = [];
  const config: ShutdownConfig = {
    name: "test-service",
    server: { close: (cb) => cb() },
    stop: vi.fn(async () => {}),
    exit,
    setExitCode,
    log,
    error,
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms });
    },
    ...overrides,
  };
  return { config, exit, setExitCode, log, error, scheduled };
}

describe("createShutdownHandler", () => {
  // MUTATION (a). THE regression test for the bug that shipped in PR #4 and was caught only by a
  // hand-written throwaway harness. `void Promise.all([closed, stop()])` calls stop() immediately,
  // destroying chat.db / the Baileys socket / the pg pool out from under requests that are still
  // being served -- turning a severed connection into an HTTP 500. If this test ever passes with a
  // Promise.all in place, it has stopped testing anything.
  it("drains the server BEFORE tearing the backend down", async () => {
    const { server, closeCalled, finishClose } = deferredServer();
    const order: string[] = [];
    const stop = vi.fn(async () => {
      order.push("stop");
    });
    const { config, exit } = makeConfig({ server, stop });

    const done = createShutdownHandler(config)("SIGTERM");

    // Let every already-resolved microtask run. A Promise.all would have called stop() by now.
    await Promise.resolve();
    await Promise.resolve();
    expect(closeCalled()).toBe(true);
    expect(stop).not.toHaveBeenCalled();

    order.push("drained");
    finishClose();
    await done;

    expect(order).toEqual(["drained", "stop"]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  // MUTATION (b). SIGINT-then-SIGTERM is a supervisor's standard escalation and a double Ctrl-C is
  // a human's. Running the teardown twice calls DatabaseSync.close() on an already-closed handle,
  // which THROWS -- so the second run reports "shutdown failed" and races an exit(1) against the
  // first run's exit(0).
  it("a second signal is a no-op -- the teardown runs exactly once", async () => {
    const { config, exit, log } = makeConfig();
    const handler = createShutdownHandler(config);

    const first = handler("SIGINT");
    const second = handler("SIGTERM");
    await Promise.all([first, second]);

    expect(config.stop).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("the second signal's promise settles too -- it does not hang the caller", async () => {
    const { server, finishClose } = deferredServer();
    const { config } = makeConfig({ server });
    const handler = createShutdownHandler(config);

    const first = handler("SIGINT");
    const second = handler("SIGTERM");
    finishClose();

    await expect(Promise.all([first, second])).resolves.toBeDefined();
  });

  // MUTATION (c). exitCode, NOT exit(1). When stderr is a pipe (a supervisor, Docker's log driver)
  // Node's writes are async and process.exit() does not flush them -- so an exit(1) here truncates
  // the single diagnostic on the failure path, exactly when it matters most.
  it("a failed teardown sets exitCode, it does NOT call exit", async () => {
    const boom = new Error("publisher close hung");
    const { config, exit, setExitCode, error } = makeConfig({
      stop: vi.fn(async () => {
        throw boom;
      }),
    });

    await createShutdownHandler(config)("SIGTERM");

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(exit).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("test-service: shutdown failed", boom);
  });

  it("a server.close() that throws synchronously is caught, not left unhandled", async () => {
    const boom = new Error("already closed");
    const { config, exit, setExitCode } = makeConfig({
      server: {
        close() {
          throw boom;
        },
      },
    });

    await createShutdownHandler(config)("SIGTERM");

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it("schedules the forced exit at forcedExitMs and fires exit(1) when it lands", async () => {
    const { server } = deferredServer(); // never finishes -- a hung drain
    const { config, exit, error, scheduled } = makeConfig({ server });

    void createShutdownHandler(config)("SIGTERM");
    await Promise.resolve();

    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.ms).toBe(FORCED_EXIT_MS);

    scheduled[0]?.fn();

    expect(exit).toHaveBeenCalledWith(1);
    // Called with ONE argument. `error(msg, undefined)` would print a literal "undefined" onto the
    // single most important diagnostic line the process ever emits.
    expect(error).toHaveBeenCalledWith(
      "test-service: shutdown timed out, forcing exit",
    );
  });

  // MUTATION (g). THE regression test for a hang that an earlier draft of this module would have
  // shipped -- and it would have been a regression against the code it replaced, whose timer was
  // unguarded and therefore rescued this case.
  //
  // If the catch marks the shutdown settled, it disarms the forced-exit timer. But a stop() that
  // REJECTED is exactly the case where a resource was NOT closed and its handle is still holding the
  // event loop open: queueConsumer.stop() does `await channel.close(); await connection.close();`, so
  // a throwing channel.close() leaves the AMQP TCP connection open forever. "Let the loop drain
  // naturally" is least likely to be true precisely when we are relying on it. Verified against a
  // faithful transcription: the process hung and had to be SIGKILLed (exit 124).
  it("a failed teardown does NOT disarm the forced exit", async () => {
    const { config, exit, setExitCode, scheduled } = makeConfig({
      stop: vi.fn(async () => {
        throw new Error("channel already closed");
      }),
    });

    await createShutdownHandler(config)("SIGTERM");

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(exit).not.toHaveBeenCalled();

    // The loop did not drain -- the failed teardown left a handle open. The timer is the only
    // backstop, and it must still be live.
    scheduled[0]?.fn();
    expect(exit).toHaveBeenCalledWith(1);
  });

  // MUTATION (h). runShutdown() must NEVER reject. Every call site is `void shutdown("SIGTERM")`, and
  // `void` silences the linter, not the runtime: a rejection here is an unhandled rejection, which on
  // Node's defaults kills the process before the drain has even started -- server still listening,
  // stop() never run. That is the precise hard kill this module exists to prevent, delivered by the
  // module itself. Verified: with beforeDrain outside the try, the process died with
  // "Error: terminate() blew up" and `server still listening? true`.
  it("a beforeDrain that throws is caught -- the returned promise never rejects", async () => {
    const boom = new Error("terminate() blew up on client #1");
    const { config, exit, setExitCode, error } = makeConfig({
      beforeDrain: () => {
        throw boom;
      },
    });

    await expect(
      createShutdownHandler(config)("SIGTERM"),
    ).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith("test-service: shutdown failed", boom);
    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(exit).not.toHaveBeenCalled();
  });

  // Node calls back with ERR_SERVER_NOT_RUNNING when the server was never listening. Swallowing that
  // would resolve the drain as a success and exit(0) on a server that never opened -- turning a boot
  // failure into a clean-looking shutdown.
  it("a server.close() that calls back with an error fails the shutdown", async () => {
    const boom = new Error("Server is not running.");
    const { config, exit, setExitCode } = makeConfig({
      server: {
        close: (cb) => {
          cb(boom);
        },
      },
    });

    await createShutdownHandler(config)("SIGTERM");

    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(exit).not.toHaveBeenCalled();
  });

  // Once the forced exit has fired, a teardown that finally limps home must NOT also exit(0). In
  // production process.exit() makes this moot; here it pins the state machine so a refactor cannot
  // introduce a double-exit.
  it("a teardown that completes after the forced exit does not exit again", async () => {
    const { server, finishClose } = deferredServer();
    const { config, exit, scheduled } = makeConfig({ server });

    const done = createShutdownHandler(config)("SIGTERM");
    await Promise.resolve();
    scheduled[0]?.fn();
    expect(exit).toHaveBeenCalledWith(1);

    finishClose();
    await done;

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalledWith(0);
  });

  // The aggregator needs this and the adapters do not: an upgraded WebSocket connection is never
  // "in flight", so http.Server.close() will not resolve while one is open -- the drain would hang
  // until the forced exit, on EVERY shutdown. beforeDrain is where the aggregator terminates its WS
  // clients so that its drain can actually finish.
  it("runs beforeDrain before it calls server.close()", async () => {
    const order: string[] = [];
    const { config } = makeConfig({
      server: {
        close: (cb) => {
          order.push("close");
          cb();
        },
      },
      beforeDrain: () => {
        order.push("beforeDrain");
      },
    });

    await createShutdownHandler(config)("SIGTERM");

    expect(order).toEqual(["beforeDrain", "close"]);
  });

  it("logs the signal it received", async () => {
    const { config, log } = makeConfig();
    await createShutdownHandler(config)("SIGINT");
    expect(log).toHaveBeenCalledWith(
      "test-service: SIGINT received, shutting down",
    );
  });
});

// MUTATION (e). The forced-exit timer is a SHARED budget, and the drain's cost is MEASURED, not
// guessed:  drain ≈ (longest in-flight request) + KEEP_ALIVE_TIMEOUT_MS + ~1s.
//
// An earlier version of this test omitted the request term entirely and asserted only
// FORCED_EXIT_MS - KEEP_ALIVE_TIMEOUT_MS >= MIN_TEARDOWN_HEADROOM_MS. It passed at 8000/5000/3000 --
// while a mere 500ms in-flight request already left the teardown 1593ms of the 3000ms it claimed to
// guarantee, and a 2.1s request blew the budget entirely, forcing exit(1) with stop() never having
// run. It was a test that went red on a mutation which could never hurt production, and stayed green
// on the condition that actually does. See the plan's own rule: a test that passes both with and
// without the thing it claims to cover manufactures confidence.
describe("the forced-exit budget", () => {
  it("leaves the teardown real headroom after the worst-case drain", () => {
    const worstCaseDrainMs = MAX_INFLIGHT_REQUEST_MS + KEEP_ALIVE_TIMEOUT_MS;
    expect(FORCED_EXIT_MS - worstCaseDrainMs).toBeGreaterThanOrEqual(
      MIN_TEARDOWN_HEADROOM_MS,
    );
  });
});

describe("applyKeepAliveTimeout", () => {
  // serve() returns Server | Http2Server | Http2SecureServer. Only the first has keepAliveTimeout;
  // http2's servers do not. An `as`-cast to reach it is banned in production code, so this is a
  // type guard -- and it must report honestly when the property is not there rather than pretending
  // it set something.
  it("sets the timeout on an http.Server-shaped object and reports success", () => {
    const server = { keepAliveTimeout: 5_000 };
    expect(applyKeepAliveTimeout(server, 5_000)).toBe(true);
    expect(server.keepAliveTimeout).toBe(5_000);
  });

  it("overwrites whatever value was there", () => {
    const server = { keepAliveTimeout: 72_000 };
    applyKeepAliveTimeout(server, KEEP_ALIVE_TIMEOUT_MS);
    expect(server.keepAliveTimeout).toBe(KEEP_ALIVE_TIMEOUT_MS);
  });

  it("reports false on an http2-shaped server that has no keepAliveTimeout", () => {
    expect(applyKeepAliveTimeout({}, 5_000)).toBe(false);
  });
});
