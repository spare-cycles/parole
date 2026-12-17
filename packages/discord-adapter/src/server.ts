import process from "node:process";
import { serve } from "@hono/node-server";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  applyKeepAliveTimeout,
  capabilitiesRoute,
  connectAmqpPublisher,
  consoleErrorSink,
  createHttpErrorHandler,
  createShutdownHandler,
  getAttachmentRoute,
  getThreadRoute,
  historyRoute,
  KEEP_ALIVE_TIMEOUT_MS,
  listChatsRoute,
  listThreadsRoute,
  listWorkspacesRoute,
  readPort,
  registerCreateThreadRoute,
  registerSendRoute,
  requireEnv,
  searchRoute,
  threadHistoryRoute,
} from "@parole/standard";
import {
  createCursorStore,
  // biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/cursorStore.js";
import {
  createDiscordApi,
  createRest,
  // biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/discordApi.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { DiscordBackend } from "./internal/discordBackend.js";
import {
  createDiscordGateway,
  gatewayIntents,
  // biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/gateway.js";
import { Service } from "./service.js";

const HTTP_OK = 200;
const DEFAULT_PORT = 3004;
const DEFAULT_BACKFILL_DAYS = 90;

export function createApp(service: Service): OpenAPIHono {
  const app = new OpenAPIHono();

  // Read-only bridging: both write routes are registered (so a client gets the documented 501, not
  // a 404) and refuse before reading the body.
  registerSendRoute(app, {
    platform: "discord",
    send: () => service.unsupported("send"),
  });
  registerCreateThreadRoute(app, {
    platform: "discord",
    createThread: () => service.unsupported("createThread"),
  });

  app.openapi(listChatsRoute, () => service.unsupported("listChats"));
  app.openapi(historyRoute, () => service.unsupported("history"));
  app.openapi(searchRoute, () => service.unsupported("search"));
  app.openapi(listWorkspacesRoute, () => service.unsupported("listWorkspaces"));
  app.openapi(listThreadsRoute, () => service.unsupported("listThreads"));
  app.openapi(getThreadRoute, () => service.unsupported("getThread"));
  app.openapi(threadHistoryRoute, () => service.unsupported("threadHistory"));

  // Reserved outbound routes (decisions Q3, Q4: phase 2): documented paths, capability flags off.
  app.patch("/messages/:messageId", () => service.unsupported("editMessage"));
  app.delete("/messages/:messageId", () =>
    service.unsupported("deleteMessage"),
  );
  app.put("/messages/:messageId/reactions/:reaction", () =>
    service.unsupported("react"),
  );
  app.delete("/messages/:messageId/reactions/:reaction", () =>
    service.unsupported("react"),
  );

  app.openapi(getAttachmentRoute, async (c) => {
    const { attachmentId } = c.req.valid("param");
    const { data, mimeType } = await service.getAttachment(attachmentId);
    return new Response(data, {
      status: HTTP_OK,
      headers: { "Content-Type": mimeType },
    });
  });

  app.openapi(capabilitiesRoute, (c) =>
    c.json(service.getCapabilities(), HTTP_OK),
  );

  app.onError(createHttpErrorHandler({ name: "discord-adapter" }));
  return app;
}

export interface DiscordEnv {
  botToken: string;
  amqpUrl: string;
  stateDir: string;
  port: number;
  guildMembersIntent: boolean;
  backfillDays: number;
}

function readBackfillDays(raw: string | undefined): number {
  if (raw === undefined || raw === "") {
    return DEFAULT_BACKFILL_DAYS;
  }
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 0) {
    throw new Error(
      `DISCORD_BACKFILL_DAYS must be a non-negative integer, got "${raw}"`,
    );
  }
  return days;
}

export function readEnvConfig(
  env: Record<string, string | undefined>,
): DiscordEnv {
  return {
    botToken: requireEnv(env, "DISCORD_BOT_TOKEN"),
    amqpUrl: requireEnv(env, "AMQP_URL"),
    stateDir: requireEnv(env, "STATE_DIR"),
    port: readPort(env, DEFAULT_PORT),
    guildMembersIntent: env.DISCORD_GUILD_MEMBERS_INTENT === "true",
    backfillDays: readBackfillDays(env.DISCORD_BACKFILL_DAYS),
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  const env = readEnvConfig(process.env);
  const rest = createRest(env.botToken);
  const publisher = await connectAmqpPublisher(env.amqpUrl);
  const gateway = createDiscordGateway({
    token: env.botToken,
    rest,
    intents: gatewayIntents({ guildMembers: env.guildMembersIntent }),
  });
  // Declared before the backend so onFatal can reach it; assigned right after.
  let shutdownRef: ((signal: string) => Promise<void>) | undefined;
  const backend = new DiscordBackend({
    gateway,
    api: createDiscordApi(rest),
    publisher,
    cursorStore: createCursorStore(env.stateDir),
    guildMembers: env.guildMembersIntent,
    backfillDays: env.backfillDays,
    log: consoleErrorSink,
    onFatal: (code) => {
      consoleErrorSink(
        `discord-adapter: the gateway closed with ${code}, which Discord does not allow recovering from (bad DISCORD_BOT_TOKEN, or an intent not enabled in the developer portal). Exiting.`,
      );
      void shutdownRef?.("gateway-fatal");
    },
  });
  // Order is load-bearing: gateway.start() goes LAST, after the publisher and the listeners exist.
  await backend.start();
  const service = new Service(backend);
  const app = createApp(service);
  const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
    // biome-ignore lint/suspicious/noConsole: process-entrypoint startup log, not debug output.
    console.log(`discord-adapter listening on port ${info.port}`);
  });
  applyKeepAliveTimeout(server, KEEP_ALIVE_TIMEOUT_MS);

  const shutdown = createShutdownHandler({
    name: "discord-adapter",
    server,
    stop: () => backend.stop(),
    exit: (code) => {
      process.exit(code);
    },
    setExitCode: (code) => {
      process.exitCode = code;
    },
    log: (message) => {
      // biome-ignore lint/suspicious/noConsole: process-entrypoint shutdown log, not debug output.
      console.log(message);
    },
    error: consoleErrorSink,
  });
  shutdownRef = shutdown;
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}
