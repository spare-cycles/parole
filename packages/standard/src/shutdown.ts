// The process-lifecycle logic for every @parole service. Before this module it lived, verbatim and
// untested, inside each adapter's `if (isMainModule)` block -- which no test imports and no test
// executes. That gap is not hypothetical: PR #4 shipped a `Promise.all([closed, backend.stop()])`
// here that tore the backend down DURING the request drain (500s on every in-flight request), and
// seven independent per-task reviews passed it. See SPC-30.

// Node's http.Server.close() signature, narrowed to what this module needs. Structural on purpose:
// it keeps @parole/standard free of a dependency on @hono/node-server, and it lets a test hand in a
// server whose close() callback fires exactly when the test says so.
//
// The error param is Node's: close(cb) calls back with ERR_SERVER_NOT_RUNNING when the server was
// never listening. Declaring it (rather than `() => void`) is what lets runShutdown treat a failed
// drain as a failure instead of silently reporting success on a server that never opened.
export interface ClosableServer {
  close(callback: (error?: Error) => void): void;
}

// The forced-exit budget, and the three things that spend it. MEASURED against this exact stack
// (Node v26, @hono/node-server 2.0.8), because the model this replaced was guessed and was wrong:
//
//     drain ≈ (longest in-flight request) + KEEP_ALIVE_TIMEOUT_MS + ~1s
//
// The correction that matters: an IDLE keep-alive socket costs the drain NOTHING. Node >=19's
// server.close() calls closeIdleConnections() first and destroys every socket not currently serving
// a request -- measured at 0-1ms with a client holding a 60s keep-alive. What survives that sweep is
// a socket that is MID-REQUEST; when its response finishes it becomes idle and is then reaped after
// keepAliveTimeout. So keep-alive time is paid ON TOP of the request, never INSTEAD of it. The
// earlier belief here -- that idle reaping alone bounded the drain at ~6s -- had it exactly
// backwards, and the budget it produced was violated by any request over ~500ms.
//
//   | in-flight request | keepAliveTimeout | measured drain |
//   |    (none, idle)   |       5000       |       1 ms     |
//   |       500 ms      |       5000       |    6407 ms     |
//   |      2000 ms      |       5000       |    7902 ms     |
//   |       500 ms      |       1000       |     402 ms     |
//   |      2000 ms      |       1000       |    1908 ms     |

// 8s, not 10s, and the 2s is the point: Docker's default `stop_grace_period` is exactly 10s, so a
// 10_000 here would fire the forced exit at the same instant as the SIGKILL -- and since stderr to a
// log driver is a pipe, and Node's writes to a pipe are async, the one diagnostic that says why the
// shutdown failed would very likely never be flushed. Nothing in this repo is containerised yet;
// this is the value that will still be correct when something is. Whoever writes that Dockerfile:
// keep stop_grace_period comfortably above this.
export const FORCED_EXIT_MS = 8_000;

// 1s, and NOT Node's 5s default -- this is the entire reason applyKeepAliveTimeout() exists. At 5s
// this constant alone would eat 5 of the 8 available seconds, on top of the request itself (see the
// table). At 1s a 2-second request drains in 1908ms instead of 7902ms.
//
// The cost of lowering it is more TCP handshakes: an idle connection is reaped after 1s instead of
// 5s. Every HTTP caller here is another service on the same host (the aggregator proxying send() to
// an adapter), so that is a sub-millisecond loopback handshake, and it buys a shutdown that can
// actually finish. That trade is the right way round for a service that must redeploy cleanly; it
// would not be for a public API serving chatty clients over the internet.
export const KEEP_ALIVE_TIMEOUT_MS = 1_000;

// The longest in-flight request the drain is budgeted to wait out. This is a POLICY choice, not a
// measurement -- nothing in this repo is instrumented, so nobody knows the real p99 of a POST
// /messages sitting inside osascript or a GET /attachments streaming from S3. Anything slower than
// this gets severed by the forced exit. See "Known gaps".
export const MAX_INFLIGHT_REQUEST_MS = 4_000;

// The floor the teardown is entitled to once the drain has taken its cut. Enforced by a test in
// shutdown.test.ts, not by a comment.
export const MIN_TEARDOWN_HEADROOM_MS = 3_000;

// 4000 + 1000 + 3000 = 8000. The budget is exactly, deliberately, fully allocated: there is no slack
// for the next person to quietly absorb, so changing any one of these forces a real decision.

export interface ShutdownConfig {
  // Prefixes every log line, e.g. "imessage-adapter".
  name: string;
  server: ClosableServer;
  // A thunk, NOT a Backend. The aggregator's teardown is a composition (queue consumer + pg pool +
  // WebSocket server) and its AggregatorBackend.stop() is a deliberate no-op -- so a `backend`
  // parameter would fit two of the three call sites and quietly exclude the third.
  stop: () => Promise<void>;
  // Runs synchronously, once, immediately before server.close(). The aggregator uses it to
  // terminate WebSocket clients: an upgraded connection is never "in flight" and never ends on its
  // own, so http.Server.close() would otherwise never call back and EVERY shutdown would hang until
  // the forced exit. The adapters have no WebSocket server and pass nothing.
  beforeDrain?: () => void;
  forcedExitMs?: number;
  // Injected, so a test can observe the exit instead of taking one.
  exit: (code: number) => void;
  setExitCode: (code: number) => void;
  log: (message: string) => void;
  error: (message: string, cause?: unknown) => void;
  // Injected, so a test can fire the 10-second forced exit in zero seconds.
  schedule?: (fn: () => void, ms: number) => void;
}

function defaultSchedule(fn: () => void, ms: number): void {
  // .unref(): a stop() that never resolves -- a half-dead AMQP connection whose channel.close()
  // hangs, a poll still inside retryWithBackoff's sleeps -- must not turn a graceful shutdown INTO
  // the SIGKILL it exists to avoid. But the timer must not, by itself, be a reason to stay alive.
  setTimeout(fn, ms).unref();
}

/**
 * Returns the signal handler. Call it from `process.on("SIGINT", ...)`. It resolves once the
 * shutdown has settled, which is what makes it testable; production call sites `void` it.
 *
 * The state machine, in order:
 *   1. Re-entrant call?           -> return the in-flight promise, change nothing.
 *   2. Arm the forced-exit timer.
 *   3. beforeDrain()              -> synchronous, for anything that would otherwise block the drain.
 *   4. await server.close()       -> the DRAIN. In-flight requests finish; new ones are refused.
 *   5. await stop()               -> the TEARDOWN. Strictly after the drain. See mutation (a).
 *   6. exit(0), or on a throw: log + setExitCode(1) and let the loop drain naturally.
 */
export function createShutdownHandler(
  config: ShutdownConfig,
): (signal: string) => Promise<void> {
  let inFlight: Promise<void> | null = null;

  return (signal: string): Promise<void> => {
    // The re-entrancy guard. SIGINT-then-SIGTERM is a supervisor's standard escalation; a double
    // Ctrl-C is a human's. Returning the in-flight promise (rather than a fresh resolved one) means
    // a second caller awaits the same real shutdown instead of racing it.
    inFlight ??= runShutdown(config, signal);
    return inFlight;
  };
}

async function runShutdown(
  config: ShutdownConfig,
  signal: string,
): Promise<void> {
  const {
    name,
    server,
    stop,
    beforeDrain,
    forcedExitMs = FORCED_EXIT_MS,
    exit,
    setExitCode,
    log,
    error,
    schedule = defaultSchedule,
  } = config;

  // This guards the EXIT, and ONLY the exit. Whoever calls exit() first owns it -- that is what stops
  // a teardown that limps home after the forced exit from calling exit(0) on top of an exit(1).
  //
  // What it must NOT do is mark the shutdown "finished" on the FAILURE path, and an earlier draft of
  // this function did exactly that (one `settled` flag, set in the catch). It hangs the process
  // forever. A stop() that REJECTED is precisely the case where a resource was not closed and its
  // handle is still holding the event loop open -- queueConsumer.stop() does
  // `await channel.close(); await connection.close();`, so a throwing channel.close() leaves the AMQP
  // TCP connection open. The loop therefore never drains on its own, and a timer that has been
  // disarmed cannot rescue it: exitCode is set to 1, and the process simply never exits. Verified.
  // The catch below deliberately does NOT touch this flag; that is the whole point. Mutation (g).
  let exited = false;
  const exitOnce = (code: number): void => {
    if (exited) {
      return;
    }
    exited = true;
    exit(code);
  };

  log(`${name}: ${signal} received, shutting down`);

  schedule(() => {
    if (exited) {
      return;
    }
    error(`${name}: shutdown timed out, forcing exit`);
    exitOnce(1);
  }, forcedExitMs);

  try {
    // INSIDE the try, deliberately. beforeDrain is a synchronous seam that calls into ws (and, for
    // any future service, whatever else); if it throws from out here, this async function's returned
    // promise REJECTS -- and every call site is `void shutdown("SIGTERM")`, where `void` silences the
    // linter, not the runtime. That is an unhandled rejection, which on Node's defaults kills the
    // process outright, with server.close() never even called and stop() never run: the exact hard
    // kill this module exists to prevent. runShutdown() NEVER rejects, and that is a load-bearing
    // invariant, not an accident. Mutation (h).
    beforeDrain?.();

    // The DRAIN. server.close() only stops NEW connections; its callback fires when the last
    // in-flight request has finished. Awaiting it is what makes this graceful rather than merely
    // orderly -- a bare close() followed by exit() severs whatever request was mid-flight (a POST
    // /messages still inside osascript, a GET /attachments streaming bytes).
    //
    // The error argument is Node's own: close(cb) calls back with ERR_SERVER_NOT_RUNNING when the
    // server was never listening. Ignoring it would resolve the drain as a SUCCESS and go on to
    // exit(0) on a server that never opened.
    //
    // (Do NOT reach for server.closeAllConnections(): serve() returns
    // Server | Http2Server | Http2SecureServer, and Http2Server has no such method -- it would not
    // typecheck. It also cannot see an upgraded WebSocket; see the aggregator's beforeDrain.)
    await new Promise<void>((resolve, reject) => {
      server.close((closeError) => {
        if (closeError) {
          reject(closeError);
          return;
        }
        resolve();
      });
    });
    // The TEARDOWN. SEQUENCED, not raced. stop() completes in milliseconds while the drain above
    // waits for in-flight requests -- so running them concurrently destroys the backend's resources
    // out from under requests that are still being served. This `await`, on this line, is mutation
    // (a): it is the bug that shipped in PR #4 past seven clean reviews.
    await stop();
  } catch (cause) {
    if (exited) {
      return;
    }
    error(`${name}: shutdown failed`, cause);
    // setExitCode rather than exit(1): when stderr is a pipe (a supervisor, Docker's log driver)
    // Node's writes are async and process.exit() does not flush them -- the one diagnostic on the
    // failure path would be truncated exactly when it matters. We give the loop until forcedExitMs to
    // drain and exit 1 on its own; if it cannot -- because the failed teardown left a handle open --
    // the forced-exit timer, still armed, forces it. NOT setting `exited` here is what keeps that
    // backstop alive.
    setExitCode(1);
    return;
  }

  exitOnce(0);
}

/**
 * Sets keepAliveTimeout when the server has one, and says so. `serve()` returns
 * Server | Http2Server | Http2SecureServer; only the plain http.Server carries keepAliveTimeout, and
 * an `as`-cast to reach it is banned in production code (biome-plugins/no-as-cast.grit) -- hence the
 * type guard, and hence the honest boolean instead of a silent no-op.
 *
 * Know what the guard does and does not buy you: `in` narrows the param to
 * `object & Record<"keepAliveTimeout", unknown>`, and the `typeof` check narrows the READ to number --
 * but the WRITE is checked against the declared property type, which is `unknown`. So the assignment
 * would happily accept a string. This is verified, not assumed. It is safe here only because `ms` is
 * typed `number` at the signature; do not later mistake this guard for write-side type safety.
 */
export function applyKeepAliveTimeout(server: object, ms: number): boolean {
  if (
    "keepAliveTimeout" in server &&
    typeof server.keepAliveTimeout === "number"
  ) {
    server.keepAliveTimeout = ms;
    return true;
  }
  return false;
}
