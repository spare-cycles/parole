import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

// Manual integration test: spawns the REAL built dist/server.js as a child process against real
// local Postgres/RabbitMQ/MinIO (docker-compose.yml at the repo root), to prove the isMainModule
// composition root itself works -- see SPC-35. packages/aggregator/src/serverShutdown.test.ts
// proves createTeardown's beforeDrain unblocks a real WebSocket-carrying server.close(), but it
// builds its OWN miniature stack and never imports or executes this file's isMainModule block --
// this suite is the only place that does.
//
// Confirmed via reading packages/aggregator/src/internal/ingestion/queueConsumer.ts: unlike the
// AMQP *publisher* side (which tolerates an unreachable broker and backs off), queueConsumer.start()
// fails loudly if RabbitMQ is unreachable at boot -- so, unlike the adapter suites, this one
// genuinely needs a live local broker (as well as Postgres and MinIO).
//
// Deliberately excluded from `pnpm test`/CI. Requires: a fresh build, docker-compose infra
// running, and the `openmsg-test` S3 bucket already created (same precondition as
// s3.manual.test.ts). Run with:
//   docker compose up -d
//   pnpm --filter @parole/aggregator build
//   MANUAL_SUBPROCESS=1 MANUAL_DATABASE_URL=postgres://openmsg:openmsg@localhost:5432/openmsg \
//     MANUAL_AMQP_URL=amqp://localhost:5672 MANUAL_S3_ENDPOINT=http://localhost:9000 \
//     AWS_ACCESS_KEY_ID=openmsg AWS_SECRET_ACCESS_KEY=openmsg123 \
//     pnpm --filter @parole/aggregator run test:manual src/internal/serverSubprocess.manual.test.ts
const RUN_SUBPROCESS_TESTS =
  process.env.MANUAL_SUBPROCESS === "1" &&
  Boolean(process.env.MANUAL_DATABASE_URL) &&
  Boolean(process.env.MANUAL_AMQP_URL) &&
  Boolean(process.env.MANUAL_S3_ENDPOINT);

export const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const DIST_SERVER_PATH = join(PACKAGE_ROOT, "dist", "server.js");
export const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
export const COMPOSE_FILE = join(REPO_ROOT, "docker-compose.yml");
// Exported (like every other declaration below marked `export`) purely as documentation of the
// surface Task 5 depends on -- Task 5's code is appended to this SAME file, so same-file
// references would resolve without `export` at all. Keep the keyword anyway: it signals "this is
// the shared surface," and dropping it on some declarations but not others would be a real,
// visible inconsistency between the two tasks' code for no functional reason.
export const TEST_PORT = 13102;
const READY_TIMEOUT_MS = 5000;
const READY_POLL_INTERVAL_MS = 100;
const EXIT_TIMEOUT_MS = 10_000;

export interface SpawnedServer {
  child: ReturnType<typeof spawn>;
  stdout: string[];
  stderr: string[];
}

export function baseEnv(): Record<string, string> {
  return {
    DATABASE_URL: process.env.MANUAL_DATABASE_URL ?? "",
    AMQP_URL: process.env.MANUAL_AMQP_URL ?? "",
    S3_BUCKET: "openmsg-test",
    S3_ENDPOINT: process.env.MANUAL_S3_ENDPOINT ?? "",
    S3_FORCE_PATH_STYLE: "true",
    // Not dereferenced at boot itself. They ARE dereferenced eagerly by GET /capabilities
    // (AggregatorBackend.getCapabilities() -> Promise.all(routes.map(fetchAdapterCapabilities)),
    // with no per-adapter error isolation -- a real bug this suite discovered, since an
    // unreachable adapter URL makes /capabilities 500 rather than degrade gracefully), and lazily
    // by send(). This suite deliberately never calls either, using GET /chats (DB-only, no
    // adapter dereferencing) for its readiness/drain probes instead -- see waitForReady below and
    // SPC-35's implementation notes.
    ADAPTER_IMESSAGE_URL: "http://127.0.0.1:1",
    ADAPTER_WHATSAPP_URL: "http://127.0.0.1:1",
    PORT: String(TEST_PORT),
  };
}

export function spawnAggregator(
  envOverrides: Record<string, string> = {},
): SpawnedServer {
  const child = spawn(process.execPath, [DIST_SERVER_PATH], {
    env: { ...process.env, ...baseEnv(), ...envOverrides },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  return { child, stdout, stderr };
}

export function describeFailure(server: SpawnedServer): string {
  return `stdout: ${server.stdout.join("")}\nstderr: ${server.stderr.join("")}`;
}

export async function waitForReady(
  port: number,
  server: SpawnedServer,
): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error(
        `server exited before becoming ready (code ${server.child.exitCode})\n${describeFailure(server)}`,
      );
    }
    try {
      // GET /chats, not /capabilities: /capabilities eagerly dereferences ADAPTER_IMESSAGE_URL/
      // ADAPTER_WHATSAPP_URL (AggregatorBackend.getCapabilities(), no per-adapter error isolation)
      // and this suite's baseEnv() deliberately points those at an unreachable placeholder, so
      // /capabilities always 500s here. /chats is purely DB-backed (service.listChats()) and
      // succeeds as soon as the server is actually listening.
      const response = await fetch(`http://127.0.0.1:${port}/chats`);
      if (response.ok) {
        return;
      }
    } catch {
      // Not listening yet -- retry until the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_INTERVAL_MS));
  }
  throw new Error(
    `server did not become ready within ${READY_TIMEOUT_MS}ms\n${describeFailure(server)}`,
  );
}

export function waitForExit(
  server: SpawnedServer,
  timeoutMs: number = EXIT_TIMEOUT_MS,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `server did not exit within ${timeoutMs}ms\n${describeFailure(server)}`,
        ),
      );
    }, timeoutMs);
    server.child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

export function killIfAlive(server: SpawnedServer | undefined): void {
  if (
    server &&
    server.child.exitCode === null &&
    server.child.signalCode === null
  ) {
    server.child.kill("SIGKILL");
  }
}

describe.skipIf(!RUN_SUBPROCESS_TESTS)(
  "aggregator real subprocess boot + shutdown (manual)",
  () => {
    let spawned: SpawnedServer | undefined;

    afterEach(() => {
      killIfAlive(spawned);
      spawned = undefined;
    });

    it(
      "boots against real Postgres/RabbitMQ/MinIO, drains an in-flight request AND a live WS subscriber on SIGTERM, and exits cleanly",
      async () => {
        if (!existsSync(DIST_SERVER_PATH)) {
          throw new Error(
            `dist/server.js not found at ${DIST_SERVER_PATH} -- run 'pnpm --filter @parole/aggregator build' first`,
          );
        }

        spawned = spawnAggregator();
        await waitForReady(TEST_PORT, spawned);

        const wsClient = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/events`);
        await new Promise<void>((resolve, reject) => {
          wsClient.once("open", () => resolve());
          wsClient.once("error", reject);
        });

        const wsClosed = new Promise<{ code: number }>((resolve) => {
          wsClient.once("close", (code: number) => resolve({ code }));
        });

        // /chats, not /capabilities -- see the comment on waitForReady's own probe above.
        const inFlight = fetch(`http://127.0.0.1:${TEST_PORT}/chats`);
        // A brief yield so the TCP connection above is actually established with the server
        // before SIGTERM starts the drain -- otherwise kill() (a synchronous signal to a separate
        // process) can race the fetch's own async connect and land before the connection exists,
        // which manifests as an ECONNRESET at connect time rather than a genuine drain-of-an-
        // in-flight-request (confirmed empirically: without this yield, the request fails).
        await new Promise((resolve) => setTimeout(resolve, 50));
        spawned.child.kill("SIGTERM");

        const [response, { code, signal }, { code: wsCloseCode }] =
          await Promise.all([inFlight, waitForExit(spawned), wsClosed]);

        expect(response.status).toBe(200);
        expect(code, describeFailure(spawned)).toBe(0);
        expect(signal).toBeNull();
        // createTeardown's beforeDrain (packages/aggregator/src/server.ts) calls terminate() on
        // every live wss client, not a graceful close handshake -- ws's close handshake has a 30s
        // closeTimeout (measured at 30004ms, 4x the entire shutdown budget), so a real client sees
        // an abrupt closure rather than a clean 1000 frame.
        expect(wsCloseCode).not.toBe(1000);
      },
      EXIT_TIMEOUT_MS + READY_TIMEOUT_MS + 5000,
    );
  },
);

const RUN_DESTRUCTIVE_TESTS = process.env.MANUAL_SUBPROCESS_DESTRUCTIVE === "1";
const execFileAsync = promisify(execFile);
const FORCED_EXIT_MS = 8000; // packages/standard/src/shutdown.ts's FORCED_EXIT_MS
const RABBITMQ_RESTART_SETTLE_MS = 3000;

async function withRabbitmqDown<T>(fn: () => Promise<T>): Promise<T> {
  const { stdout } = await execFileAsync("docker", [
    "compose",
    "-f",
    COMPOSE_FILE,
    "ps",
    "-q",
    "rabbitmq",
  ]);
  const containerId = stdout.trim();
  if (!containerId) {
    throw new Error(
      "rabbitmq container not running -- run 'docker compose up -d rabbitmq' from the repo root first",
    );
  }
  // `pause`, not `stop`: verified empirically that `docker stop` sends RabbitMQ a graceful
  // shutdown, and RabbitMQ -- being AMQP-aware -- sends its connected clients a real
  // connection.close BEFORE its process exits. That races ahead of queueConsumer.stop(): the
  // aggregator's onLost handler nulls out `session` almost immediately (visible as "queue
  // consumer lost its AMQP session, reconnecting" in its logs, logged this test run BEFORE the
  // forced-exit assertion), so by the time SIGTERM's stop() runs there is nothing left to close,
  // and it returns instantly instead of hanging -- confirmed live: the process exited 0, not 1,
  // well under FORCED_EXIT_MS. `pause` freezes the container's processes via cgroups without
  // tearing down its network connections, so the aggregator's existing socket stays structurally
  // open and its outstanding close-frame genuinely never gets a response -- which is what a real
  // "hung teardown" needs to look like.
  await execFileAsync("docker", ["pause", containerId]);
  try {
    return await fn();
  } finally {
    await execFileAsync("docker", ["unpause", containerId]);
    // Give RabbitMQ a moment to notice its connections again so later test runs aren't racing it.
    await new Promise((resolve) =>
      setTimeout(resolve, RABBITMQ_RESTART_SETTLE_MS),
    );
  }
  // NOTE: this finally block only restores RabbitMQ on a normal test completion (pass OR fail).
  // If the test PROCESS itself is interrupted (Ctrl+C, a crash, a CI job timeout) while RabbitMQ
  // is paused, nothing automatically brings it back -- the manual recovery step is
  // `docker compose -f docker-compose.yml unpause rabbitmq` (or `docker unpause <container>`)
  // from the repo root.
}

describe.skipIf(!(RUN_SUBPROCESS_TESTS && RUN_DESTRUCTIVE_TESTS))(
  "aggregator real subprocess forced-exit timer (manual, destructive)",
  () => {
    let spawned: SpawnedServer | undefined;

    afterEach(() => {
      killIfAlive(spawned);
      spawned = undefined;
    });

    it(
      "force-exits via the real unref'd timer when RabbitMQ goes down mid-teardown",
      async () => {
        if (!existsSync(DIST_SERVER_PATH)) {
          throw new Error(
            `dist/server.js not found at ${DIST_SERVER_PATH} -- run 'pnpm --filter @parole/aggregator build' first`,
          );
        }

        spawned = spawnAggregator();
        await waitForReady(TEST_PORT, spawned);

        await withRabbitmqDown(async () => {
          const start = Date.now();
          // queueConsumer.stop() awaits channel.close()/connection.close() against a broker that
          // is no longer there -- amqplib has no live socket to hang up cleanly, so this hangs
          // until the shared forced-exit timer fires.
          spawned?.child.kill("SIGTERM");
          // Non-null: assigned immediately above in this same scope (noNonNullAssertion is off
          // repo-wide -- see AGENTS.md -- so `!` needs no suppression comment).
          const { code, signal } = await waitForExit(
            spawned!,
            FORCED_EXIT_MS + 5000,
          );
          const elapsedMs = Date.now() - start;

          // exit: (code) => process.exit(code) is called with 1 on the forced-exit path
          // (packages/standard/src/shutdown.ts's runShutdown catch branch).
          expect(code, describeFailure(spawned as SpawnedServer)).toBe(1);
          expect(signal).toBeNull();
          // Bounded on both sides: must not have exited immediately (that would mean the hang
          // wasn't real), and must not have taken meaningfully longer than the timer's own budget
          // (that would mean the timer didn't actually fire on schedule).
          expect(elapsedMs).toBeGreaterThan(FORCED_EXIT_MS - 1000);
          expect(elapsedMs).toBeLessThan(FORCED_EXIT_MS + 5000);
        });
      },
      FORCED_EXIT_MS + READY_TIMEOUT_MS + RABBITMQ_RESTART_SETTLE_MS + 10_000,
    );
  },
);
