import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFixtureDb,
  insertChat,
  insertChatHandle,
  insertHandle,
  insertMessage,
} from "../testing/index.js";

// Manual integration test: spawns the REAL built dist/server.js as a child process against
// disposable fixtures, to prove the isMainModule composition root itself -- env parsing, real
// node:sqlite/AMQP construction, and the createShutdownHandler wiring -- actually works. No unit
// test exercises this: packages/standard/src/shutdown.test.ts and this package's own unit tests
// only ever call the extracted helpers directly, never the real entrypoint (see SPC-35).
//
// Needs a REAL, reachable local RabbitMQ. server.ts awaits connectAmqpPublisher() BEFORE serve(),
// and connectAmqpPublisher's internal connectWithBackoff() loop has no non-success exit -- an
// unreachable broker retries forever and the HTTP server never starts. The Watcher's first poll
// cycle also depends on the broker: its seeded fixture message's publish must be broker-CONFIRMED
// before pollOnce() persists the cursor (packages/imessage-adapter/src/internal/watcher.ts's
// runPoll -- "pollOnce() can be parked on a broker confirm that will never arrive"). So this suite
// needs `docker compose up -d rabbitmq`.
//
// Deliberately excluded from `pnpm test`/CI (see vitest.config.ts's **/*.manual.test.ts
// exclusion). Requires a fresh build first. Run with:
//   docker compose up -d rabbitmq
//   pnpm --filter @parole/imessage-adapter build
//   MANUAL_SUBPROCESS=1 MANUAL_AMQP_URL=amqp://localhost:5672 \
//     pnpm --filter @parole/imessage-adapter run test:manual src/internal/serverSubprocess.manual.test.ts
const RUN_SUBPROCESS_TESTS =
  process.env.MANUAL_SUBPROCESS === "1" && Boolean(process.env.MANUAL_AMQP_URL);

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIST_SERVER_PATH = join(PACKAGE_ROOT, "dist", "server.js");
const TEST_PORT = 13100;
const READY_TIMEOUT_MS = 5000;
const READY_POLL_INTERVAL_MS = 100;
const EXIT_TIMEOUT_MS = 10_000;
// Watcher.start() (packages/imessage-adapter/src/internal/watcher.ts) only fires its first
// pollOnce() after one full interval tick (DEFAULT_POLL_INTERVAL_MS = 2000ms) -- so the test must
// wait past that before the cursor file is guaranteed to have been written.
const CURSOR_WRITE_WAIT_MS = 2500;

interface SpawnedServer {
  child: ReturnType<typeof spawn>;
  stdout: string[];
  stderr: string[];
}

function spawnServer(env: Record<string, string>): SpawnedServer {
  const child = spawn(process.execPath, [DIST_SERVER_PATH], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  return { child, stdout, stderr };
}

function describeFailure(server: SpawnedServer): string {
  return `stdout: ${server.stdout.join("")}\nstderr: ${server.stderr.join("")}`;
}

async function waitForReady(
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
      const response = await fetch(`http://127.0.0.1:${port}/capabilities`);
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

function waitForExit(
  server: SpawnedServer,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `server did not exit within ${EXIT_TIMEOUT_MS}ms\n${describeFailure(server)}`,
        ),
      );
    }, EXIT_TIMEOUT_MS);
    server.child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

describe.skipIf(!RUN_SUBPROCESS_TESTS)(
  "imessage-adapter real subprocess boot + shutdown (manual)",
  () => {
    let stateDir: string | undefined;
    let attachmentsRoot: string | undefined;
    let dbDir: string | undefined;
    let spawned: SpawnedServer | undefined;

    afterEach(() => {
      if (
        spawned &&
        spawned.child.exitCode === null &&
        spawned.child.signalCode === null
      ) {
        spawned.child.kill("SIGKILL");
      }
      spawned = undefined;
      for (const dir of [stateDir, attachmentsRoot, dbDir]) {
        if (dir) {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      stateDir = undefined;
      attachmentsRoot = undefined;
      dbDir = undefined;
    });

    it(
      "boots from a real chat.db fixture, drains an in-flight request on SIGTERM, exits cleanly, and persists its cursor",
      async () => {
        if (!existsSync(DIST_SERVER_PATH)) {
          throw new Error(
            `dist/server.js not found at ${DIST_SERVER_PATH} -- run 'pnpm --filter @parole/imessage-adapter build' first`,
          );
        }

        stateDir = mkdtempSync(join(tmpdir(), "imessage-state-"));
        attachmentsRoot = mkdtempSync(join(tmpdir(), "imessage-attachments-"));
        dbDir = mkdtempSync(join(tmpdir(), "imessage-chatdb-"));
        const chatDbPath = join(dbDir, "chat.db");

        const db = createFixtureDb(chatDbPath);
        const chatRowId = insertChat(db, "+15551234567");
        const handleRowId = insertHandle(db, "+15551234567");
        insertChatHandle(db, chatRowId, handleRowId);
        insertMessage(db, chatRowId, {
          text: "hello from a disposable fixture",
          handleId: handleRowId,
          date: 1,
        });
        db.close();

        spawned = spawnServer({
          CHAT_DB_PATH: chatDbPath,
          ATTACHMENTS_SANDBOX_ROOT: attachmentsRoot,
          STATE_DIR: stateDir,
          // Non-null: RUN_SUBPROCESS_TESTS already required this to be set (style.noNonNullAssertion
          // is off repo-wide -- see AGENTS.md -- so `!` needs no suppression comment here).
          AMQP_URL: process.env.MANUAL_AMQP_URL!,
          PORT: String(TEST_PORT),
        });

        await waitForReady(TEST_PORT, spawned);

        // Let the Watcher's first poll tick run and persist its cursor before tearing down --
        // pollOnce() must write the cursor on its very first run even with zero new rows found
        // (see watcher.ts's cursorsPersisted comment), so this wait is bounded, not open-ended.
        await new Promise((resolve) =>
          setTimeout(resolve, CURSOR_WRITE_WAIT_MS),
        );

        const inFlight = fetch(`http://127.0.0.1:${TEST_PORT}/capabilities`);
        // A brief yield so the TCP connection above is actually established with the server
        // before SIGTERM starts the drain -- otherwise kill() (a synchronous signal to a separate
        // process) can race the fetch's own async connect and land before the connection exists,
        // which manifests as an ECONNRESET at connect time rather than a genuine drain-of-an-
        // in-flight-request (same race independently found and fixed in the aggregator and
        // whatsapp-adapter suites).
        await new Promise((resolve) => setTimeout(resolve, 50));
        spawned.child.kill("SIGTERM");
        const [response, { code, signal }] = await Promise.all([
          inFlight,
          waitForExit(spawned),
        ]);

        expect(response.status).toBe(200);
        expect(code, describeFailure(spawned)).toBe(0);
        expect(signal).toBeNull();

        const cursorPath = join(stateDir, "cursors.json");
        expect(existsSync(cursorPath)).toBe(true);
        const cursors: unknown = JSON.parse(readFileSync(cursorPath, "utf8"));
        expect(cursors).toMatchObject({
          messageRowId: expect.any(Number),
          dateEdited: expect.any(Number),
          dateRetracted: expect.any(Number),
          dateRead: expect.any(Number),
          dateDelivered: expect.any(Number),
        });
        // toMatchObject above only checks shape/type -- assert the cursor actually advanced to
        // reflect the one seeded message (chat.db ROWIDs start at 1), not just that it's some
        // valid-shaped number (which a stale/zero cursor would also satisfy).
        const { messageRowId } = cursors as { messageRowId: number };
        expect(messageRowId).toBeGreaterThanOrEqual(1);
      },
      EXIT_TIMEOUT_MS + READY_TIMEOUT_MS + CURSOR_WRITE_WAIT_MS + 5000,
    );
  },
);
