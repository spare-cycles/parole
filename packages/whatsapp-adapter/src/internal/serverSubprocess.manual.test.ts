import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// A test file may import a sibling internal module (every *.test.ts in this directory does --
// eventBridge/whatsappBackend/socket tests all import "./socket.js"). We import the EXACT factory
// the composition root builds its socket with, so the creds-persistence test below exercises
// production wiring rather than a library primitive.
import { createBaileysSocketFactory } from "./socket.js";

// Manual integration test: spawns the REAL built dist/server.js as a child process against a
// disposable, never-paired auth dir, to prove the isMainModule composition root itself works --
// see SPC-35 and the identical rationale in imessage-adapter's serverSubprocess.manual.test.ts.
//
// Uses WHATSAPP_TEST_SOCKET_URL (added in Task 1, packages/whatsapp-adapter/src/server.ts) to
// point Baileys at an address that refuses the connection immediately, instead of letting a
// disposable/unpaired identity repeatedly reach WhatsApp's real production servers on every test
// run -- this repo is deliberately account-risk-conscious about WhatsApp (see AGENTS.md's
// "Critical constraints"). connection.start() does not block on real pairing (confirmed by reading
// packages/whatsapp-adapter/src/internal/socket.ts's connectOnce/start -- it resolves once the
// socket OBJECT exists, not once WhatsApp's handshake completes), so this test can boot and shut
// down cleanly without ever completing -- or needing -- a real connection.
//
// Needs a REAL, reachable local RabbitMQ, just like the iMessage suite: server.ts awaits
// connectAmqpPublisher() BEFORE connection.start()/serve(), and an unreachable broker retries
// forever -- see the in-code comment on this exact ordering in
// packages/whatsapp-adapter/src/server.ts ("connectAmqpPublisher retries on a backoff until the
// broker shows up").
//
// Deliberately excluded from `pnpm test`/CI (see vitest.config.ts's **/*.manual.test.ts
// exclusion). Requires a fresh build first. Run with:
//   docker compose up -d rabbitmq
//   pnpm --filter @parole/whatsapp-adapter build
//   MANUAL_SUBPROCESS=1 MANUAL_AMQP_URL=amqp://localhost:5672 \
//     pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/serverSubprocess.manual.test.ts
const RUN_SUBPROCESS_TESTS =
  process.env.MANUAL_SUBPROCESS === "1" && Boolean(process.env.MANUAL_AMQP_URL);

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIST_SERVER_PATH = join(PACKAGE_ROOT, "dist", "server.js");
const TEST_PORT = 13101;
// Deliberately unreachable and not a real WhatsApp endpoint -- see the file header comment.
const TEST_SOCKET_URL = "ws://127.0.0.1:1";
const READY_TIMEOUT_MS = 5000;
const READY_POLL_INTERVAL_MS = 100;
const EXIT_TIMEOUT_MS = 10_000;
const CREDS_FILE_TIMEOUT_MS = 5000;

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

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_INTERVAL_MS));
  }
  throw new Error(`${path} was not written within ${timeoutMs}ms`);
}

describe.skipIf(!RUN_SUBPROCESS_TESTS)(
  "whatsapp-adapter real subprocess boot + shutdown (manual)",
  () => {
    let authDir: string | undefined;
    let mediaDir: string | undefined;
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
      for (const dir of [authDir, mediaDir]) {
        if (dir) {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      authDir = undefined;
      mediaDir = undefined;
    });

    it(
      "boots with a fresh disposable auth dir, drains an in-flight request on SIGTERM, and exits cleanly",
      async () => {
        if (!existsSync(DIST_SERVER_PATH)) {
          throw new Error(
            `dist/server.js not found at ${DIST_SERVER_PATH} -- run 'pnpm --filter @parole/whatsapp-adapter build' first`,
          );
        }

        authDir = mkdtempSync(join(tmpdir(), "whatsapp-auth-"));
        mediaDir = mkdtempSync(join(tmpdir(), "whatsapp-media-"));

        spawned = spawnServer({
          WHATSAPP_AUTH_DIR: authDir,
          WHATSAPP_MEDIA_DIR: mediaDir,
          // Non-null: RUN_SUBPROCESS_TESTS already required this to be set (noNonNullAssertion is
          // off repo-wide -- see AGENTS.md).
          AMQP_URL: process.env.MANUAL_AMQP_URL!,
          WHATSAPP_TEST_SOCKET_URL: TEST_SOCKET_URL,
          PORT: String(TEST_PORT),
        });

        await waitForReady(TEST_PORT, spawned);

        // No creds.json assertion here, deliberately: against TEST_SOCKET_URL (a refused
        // connection), Baileys never completes the round trip that makes it emit "creds.update",
        // so the auth dir stays empty indefinitely. THIS test proves the composition root itself
        // (boot, readiness, SIGTERM drain, clean exit); the creds.update -> saveCreds persistence
        // wiring is proven separately by the second test below, which drives that exact wiring
        // directly rather than waiting on a real pairing this account-risk-conscious repo will not
        // perform.
        const inFlight = fetch(`http://127.0.0.1:${TEST_PORT}/capabilities`);
        // A brief yield so the TCP connection above is actually established with the server before
        // SIGTERM starts the drain -- otherwise kill() (a synchronous signal to a separate process)
        // can race the fetch's own async connect and land before the connection exists, which
        // manifests as an ECONNRESET at connect time rather than a genuine drain-of-an-in-flight-
        // request.
        await new Promise((resolve) => setTimeout(resolve, 50));
        spawned.child.kill("SIGTERM");
        const [response, { code, signal }] = await Promise.all([
          inFlight,
          waitForExit(spawned),
        ]);

        expect(response.status).toBe(200);
        expect(code, describeFailure(spawned)).toBe(0);
        expect(signal).toBeNull();
      },
      EXIT_TIMEOUT_MS + READY_TIMEOUT_MS + 5000,
    );
  },
);

// This test proves the ONLY thing that persists creds.json in production:
// createBaileysSocketFactory's `socket.ev.on("creds.update", saveCreds)` line
// (packages/whatsapp-adapter/src/internal/socket.ts). It builds the socket through the SAME
// createBaileysSocketFactory + SAME waWebSocketUrl override the composition root uses
// (server.ts's isMainModule block), then fires the exact "creds.update" event a real pairing
// round trip would fire and asserts the wired saveCreds actually persisted creds.json.
// creds.update is not a bufferable Baileys event, so emit reaches the listener synchronously;
// saveCreds itself writes asynchronously, hence the waitForFile poll. What stays out of scope
// (honestly, and unchanged) is only whether Baileys DECIDES to emit creds.update in production
// -- that needs a live pairing this repo will not perform.
//
// Deliberately its own, more lightly gated describe block: unlike the boot test above, this one
// spawns no subprocess and needs no broker (it drives createBaileysSocketFactory directly,
// in-process), so it shouldn't need MANUAL_SUBPROCESS/MANUAL_AMQP_URL just to run. It still can't
// run under plain `pnpm test`/CI regardless of this file's own gating, since vitest.config.ts
// excludes the whole **/*.manual.test.ts file unless VITEST_MANUAL=1 -- so no guard beyond that
// is needed here at all.
describe("whatsapp-adapter creds.json persistence via the composition root's socket wiring (manual)", () => {
  it(
    "persists creds.json through the composition root's own createBaileysSocketFactory creds.update wiring",
    async () => {
      const credsAuthDir = mkdtempSync(join(tmpdir(), "whatsapp-auth-creds-"));
      const factory = createBaileysSocketFactory(credsAuthDir, {
        waWebSocketUrl: TEST_SOCKET_URL,
      });
      const socket = await factory();
      try {
        const credsPath = join(credsAuthDir, "creds.json");
        // Construction alone must NOT persist creds -- this pins that the write is driven by the
        // creds.update wiring, not by makeWASocket/useMultiFileAuthState init. A refused
        // connection has no way to fire creds.update in this window.
        expect(existsSync(credsPath)).toBe(false);

        // Fire the exact event the factory's `ev.on("creds.update", saveCreds)` listens for. The
        // narrow RawWhatsAppSocket seam only exposes `ev.on`; the real Baileys `ev` is a full
        // event emitter, reached here (as-cast is allowed in *.test.ts) to emit that event.
        const emitter = socket.ev as unknown as {
          emit(event: string, payload: unknown): boolean;
        };
        emitter.emit("creds.update", {});

        await waitForFile(credsPath, CREDS_FILE_TIMEOUT_MS);
        expect(existsSync(credsPath)).toBe(true);
      } finally {
        // Tear the real socket down so its keep-alive/QR timers don't outlive the test.
        await socket.end(undefined).catch(() => undefined);
        rmSync(credsAuthDir, { recursive: true, force: true });
      }
    },
    CREDS_FILE_TIMEOUT_MS + 5000,
  );
});
