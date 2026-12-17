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
  KEEP_ALIVE_TIMEOUT_MS,
  listChatsRoute,
  listWorkspacesRoute,
  nextReconnectDelayMs,
  readPort,
  requireEnv,
} from "@parole/standard";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { MattermostApi } from "./internal/api.js";
import {
  type MattermostConfig,
  PLATFORM,
  readMattermostConfig,
  // biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/config.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { MattermostBackend } from "./internal/mattermostBackend.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { RateLimiter } from "./internal/rateLimiter.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { RestTransport } from "./internal/restClient.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { ServerBridge } from "./internal/serverBridge.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { createStateStore } from "./internal/stateStore.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { createWsSocketFactory } from "./internal/wsSocket.js";
import { Service } from "./service.js";

const HTTP_OK = 200;
const DEFAULT_PORT = 3005;

// Every route the aggregator serves from its own store and this adapter does not: answered 501,
// matching the `false` flags in getCapabilities().
const UNSERVED_ROUTES: {
  method: "get" | "post" | "patch" | "put" | "delete";
  path: string;
  serve: (service: Service) => Promise<never>;
}[] = [
  { method: "post", path: "/messages", serve: (service) => service.send() },
  {
    method: "post",
    path: "/chats/:chatId/threads",
    serve: (service) => service.createThread(),
  },
  {
    method: "get",
    path: "/chats/:chatId/history",
    serve: (service) => service.history(),
  },
  {
    method: "get",
    path: "/chats/:chatId/threads",
    serve: (service) => service.listThreads(),
  },
  {
    method: "get",
    path: "/threads/:threadId",
    serve: (service) => service.getThread(),
  },
  {
    method: "get",
    path: "/threads/:threadId/history",
    serve: (service) => service.threadHistory(),
  },
  {
    method: "patch",
    path: "/messages/:messageId",
    serve: (service) => service.editMessage(),
  },
  {
    method: "delete",
    path: "/messages/:messageId",
    serve: (service) => service.deleteMessage(),
  },
  {
    method: "put",
    path: "/messages/:messageId/reactions/:reaction",
    serve: (service) => service.react(),
  },
  {
    method: "delete",
    path: "/messages/:messageId/reactions/:reaction",
    serve: (service) => service.react(),
  },
  { method: "get", path: "/search", serve: (service) => service.search() },
];

export function createApp(service: Service): OpenAPIHono {
  const app = new OpenAPIHono();

  // Registered without reading the body: a refused send must not buffer a 100 MB upload first.
  for (const route of UNSERVED_ROUTES) {
    app[route.method](route.path, () => route.serve(service));
  }

  app.openapi(listChatsRoute, async (c) => {
    const { workspaceId, kind } = c.req.valid("query");
    const chats = (await service.listChats()).filter(
      (chat) =>
        (kind === undefined || chat.kind === kind) &&
        (workspaceId === undefined ||
          ("workspaceId" in chat && chat.workspaceId === workspaceId)),
    );
    return c.json({ chats }, HTTP_OK);
  });

  app.openapi(listWorkspacesRoute, async (c) =>
    c.json({ workspaces: await service.listWorkspaces() }, HTTP_OK),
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

  app.onError(createHttpErrorHandler({ name: "mattermost-adapter" }));
  return app;
}

export interface MattermostEnv extends MattermostConfig {
  amqpUrl: string;
  stateDir: string;
  port: number;
}

export function readEnvConfig(
  env: Record<string, string | undefined>,
): MattermostEnv {
  return {
    ...readMattermostConfig(env),
    amqpUrl: requireEnv(env, "AMQP_URL"),
    stateDir: requireEnv(env, "STATE_DIR"),
    port: readPort(env, DEFAULT_PORT),
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  const env = readEnvConfig(process.env);
  // The publisher first: a bridge that starts before it has somewhere to publish would drop the
  // events its socket delivers in the meantime (the WhatsApp adapter's hard-won ordering rule).
  const publisher = await connectAmqpPublisher(env.amqpUrl);
  const bridges = env.servers.map(
    (server) =>
      new ServerBridge({
        serverKey: server.key,
        baseUrl: server.url,
        token: server.token,
        api: new MattermostApi(
          new RestTransport({
            baseUrl: server.url,
            token: server.token,
            fetch: (input, init) => fetch(input, init),
            limiter: new RateLimiter(),
          }),
        ),
        publisher,
        store: createStateStore(env.stateDir, server.key),
        socketFactory: createWsSocketFactory(),
        backfillDays: env.backfillDays,
        error: consoleErrorSink,
      }),
  );
  // One server being down must not keep the others from starting.
  for (const bridge of bridges) {
    void startWithRetry(bridge);
  }
  const backend = new MattermostBackend(bridges);
  const app = createApp(new Service(backend));
  const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
    // biome-ignore lint/suspicious/noConsole: process-entrypoint startup log, not debug output.
    console.log(`${PLATFORM}-adapter listening on port ${info.port}`);
  });
  applyKeepAliveTimeout(server, KEEP_ALIVE_TIMEOUT_MS);
  const shutdown = createShutdownHandler({
    name: "mattermost-adapter",
    server,
    stop: async () => {
      await backend.stop();
      await publisher.close();
    },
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

async function startWithRetry(bridge: ServerBridge): Promise<void> {
  for (let attempt = 0; !bridge.isStopped; attempt++) {
    try {
      await bridge.start();
      return;
    } catch (cause) {
      bridge.log("could not reach the server; retrying", cause);
      await new Promise((resolve) =>
        setTimeout(resolve, nextReconnectDelayMs(attempt)),
      );
    }
  }
}
