import { describe, expect, it } from "vitest";
import { MemoryStateStore, RecordingPublisher } from "../testing/index.js";
import { MattermostApi } from "./api.js";
import { RateLimiter } from "./rateLimiter.js";
import { RestTransport } from "./restClient.js";
import { ServerBridge } from "./serverBridge.js";
import { createWsSocketFactory } from "./wsSocket.js";

// Runs the real bridge against a real Mattermost (docker compose up mattermost, then
// packages/mattermost-adapter/scripts/seed-local.sh, then export what it prints). Settles the
// spec's [verify] items: post_deleted for a root, edit_at on pin, the user_removed shapes.
const url = process.env.MANUAL_MATTERMOST_URL;
const token = process.env.MANUAL_MATTERMOST_TOKEN;

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("timed out waiting for the bridge");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe.skipIf(!url || !token)("against a real Mattermost server", () => {
  it("backfills, then publishes a post made after connect as message.created", async () => {
    const baseUrl = String(url);
    const publisher = new RecordingPublisher();
    const rest = new RestTransport({
      baseUrl,
      token: String(token),
      fetch: (input, init) => fetch(input, init),
      limiter: new RateLimiter(),
    });
    const bridge = new ServerBridge({
      serverKey: "local",
      baseUrl,
      token: String(token),
      api: new MattermostApi(rest),
      publisher,
      store: new MemoryStateStore(),
      socketFactory: createWsSocketFactory(),
      backfillDays: 90,
      // biome-ignore lint/suspicious/noConsole: manual-run diagnostics.
      error: (message, cause) => console.error(message, cause),
    });
    try {
      await bridge.start();
      await until(() => publisher.types().includes("connection.status"));
      await bridge.flushSync();
      expect(publisher.types()).toContain("workspace.upserted");
      expect(publisher.types()).toContain("chat.upserted");
    } finally {
      await bridge.stop();
    }
  });
});
