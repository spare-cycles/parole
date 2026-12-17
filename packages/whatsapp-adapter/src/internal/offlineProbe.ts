import { makeWASocket, useMultiFileAuthState } from "baileys";
import pino from "pino";
import { childAttrs, isRecord } from "./binaryNode.js";

// Shared instrumentation for the SPC-28 offline-queue experiments. Not production code and not in
// tsup's entry graph (tsup.config.json builds src/server.ts only), so it never ships — it exists so
// the four *.manual.test.ts probes don't each re-implement the same socket wiring. (Not a bundle-size
// concern: production code already imports `baileys`/`pino` via socket.ts, and tsup externalizes
// both rather than bundling them. The reason to keep this out of the entry graph is that it's ~200
// lines of probe-only code plus a `console.log`-based `report()` sink with no business in the server
// bundle.)
//
// It hooks the RAW protocol nodes via sock.ws, not the cooked Baileys event stream. The offline
// queue's counts exist only there: `offline_preview` is merely logged by Baileys, and the `offline`
// node's count surfaces as nothing but a boolean. Everything we know about the queue's size comes
// off the wire or not at all.

// The batch size Baileys asks the server for, once, per offline_preview (Socket/socket.js:807).
// The open question these probes exist to settle is whether the server keeps sending previews to
// drive further batches, or simply truncates here.
export const BAILEYS_OFFLINE_BATCH_SIZE = 100;

export const CONNECT_TIMEOUT_MS = 30_000;
// Long enough for the server to finish handing over a drained queue before we read the numbers.
export const DRAIN_SETTLE_MS = 10_000;

export type Socket = ReturnType<typeof makeWASocket>;

export interface UpsertObservation {
  type: string;
  ids: string[];
}

export interface Observed {
  // The offline_preview node's full attrs, verbatim. Deliberately the WHOLE record rather than a
  // parsed count: the node carries a per-category manifest (message/receipt/notification/appdata/
  // call/status) and which category a probe cares about differs per probe.
  //
  // Empty when the server sent no preview at all — which is itself a finding, and the case every
  // production reconnect with an empty queue will take.
  previewAttrs: Record<string, string>[];
  // The `offline` node's count: how many the server says it ACTUALLY handed over. Comparing this
  // against the preview's advertised total is the truncation test, and it needs no counting of
  // received events at all.
  offlineNodeCount: number | null;
  upserts: UpsertObservation[];
  historySetFired: boolean;
  receivedPendingNotifications: boolean;
  // App-state traffic (archive/pin/mute/read), which the preview counts under `appdata`.
  appStateEventCount: number;
}

export function emptyObservations(): Observed {
  return {
    previewAttrs: [],
    offlineNodeCount: null,
    upserts: [],
    historySetFired: false,
    receivedPendingNotifications: false,
    appStateEventCount: 0,
  };
}

// biome-ignore lint/suspicious/noConsole: these probes exist to print measurements; the report IS the deliverable.
export const report = (line: string): void => console.log(line);

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Counts down out loud, so a long offline window doesn't look like a hang.
export async function countdown(
  totalMs: number,
  everyMs: number,
): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(everyMs, remaining);
    // biome-ignore lint/performance/noAwaitInLoops: a countdown is sequential by definition.
    await sleep(step);
    remaining -= step;
    if (remaining > 0) {
      report(`    ...${Math.round(remaining / 1000)}s left`);
    }
  }
}

function idOf(message: unknown): string {
  if (!isRecord(message)) return "?";
  const { key } = message;
  if (isRecord(key) && typeof key.id === "string") return key.id;
  return "?";
}

function instrumentProtocolNodes(sock: Socket, observed: Observed): void {
  sock.ws.on("CB:ib,,offline_preview", (node: unknown) => {
    const attrs = childAttrs(node, "offline_preview");
    if (attrs) observed.previewAttrs.push(attrs);
  });
  sock.ws.on("CB:ib,,offline", (node: unknown) => {
    const attrs = childAttrs(node, "offline");
    const count = attrs?.count;
    observed.offlineNodeCount = count === undefined ? null : Number(count);
  });
}

function instrumentEvents(sock: Socket, observed: Observed): void {
  sock.ev.on("messages.upsert", (payload: unknown) => {
    if (!isRecord(payload) || !Array.isArray(payload.messages)) return;
    observed.upserts.push({
      type: typeof payload.type === "string" ? payload.type : "<none>",
      ids: payload.messages.map(idOf),
    });
  });
  sock.ev.on("messaging-history.set", () => {
    observed.historySetFired = true;
  });
  // App-state sync — what the preview counts under `appdata`. Archiving, pinning, muting and
  // marking-read on the phone all land here. Registered one by one rather than over a list of event
  // names: Baileys types ev.on against a literal union, and widening it back would need an `as`
  // cast, which biome-plugins/no-as-cast.grit bans outside *.test.ts.
  const countAppState = (payload: unknown[]): void => {
    observed.appStateEventCount += payload.length;
  };
  sock.ev.on("chats.update", countAppState);
  sock.ev.on("chats.upsert", countAppState);
  sock.ev.on("chats.delete", countAppState);
}

function waitForOpen(sock: Socket, observed: Observed): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    sock.ev.on("connection.update", (update) => {
      if (update.receivedPendingNotifications === true) {
        observed.receivedPendingNotifications = true;
      }
      if (update.connection === "open") resolve();
      if (update.connection === "close") {
        reject(
          new Error(
            `connection closed: ${String(update.lastDisconnect?.error?.message)}`,
          ),
        );
      }
    });
  });
}

// Opens a real socket against a paired auth dir and instruments it. Resolves once the connection is
// open; the caller then waits out whatever capture window it wants before reading `observed`.
export async function connectInstrumented(
  authDir: string,
): Promise<{ sock: Socket; observed: Observed }> {
  const observed = emptyObservations();
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: process.env.WA_PROBE_LOG_LEVEL ?? "silent" }),
  });
  sock.ev.on("creds.update", saveCreds);

  instrumentProtocolNodes(sock, observed);
  instrumentEvents(sock, observed);

  const timeout = sleep(CONNECT_TIMEOUT_MS).then(() => {
    throw new Error("timed out waiting for connection: open");
  });
  await Promise.race([waitForOpen(sock, observed), timeout]);
  return { sock, observed };
}

export function countMessagesByType(observed: Observed): Map<string, number> {
  const byType = new Map<string, number>();
  for (const upsert of observed.upserts) {
    byType.set(upsert.type, (byType.get(upsert.type) ?? 0) + upsert.ids.length);
  }
  return byType;
}

// The two numbers the truncation question actually turns on: what the server ADVERTISED as pending,
// and what it then said it HANDED OVER. If they diverge at the batch bound, the queue truncates —
// and this needs no counting of received events at all.
export function printQueueSummary(observed: Observed): void {
  report("");
  report("--- offline queue ---");
  if (observed.previewAttrs.length === 0) {
    report("offline_preview   : NONE SENT BY SERVER");
  }
  for (const attrs of observed.previewAttrs) {
    report(`offline_preview   : ${JSON.stringify(attrs)}`);
  }
  report(
    `offline node count: ${String(observed.offlineNodeCount)}  (what the server says it handed over)`,
  );
  report(`receivedPendingNfs: ${observed.receivedPendingNotifications}`);
  for (const [type, count] of countMessagesByType(observed)) {
    report(`messages type=${type}: ${count}`);
  }
  report(`app-state events  : ${observed.appStateEventCount}`);
  report(`messaging-history : ${observed.historySetFired}`);
}
