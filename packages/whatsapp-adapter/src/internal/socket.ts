import { errorMessage, nextReconnectDelayMs } from "@parole/standard";
import type { WAMessage } from "baileys";
import { DisconnectReason, makeWASocket, useMultiFileAuthState } from "baileys";
import pino from "pino";

type ForwardedEvent =
  | "messages.upsert"
  | "messages.update"
  | "messages.reaction"
  | "message-receipt.update"
  | "presence.update"
  | "groups.update"
  | "group-participants.update"
  | "connection.update"
  | "messaging-history.set";

const FORWARDED_EVENTS: readonly ForwardedEvent[] = [
  "messages.upsert",
  "messages.update",
  "messages.reaction",
  "message-receipt.update",
  "presence.update",
  "groups.update",
  "group-participants.update",
  "connection.update",
  "messaging-history.set",
];

type EventHandler = (payload: unknown) => void;
type NodeHandler = (node: unknown) => void;

interface ConnectionState {
  listeners: Map<ForwardedEvent, Set<EventHandler>>;
  nodeListeners: Map<string, Set<NodeHandler>>;
  socketFactory: SocketFactory;
  stopped: boolean;
  currentSocket: RawWhatsAppSocket | null;
  // True from the first scheduleReconnect() call in a reconnect chain until it ends (success or
  // stop()) — the in-flight guard that stops a second close event arriving mid-backoff (or
  // mid-connect) from spawning an overlapping chain.
  reconnecting: boolean;
  // The CURRENTLY pending backoff timer, if any — tracked separately from `reconnecting` so
  // stop() can cancel it directly instead of waiting out a delay that will never reconnect
  // anywhere real.
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempts: number;
}

function isReconnectableDisconnect(
  payload: unknown,
): { reconnect: boolean } | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  if (!("connection" in payload) || payload.connection !== "close") {
    return null;
  }
  if (!("lastDisconnect" in payload)) {
    return { reconnect: true };
  }
  const { lastDisconnect } = payload;
  if (
    typeof lastDisconnect !== "object" ||
    lastDisconnect === null ||
    !("error" in lastDisconnect)
  ) {
    return { reconnect: true };
  }
  const { error } = lastDisconnect;
  if (typeof error !== "object" || error === null || !("output" in error)) {
    return { reconnect: true };
  }
  const { output } = error;
  if (
    typeof output !== "object" ||
    output === null ||
    !("statusCode" in output)
  ) {
    return { reconnect: true };
  }
  return { reconnect: output.statusCode !== DisconnectReason.loggedOut };
}

function dispatch(
  state: ConnectionState,
  event: ForwardedEvent,
  payload: unknown,
): void {
  for (const handler of state.listeners.get(event) ?? []) {
    handler(payload);
  }
}

function dispatchNode(
  state: ConnectionState,
  event: string,
  node: unknown,
): void {
  for (const handler of state.nodeListeners.get(event) ?? []) {
    handler(node);
  }
}

// Starts a reconnect chain, guarded so a second close event arriving mid-backoff (or
// mid-connect) can't spawn an overlapping chain — see ConnectionState.reconnecting.
function scheduleReconnect(state: ConnectionState): void {
  if (state.reconnecting) {
    return;
  }
  state.reconnecting = true;
  armReconnectTimer(state);
}

// Arms one backoff wait, then attempts to connect. connectOnce() never rejects (it catches and
// broadcasts its own failures) and gives a failed reconnect attempt no `connection.update` from
// a real socket to re-trigger handleConnectionUpdate — so this chain keeps itself alive by
// re-arming on failure, until either an attempt succeeds (state.currentSocket is set) or stop()
// ends the chain.
function armReconnectTimer(state: ConnectionState): void {
  const delayMs = nextReconnectDelayMs(state.reconnectAttempts);
  state.reconnectAttempts += 1;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.stopped) {
      state.reconnecting = false;
      return;
    }
    // connectOnce() never rejects (it catches and broadcasts its own failures), so this is a
    // deliberately unhandled fire-and-forget — .finally() just re-arms the next backoff attempt.
    void connectOnce(state).finally(() => {
      if (state.stopped || state.currentSocket !== null) {
        state.reconnecting = false;
        return;
      }
      armReconnectTimer(state);
    });
  }, delayMs);
}

// Extracted from connectOnce's event handler to keep each function under the cognitive-complexity
// limit. Decides — on a `connection.update` — whether to silently reconnect, surface an
// authRequired transition, or do nothing (deliberate shutdown / not a close).
function handleConnectionUpdate(
  state: ConnectionState,
  payload: unknown,
): void {
  const decision = isReconnectableDisconnect(payload);
  if (decision === null || state.stopped) {
    return;
  }
  if (decision.reconnect) {
    // The just-closed socket is dead; null it out now so armReconnectTimer's success check
    // (state.currentSocket !== null) can't mistake this stale reference for a successful retry,
    // and so sendMessage() correctly rejects while no connection is live.
    state.currentSocket = null;
    scheduleReconnect(state);
    return;
  }
  if (typeof payload === "object" && payload !== null) {
    dispatch(state, "connection.update", { ...payload, authRequired: true });
  }
}

function registerSocketEvents(
  state: ConnectionState,
  socket: RawWhatsAppSocket,
): void {
  for (const event of FORWARDED_EVENTS) {
    socket.ev.on(event, (payload) => {
      dispatch(state, event, payload);
      if (event === "connection.update") {
        handleConnectionUpdate(state, payload);
      }
    });
  }
  // Per socket, not per connection. This runs again on every reconnect (connectOnce ->
  // registerSocketEvents), and it must: a node listener bound once to the FIRST socket would go
  // permanently deaf the moment that socket died, and the offline-queue detector would silently
  // stop working after the first reconnect -- the exact event it exists to observe.
  for (const event of state.nodeListeners.keys()) {
    socket.ws.on(event, (node) => {
      dispatchNode(state, event, node);
    });
  }
}

async function connectOnce(state: ConnectionState): Promise<void> {
  try {
    const socket = await state.socketFactory();
    if (state.stopped) {
      // stop() ran while this factory call was in flight — its own currentSocket snapshot was
      // still null, so it had nothing to end. Don't adopt this socket into a stopped
      // connection; close it immediately instead of leaking it.
      await socket.end(undefined).catch(() => undefined);
      return;
    }
    state.currentSocket = socket;
    state.reconnectAttempts = 0;
    registerSocketEvents(state, socket);
  } catch (cause) {
    // A failure to establish the socket at all (not a close of an already-open one) has no
    // `connection.update` event of its own — without this, it would be an unhandled rejection
    // and the spec's "every transition is broadcast, never silently dark" requirement would be
    // violated for this specific failure mode. No auto-retry here (unlike an established
    // connection's close/reconnect): a hard failure to connect at all is left for an operator to
    // notice via this broadcast and restart the adapter, rather than retrying an unknown failure forever.
    dispatch(state, "connection.update", {
      connection: "close",
      error: true,
      detail: errorMessage(cause),
    });
  }
}

export interface RawWhatsAppSocket {
  // Method-signature style (not property style) is deliberate: TypeScript checks method
  // parameters bivariantly, which is what lets the real Baileys socket — whose `ev.on` is
  // `<T extends keyof BaileysEventMap>(event: T, ...)` and whose `sendMessage` takes a narrow
  // `AnyMessageContent` — be assignable to this narrow `(event: string, ...)` / `content: unknown`
  // seam without an `as`-cast (banned by the GritQL plugin). Property style makes the parameters
  // contravariant under `strictFunctionTypes` and breaks `createBaileysSocketFactory`'s assignment.
  // Biome's `useConsistentMethodSignatures` flags this as a (non-blocking) info; that is accepted
  // here as the price of a cast-free, type-checking Baileys seam.
  ev: { on(event: string, handler: (payload: unknown) => void): void };
  // The RAW protocol-node seam, alongside the cooked `ev` one. It exists because the offline
  // queue's counts are not in Baileys' event stream at all: Baileys only LOGS the `offline_preview`
  // node (Socket/socket.js:802), and the matching `offline` node reaches `ev` as nothing but a
  // boolean (`receivedPendingNotifications`) -- socket.js:829 reads the node's count, logs it, and
  // throws it away. Numbers on the wire or nowhere.
  //
  // Baileys' real `ws` is a WebSocketClient (an EventEmitter), whose `on` is
  // `(eventName: string | symbol, listener: (...args: any[]) => void) => this`. It satisfies this
  // narrow seam with no `as`-cast, which is what keeps createBaileysSocketFactory cast-free.
  ws: { on(event: string, handler: (node: unknown) => void): void };
  sendMessage(jid: string, content: unknown): Promise<unknown>;
  // Baileys' own signature is `(jid: string) => Promise<GroupMetadata>`, where GroupMetadata has
  // `subject: string` and `participants: GroupParticipant[]` (each a Contact, so each has `id`).
  // Narrowed here to only the two fields this adapter reads; the real socket stays assignable
  // (string -> string | undefined, GroupParticipant[] -> { id: string }[]) with no cast.
  groupMetadata(
    jid: string,
  ): Promise<{ subject?: string; participants: { id: string }[] }>;
  // Requests the phone re-upload media WhatsApp's CDN has since expired (verified against the
  // installed baileys@7.0.0-rc13 package: lib/Socket/messages-send.d.ts). Real signature is
  // `(message: WAMessage) => Promise<WAMessage>` — used directly here, unlike this interface's
  // other narrowed methods, because WAMessage is protobuf-generated with every field optional at
  // every level (down to key.id/key.remoteJid), so a hand-narrowed type requiring any field would
  // not be assignable FROM the real return type without an `as`-cast (banned) — the real type is
  // simplest AND safest here, not a shortcut.
  updateMediaMessage(message: WAMessage): Promise<WAMessage>;
  end(error: Error | undefined): Promise<void>;
}

export type SocketFactory = () => Promise<RawWhatsAppSocket>;

export interface WhatsAppConnection {
  onEvent: (event: ForwardedEvent, handler: (payload: unknown) => void) => void;
  // Subscribe to a RAW protocol node (e.g. "CB:ib,,offline_preview"). Must be called BEFORE
  // start(): registerSocketEvents binds only the events present in nodeListeners at the moment a
  // socket is adopted, so a listener added later would not be bound until the next reconnect.
  // (EventBridge satisfies this: WhatsAppBackend constructs it -- and its wire() runs -- before
  // server.ts calls connection.start().)
  onNode: (event: string, handler: (node: unknown) => void) => void;
  sendMessage: (jid: string, content: unknown) => Promise<void>;
  // The only way to learn who is in a group: Baileys' synced Chat objects carry no participant
  // roster (it lives on GroupMetadata, a separate sync), and group-participants.update only ever
  // reports FUTURE membership changes.
  groupMetadata: (
    jid: string,
  ) => Promise<{ subject?: string; participants: { id: string }[] }>;
  // See RawWhatsAppSocket.updateMediaMessage above — same signature, same reasoning for using the
  // real WAMessage type instead of a narrowed one.
  updateMediaMessage: (message: WAMessage) => Promise<WAMessage>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export function createWhatsAppConnection(
  socketFactory: SocketFactory,
): WhatsAppConnection {
  const state: ConnectionState = {
    listeners: new Map(),
    nodeListeners: new Map(),
    socketFactory,
    stopped: false,
    currentSocket: null,
    reconnecting: false,
    reconnectTimer: null,
    reconnectAttempts: 0,
  };

  return {
    onEvent(event, handler) {
      const set = state.listeners.get(event) ?? new Set();
      set.add(handler);
      state.listeners.set(event, set);
    },
    onNode(event, handler) {
      const set = state.nodeListeners.get(event) ?? new Set();
      set.add(handler);
      state.nodeListeners.set(event, set);
    },
    async sendMessage(jid, content) {
      if (state.currentSocket === null) {
        throw new Error("WhatsApp connection not started");
      }
      await state.currentSocket.sendMessage(jid, content);
    },
    async groupMetadata(jid) {
      if (state.currentSocket === null) {
        throw new Error("WhatsApp connection not started");
      }
      return await state.currentSocket.groupMetadata(jid);
    },
    async updateMediaMessage(message) {
      if (state.currentSocket === null) {
        throw new Error("WhatsApp connection not started");
      }
      return await state.currentSocket.updateMediaMessage(message);
    },
    async start() {
      await connectOnce(state);
    },
    async stop() {
      state.stopped = true;
      state.reconnecting = false;
      if (state.reconnectTimer !== null) {
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = null;
      }
      // Distinguishes a deliberate shutdown from a reconnect/error — otherwise 'disconnected' is a
      // state StandardEvent's connection.status schema defines (Task 3) but nothing ever reaches.
      dispatch(state, "connection.update", {
        connection: "close",
        disconnected: true,
      });
      const socket = state.currentSocket;
      state.currentSocket = null;
      if (socket) {
        // Actually tears down the underlying WebSocket — without this, stop() only stopped
        // forwarding events; the real connection to WhatsApp's servers stayed open indefinitely.
        await socket.end(undefined).catch(() => undefined);
      }
    },
  };
}

export interface BaileysSocketOverrides {
  // Lets a test point Baileys at an address that refuses the connection immediately, instead of
  // reaching WhatsApp's real infrastructure with disposable/unpaired credentials on every run —
  // see SPC-35. Undefined in production, where Baileys' own default (WhatsApp's real servers) applies.
  waWebSocketUrl?: string;
}

export function createBaileysSocketFactory(
  authDir: string,
  overrides: BaileysSocketOverrides = {},
): SocketFactory {
  return async () => {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const socket = makeWASocket({
      auth: state,
      logger: pino({ level: "silent" }),
      ...overrides,
    });
    socket.ev.on("creds.update", saveCreds);
    return socket;
  };
}
