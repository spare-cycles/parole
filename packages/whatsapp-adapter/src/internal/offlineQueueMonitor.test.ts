import { describe, expect, it, vi } from "vitest";
import {
  OfflineQueueMonitor,
  wireOfflineQueueMonitor,
} from "./offlineQueueMonitor.js";
import type { WhatsAppConnection } from "./socket.js";

// A real preview node's attrs, as measured on the wire. Note count === message + 1 — that is not a
// typo, it is the observed behaviour (12/11, 4/3, 20/19 across three live runs), and it is the whole
// reason this monitor reads `message`.
function preview(message: number): Record<string, string> {
  return {
    count: String(message + 1),
    message: String(message),
    receipt: "0",
    notification: "0",
    appdata: "0",
    call: "0",
    status: "0",
  };
}

describe("OfflineQueueMonitor", () => {
  it("stays silent when the server hands over everything it advertised", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview(preview(19));
    expect(monitor.onHandover(19)).toBeNull();
  });

  // THE regression test. A monitor that compared against the preview's `count` (20) instead of its
  // `message` (19) would report `missing: 1` here — on a reconnect where nothing whatsoever was
  // lost. It would do that on every reconnect, forever. If this test ever fails, the comparison has
  // been "fixed" to use the obvious-looking field, and the detector has become a permanent false
  // alarm — the kind that gets muted, and then ignored on the day it is real.
  it("does NOT warn when count is message + 1 — that is every real preview", () => {
    const monitor = new OfflineQueueMonitor();
    const attrs = preview(19);
    expect(attrs.count).toBe("20");
    monitor.onPreview(attrs);
    expect(monitor.onHandover(19)).toBeNull();
  });

  it("reports the shortfall when the server hands over fewer than it advertised", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview(preview(150));
    expect(monitor.onHandover(100)).toEqual({
      advertised: 150,
      handedOver: 100,
      missing: 50,
    });
  });

  it("stays silent when the server sent no preview at all", () => {
    const monitor = new OfflineQueueMonitor();
    // An empty queue may produce no preview node. Absence must mean "nothing was pending" — never
    // "everything was truncated".
    expect(monitor.onHandover(0)).toBeNull();
  });

  it("stays silent on an empty queue that DOES preview, with message: 0", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview(preview(0));
    expect(monitor.onHandover(0)).toBeNull();
  });

  it("never reports a negative shortfall when MORE is handed over than advertised", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview(preview(3));
    // Normal, not a fault: the `offline` node's count may be a total across every category, while
    // `message` counts only messages. A surplus therefore proves nothing was lost, not that
    // something went wrong.
    expect(monitor.onHandover(7)).toBeNull();
  });

  it("resets between reconnects — one drain never bleeds into the next", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview(preview(3));
    expect(monitor.onHandover(3)).toBeNull();

    // Second reconnect. If the expectation had not been cleared by the first handover, the monitor
    // would still be armed with `3` and this drain's real 2-message shortfall could be misread.
    monitor.onPreview(preview(4));
    expect(monitor.onHandover(2)).toEqual({
      advertised: 4,
      handedOver: 2,
      missing: 2,
    });
  });

  it("ignores a preview whose message attr is absent", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview({ count: "5" });
    expect(monitor.onHandover(0)).toBeNull();
  });

  it("ignores a preview whose message attr is unparseable", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview({ count: "5", message: "many" });
    expect(monitor.onHandover(0)).toBeNull();
  });

  // The multi-batch case. `CB:ib,,offline_preview` is a persistent listener, so a server that wants
  // to drive a second batch just sends a second preview — and that is the ONLY way a >100 queue
  // could ever fully drain. Last preview wins, so the monitor is armed with THIS batch's number, not
  // a stale one from the previous batch. (What it must never do is compare batch 2's hand-over
  // against batch 1's advertisement.)
  it("keeps only the latest preview when two arrive before a handover", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview(preview(150));
    monitor.onPreview(preview(50));
    expect(monitor.onHandover(50)).toBeNull();
  });

  // Disarming on handover is what stops a stale expectation firing later. Without it, a second
  // `offline` node on the same connection (or a spurious one) would re-evaluate the PREVIOUS
  // preview's number and could invent a shortfall out of nothing.
  it("a second handover with no new preview reports nothing", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview(preview(2));
    expect(monitor.onHandover(2)).toBeNull();
    expect(monitor.onHandover(0)).toBeNull();
  });

  // Pins onHandover's totality. `NaN >= advertised` is FALSE, so without the !Number.isFinite guard
  // a NaN sails straight through the shortfall check and lands in a report as
  // {handedOver: NaN, missing: NaN} -- an alarm carrying no information, fired on no evidence. The
  // caller guards the attr too, but this class is public and pure, and every other correctness
  // property here is pinned by a test; this one was not, so removing the guard left all 11 green.
  it("stays silent when the handover count is not a finite number", () => {
    const monitor = new OfflineQueueMonitor();
    monitor.onPreview(preview(19));
    expect(monitor.onHandover(Number.NaN)).toBeNull();
  });
});

// The impure half: raw-node parsing plus the alarm. It used to be two private methods and a field
// on EventBridge (SPC-53); nothing outside these two listeners ever touched the monitor.
describe("wireOfflineQueueMonitor", () => {
  function makeConnection(): {
    connection: WhatsAppConnection;
    emitNode: (event: string, node: unknown) => void;
  } {
    const nodeHandlers = new Map<string, ((node: unknown) => void)[]>();
    const connection: WhatsAppConnection = {
      onEvent: () => {},
      onNode: (event, handler) => {
        const list = nodeHandlers.get(event) ?? [];
        list.push(handler);
        nodeHandlers.set(event, list);
      },
      sendMessage: vi.fn(async () => {}),
      groupMetadata: vi.fn(async () => ({
        subject: undefined,
        participants: [],
      })),
      updateMediaMessage: vi.fn(async (m) => m),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    return {
      connection,
      emitNode: (event, node) => {
        for (const h of nodeHandlers.get(event) ?? []) h(node);
      },
    };
  }

  function previewNode(message: number): unknown {
    return {
      tag: "ib",
      content: [
        {
          tag: "offline_preview",
          attrs: { count: String(message + 1), message: String(message) },
        },
      ],
    };
  }

  function offlineNode(attrs: Record<string, string>): unknown {
    return { tag: "ib", content: [{ tag: "offline", attrs }] };
  }

  // THE reason the `offline` listener has no early return on a missing/unparseable count. onHandover
  // is what disarms the monitor, so skipping the call on a malformed node is the one path that
  // leaves a stale `advertised` armed -- and the next `offline` node on that connection then gets
  // compared against a number from a drain that already ended, inventing a shortfall out of nothing.
  it("still disarms on a malformed offline node, so a later node cannot fire a stale alarm", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { connection, emitNode } = makeConnection();
      wireOfflineQueueMonitor(connection);

      emitNode("CB:ib,,offline_preview", previewNode(150));
      // No `count` attr at all: nothing to compare, and nothing IS reported for this node...
      emitNode("CB:ib,,offline", offlineNode({}));
      expect(errorSpy).not.toHaveBeenCalled();

      // ...but the expectation must be gone. A second, unrelated hand-over of 0 would otherwise be
      // measured against the 150 above and reported as a 150-message loss.
      emitNode("CB:ib,,offline", offlineNode({ count: "0" }));

      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("reports a real shortfall through the console sink", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { connection, emitNode } = makeConnection();
      wireOfflineQueueMonitor(connection);

      emitNode("CB:ib,,offline_preview", previewNode(150));
      emitNode("CB:ib,,offline", offlineNode({ count: "100" }));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("offline queue shortfall"),
        { advertised: 150, handedOver: 100, missing: 50 },
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
