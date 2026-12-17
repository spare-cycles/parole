import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AmqpPublisher, StandardEvent } from "@parole/standard";
import {
  createSocketModeClient,
  type SocketLike,
  // biome-ignore lint/style/noRestrictedImports: src/testing/ is this package's own designated test seam into its internal/ directory.
} from "../internal/socketMode.js";
// biome-ignore lint/style/noRestrictedImports: src/testing/ is this package's own designated test seam into its internal/ directory.
import { createSlackState, type SlackState } from "../internal/state.js";
// biome-ignore lint/style/noRestrictedImports: src/testing/ is this package's own designated test seam into its internal/ directory.
import { createSlackWebClient } from "../internal/webClient.js";
// biome-ignore lint/style/noRestrictedImports: src/testing/ is this package's own designated test seam into its internal/ directory.
import { connectWorkspace, type Workspace } from "../internal/workspace.js";
import {
  ALICE,
  BOB,
  channels,
  dmMessage,
  generalMessages,
  ME,
  NOW,
  TEAM,
  users,
} from "./fixtures.js";

export { createSocketModeClient };

type Json = Record<string, unknown>;
type Handler = (params: URLSearchParams) => Json;

/** A Slack Web API that answers from in-memory fixtures and counts what it was asked. */
export class FakeSlackApi {
  readonly calls: { method: string; params: URLSearchParams }[] = [];
  /** Messages per Slack channel id, any order; history and replies are derived from them. */
  readonly messages = new Map<string, Json[]>();
  /** Channels `conversations.list` returns. */
  listed: Json[] = [channels.C1, channels.G1, channels.D1, channels.notMember];
  /** Channel records by id, for conversations.info (an alias lookup may add a second key). */
  info = new Map<string, Json>();
  maxPage = 1000;
  files = new Map<string, { info: Json; body: string }>();
  private readonly handlers: Record<string, Handler>;

  constructor() {
    for (const channel of Object.values(channels)) {
      this.info.set(String(channel.id), channel);
    }
    this.messages.set(channels.C1.id, Object.values(generalMessages));
    this.messages.set(channels.D1.id, [dmMessage]);
    this.messages.set(channels.G1.id, []);
    this.handlers = {
      "auth.test": () => ({ user_id: ME, team_id: TEAM }),
      "team.info": () => ({
        team: {
          id: TEAM,
          name: "Acme",
          domain: "acme",
          icon: { image_132: "https://i/acme.png" },
        },
      }),
      "emoji.list": () => ({
        emoji: { party: "https://emoji/party.png", celebrate: "alias:party" },
      }),
      "users.info": (p) => {
        const user = users[p.get("user") ?? ""];
        if (!user) {
          throw new Error("user_not_found");
        }
        return { user };
      },
      "conversations.list": () => ({ channels: this.listed }),
      "conversations.info": (p) => {
        const channel = this.info.get(p.get("channel") ?? "");
        if (!channel) {
          throw new Error("channel_not_found");
        }
        return { channel };
      },
      "conversations.members": () => ({ members: [ME, ALICE] }),
      "conversations.history": (p) => this.history(p),
      "conversations.replies": (p) => this.replies(p),
      "reactions.get": (p) => {
        const found = this.find(
          p.get("channel") ?? "",
          p.get("timestamp") ?? "",
        );
        return { message: { reactions: found?.reactions ?? [] } };
      },
      "files.info": (p) => {
        const file = this.files.get(p.get("file") ?? "");
        if (!file) {
          throw new Error("file_not_found");
        }
        return { file: file.info };
      },
      "apps.connections.open": () => ({
        url: "wss://wss-primary.slack.test/link",
      }),
    };
  }

  private find(channel: string, ts: string): Json | undefined {
    return this.messages.get(channel)?.find((m) => m.ts === ts);
  }

  private history(p: URLSearchParams): Json {
    const oldest = Number(p.get("oldest") ?? 0);
    const latest = Number(p.get("latest") ?? Number.POSITIVE_INFINITY);
    const all = (this.messages.get(p.get("channel") ?? "") ?? [])
      .filter((m) => Number(m.ts) > oldest && Number(m.ts) < latest)
      // A thread reply that is not a broadcast never appears in channel history.
      .filter(
        (m) =>
          m.thread_ts === undefined ||
          m.thread_ts === m.ts ||
          m.subtype === "thread_broadcast",
      )
      .sort((a, b) => Number(b.ts) - Number(a.ts));
    const offset = Number(p.get("cursor") ?? 0);
    const page = all.slice(offset, offset + this.maxPage);
    const more = offset + this.maxPage < all.length;
    return {
      messages: page,
      has_more: more,
      ...(more
        ? { response_metadata: { next_cursor: String(offset + this.maxPage) } }
        : {}),
    };
  }

  private replies(p: URLSearchParams): Json {
    const root = p.get("ts") ?? "";
    const oldest = Number(p.get("oldest") ?? 0);
    const thread = (this.messages.get(p.get("channel") ?? "") ?? [])
      .filter(
        (m) => m.ts === root || (m.thread_ts === root && Number(m.ts) > oldest),
      )
      .sort((a, b) => Number(a.ts) - Number(b.ts));
    return { messages: thread, has_more: false };
  }

  callsTo(method: string): URLSearchParams[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://files.slack.test/")) {
      const file = [...this.files.values()].find(
        (f) => f.info.url_private_download === url,
      );
      return file
        ? new Response(file.body, {
            headers: { "content-type": "application/pdf" },
          })
        : new Response("", { status: 404 });
    }
    const method = url.slice(url.lastIndexOf("/") + 1);
    const params = new URLSearchParams(String(init?.body));
    this.calls.push({ method, params });
    const handler = this.handlers[method];
    if (!handler) {
      return new Response(
        JSON.stringify({ ok: false, error: "unknown_method" }),
      );
    }
    try {
      return new Response(JSON.stringify({ ok: true, ...handler(params) }));
    } catch (cause) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: String(cause instanceof Error ? cause.message : cause),
        }),
      );
    }
  };
}

export class RecordingPublisher implements AmqpPublisher {
  readonly events: StandardEvent[] = [];
  failNext = false;
  /** Fails the publish that would be event number `failAt` (0-based), once: a broker outage. */
  failAt: number | null = null;
  async publish(event: StandardEvent): Promise<void> {
    if (this.failNext || this.failAt === this.events.length) {
      this.failNext = false;
      this.failAt = null;
      throw new Error("broker unavailable");
    }
    this.events.push(event);
  }
  async close(): Promise<void> {}
}

export class FakeSocket extends EventEmitter implements SocketLike {
  readonly sent: string[] = [];
  closed = false;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.emit("close");
  }
  frame(value: unknown): void {
    this.emit("message", { toString: () => JSON.stringify(value) });
  }
}

export interface Adapter {
  api: FakeSlackApi;
  publisher: RecordingPublisher;
  workspace: Workspace;
  sockets: FakeSocket[];
  state: SlackState;
  stateDir: string;
  /** Delivers an Events API event over the socket and resolves once it was handled. */
  deliver(event: Json, eventId?: string): Promise<{ acked: boolean }>;
  errors: string[];
}

let eventCounter = 0;

/** One adapter process: its own announce sets, the shared `stateDir` and Slack. */
export async function startAdapter(options: {
  api: FakeSlackApi;
  stateDir?: string;
  backfillDays?: number;
}): Promise<Adapter> {
  const stateDir =
    options.stateDir ?? mkdtempSync(join(tmpdir(), "slack-adapter-"));
  const state = createSlackState(stateDir);
  const publisher = new RecordingPublisher();
  const sockets: FakeSocket[] = [];
  const errors: string[] = [];
  const workspace = await connectWorkspace(
    { appToken: "xapp-test", token: "xoxp-test" },
    {
      state,
      publisher,
      error: (message) => errors.push(message),
      sync: { backfillDays: options.backfillDays ?? 90, replyWindowDays: 7 },
      now: () => NOW,
      createClient: (token) =>
        createSlackWebClient({
          token,
          fetchImpl: options.api.fetchImpl,
          sleep: async () => undefined,
          now: () => 0,
        }),
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.frame({ type: "hello" }));
        return socket;
      },
    },
  );
  const deliver = async (event: Json, eventId?: string) => {
    const socket = sockets[sockets.length - 1];
    if (!socket) {
      throw new Error("adapter not started");
    }
    eventCounter += 1;
    const envelopeId = `env-${eventCounter}`;
    const before = socket.sent.length;
    const errorsBefore = errors.length;
    socket.frame({
      type: "events_api",
      envelope_id: envelopeId,
      payload: {
        team_id: TEAM,
        event_id: eventId ?? `Ev${eventCounter}`,
        event,
      },
    });
    for (
      let i = 0;
      i < 200 &&
      socket.sent.length === before &&
      errors.length === errorsBefore;
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return { acked: socket.sent.some((s) => s.includes(envelopeId)) };
  };
  return {
    api: options.api,
    publisher,
    workspace,
    sockets,
    state,
    stateDir,
    deliver,
    errors,
  };
}

/** Starts the socket and waits for the sync pass its connection triggers. */
export async function startAndSync(adapter: Adapter): Promise<void> {
  await adapter.workspace.start();
  await adapter.workspace.settled();
}

export { BOB };
