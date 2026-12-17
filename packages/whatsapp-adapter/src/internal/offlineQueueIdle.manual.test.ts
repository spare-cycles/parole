import { existsSync } from "node:fs";
import process from "node:process";
import { describe, expect, it } from "vitest";
import {
  CONNECT_TIMEOUT_MS,
  connectInstrumented,
  DRAIN_SETTLE_MS,
  type Observed,
  printQueueSummary,
  report,
  sleep,
} from "./offlineProbe.js";

// SPC-28 PROBE 1 — the EMPTY-QUEUE reconnect.
//
// Every measurement we have of the offline queue was taken with items pending. The empty case is
// untested, and it is the case virtually every production reconnect will take. Two things fall out
// of it, and the detector in the design depends on both:
//
//   1. Does the server send an `offline_preview` node AT ALL when nothing is pending? If it does
//      not, a detector that assumes a preview always arrives has no baseline to compare against.
//
//   2. If it does, is `count` still `message + 1`? Two live runs showed count = message + 1
//      (12/11, 4/3), which is why the design compares against the per-category `message` attr
//      rather than the obvious-looking `count`. A third data point at ZERO — count:1, message:0 —
//      would confirm that as a constant offset rather than a two-point coincidence. If instead an
//      empty queue reports count:0, the offset is not constant and the design's rule is wrong.
//
// The risk this probe retires: a truncation detector that fires a false alarm on every idle
// reconnect. That is worse than no detector — it is the kind of alarm that gets muted, and then
// ignored on the day it is real.
//
//   WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
//     pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineQueueIdle.manual.test.ts
//
// Send NOTHING while it runs. An empty queue is the entire point.
const AUTH_DIR = process.env.WHATSAPP_MANUAL_AUTH_DIR;

// Just long enough for the reconnect's queue handover to complete. Nothing is pending, so there is
// nothing to wait for beyond the handshake itself.
const CAPTURE_MS = 20_000;
const TEST_TIMEOUT_MS =
  CONNECT_TIMEOUT_MS * 2 + DRAIN_SETTLE_MS + CAPTURE_MS + 30_000;

function reportNoPreview(): void {
  report("preview on empty queue : NOT SENT");
  report(
    "  => the detector CANNOT assume a preview always arrives. Absence of a preview must",
  );
  report("     mean 'nothing was pending', never 'everything was truncated'.");
}

function reportPreview(attrs: Record<string, string>): void {
  const count = Number(attrs.count ?? "0");
  const message = Number(attrs.message ?? "0");
  report(`preview on empty queue : count=${count} message=${message}`);
  if (count === message + 1) {
    report(
      "  => count = message + 1 HOLDS at zero. The +1 is a constant offset, so comparing",
    );
    report("     against `message` is correct, as the design assumes.");
    return;
  }
  report(
    "  => count = message + 1 DOES NOT HOLD at zero. The offset is NOT constant, and the",
  );
  report(
    "     design's comparison rule needs rethinking before the detector is built.",
  );
}

function reportResult(observed: Observed): void {
  report("\n======== SPC-28 PROBE 1 RESULT ========");
  if (observed.previewAttrs.length === 0) {
    reportNoPreview();
  }
  for (const attrs of observed.previewAttrs) {
    reportPreview(attrs);
  }
  report(
    `offline node count     : ${String(observed.offlineNodeCount)} (expect 0 or null on an empty queue)`,
  );
  report("=======================================\n");
}

describe.skipIf(!AUTH_DIR || !existsSync(AUTH_DIR))(
  "SPC-28 probe: reconnect with an EMPTY offline queue",
  () => {
    it(
      "reports what the server sends when nothing is pending",
      async () => {
        const authDir = AUTH_DIR;
        if (!authDir) throw new Error("unreachable: guarded by skipIf above");

        report("\n=== PHASE 1: connect and drain whatever is pending ===");
        report(">>> Send NOTHING for the rest of this run.");
        const first = await connectInstrumented(authDir);
        await sleep(DRAIN_SETTLE_MS);
        printQueueSummary(first.observed);
        await first.sock.end(undefined);

        report("\n=== PHASE 2: reconnect immediately, queue now empty ===");
        const second = await connectInstrumented(authDir);
        await sleep(CAPTURE_MS);
        await second.sock.end(undefined);

        printQueueSummary(second.observed);
        reportResult(second.observed);

        // The one invariant: the server still tells us it finished replaying, even with nothing to
        // replay. If THIS is false on an empty queue, the detector can never tell a quiet reconnect
        // from a stalled one.
        expect(second.observed.receivedPendingNotifications).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  },
);
