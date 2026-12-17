// biome-ignore-all lint/style/noRestrictedImports: this test exercises the package's own entry points against its own internal/ classes.
import { AdapterCapabilities, Chat, Workspace } from "@parole/standard";
import { form } from "@parole/standard/testing";
import { describe, expect, it } from "vitest";
import { MattermostBackend } from "./internal/mattermostBackend.js";
import { ServerBridge } from "./internal/serverBridge.js";
import { createApp, readEnvConfig } from "./server.js";
import { Service } from "./service.js";
import {
  createFakeApi,
  createFakeSocketFactory,
  loadFakeServerData,
  MemoryStateStore,
  RecordingPublisher,
} from "./testing/index.js";

async function app() {
  const data = loadFakeServerData();
  const { api, calls } = createFakeApi(data);
  const bridge = new ServerBridge({
    serverKey: "acme",
    baseUrl: "https://mm.example.com",
    token: "tok",
    api,
    publisher: new RecordingPublisher(),
    store: new MemoryStateStore(),
    socketFactory: createFakeSocketFactory().factory,
    backfillDays: 0,
    error: () => undefined,
  });
  await bridge.start();
  return {
    app: createApp(new Service(new MattermostBackend([bridge]))),
    calls,
  };
}

describe("server", () => {
  it("answers 501 NOT_SUPPORTED on every route its capability flags turn off, without touching Mattermost", async () => {
    const { app: a, calls } = await app();
    const chatId = "mattermost:chat:acme~c_town";
    const probes: [string, string, RequestInit?][] = [
      ["POST", "/messages", { body: form({ chatId, text: "hi" }) }],
      ["POST", `/chats/${chatId}/threads`, { body: new FormData() }],
      ["GET", `/chats/${chatId}/history`],
      ["GET", `/chats/${chatId}/threads`],
      ["GET", "/threads/mattermost:thread:acme~p_root"],
      ["GET", "/threads/mattermost:thread:acme~p_root/history"],
      ["GET", "/search?q=hi"],
    ];
    for (const [method, path, init] of probes) {
      const res = await a.request(path, { method, ...init });
      expect(res.status, `${method} ${path}`).toBe(501);
      expect(await res.json()).toMatchObject({
        code: "NOT_SUPPORTED",
        platform: "mattermost",
      });
    }
    expect(calls.filter((call) => call !== "GET /users/me")).toEqual([]);
  });

  it("reports a read-only capability set that matches those refusals", async () => {
    const res = await (await app()).app.request("/capabilities");
    const caps = AdapterCapabilities.parse(await res.json());
    expect(caps.operations).toMatchObject({
      send: false,
      history: false,
      search: false,
      listChats: true,
      getAttachment: true,
    });
    expect(caps.conversations?.operations).toMatchObject({
      listWorkspaces: true,
      listThreads: false,
      threadHistory: false,
      sendToThread: false,
      createThread: false,
      alsoInChannel: false,
      editMessage: false,
      deleteMessage: false,
      react: false,
    });
    expect(caps.conversations?.events).toMatchObject({
      reactionCleared: false,
      reactionsReplaced: true,
      systemMessages: true,
    });
  });

  it("lists workspaces and chats from the server", async () => {
    const { app: a } = await app();
    const workspaces = (await (await a.request("/workspaces")).json()) as {
      workspaces: unknown[];
    };
    expect(Workspace.array().parse(workspaces.workspaces)).toEqual([
      {
        id: "mattermost:ws:acme~t_alpha",
        platform: "mattermost",
        name: "Alpha Team",
        url: "https://mm.example.com/alpha",
      },
    ]);
    const all = (await (await a.request("/chats")).json()) as {
      chats: unknown[];
    };
    expect(Chat.array().parse(all.chats)).toHaveLength(4);
    const dms = (await (await a.request("/chats?kind=dm")).json()) as {
      chats: { kind: string }[];
    };
    expect(dms.chats.map((chat) => chat.kind)).toEqual(["dm"]);
  });

  it("serves attachment bytes with the stored mime type, and 404 for one the server lost", async () => {
    const { app: a } = await app();
    const ok = await a.request("/attachments/mattermost:att:acme~f_img");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await ok.arrayBuffer()).toString()).toBe("PNG!");
    const gone = await a.request("/attachments/mattermost:att:acme~f_missing");
    expect(gone.status).toBe(404);
  });

  it("rejects an attachment id for an unknown server key with 400", async () => {
    const res = await (await app()).app.request(
      "/attachments/mattermost:att:other~f_img",
    );
    expect(res.status).toBe(400);
  });
});

describe("readEnvConfig", () => {
  const base = {
    MATTERMOST_SERVERS: JSON.stringify([
      { key: "a", url: "https://x.io", tokenRef: "T" },
    ]),
    T: "tok",
  };

  it("requires AMQP_URL and STATE_DIR", () => {
    expect(() => readEnvConfig({ ...base, STATE_DIR: "/s" })).toThrow(
      "AMQP_URL environment variable is required",
    );
    expect(() => readEnvConfig({ ...base, AMQP_URL: "amqp://x" })).toThrow(
      "STATE_DIR environment variable is required",
    );
  });

  it("defaults the port and takes PORT", () => {
    const env = { ...base, AMQP_URL: "amqp://x", STATE_DIR: "/s" };
    expect(readEnvConfig(env).port).toBe(3005);
    expect(readEnvConfig({ ...env, PORT: "4000" }).port).toBe(4000);
  });
});
