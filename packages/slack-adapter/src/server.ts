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
import WebSocket from "ws";
import { z } from "zod";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { SlackBackend } from "./internal/slackBackend.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { createSlackState } from "./internal/state.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { connectWorkspace } from "./internal/workspace.js";
import { Service } from "./service.js";

const HTTP_OK = 200;
const DEFAULT_PORT = 3003;
const DEFAULT_BACKFILL_DAYS = 90;
const DEFAULT_REPLY_WINDOW_DAYS = 7;

// Every route the contract defines is registered, so a disabled operation answers a documented 501
// from the shared handler instead of a bare 404. Takes the Service and nothing else (SPC-50/52).
export function createApp(service: Service): OpenAPIHono {
  const app = new OpenAPIHono();

  registerSendRoute(app, {
    platform: "slack",
    send: (formData) => service.send(formData),
  });
  registerCreateThreadRoute(app, {
    platform: "slack",
    createThread: () => service.createThread(),
  });

  app.openapi(listChatsRoute, async () => service.listChats());
  app.openapi(historyRoute, async () => service.history());
  app.openapi(searchRoute, async () => service.search());
  app.openapi(listWorkspacesRoute, async () => service.listWorkspaces());
  app.openapi(listThreadsRoute, async () => service.listThreads());
  app.openapi(getThreadRoute, async () => service.getThread());
  app.openapi(threadHistoryRoute, async () => service.threadHistory());

  app.patch("/messages/:messageId", () =>
    service.reservedMessageOperation("editMessage"),
  );
  app.delete("/messages/:messageId", () =>
    service.reservedMessageOperation("deleteMessage"),
  );
  app.put("/messages/:messageId/reactions/:reaction", () =>
    service.reservedMessageOperation("react"),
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

  app.onError(createHttpErrorHandler({ name: "slack-adapter" }));
  return app;
}

// One entry per Slack workspace: an internal app created inside it (slack.md §3). Exactly one of
// `userToken` (the decided default) and `botToken`.
const WorkspaceEntry = z
  .object({
    appToken: z.string().startsWith("xapp-"),
    userToken: z.string().startsWith("xoxp-").optional(),
    botToken: z.string().startsWith("xoxb-").optional(),
  })
  .refine(
    (entry) =>
      (entry.userToken === undefined) !== (entry.botToken === undefined),
    {
      message: "give exactly one of userToken and botToken",
    },
  );
const WorkspacesJson = z.array(WorkspaceEntry).min(1);

export interface SlackEnv {
  workspaces: { appToken: string; token: string }[];
  stateDir: string;
  amqpUrl: string;
  port: number;
  backfillDays: number;
  replyWindowDays: number;
}

function readPositiveInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `${name} must be a positive integer, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

export function readEnvConfig(
  env: Record<string, string | undefined>,
): SlackEnv {
  let json: unknown;
  try {
    json = JSON.parse(requireEnv(env, "SLACK_WORKSPACES"));
  } catch (cause) {
    if (cause instanceof SyntaxError) {
      // The message must not echo the value: it holds tokens.
      throw new Error("SLACK_WORKSPACES is not valid JSON");
    }
    throw cause;
  }
  const parsed = WorkspacesJson.safeParse(json);
  if (!parsed.success) {
    // Zod issues name paths and rules, never the offending token values.
    throw new Error(
      `SLACK_WORKSPACES is invalid: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
    );
  }
  return {
    workspaces: parsed.data.map((entry) => ({
      appToken: entry.appToken,
      token: entry.userToken ?? entry.botToken ?? "",
    })),
    stateDir: requireEnv(env, "STATE_DIR"),
    amqpUrl: requireEnv(env, "AMQP_URL"),
    port: readPort(env, DEFAULT_PORT),
    backfillDays: readPositiveInt(
      env,
      "SLACK_BACKFILL_DAYS",
      DEFAULT_BACKFILL_DAYS,
    ),
    replyWindowDays: readPositiveInt(
      env,
      "SLACK_REPLY_WINDOW_DAYS",
      DEFAULT_REPLY_WINDOW_DAYS,
    ),
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  const env = readEnvConfig(process.env);
  const state = createSlackState(env.stateDir);
  // Publisher first, sockets last: an event Slack delivers before the publisher exists has
  // nowhere to go, and an unacknowledged envelope is only redelivered while its socket is open.
  const publisher = await connectAmqpPublisher(env.amqpUrl);
  const workspaces = [];
  for (const credentials of env.workspaces) {
    workspaces.push(
      await connectWorkspace(credentials, {
        state,
        publisher,
        error: consoleErrorSink,
        sync: {
          backfillDays: env.backfillDays,
          replyWindowDays: env.replyWindowDays,
        },
        createSocket: (url) => new WebSocket(url),
      }),
    );
  }
  const backend = new SlackBackend(workspaces, publisher);
  for (const workspace of workspaces) {
    await workspace.start();
  }
  const service = new Service(backend);
  const app = createApp(service);
  const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
    // biome-ignore lint/suspicious/noConsole: process-entrypoint startup log, not debug output.
    console.log(`slack-adapter listening on port ${info.port}`);
  });
  applyKeepAliveTimeout(server, KEEP_ALIVE_TIMEOUT_MS);

  const shutdown = createShutdownHandler({
    name: "slack-adapter",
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
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}
