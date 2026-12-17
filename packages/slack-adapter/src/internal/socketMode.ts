import {
  createSleepers,
  type ErrorSink,
  nextReconnectDelayMs,
} from "@parole/standard";
import { SocketEnvelope } from "./slackTypes.js";

// Slack requires an acknowledgement within 3 s; past that it redelivers on its own, so a handler
// that has not finished by then is simply not acknowledged.
export const ACK_DEADLINE_MS = 3_000;

/** The slice of `ws`'s WebSocket this client uses, so tests can drive it without a network. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  on(event: "message", listener: (data: { toString(): string }) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
}

export type SocketModeState = "connected" | "disconnected";

export interface SocketModeOptions {
  /** `apps.connections.open`: a fresh single-use WebSocket URL. */
  openUrl(): Promise<string>;
  createSocket(url: string): SocketLike;
  /**
   * Called with the `events_api` payload. Resolving means the event reached the publisher's confirm;
   * only then is the envelope acknowledged. Rejecting leaves it unacknowledged (Slack redelivers).
   */
  onEventsApi(payload: unknown): Promise<void>;
  onState(state: SocketModeState): void;
  error: ErrorSink;
}

export interface SocketModeClient {
  start(): Promise<void>;
  stop(): Promise<void>;
}

function timeoutAfter(ms: number): Promise<"timeout"> {
  return new Promise((resolve) => {
    setTimeout(() => resolve("timeout"), ms).unref();
  });
}

export function createSocketModeClient(
  options: SocketModeOptions,
): SocketModeClient {
  const sleepers = createSleepers();
  let primary: SocketLike | null = null;
  let closing = false;

  // Resolves once Slack's `hello` arrives; rejects if the socket dies first.
  function connectOne(): Promise<SocketLike> {
    return new Promise((resolve, reject) => {
      options
        .openUrl()
        .then((url) => {
          const socket = options.createSocket(url);
          let greeted = false;
          socket.on("message", (data) => {
            void handleFrame(socket, data.toString(), () => {
              greeted = true;
              resolve(socket);
            });
          });
          socket.on("error", (error) => {
            options.error("slack-adapter: socket error", error);
          });
          socket.on("close", () => {
            if (!greeted) {
              reject(new Error("socket closed before hello"));
              return;
            }
            if (socket === primary) {
              primary = null;
              options.onState("disconnected");
              void reconnectLoop();
            }
          });
        })
        .catch(reject);
    });
  }

  async function handleFrame(
    socket: SocketLike,
    raw: string,
    onHello: () => void,
  ): Promise<void> {
    let envelope: SocketEnvelope;
    try {
      envelope = SocketEnvelope.parse(JSON.parse(raw));
    } catch (cause) {
      options.error("slack-adapter: unparseable socket frame", cause);
      return;
    }
    if (envelope.type === "hello") {
      onHello();
      return;
    }
    if (envelope.type === "disconnect") {
      // Open the replacement before closing this one, so no event falls between them.
      void replace(socket);
      return;
    }
    if (envelope.type !== "events_api" || envelope.envelope_id === undefined) {
      return;
    }
    const envelopeId = envelope.envelope_id;
    try {
      const outcome = await Promise.race([
        options.onEventsApi(envelope.payload).then((): "done" => "done"),
        timeoutAfter(ACK_DEADLINE_MS),
      ]);
      if (outcome === "done") {
        socket.send(JSON.stringify({ envelope_id: envelopeId }));
      }
    } catch (cause) {
      options.error("slack-adapter: event not acknowledged", cause);
    }
  }

  async function replace(old: SocketLike): Promise<void> {
    try {
      const next = await connectOne();
      if (closing || old !== primary) {
        next.close();
        return;
      }
      primary = next;
      old.close();
    } catch (cause) {
      options.error("slack-adapter: socket replacement failed", cause);
    }
  }

  let reconnecting = false;
  async function reconnectLoop(): Promise<void> {
    if (reconnecting) {
      return;
    }
    reconnecting = true;
    try {
      for (let attempt = 0; !closing && primary === null; attempt += 1) {
        try {
          primary = await connectOne();
          options.onState("connected");
        } catch (cause) {
          options.error("slack-adapter: socket connect failed", cause);
          await sleepers.sleep(nextReconnectDelayMs(attempt));
        }
      }
    } finally {
      reconnecting = false;
    }
  }

  return {
    async start() {
      await reconnectLoop();
    },
    async stop() {
      closing = true;
      sleepers.cancelAll();
      const socket = primary;
      primary = null;
      socket?.close();
    },
  };
}
