import { serve, upgradeWebSocket } from "@hono/node-server";
import { OpenAPIHono } from "@hono/zod-openapi";
import { createShutdownHandler } from "@parole/standard";
import { describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createTeardown } from "./server.js";

// The real stack, in miniature: serve() + a ws WebSocketServer + an /events route that upgrades.
// OpenAPIHono (not Hono) because it is already a dependency of this package. The return type is
// inferred deliberately -- serve()'s ServerType is exactly what createShutdownHandler's structural
// `server` param wants, and hand-writing it here would only be a chance to write it wrong.
async function bootRealServer() {
  const wss = new WebSocketServer({ noServer: true });
  const app = new OpenAPIHono();
  // Expanded across lines, not a one-liner: biome's formatter deterministically breaks a call whose
  // argument contains a function expression, regardless of line length. `biome check` FAILS on the
  // one-liner. (Every member of hono's WSEvents is optional, so `{}` is a complete handler.)
  app.get(
    "/events",
    upgradeWebSocket(() => ({})),
  );

  let announcePort: (port: number) => void = () => undefined;
  const listening = new Promise<number>((resolve) => {
    announcePort = resolve;
  });
  // port 0 = an ephemeral port the OS picks, so parallel test files never collide.
  const server = serve(
    { fetch: app.fetch, port: 0, websocket: { server: wss } },
    (info) => {
      announcePort(info.port);
    },
  );
  return { server, wss, port: await listening };
}

function connect(port: number): Promise<WebSocket> {
  const client = new WebSocket(`ws://127.0.0.1:${port}/events`);
  return new Promise((resolve, reject) => {
    client.once("open", () => {
      resolve(client);
    });
    client.once("error", reject);
  });
}

describe("aggregator shutdown, against real sockets", () => {
  // MUTATION (f). Delete the terminate() loop from createTeardown's beforeDrain and this test does
  // not fail with a nice assertion message -- it HANGS, and Vitest kills it at the 5s default
  // timeout. That is the correct and honest failure: it is exactly what the process would do in
  // production, where the forced exit(1) would fire at 8s with nothing torn down.
  //
  // Measured against this same stack (Node v26, ws 8.21.0, @hono/node-server 2.0.8): with one
  // subscriber attached and no terminate() loop, server.close(cb) did not fire within 3000ms.
  // http.Server.close() calls back only when the last connection ends, and an upgraded WebSocket
  // never ends on its own.
  //
  // `schedule` is a no-op here ON PURPOSE: the forced-exit timer would otherwise rescue a hanging
  // shutdown by calling exit(1), and the test would pass while the bug was fully present.
  it("drains to completion with a live WebSocket subscriber attached", async () => {
    const { server, wss, port } = await bootRealServer();
    const client = await connect(port);
    expect(wss.clients.size).toBe(1);

    const exit = vi.fn();
    const { beforeDrain, stop } = createTeardown({
      consumer: { stop: vi.fn(async () => {}) },
      wss,
      endPool: vi.fn(async () => {}),
    });
    const shutdown = createShutdownHandler({
      name: "aggregator-test",
      server,
      beforeDrain,
      stop,
      exit,
      setExitCode: vi.fn(),
      log: vi.fn(),
      error: vi.fn(),
      schedule: () => undefined,
    });

    // If beforeDrain is broken, this never resolves and Vitest times the test out at 5s. That IS the
    // assertion -- there is no tidier one available, because there is no tidier failure: the process
    // hangs.
    await shutdown("SIGTERM");

    // exit(0) is reached only after the drain resolved AND the teardown ran. It is the whole signal.
    expect(exit).toHaveBeenCalledWith(0);

    // Deliberately NOT asserting wss.clients.size === 0 or client.readyState here. Measured on this
    // exact stack: server.close(cb) fires at ~0ms but ws's per-socket close listeners (the things
    // that empty `clients`) run at ~2ms, and the client learns even later. Those assertions would
    // pass most of the time and fail under load -- a flake that would eventually get "fixed" by
    // deleting the test that matters.
    client.terminate();
  });

  // The control. Proves the test above is measuring the WebSocket and not something incidental:
  // with no subscriber attached, the drain completes even without any of this machinery.
  it("drains to completion with no subscriber attached", async () => {
    const { server, wss } = await bootRealServer();
    const exit = vi.fn();
    const { beforeDrain, stop } = createTeardown({
      consumer: { stop: vi.fn(async () => {}) },
      wss,
      endPool: vi.fn(async () => {}),
    });

    await createShutdownHandler({
      name: "aggregator-test",
      server,
      beforeDrain,
      stop,
      exit,
      setExitCode: vi.fn(),
      log: vi.fn(),
      error: vi.fn(),
      schedule: () => undefined,
    })("SIGTERM");

    expect(exit).toHaveBeenCalledWith(0);
  });
});
