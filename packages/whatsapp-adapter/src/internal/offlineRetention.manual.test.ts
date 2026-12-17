import { existsSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { describe, expect, it } from "vitest";
import {
  CONNECT_TIMEOUT_MS,
  connectInstrumented,
  countMessagesByType,
  DRAIN_SETTLE_MS,
  printQueueSummary,
  report,
  sleep,
} from "./offlineProbe.js";

// SPC-28 PROBE 3 — how long does WhatsApp HOLD the offline queue?
//
// This is the biggest unmeasured risk left in the WhatsApp design. The offline queue is confirmed to
// redeliver on reconnect, so short outages heal themselves — but an outage longer than the server's
// retention window is still permanent, silent data loss, and we have no idea whether that window is
// an hour or a fortnight. Nothing in Baileys' source can tell us: it is entirely server-side.
//
// The wait has to live OUTSIDE the process — sleeping in-process for twelve hours is absurd — so
// this probe is two commands separated by however long you like. Run `mark`, close the laptop, live
// your life, run `check` in the morning.
//
//   # 1. Establish the baseline, then leave the adapter disconnected.
//   PHASE=mark WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
//     pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineRetention.manual.test.ts
//
//   # 2. Have people message you (or message yourself) during the gap. Then, hours or days later:
//   PHASE=check WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
//     pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineRetention.manual.test.ts
//
// Run `check` more than once across increasing gaps (1h, 6h, 24h, 3d) and you bracket the window.
// The interesting result is the FIRST gap at which messages sent during it fail to come back.
const AUTH_DIR = process.env.WHATSAPP_MANUAL_AUTH_DIR;
const PHASE = process.env.PHASE ?? "mark";
const STATE_FILE = process.env.PROBE_STATE_FILE ?? "./.wa-probe-state.json";

const CAPTURE_MS = 60_000;
const TEST_TIMEOUT_MS =
  CONNECT_TIMEOUT_MS + DRAIN_SETTLE_MS + CAPTURE_MS + 30_000;

const MS_PER_HOUR = 3_600_000;

interface MarkState {
  markedAtIso: string;
}

function readMark(): MarkState | null {
  if (!existsSync(STATE_FILE)) return null;
  const raw: unknown = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  if (
    typeof raw === "object" &&
    raw !== null &&
    "markedAtIso" in raw &&
    typeof raw.markedAtIso === "string"
  ) {
    return { markedAtIso: raw.markedAtIso };
  }
  return null;
}

async function runMark(authDir: string): Promise<void> {
  report("\n=== MARK: draining the queue to establish a clean baseline ===");
  const { sock, observed } = await connectInstrumented(authDir);
  // Drain first, so anything the `check` run finds was queued during YOUR gap and not inherited
  // from before it. Without this the retention measurement is contaminated on its first minute.
  await sleep(DRAIN_SETTLE_MS);
  printQueueSummary(observed);
  await sock.end(undefined);

  const markedAtIso = new Date().toISOString();
  writeFileSync(STATE_FILE, JSON.stringify({ markedAtIso }, null, 2));

  report("\n======== MARKED ========");
  report(`baseline at : ${markedAtIso}`);
  report(`state file  : ${STATE_FILE}`);
  report("");
  report("The adapter is now DISCONNECTED. Leave it that way.");
  report(
    "Have messages sent to this account during the gap (or message yourself).",
  );
  report("");
  report("Then, after however long you want to test (1h, 6h, 24h, 3d):");
  report("  PHASE=check WHATSAPP_MANUAL_AUTH_DIR=<dir> \\");
  report(
    "    pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineRetention.manual.test.ts",
  );
  report("========================\n");
}

async function runCheck(authDir: string, mark: MarkState): Promise<void> {
  const elapsedMs = Date.now() - new Date(mark.markedAtIso).getTime();
  const elapsedHours = elapsedMs / MS_PER_HOUR;

  report("\n=== CHECK: reconnecting after the gap ===");
  report(`marked at : ${mark.markedAtIso}`);
  report(`gap       : ${elapsedHours.toFixed(2)} hours`);

  const { sock, observed } = await connectInstrumented(authDir);
  await sleep(CAPTURE_MS);
  await sock.end(undefined);

  printQueueSummary(observed);

  const appended = countMessagesByType(observed).get("append") ?? 0;

  report("\n======== SPC-28 PROBE 3 RESULT ========");
  report(`gap                : ${elapsedHours.toFixed(2)} hours`);
  report(`redelivered (append): ${appended}`);
  report("");
  if (appended > 0) {
    report(`RETENTION HOLDS at ${elapsedHours.toFixed(2)}h.`);
    report(
      "  Messages sent during the gap came back. The window is AT LEAST this long. Re-mark and",
    );
    report("  test a longer gap to find where it ends.");
  } else {
    report(`NOTHING REDELIVERED after ${elapsedHours.toFixed(2)}h.`);
    report(
      "  Either nothing was actually sent during the gap (check that first — this probe",
    );
    report(
      "  cannot tell an expired queue from an empty one), or the retention window is",
    );
    report(
      "  SHORTER than this gap. If messages were definitely sent, you have found the bound,",
    );
    report("  and any adapter outage longer than it is permanent data loss.");
  }
  report("=======================================\n");
}

describe.skipIf(!AUTH_DIR || !existsSync(AUTH_DIR))(
  "SPC-28 probe: WhatsApp offline-queue retention window",
  () => {
    it(
      "marks a baseline, or checks what survived the gap",
      async () => {
        const authDir = AUTH_DIR;
        if (!authDir) throw new Error("unreachable: guarded by skipIf above");

        if (PHASE === "mark") {
          await runMark(authDir);
          return;
        }

        const mark = readMark();
        if (!mark) {
          throw new Error(
            `PHASE=check but no baseline at ${STATE_FILE} — run PHASE=mark first`,
          );
        }
        await runCheck(authDir, mark);
        expect(mark.markedAtIso).toBeTruthy();
      },
      TEST_TIMEOUT_MS,
    );
  },
);
