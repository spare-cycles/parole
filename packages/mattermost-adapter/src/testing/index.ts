// biome-ignore-all lint/style/noRestrictedImports: testing/ is this package's own designated test seam into its own internal/ directory.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StandardEvent } from "@parole/standard";
import { MattermostApi } from "../internal/api.js";
import { RateLimiter } from "../internal/rateLimiter.js";
import { RestTransport } from "../internal/restClient.js";
import type { ServerState, StateStore } from "../internal/stateStore.js";
import type { SocketFactory, SocketLike } from "../internal/wsClient.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
}

interface Rec {
  id: string;
  [key: string]: unknown;
}

/** The slice of a Mattermost server's data the fake answers REST calls from. */
export interface FakeServerData {
  users: Rec[];
  teams: Rec[];
  channels: Rec[];
  posts: Record<string, Rec[]>;
  customEmoji: Record<string, unknown>;
  membersMeRoles: string;
  rolePermissions: Record<string, string[]>;
  files: Record<string, Buffer>;
}

export function loadFakeServerData(): FakeServerData {
  return {
    users: fixture<Rec[]>("users"),
    teams: fixture<Rec[]>("teams"),
    channels: fixture<Rec[]>("channels"),
    posts: fixture<Record<string, Rec[]>>("posts"),
    customEmoji: fixture<Record<string, unknown>>("emoji"),
    membersMeRoles: "channel_user",
    rolePermissions: { channel_user: ["create_post", "read_channel"] },
    files: { f_img: Buffer.from("PNG!") },
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function postList(posts: Rec[]) {
  const sorted = [...posts].sort(
    (a, b) => Number(b.create_at) - Number(a.create_at),
  );
  return {
    order: sorted.map((p) => p.id),
    posts: Object.fromEntries(sorted.map((p) => [p.id, p])),
  };
}

/** A fetch that behaves like the REST endpoints the adapter reads, backed by `data`. */
export function createFakeFetch(data: FakeServerData) {
  const calls: string[] = [];
  const fetchFake = async (
    input: string,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(input);
    const path = url.pathname.replace("/api/v4", "");
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}${url.search}`);
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    return route(data, method, path, url.searchParams, body);
  };
  return { fetch: fetchFake, calls };
}

interface RouteCall {
  data: FakeServerData;
  method: string;
  path: string;
  q: URLSearchParams;
  body: unknown;
}

function postedNames(call: RouteCall): string[] {
  return Array.isArray(call.body) ? call.body.map(String) : [];
}

function exact(call: RouteCall): Response | null {
  const { data, method, path } = call;
  const names = postedNames(call);
  if (path === "/users/me")
    return json(data.users.find((user) => user.id === "u_me"));
  if (path === "/users/me/teams") return json(data.teams);
  if (path === "/users/me/channels") return json(data.channels);
  if (method === "POST" && path === "/users/ids")
    return json(data.users.filter((user) => names.includes(String(user.id))));
  if (method === "POST" && path === "/users/usernames")
    return json(
      data.users.filter((user) => names.includes(String(user.username))),
    );
  if (method === "POST" && path === "/roles/names") {
    return json(
      names.map((name) => ({
        name,
        permissions: data.rolePermissions[name] ?? [],
      })),
    );
  }
  return null;
}

function patterned(call: RouteCall): Response | null {
  const { data, path, q } = call;
  const team = /^\/teams\/([^/]+)$/.exec(path);
  if (team) return teamResponse(data, team[1] ?? "");
  const channelPart = /^\/channels\/([^/]+)(\/.*)?$/.exec(path);
  if (channelPart)
    return channelRoute(data, channelPart[1] ?? "", channelPart[2] ?? "", q);
  const file = /^\/files\/([^/]+)(\/info)?$/.exec(path);
  if (file) return fileResponse(data, file[1] ?? "", file[2] !== undefined);
  const emoji = /^\/emoji\/name\/([^/]+)$/.exec(path);
  if (!emoji) return null;
  const name = decodeURIComponent(emoji[1] ?? "");
  return name in data.customEmoji
    ? json(data.customEmoji[name])
    : json({ message: "no emoji" }, 404);
}

function route(
  data: FakeServerData,
  method: string,
  path: string,
  q: URLSearchParams,
  body: unknown,
): Response {
  const call = { data, method, path, q, body };
  return (
    exact(call) ??
    patterned(call) ??
    json({ message: `fake has no route for ${method} ${path}` }, 404)
  );
}

function teamResponse(data: FakeServerData, id: string): Response {
  const found = data.teams.find((team) => team.id === id);
  return found ? json(found) : json({ message: "no team" }, 404);
}

function fileResponse(
  data: FakeServerData,
  id: string,
  info: boolean,
): Response {
  const bytes = data.files[id];
  if (!bytes) return json({ message: "no file" }, 404);
  if (info)
    return json({
      id,
      name: `${id}.bin`,
      mime_type: "image/png",
      size: bytes.length,
    });
  return new Response(bytes, { headers: { "content-type": "image/png" } });
}

function channelRoute(
  data: FakeServerData,
  id: string,
  rest: string,
  q: URLSearchParams,
): Response {
  const channel = data.channels.find((candidate) => candidate.id === id);
  if (!channel) return json({ message: "no channel" }, 404);
  if (rest === "") return json(channel);
  if (rest === "/members/me")
    return json({ channel_id: id, roles: data.membersMeRoles });
  if (rest === "/members")
    return json(data.users.slice(0, 3).map((user) => ({ user_id: user.id })));
  if (rest === "/posts") {
    const posts = data.posts[id] ?? [];
    const since = q.get("since");
    if (since !== null) {
      return json(
        postList(
          posts.filter(
            (post) =>
              Number(post.update_at) > Number(since) ||
              Number(post.delete_at) > Number(since),
          ),
        ),
      );
    }
    const before = q.get("before");
    const live = posts.filter((post) => Number(post.delete_at) === 0);
    const ordered = postList(live).order;
    const start = before ? ordered.indexOf(before) + 1 : 0;
    const page = ordered.slice(start, start + Number(q.get("per_page") ?? 60));
    return json(
      postList(live.filter((post) => page.includes(String(post.id)))),
    );
  }
  return json({ message: "unrouted" }, 404);
}

export class RecordingPublisher {
  readonly events: StandardEvent[] = [];
  async publish(event: StandardEvent): Promise<void> {
    this.events.push(event);
  }
  types(): string[] {
    return this.events.map((event) => event.type);
  }
}

export class MemoryStateStore implements StateStore {
  saved: ServerState | null;
  constructor(initial: ServerState | null = null) {
    this.saved = initial;
  }
  load(): ServerState | null {
    return this.saved ? structuredClone(this.saved) : null;
  }
  async save(state: ServerState): Promise<void> {
    this.saved = structuredClone(state);
  }
}

export interface FakeSocket extends SocketLike {
  url: string;
  headers: Record<string, string>;
  receive(raw: string): void;
  drop(): void;
}

export function createFakeSocketFactory() {
  const sockets: FakeSocket[] = [];
  const factory: SocketFactory = (url, headers) => {
    let message: (raw: string) => void = () => undefined;
    let close: () => void = () => undefined;
    const socket: FakeSocket = {
      url,
      headers,
      onMessage: (listener) => {
        message = listener;
      },
      onClose: (listener) => {
        close = listener;
      },
      onError: () => undefined,
      terminate: () => undefined,
      receive: (raw) => message(raw),
      drop: () => close(),
    };
    sockets.push(socket);
    return socket;
  };
  return { factory, sockets };
}

export function createFakeApi(data: FakeServerData) {
  const fake = createFakeFetch(data);
  let clock = 0;
  const rest = new RestTransport({
    baseUrl: "https://mm.example.com",
    token: "tok",
    fetch: fake.fetch,
    limiter: new RateLimiter({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
  });
  return { api: new MattermostApi(rest), calls: fake.calls };
}
