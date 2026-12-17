import { createSleepers, nextReconnectDelayMs } from "@parole/standard";
import { z } from "zod";

/**
 * One frame the server pushes. `data` values such as `post` are JSON-encoded strings; the event
 * handlers parse those a second time with their own schemas (spec §5).
 */
export const WsEventFrame = z.object({
  event: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
  broadcast: z
    .object({
      channel_id: z.string().default(""),
      team_id: z.string().default(""),
      user_id: z.string().default(""),
    })
    .partial()
    .default({}),
  seq: z.number().int(),
});
export type WsEventFrame = z.infer<typeof WsEventFrame>;

/** The minimal socket surface the client drives; `ws`'s WebSocket satisfies it. */
export interface SocketLike {
  onMessage(listener: (raw: string) => void): void;
  onClose(listener: () => void): void;
  onError(listener: (error: Error) => void): void;
  terminate(): void;
}

export type SocketFactory = (
  url: string,
  headers: Record<string, string>,
) => SocketLike;

export interface WsClientListener {
  /**
   * Called once per `hello`. `resumed` is true when the server accepted the previous
   * `connection_id` and replays what was missed. Catch-up runs either way: the replay buffer is
   * bounded, so resume only makes a gap cheaper, never closes it (spec §5.2).
   */
  onConnected(resumed: boolean): void;
  onDisconnected(): void;
  onEvent(frame: WsEventFrame): void;
  onUnparsable(raw: string, cause: unknown): void;
}

/**
 * The live socket to one Mattermost server: Bearer auth on upgrade, resume with
 * `connection_id` + `sequence_number`, and the repo's shared reconnect backoff.
 */
export class MattermostWsClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly factory: SocketFactory;
  private readonly listener: WsClientListener;
  private readonly sleepers = createSleepers();
  private socket: SocketLike | null = null;
  private connectionId = "";
  // The next sequence number the server will send: last seen `seq` + 1. Sent back on reconnect so
  // the server can replay from it.
  private nextSeq = 0;
  private closing = false;
  private attempt = 0;

  constructor(options: {
    baseUrl: string;
    token: string;
    factory: SocketFactory;
    listener: WsClientListener;
  }) {
    this.baseUrl = options.baseUrl;
    this.token = options.token;
    this.factory = options.factory;
    this.listener = options.listener;
  }

  start(): void {
    this.open();
  }

  stop(): void {
    this.closing = true;
    this.sleepers.cancelAll();
    this.socket?.terminate();
    this.socket = null;
  }

  private open(): void {
    const wsBase = this.baseUrl.replace(/^http/, "ws");
    const params = new URLSearchParams();
    if (this.connectionId) {
      params.set("connection_id", this.connectionId);
      params.set("sequence_number", String(this.nextSeq));
    }
    const query = params.size > 0 ? `?${params.toString()}` : "";
    const previousConnectionId = this.connectionId;
    const socket = this.factory(`${wsBase}/api/v4/websocket${query}`, {
      Authorization: `Bearer ${this.token}`,
    });
    this.socket = socket;
    let ended = false;
    const end = () => {
      if (ended) {
        return;
      }
      ended = true;
      if (this.socket === socket) {
        this.socket = null;
      }
      this.listener.onDisconnected();
      void this.reconnect();
    };
    socket.onMessage((raw) => {
      this.handleMessage(raw, previousConnectionId);
    });
    socket.onClose(end);
    socket.onError(end);
  }

  private handleMessage(raw: string, previousConnectionId: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (cause) {
      this.listener.onUnparsable(raw, cause);
      return;
    }
    // Replies to our own requests (`seq_reply`) carry no `event`; nothing here sends requests.
    if (typeof json !== "object" || json === null || !("event" in json)) {
      return;
    }
    const parsed = WsEventFrame.safeParse(json);
    if (!parsed.success) {
      this.listener.onUnparsable(raw, parsed.error);
      return;
    }
    const frame = parsed.data;
    this.nextSeq = frame.seq + 1;
    if (frame.event === "hello") {
      this.attempt = 0;
      const connectionId = frame.data.connection_id;
      const resumed =
        previousConnectionId !== "" &&
        typeof connectionId === "string" &&
        connectionId === previousConnectionId;
      if (typeof connectionId === "string") {
        this.connectionId = connectionId;
      }
      this.listener.onConnected(resumed);
    }
    this.listener.onEvent(frame);
  }

  private async reconnect(): Promise<void> {
    if (this.closing) {
      return;
    }
    await this.sleepers.sleep(nextReconnectDelayMs(this.attempt));
    this.attempt++;
    if (this.closing) {
      return;
    }
    this.open();
  }
}
