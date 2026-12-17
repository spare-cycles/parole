// @vitest-environment node
// End to end: the built web app, in a real browser, against the real aggregator on real Postgres and
// RabbitMQ-compatible AMQP. Needs infra (docker compose up -d postgres rabbitmq, or e2e/local-infra.sh),
// `pnpm build`, and a Chromium (CHROME_PATH or Playwright's cache).
//   DATABASE_URL=... AMQP_URL=... pnpm --filter @parole/web run test:manual e2e/aggregator.manual.test.ts
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  type AdapterCapabilities,
  connectAmqpPublisher,
  StandardEvent,
} from "@parole/standard";
import { type Browser, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL;
const amqpUrl = process.env.AMQP_URL;
const here = import.meta.dirname;
const aggregatorEntry = path.resolve(here, "../../aggregator/dist/server.js");

function findChromium(): string | undefined {
  if (process.env.CHROME_PATH) {
    return process.env.CHROME_PATH;
  }
  const cache = path.join(os.homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) {
    return undefined;
  }
  const dir = readdirSync(cache).find((entry) => /^chromium-\d+$/.test(entry));
  return dir ? path.join(cache, dir, "chrome-linux64/chrome") : undefined;
}

// `reads`: iMessage serves listChats/history/search from chat.db; WhatsApp serves none. The
// aggregator reports the union of its adapters' flags for these three.
function stubAdapter(platform: string, reads: boolean): Promise<http.Server> {
  const capabilities: AdapterCapabilities = {
    platform,
    operations: {
      send: false,
      listChats: reads,
      history: reads,
      search: reads,
      getAttachment: false,
    },
    events: {
      messageCreated: false,
      messageEdited: false,
      messageDeleted: false,
      reactionAdded: false,
      reactionRemoved: false,
      receiptRead: false,
      receiptDelivered: false,
      typing: false,
      presence: false,
      groupChanged: false,
    },
  };
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      response.writeHead(request.url === "/capabilities" ? 200 : 404, {
        "content-type": "application/json",
      });
      response.end(
        request.url === "/capabilities" ? JSON.stringify(capabilities) : "{}",
      );
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const url = (server: http.Server) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor200(target: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(target)).ok) {
        return;
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${target} never answered 200`);
}

// Ingestion is asynchronous: wait until the aggregator serves what was published.
async function waitForMessages(target: string, count = 1): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await fetch(target);
    if (response.ok) {
      const body = (await response.json()) as { messages: unknown[] };
      if (body.messages.length >= count) {
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${target} never served ${count} messages`);
}

const MESSAGE_COUNT = 55; // one more page than the server's default of 50

// A Slack-shaped channel: workspace, channel, a thread rooted in the channel, a reply, a join and a
// deleted message, announced in the order the standard requires.
function channelEventsFor(runId: number, channelName: string) {
  const platform = "slack";
  const workspaceId = `slack:ws:T${runId}`;
  const chatId = `slack:chat:C${runId}`;
  const ada = "slack:user:U1";
  const grace = "slack:user:U2";
  const rootId = `slack:msg:${runId}-root`;
  const threadId = `slack:thread:${runId}-root`;
  const at = (seconds: number) =>
    new Date(Date.now() - (60 - seconds) * 1000).toISOString();
  const message = (
    id: string,
    sentAt: string,
    extra: Record<string, unknown>,
  ) => ({
    type: "message.created",
    chatId,
    message: {
      kind: "regular",
      id,
      chatId,
      sentAt,
      platform,
      attachments: [],
      mentions: [],
      ...extra,
    },
  });
  const events: Record<string, unknown>[] = [
    {
      type: "workspace.upserted",
      workspace: {
        id: workspaceId,
        platform,
        name: "Acme",
        url: "https://acme.slack.com",
      },
    },
    {
      type: "chat.upserted",
      chatId,
      chat: {
        kind: "channel",
        id: chatId,
        isGroup: true,
        participantIds: [],
        name: channelName,
        workspaceId,
        platformKind: "public_channel",
        visibility: "public",
        archived: false,
        topic: "Release coordination",
        posting: { mode: "messages" },
        access: {
          state: "active",
          canSend: false,
          canSendInThreads: false,
          canReadHistory: true,
          canCreateThread: false,
        },
      },
    },
    {
      type: "message.created",
      chatId,
      message: {
        kind: "system",
        id: `slack:msg:${runId}-join`,
        chatId,
        sentAt: at(1),
        platform,
        senderId: grace,
        text: `Grace joined #${channelName}`,
        attachments: [],
        action: { action: "participant_joined", participantId: grace },
      },
    },
    message(rootId, at(2), {
      senderId: ada,
      text: "Release 1.4 ships tomorrow. Questions in the thread.",
      senderDisplay: { name: "Ada" },
    }),
    {
      type: "thread.upserted",
      thread: {
        kind: "reply_chain",
        id: threadId,
        chatId,
        rootMessageId: rootId,
      },
    },
    message(`slack:msg:${runId}-reply`, at(3), {
      senderId: grace,
      text: "Is the migration in this release?",
      senderDisplay: { name: "Grace" },
      thread: { id: threadId, alsoInChannel: false },
    }),
    message(`slack:msg:${runId}-gone`, at(4), {
      senderId: grace,
      text: "wrong channel, sorry",
      senderDisplay: { name: "Grace" },
    }),
    {
      type: "message.deleted",
      chatId,
      messageId: `slack:msg:${runId}-gone`,
      deletedAt: at(5),
    },
  ];
  return events.map((event) =>
    StandardEvent.parse({
      eventId: crypto.randomUUID(),
      platform,
      occurredAt: new Date().toISOString(),
      ...event,
    }),
  );
}

describe.skipIf(!databaseUrl || !amqpUrl)(
  "web client against the aggregator",
  () => {
    const children: ChildProcess[] = [];
    const stubs: http.Server[] = [];
    let browser: Browser;
    let aggregatorUrl = "";
    let webUrl = "";
    // Unique per run: the aggregator's database outlives the test.
    const runId = Date.now();
    const chatId = `imessage:chat:web-e2e-${runId}`;
    const chatName = `Web e2e chat ${runId}`;
    const channelName = `release-${runId}`;
    const channelEvents = () => channelEventsFor(runId, channelName);
    const sender = "imessage:handle:+33600000001";

    beforeAll(async () => {
      const chromePath = findChromium();
      if (!chromePath) {
        throw new Error("No Chromium found: set CHROME_PATH");
      }
      stubs.push(
        await stubAdapter("imessage", true),
        await stubAdapter("whatsapp", false),
      );
      const aggregatorPort = await freePort();
      const webPort = await freePort();
      aggregatorUrl = `http://127.0.0.1:${aggregatorPort}`;
      webUrl = `http://127.0.0.1:${webPort}`;

      children.push(
        spawn("node", [aggregatorEntry], {
          env: {
            ...process.env,
            PORT: String(aggregatorPort),
            S3_BUCKET: "unused",
            ADAPTER_IMESSAGE_URL: url(stubs[0] as http.Server),
            ADAPTER_WHATSAPP_URL: url(stubs[1] as http.Server),
            CORS_ALLOWED_ORIGINS: webUrl,
          },
          stdio: "inherit",
        }),
        spawn("bun", ["src/dev.ts"], {
          cwd: path.resolve(here, ".."),
          env: { ...process.env, PORT: String(webPort) },
          stdio: "inherit",
        }),
      );
      await Promise.all([
        waitFor200(`${aggregatorUrl}/chats`),
        waitFor200(webUrl),
      ]);

      const now = Date.now();
      const at = (n: number) =>
        new Date(now - (MESSAGE_COUNT - n) * 1000).toISOString();
      const events = [
        {
          type: "chat.upserted",
          chatId,
          chat: {
            kind: "dm",
            id: chatId,
            isGroup: false,
            participantIds: [sender],
            name: chatName,
          },
        },
        ...Array.from({ length: MESSAGE_COUNT }, (_, index) => ({
          type: "message.created",
          chatId,
          message: {
            kind: "regular",
            id: `imessage:msg:${chatId}-${index}`,
            chatId,
            sentAt: at(index),
            platform: "imessage",
            senderId: sender,
            text: `message number ${index}`,
            attachments: [],
            mentions: [],
          },
        })),
      ].map((event) =>
        StandardEvent.parse({
          eventId: crypto.randomUUID(),
          platform: "imessage",
          occurredAt: new Date().toISOString(),
          ...event,
        }),
      );
      const publisher = await connectAmqpPublisher(amqpUrl as string);
      events.push(...channelEvents());
      try {
        for (const event of events) {
          await publisher.publish(event);
        }
      } finally {
        await publisher.close();
      }
      await waitForMessages(
        `${aggregatorUrl}/chats/${encodeURIComponent(chatId)}/history?limit=1`,
      );
      await waitForMessages(
        `${aggregatorUrl}/chats/${encodeURIComponent(`slack:chat:C${runId}`)}/history?includeDeleted=true&limit=10`,
        4,
      );
      browser = await chromium.launch({ executablePath: chromePath });
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
      for (const child of children) {
        child.kill("SIGTERM");
      }
      for (const stub of stubs) {
        stub.close();
      }
    });

    it("configures the server, lists the chat and pages through its messages", async () => {
      const page = await browser.newPage({
        viewport: { width: 1100, height: 700 },
      });
      const shots = process.env.SCREENSHOT_DIR;
      if (shots) {
        mkdirSync(shots, { recursive: true });
      }
      await page.goto(webUrl);

      await page.getByLabel("Parole server URL").fill(aggregatorUrl);
      await page.getByText("Test connection").click();
      await page.getByText("Yes: Message history").waitFor();
      await page.getByText("Yes: Threads").waitFor();
      if (shots) {
        await page.screenshot({ path: path.join(shots, "settings.png") });
      }
      await page.getByText("Save").click();

      await page.getByText(chatName).click();
      await page.getByText("message number 0", { exact: true }).waitFor();
      expect(await page.getByText(/^message number \d+$/).count()).toBe(50);

      await page.getByText("Load more").click();
      await page
        .getByText(`message number ${MESSAGE_COUNT - 1}`, { exact: true })
        .waitFor();
      expect(await page.getByText(/^message number \d+$/).count()).toBe(
        MESSAGE_COUNT,
      );
      expect(await page.getByText("Load more").count()).toBe(0);

      await page.reload();
      await page.getByText(chatName).waitFor();
    }, 60_000);

    it("renders a channel with its system message, tombstone and reply thread", async () => {
      const page = await browser.newPage({
        viewport: { width: 1100, height: 700 },
      });
      await page.goto(webUrl);
      await page.evaluate((baseUrl) => {
        localStorage.setItem("parole.settings", JSON.stringify({ baseUrl }));
      }, aggregatorUrl);
      await page.reload();

      await page.getByText(`#${channelName}`).click();
      await page.getByText("Release coordination").waitFor();
      await page.getByText(`Grace joined #${channelName}`).waitFor();
      await page.getByText("Message deleted").waitFor();
      expect(await page.getByText("wrong channel, sorry").count()).toBe(0);
      // A thread reply stays out of the channel timeline.
      expect(
        await page.getByText("Is the migration in this release?").count(),
      ).toBe(0);
      if (process.env.SCREENSHOT_DIR) {
        await page.screenshot({
          path: path.join(process.env.SCREENSHOT_DIR, "chat.png"),
        });
      }

      await page.getByRole("button", { name: "1 reply" }).click();
      await page.getByText("Is the migration in this release?").waitFor();
      // The root, from GET /threads/{id}, heads the thread.
      await page
        .locator(".thread-root")
        .getByText("Release 1.4 ships tomorrow.", { exact: false })
        .waitFor();
      if (process.env.SCREENSHOT_DIR) {
        await page.screenshot({
          path: path.join(process.env.SCREENSHOT_DIR, "thread.png"),
        });
      }
    }, 60_000);
  },
);
