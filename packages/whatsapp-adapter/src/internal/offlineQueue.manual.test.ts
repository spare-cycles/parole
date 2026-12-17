import { existsSync } from "node:fs";
import process from "node:process";
import { describe, expect, it } from "vitest";
import {
  BAILEYS_OFFLINE_BATCH_SIZE,
  CONNECT_TIMEOUT_MS,
  connectInstrumented,
  countdown,
  countMessagesByType,
  DRAIN_SETTLE_MS,
  printQueueSummary,
  report,
  sleep,
} from "./offlineProbe.js";

// SPC-28 EXPERIMENT — the baseline offline-queue probe: does a message sent while the adapter is
// disconnected come back on reconnect, and how is it tagged?
//
// Settled from baileys@7.0.0-rc13's own source (no experiment needed):
//   - WhatsApp's server queues notifications for an offline linked device and redelivers them on
//     EVERY reconnect — not just at pairing, which is what messaging-history.set does.
//   - Socket/socket.js:802 — on the server's `offline_preview` node, Baileys asks for the queue:
//     it sends back <ib><offline_batch count="100"/></ib>.
//   - Socket/socket.js:829 — `CB:ib,,offline` ("called when all offline notifs are handled") emits
//     connection.update { receivedPendingNotifications: true }.
//   - Socket/messages-recv.js:1432 — queued messages arrive as ordinary `messages.upsert`, tagged:
//     upsertMessage(msg, node.attrs.offline ? 'append' : 'notify').
//
// ============================ MEASURED, 2026-07-13 (two live runs) ============================
// The queue is real and drains on EVERY reconnect. Messages arrive tagged type: 'append', exactly
// as the source predicted. History sync did NOT fire on a reconnect of an established session, so
// the offline queue is a genuinely separate path from messaging-history.set. (Run 1 appeared to show
// otherwise, but was confounded: the session had just been paired, and WhatsApp streams the initial
// sync in chunks.)
//
// The preview node carries a per-category manifest, delivered BEFORE the messages:
//   {"tag":"offline_preview","attrs":{"count":"12","message":"11","receipt":"0", ...}}
//
//   run | preview count | preview message | offline node | delivered
//     1 |            12 |              11 |           11 |        11
//     2 |             4 |               3 |            3 |         3
//
// !! `count` IS OFF BY ONE. It is consistently `message + 1`. Both the `offline` node and the
// !! actual delivery agree with the per-category `message` attr, never with `count`. A truncation
// !! detector built on the obvious-looking `count` field would therefore fire a false alarm on
// !! EVERY reconnect, forever — which is worse than no detector, because it is the kind of alarm
// !! that gets muted and then ignored when it finally matters. Compare against `message`.
// !! (offlineQueueIdle.manual.test.ts tests this at zero, where a constant offset predicts
// !!  count:1 / message:0 — the third point that turns a two-point pattern into a rule.)
// =============================================================================================
//
// The siblings, each answering what this one leaves open:
//   offlineQueueIdle.manual.test.ts    — what does an EMPTY queue look like? (the detector's null case)
//   offlineQueueAppdata.manual.test.ts — does the queue TRUNCATE past 100? (without sending messages)
//   offlineRetention.manual.test.ts    — how LONG does the server hold the queue?
//
//   WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
//     pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineQueue.manual.test.ts
const AUTH_DIR = process.env.WHATSAPP_MANUAL_AUTH_DIR;

const OFFLINE_WINDOW_MS = Number(process.env.OFFLINE_WINDOW_MS ?? 90_000);
const CAPTURE_MS = Number(process.env.CAPTURE_MS ?? 45_000);
const COUNTDOWN_EVERY_MS = 30_000;
const TEST_TIMEOUT_MS =
  CONNECT_TIMEOUT_MS * 2 +
  DRAIN_SETTLE_MS +
  OFFLINE_WINDOW_MS +
  CAPTURE_MS +
  30_000;

describe.skipIf(!AUTH_DIR || !existsSync(AUTH_DIR))(
  "SPC-28: WhatsApp offline notification queue",
  () => {
    it(
      "redelivers messages sent while the adapter was disconnected",
      async () => {
        const authDir = AUTH_DIR;
        if (!authDir) throw new Error("unreachable: guarded by skipIf above");

        report("\n=== PHASE 1: connect, drain any pre-existing queue ===");
        const first = await connectInstrumented(authDir);
        // Drain first, so phase 3's numbers are attributable to phase 2's messages alone rather than
        // to a backlog we inherited.
        await sleep(DRAIN_SETTLE_MS);
        printQueueSummary(first.observed);
        await first.sock.end(undefined);

        report("\n=== PHASE 2: DISCONNECTED ===");
        report(
          `>>> Send messages in WhatsApp NOW. You have ${Math.round(OFFLINE_WINDOW_MS / 1000)}s.`,
        );
        await countdown(OFFLINE_WINDOW_MS, COUNTDOWN_EVERY_MS);

        report("\n=== PHASE 3: reconnect and capture the queue ===");
        const second = await connectInstrumented(authDir);
        await sleep(CAPTURE_MS);
        await second.sock.end(undefined);

        const o = second.observed;
        printQueueSummary(o);

        const byType = countMessagesByType(o);
        const appended = byType.get("append") ?? 0;

        report("\n======== SPC-28 RESULT ========");
        report(`redelivered (append) : ${appended}`);
        report(`live (notify)        : ${byType.get("notify") ?? 0}`);
        report(
          `messaging-history.set: ${o.historySetFired} (expected false on an established session)`,
        );
        if (appended >= BAILEYS_OFFLINE_BATCH_SIZE) {
          report(
            `!! at/over Baileys' batch size (${BAILEYS_OFFLINE_BATCH_SIZE}) — compare against how many you sent`,
          );
        }
        report("===============================\n");

        // The only hard assertion: the server told us it finished replaying the offline queue.
        // Everything else is a measurement, and a run where you sent nothing is still a valid run.
        expect(o.receivedPendingNotifications).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  },
);
