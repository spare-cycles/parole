// Watches one offline-queue drain at a time and reports whether WhatsApp handed over every MESSAGE
// it said it had queued.
//
// Baileys requests the queue one batch of 100 at a time (`<ib><offline_batch count="100"/></ib>`,
// Socket/socket.js:807) with no visible loop, so a queue longer than 100 MAY be truncated -- and
// anything past the bound would be permanently, silently gone. Whether it actually truncates is
// unknown; this is how production tells us.
//
// IT COMPARES TWO NUMBERS, AND BOTH ARE THE SERVER'S. What the server said it had queued (the
// offline_preview node's per-category `message` attr) against what it said it handed over (the
// `offline` node's `count`). It deliberately does NOT count the messages we receive: measured live,
// only 6 of an eventual 19 had been ingested by the time the `offline` node landed, because Baileys
// decrypts the queue on a detached async loop (messages-recv.js:1605 -> Utils/offline-node-
// processor.js). A detector comparing against our own ingestion count would report a large phantom
// loss on every single reconnect. Truncation is the SERVER dropping messages -- so it was always a
// question about the server's own two claims.
//
// The CLASS is pure: no I/O, no logging, no knowledge of the socket. wireOfflineQueueMonitor()
// (bottom of this file) is the impure adapter around it -- it owns the raw-node parsing and the
// operational alarm, so the whole offline-queue concern lives in this one file rather than being
// split across EventBridge.

import { childAttrs } from "./binaryNode.js";
import type { WhatsAppConnection } from "./socket.js";

export interface TruncationReport {
  // What the offline_preview node said was queued, from its per-category `message` attr.
  advertised: number;
  // What the `offline` node said the server actually handed over.
  handedOver: number;
  // advertised - handedOver. Always > 0 in a report; a surplus is not a fault (see onHandover).
  missing: number;
}

export class OfflineQueueMonitor {
  // null when no preview has been seen since the last handover -- in which case there is nothing to
  // compare against and nothing to say. An empty queue may legitimately send no preview at all, and
  // absence must never be read as "everything was truncated".
  private advertised: number | null = null;

  // The server's manifest of what it is about to redeliver, sent BEFORE the messages.
  //
  // Reads `message`, NOT `count`. On every real reconnect measured, `count` is `message + 1`
  // (12/11, 4/3 and 20/19 across three live runs), while both the `offline` node and the actual
  // delivery agree with `message`. A detector built on `count` would report a 1-message shortfall on
  // every single reconnect, forever: a permanent false alarm, and therefore an alarm nobody reads on
  // the day it is real. Do not "fix" this to use `count`; offlineQueueMonitor.test.ts pins it.
  onPreview(attrs: Record<string, string>): void {
    const raw = attrs.message;
    const parsed = raw === undefined ? Number.NaN : Number(raw);
    this.advertised = Number.isFinite(parsed) ? parsed : null;
  }

  // The `offline` node's count: the server declaring the hand-over complete. Compare, then disarm --
  // a stale expectation left armed could invent a shortfall out of a later, unrelated node.
  //
  // Returns null when the server handed over everything it advertised, and ALSO when it handed over
  // MORE. The surplus case is normal, not a fault: the `offline` node's count may be a total across
  // every category (message/receipt/notification/appdata/call/status) while `message` counts only
  // messages, so a drain carrying notifications alongside messages lands here. That asymmetry can
  // only ever make this monitor UNDER-report, never cry wolf -- which is the direction to err in.
  // An alarm that false-fires gets muted; one that occasionally stays quiet is still believed.
  onHandover(count: number): TruncationReport | null {
    const advertised = this.advertised;
    this.advertised = null;

    // !Number.isFinite(count) keeps this method TOTAL. wire() already guards a missing/NaN attr, but
    // this is a public pure state machine and NaN >= advertised is false -- without the guard a NaN
    // would sail through and produce {handedOver: NaN, missing: NaN}.
    if (advertised === null || !Number.isFinite(count) || count >= advertised) {
      return null;
    }
    return { advertised, handedOver: count, missing: advertised - count };
  }
}

function reportTruncation(report: TruncationReport | null): void {
  if (!report) {
    return;
  }
  // Loud, and deliberately so: this is the ONE thing that would make WhatsApp downtime genuinely
  // lossy. If the server really did drop these, they are gone from its side and no reconnect
  // brings them back -- the adapter cannot heal it, only report it, and gap healing
  // (fetchMessageHistory) stops being optional the day this fires for real.
  //
  // Worded as an OBSERVATION, not a conclusion, and that is deliberate. There is one benign path
  // to a shortfall: CB:ib,,offline_preview is a persistent listener, so a server driving a SECOND
  // batch just sends a second preview -- and if each batch ends with its own `offline` node, the
  // first hand-over of a multi-batch drain looks exactly like this while nothing has been lost.
  // Whether the server does that is unmeasured (Probe 2 settles it). An alarm that states a
  // certainty it cannot support is an alarm that gets muted the first time it is wrong.
  // biome-ignore lint/suspicious/noConsole: deliberate operational alarm -- see SPC-28. This is the signal the detector exists to produce.
  console.error(
    "whatsapp-adapter: offline queue shortfall — WhatsApp advertised more queued messages than it handed over in this drain. If no further offline_preview follows on this connection, the difference is permanently lost",
    report,
  );
}

// Subscribes a fresh monitor to the RAW protocol nodes carrying the two numbers. Both exist nowhere
// else: Baileys only LOGS the preview, and it reads the `offline` node's count, logs it, and throws
// it away -- all that survives into the cooked event stream is the `receivedPendingNotifications`
// boolean, which carries no figure.
//
// The monitor is a local captured by the two closures, not a field on anything: nothing outside
// these two listeners has ever read or written it (SPC-53).
export function wireOfflineQueueMonitor(connection: WhatsAppConnection): void {
  const monitor = new OfflineQueueMonitor();
  connection.onNode("CB:ib,,offline_preview", (node) => {
    const attrs = childAttrs(node, "offline_preview");
    if (attrs) {
      monitor.onPreview(attrs);
    }
  });
  connection.onNode("CB:ib,,offline", (node) => {
    const raw = childAttrs(node, "offline")?.count;
    // Called UNCONDITIONALLY, even on a malformed node. onHandover() is total -- it disarms first
    // and rejects a non-finite count itself -- so an early return here would be the one path that
    // skips the disarm, leaving a stale `advertised` armed to invent a shortfall out of some later,
    // unrelated node.
    const count = raw === undefined ? Number.NaN : Number(raw);
    reportTruncation(monitor.onHandover(count));
  });
}
