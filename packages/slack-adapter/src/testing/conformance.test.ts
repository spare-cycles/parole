import { AdapterCapabilities } from "@parole/standard";
import { checkCapabilityHonesty, form } from "@parole/standard/testing";
import { describe, expect, it } from "vitest";
// biome-ignore lint/style/noRestrictedImports: src/testing/ is this package's own designated test seam into its internal/ directory.
import { SLACK_CAPABILITIES } from "../internal/capabilities.js";
// biome-ignore lint/style/noRestrictedImports: src/testing/ is this package's own designated test seam into its internal/ directory.
import { SlackBackend } from "../internal/slackBackend.js";
import { createApp, readEnvConfig } from "../server.js";
import { Service } from "../service.js";
import { channels } from "./fixtures.js";
import {
  FakeSlackApi,
  RecordingPublisher,
  startAdapter,
  startAndSync,
} from "./harness.js";

describe("capability honesty (contract case 12)", () => {
  it("answers 501 for every operation reported false, and publishes no event reported false", async () => {
    const api = new FakeSlackApi();
    const adapter = await startAdapter({ api });
    await startAndSync(adapter);
    await adapter.deliver({
      type: "message",
      channel: channels.C1.id,
      user: "UALICE01",
      subtype: "channel_join",
      text: "<@UALICE01> has joined the channel",
      ts: "1799000300.000100",
    });
    await adapter.deliver({ type: "channel_left", channel: channels.C1.id });
    const backend = new SlackBackend(
      [adapter.workspace],
      new RecordingPublisher(),
    );
    const app = createApp(new Service(backend));
    const violations = await checkCapabilityHonesty({
      capabilities: backend.getCapabilities(),
      events: adapter.publisher.events,
      request: async (method, path, init) =>
        app.request(path, { method, body: init?.body }),
    });
    expect(violations).toEqual([]);
  });

  it("serves a capabilities document that parses", async () => {
    const app = createApp(
      new Service(new SlackBackend([], new RecordingPublisher())),
    );
    const response = await app.request("/capabilities");
    expect(response.status).toBe(200);
    expect(AdapterCapabilities.parse(await response.json())).toEqual(
      SLACK_CAPABILITIES,
    );
  });

  it("refuses a well-formed send with 501 before looking at its content", async () => {
    const app = createApp(
      new Service(new SlackBackend([], new RecordingPublisher())),
    );
    const body = form({ chatId: "slack:chat:C1", text: "hello" });
    const response = await app.request("/messages", { method: "POST", body });
    expect(response.status).toBe(501);
    expect(await response.json()).toMatchObject({
      code: "NOT_SUPPORTED",
      platform: "slack",
    });
  });
});

describe("attachments", () => {
  async function appWithFile() {
    const api = new FakeSlackApi();
    api.files.set("F0001", {
      info: {
        id: "F0001",
        name: "plan.pdf",
        mimetype: "application/pdf",
        url_private_download: "https://files.slack.test/F0001/plan.pdf",
      },
      body: "%PDF-1.4",
    });
    const adapter = await startAdapter({ api });
    return createApp(
      new Service(
        new SlackBackend([adapter.workspace], new RecordingPublisher()),
      ),
    );
  }

  it("downloads a file with the token", async () => {
    const app = await appWithFile();
    const response = await app.request("/attachments/slack%3Aatt%3AF0001");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(await response.text()).toBe("%PDF-1.4");
  });

  it("answers 404 for a file no workspace knows", async () => {
    const app = await appWithFile();
    const response = await app.request("/attachments/slack%3Aatt%3AFGONE");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      code: "ATTACHMENT_UNAVAILABLE",
    });
  });

  it("rejects a foreign attachment id with 400", async () => {
    const app = await appWithFile();
    const response = await app.request("/attachments/whatsapp%3Aatt%3AX");
    expect(response.status).toBe(400);
  });
});

describe("readEnvConfig", () => {
  const base = {
    STATE_DIR: "/tmp/state",
    AMQP_URL: "amqp://localhost",
  };
  const workspaces = JSON.stringify([
    { appToken: "xapp-1-A", userToken: "xoxp-1-B" },
  ]);

  it("reads workspaces, defaults and overrides", () => {
    expect(readEnvConfig({ ...base, SLACK_WORKSPACES: workspaces })).toEqual({
      workspaces: [{ appToken: "xapp-1-A", token: "xoxp-1-B" }],
      stateDir: "/tmp/state",
      amqpUrl: "amqp://localhost",
      port: 3003,
      backfillDays: 90,
      replyWindowDays: 7,
    });
    expect(
      readEnvConfig({
        ...base,
        SLACK_WORKSPACES: workspaces,
        SLACK_BACKFILL_DAYS: "30",
        PORT: "4000",
      }),
    ).toMatchObject({ backfillDays: 30, port: 4000 });
  });

  it("requires exactly one of userToken and botToken, without echoing a token", () => {
    const both = JSON.stringify([
      {
        appToken: "xapp-1-A",
        userToken: "xoxp-SECRET",
        botToken: "xoxb-SECRET",
      },
    ]);
    expect(() => readEnvConfig({ ...base, SLACK_WORKSPACES: both })).toThrow(
      /exactly one/,
    );
    try {
      readEnvConfig({ ...base, SLACK_WORKSPACES: both });
    } catch (error) {
      expect(String(error)).not.toContain("SECRET");
    }
    expect(() =>
      readEnvConfig({ ...base, SLACK_WORKSPACES: "{oops xoxp-SECRET" }),
    ).toThrow(/not valid JSON/);
  });

  it("refuses a missing STATE_DIR, AMQP_URL or a non-xapp app token", () => {
    expect(() =>
      readEnvConfig({ AMQP_URL: "a", SLACK_WORKSPACES: workspaces }),
    ).toThrow(/STATE_DIR/);
    expect(() =>
      readEnvConfig({ STATE_DIR: "s", SLACK_WORKSPACES: workspaces }),
    ).toThrow(/AMQP_URL/);
    const bad = JSON.stringify([
      { appToken: "xoxb-nope", userToken: "xoxp-1" },
    ]);
    expect(() => readEnvConfig({ ...base, SLACK_WORKSPACES: bad })).toThrow(
      /appToken/,
    );
  });
});
