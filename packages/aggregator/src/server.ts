import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { serve, upgradeWebSocket } from "@hono/node-server";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  applyAllowedOrigins,
  applyKeepAliveTimeout,
  capabilitiesRoute,
  consoleErrorSink,
  createHttpErrorHandler,
  createShutdownHandler,
  getAttachmentRoute,
  getThreadRoute,
  historyRoute,
  INGEST_QUEUE,
  KEEP_ALIVE_TIMEOUT_MS,
  listChatsRoute,
  listThreadsRoute,
  listWorkspacesRoute,
  MAX_TOTAL_ATTACHMENT_BYTES,
  readAllowedOrigins,
  readPort,
  registerCreateThreadRoute,
  registerSendRoute,
  requireEnv,
  type SendAdmissionGate,
  searchRoute,
  threadHistoryRoute,
} from "@parole/standard";
import { WebSocketServer } from "ws";
// biome-ignore lint/style/noRestrictedImports: server.ts is the one file in this package (besides service.ts) allowed to reach into its own internal/ — see the rule's message.
import { AggregatorBackend } from "./internal/aggregatorBackend.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is the one file in this package (besides service.ts) allowed to reach into its own internal/ — see the rule's message.
import { createFetchAttachmentBytes } from "./internal/attachmentFetch.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is the one file in this package (besides service.ts) allowed to reach into its own internal/ — see the rule's message.
import { createDb, runMigrations } from "./internal/db.js";
import { createQueueConsumer } from "./internal/ingestion/queueConsumer.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is the one file in this package (besides service.ts) allowed to reach into its own internal/ — see the rule's message.
import type { AdapterRoute } from "./internal/routing.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is the one file in this package (besides service.ts) allowed to reach into its own internal/ — see the rule's message.
import { createS3AttachmentStore } from "./internal/s3.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is the one file in this package (besides service.ts) allowed to reach into its own internal/ — see the rule's message.
import { createSendBudget } from "./internal/sendBudget.js";
import { Service } from "./service.js";

const HTTP_OK = 200;
// The ceiling on attachment bytes the send proxy may hold at once (SPC-58). Two copies per send
// (the parsed one and the re-serialised forward) put the real heap high-water mark at ~2x this, so
// 128 MB caps the proxy at roughly 256 MB of attachment bytes however many clients show up.
// Deliberately just above MAX_TOTAL_ATTACHMENT_BYTES: one maximum-size upload always fits on its
// own, a second one waits, and ordinary text-only sends -- which cost nothing -- never queue.
const MAX_INFLIGHT_SEND_BYTES = 128 * 1024 * 1024;
// Short on purpose -- see SendBudgetOptions.acquireTimeoutMs, which explains why a long queue wait
// would break shutdown.ts's drain budget.
const SEND_ADMISSION_TIMEOUT_MS = 2000;
const DEFAULT_PORT = 3002;
const WS_CLOSE_POLICY_VIOLATION = 1008;

// Takes the Service and nothing else. It used to take the concrete AggregatorBackend as well, for
// the sole benefit of /capabilities — the one operation Backend did not declare (SPC-50). That
// second edge bypassed the request-validation boundary Service is documented to be, and it made
// every test in server.test.ts hand the same fake object to two constructors. `options` carries
// HTTP settings only, never capabilities or a backend.
export function createApp(
  service: Service,
  options: { allowedOrigins?: readonly string[] } = {},
): OpenAPIHono {
  const app = new OpenAPIHono();
  // Before every route: CORS middleware only answers for routes registered after it.
  applyAllowedOrigins(app, options.allowedOrigins ?? []);
  // Per app instance, not module-level: two createApp()s (a test, a future multi-tenant boot) must
  // not share one budget.
  const sendBudget = createSendBudget({
    maxBytes: MAX_INFLIGHT_SEND_BYTES,
    acquireTimeoutMs: SEND_ADMISSION_TIMEOUT_MS,
  });

  // Shared, not re-inlined: the bodyLimit wiring, the 413 body shape and the malformed-body
  // ValidationError were copy-pasted into all three server.ts files and had to be kept in agreement
  // by hand. See @parole/standard's sendRoute.ts (SPC-60). `admit` is the aggregator's only
  // divergence — and registerSendRoute applies it AROUND c.req.formData() by construction, so
  // SPC-58's ordering invariant no longer depends on how this handler happens to be written.
  // Content-Length is the only size signal available before the body is read. A chunked upload does
  // not carry one, so it is charged the full per-request cap rather than waved through.
  const admit: SendAdmissionGate = (c, run) => {
    const declared = Number(c.req.header("content-length"));
    const cost =
      Number.isFinite(declared) && declared > 0
        ? declared
        : MAX_TOTAL_ATTACHMENT_BYTES;
    return sendBudget.run(cost, run);
  };
  registerSendRoute(app, {
    platform: "aggregate",
    send: (formData) => service.send(formData),
    admit,
  });
  // Opening a thread buffers the same multipart body a send does, so it shares the same byte budget.
  registerCreateThreadRoute(app, {
    platform: "aggregate",
    createThread: (chatId, formData) => service.createThread(chatId, formData),
    admit,
  });

  app.openapi(listWorkspacesRoute, async (c) => {
    const workspaces = await service.listWorkspaces();
    return c.json({ workspaces }, HTTP_OK);
  });

  app.openapi(listChatsRoute, async (c) => {
    const { workspaceId, kind } = c.req.valid("query");
    const chats = await service.listChats({ workspaceId, kind });
    return c.json({ chats }, HTTP_OK);
  });

  app.openapi(historyRoute, async (c) => {
    const { chatId } = c.req.valid("param");
    const { cursor, limit, scope, includeDeleted } = c.req.valid("query");
    const { messages, nextCursor } = await service.history(chatId, {
      cursor,
      limit: limit ? Number(limit) : undefined,
      scope,
      includeDeleted: includeDeleted === "true",
    });
    return c.json({ messages, nextCursor }, HTTP_OK);
  });

  app.openapi(listThreadsRoute, async (c) => {
    const { chatId } = c.req.valid("param");
    const { cursor, limit, archived } = c.req.valid("query");
    const { threads, nextCursor } = await service.listThreads(chatId, {
      cursor,
      limit: limit ? Number(limit) : undefined,
      archived: archived === undefined ? undefined : archived === "true",
    });
    return c.json({ threads, nextCursor }, HTTP_OK);
  });

  app.openapi(getThreadRoute, async (c) => {
    const { threadId } = c.req.valid("param");
    return c.json(await service.getThread(threadId), HTTP_OK);
  });

  app.openapi(threadHistoryRoute, async (c) => {
    const { threadId } = c.req.valid("param");
    const { cursor, limit } = c.req.valid("query");
    const { messages, nextCursor } = await service.threadHistory(threadId, {
      cursor,
      limit: limit ? Number(limit) : undefined,
    });
    return c.json({ messages, nextCursor }, HTTP_OK);
  });

  app.openapi(searchRoute, async (c) => {
    const { q, cursor, limit, workspaceId, chatId, threadId } =
      c.req.valid("query");
    const { messages, nextCursor } = await service.search(q, {
      cursor,
      limit: limit ? Number(limit) : undefined,
      workspaceId,
      chatId,
      threadId,
    });
    return c.json({ messages, nextCursor }, HTTP_OK);
  });

  app.openapi(getAttachmentRoute, async (c) => {
    const { attachmentId } = c.req.valid("param");
    const { data, mimeType } = await service.getAttachment(attachmentId);
    return new Response(data, {
      status: HTTP_OK,
      headers: { "Content-Type": mimeType },
    });
  });

  app.openapi(capabilitiesRoute, async (c) =>
    c.json(await service.getCapabilities(), HTTP_OK),
  );

  app.get(
    "/events",
    upgradeWebSocket((c) => {
      let unsubscribe: (() => void) | undefined;
      return {
        onOpen(_evt, ws) {
          // /events is live-only, and says so out loud (SPC-55). This used to JSON.parse a
          // `cursors` param, reject malformed JSON, and thread the result down to a watch() that
          // named it `_cursors` and never looked at it — so the one client that actually tried to
          // resume was told its token was fine and then quietly served a live-only stream, losing
          // everything between its cursor and now. Refusing is the honest answer while there is
          // nothing to replay from: the aggregator stores state, not an event log. Do NOT "fix"
          // this by dropping the check — an ignored resume token is silent data loss, and the
          // client cannot tell.
          if (c.req.query("cursors") !== undefined) {
            ws.close(
              WS_CLOSE_POLICY_VIOLATION,
              "cursors is not supported: /events is live-only",
            );
            return;
          }
          unsubscribe = service.subscribe((event) =>
            ws.send(JSON.stringify(event)),
          );
        },
        onClose() {
          unsubscribe?.();
        },
      };
    }),
  );

  // Shared, not re-inlined -- see @parole/standard's httpErrorHandler.ts (SPC-45). This service has
  // the most to lose from the silent version: getCapabilities() fans out to both adapters over HTTP
  // and Zod-parses each response, and send() proxies live to whichever adapter owns the ChatId --
  // so a down adapter, a shape drift, or a routing miss all surface here as plain exceptions.
  app.onError(createHttpErrorHandler({ name: "aggregator" }));

  return app;
}

export interface AggregatorEnv {
  dbUrl: string;
  amqpUrl: string;
  s3Bucket: string;
  s3Region: string;
  s3Endpoint: string | undefined;
  s3ForcePathStyle: boolean;
  imessageBaseUrl: string;
  whatsappBaseUrl: string;
  // Adapters added with the channels/threads contract. Optional: a deployment runs only the
  // platforms it bridges, and each one's attachment fetch and send route need its URL here.
  optionalAdapters: AdapterRoute[];
  // Browser origins allowed to call this server; empty (the default) allows none.
  allowedOrigins: string[];
  port: number;
}

const OPTIONAL_ADAPTER_ENV = [
  { platform: "discord", variable: "ADAPTER_DISCORD_URL" },
  { platform: "slack", variable: "ADAPTER_SLACK_URL" },
  { platform: "mattermost", variable: "ADAPTER_MATTERMOST_URL" },
];

export function adapterRoutes(env: AggregatorEnv): AdapterRoute[] {
  return [
    { platform: "imessage", baseUrl: env.imessageBaseUrl },
    { platform: "whatsapp", baseUrl: env.whatsappBaseUrl },
    ...env.optionalAdapters,
  ];
}

export function readEnvConfig(
  env: Record<string, string | undefined>,
): AggregatorEnv {
  return {
    dbUrl: requireEnv(env, "DATABASE_URL"),
    amqpUrl: requireEnv(env, "AMQP_URL"),
    s3Bucket: requireEnv(env, "S3_BUCKET"),
    s3Region: env.S3_REGION ?? "us-east-1",
    s3Endpoint: env.S3_ENDPOINT,
    s3ForcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
    imessageBaseUrl: requireEnv(env, "ADAPTER_IMESSAGE_URL"),
    whatsappBaseUrl: requireEnv(env, "ADAPTER_WHATSAPP_URL"),
    optionalAdapters: OPTIONAL_ADAPTER_ENV.flatMap(({ platform, variable }) => {
      const baseUrl = env[variable];
      return baseUrl ? [{ platform, baseUrl }] : [];
    }),
    allowedOrigins: readAllowedOrigins(env),
    // readPort, NOT `Number(env.PORT ?? DEFAULT_PORT)`: `??` misses the empty string, Number("") is
    // 0, and listen(0) silently binds a random ephemeral port. See @parole/standard's env.ts.
    port: readPort(env, DEFAULT_PORT),
  };
}

// Structurally typed, so serverBoot.test.ts can drive the whole teardown with three plain fakes --
// no Postgres, no RabbitMQ, no real ws. AggregatorBackend.stop() is deliberately a no-op (it owns
// no connection of its own), so unlike the adapters there is no single object to hand the shutdown
// handler; the teardown IS this composition, and until now nothing called any of it.
export interface AggregatorTeardown {
  consumer: { stop(): Promise<void> };
  wss: { clients: Set<{ terminate(): void }>; close(): void };
  endPool: () => Promise<void>;
}

export function createTeardown(deps: AggregatorTeardown): {
  beforeDrain: () => void;
  stop: () => Promise<void>;
} {
  return {
    // Runs BEFORE the HTTP drain, and must. server.close() calls back only once the last connection
    // has ended -- and an upgraded WebSocket connection never ends on its own. One live /events
    // subscriber deadlocks the drain until the forced exit(1) fires, with the teardown below never
    // running at all. Measured, not theorised (Node v26, ws 8.21, @hono/node-server 2.0.8):
    // close(cb) DID NOT FIRE within 3000ms with a single subscriber attached.
    //
    // Three plausible ways to avoid this are each silently broken, so do not "simplify" it:
    //   * wss.close() alone            -> STILL HANGS. With noServer:true it only flips the server to
    //                                     CLOSING and waits for clients to leave of their own accord;
    //                                     it never touches the sockets (ws/lib/websocket-server.js).
    //   * server.closeAllConnections() -> STILL HANGS. Node drops a socket from its connection
    //                                     tracking once it has been upgraded, so the method cannot
    //                                     even see the WebSocket. (Measured: it destroys an idle
    //                                     keep-alive socket in the same run, proving it ran.)
    //   * client.close() (the polite   -> Works only if the peer answers the close frame. A client
    //     close handshake)                that ignores it stalls for ws's 30s closeTimeout --
    //                                     measured at 30004ms. That is 4x the whole shutdown budget,
    //                                     and a hung subscriber is exactly what a shutdown must
    //                                     survive. terminate() is abrupt on purpose.
    //
    // Order: stop accepting, THEN drain. wss.close() first makes ws reject late upgrades (503), so
    // nothing new can attach while we are tearing down. (Both statements are synchronous, so no event
    // loop turn separates them and no upgrade can interleave regardless -- but the order still states
    // the intent, and it stops being free the moment someone makes this function async.)
    //
    // Note @hono/node-server ALREADY does `server.on("close", () => wss.close())` internally
    // (index.mjs:938) -- which is circular and useless here: the http server's "close" event fires
    // only once all connections have ended, which is the very thing the WebSocket is blocking. The
    // library ships no mitigation of its own. This is it.
    beforeDrain: () => {
      deps.wss.close();
      for (const client of deps.wss.clients) {
        // Individually guarded. One client that fails to terminate must not strand the others: any
        // client left alive holds the HTTP drain open until the forced exit, so "terminate as many as
        // we can" strictly beats "abort at the first failure". (ws 8.21's terminate() has no
        // synchronous throw path today -- this is defence against a future one, and against whatever
        // a different WS library would do.)
        try {
          client.terminate();
        } catch {
          // Nothing useful to do, and nowhere useful to say it: we are mid-shutdown, and the drain
          // that follows is the thing that actually reports failure.
        }
      }
    },
    stop: async () => {
      let consumerError: unknown;
      try {
        // The consumer first: it is the only thing still writing to the pool.
        await deps.consumer.stop();
      } catch (cause) {
        consumerError = cause;
      }

      // ...but the pool closes even if that threw. A leaked pg pool holds its connections open until
      // Postgres times them out; on a crash-loop that is how max_connections is exhausted.
      //
      // Deliberately NOT `finally { await deps.endPool(); }`: if endPool() ALSO rejects, the finally's
      // rejection silently REPLACES the consumer's, and the shutdown handler then logs the wrong cause
      // -- on the one path where the log is the entire justification for setExitCode over exit(1).
      try {
        await deps.endPool();
      } catch (poolError) {
        throw consumerError === undefined
          ? poolError
          : new AggregateError(
              [consumerError, poolError],
              "aggregator teardown failed",
            );
      }

      if (consumerError !== undefined) {
        throw consumerError;
      }
    },
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  const env = readEnvConfig(process.env);
  const routes = adapterRoutes(env);
  // Computed from server.ts's own import.meta.url, not db.ts's -- tsup bundles this file into a
  // single dist/server.js, so server.ts's depth relative to the package root is bundler-invariant
  // (one level down in both src/server.ts and dist/server.js), unlike db.ts's, which would only
  // resolve correctly in dev before being inlined into the bundle.
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../drizzle",
  );
  const db = createDb(env.dbUrl);
  await runMigrations(db, migrationsFolder);
  const s3 = createS3AttachmentStore({
    bucket: env.s3Bucket,
    region: env.s3Region,
    endpoint: env.s3Endpoint,
    forcePathStyle: env.s3ForcePathStyle,
  });
  const backend = new AggregatorBackend({ db, s3, routes });
  const upsertDeps = {
    db,
    s3,
    fetchAttachmentBytes: createFetchAttachmentBytes(routes),
  };

  const consumer = createQueueConsumer({
    amqpUrl: env.amqpUrl,
    queueName: INGEST_QUEUE,
    onEvent: (event) => backend.ingestEvent(upsertDeps, event),
  });
  await consumer.start();

  const service = new Service(backend);
  const app = createApp(service, { allowedOrigins: env.allowedOrigins });
  const wss = new WebSocketServer({ noServer: true });
  const server = serve(
    {
      fetch: app.fetch,
      port: env.port,
      websocket: { server: wss },
    },
    (info) => {
      // biome-ignore lint/suspicious/noConsole: process-entrypoint startup log, not debug output.
      console.log(`aggregator listening on port ${info.port}`);
    },
  );

  applyKeepAliveTimeout(server, KEEP_ALIVE_TIMEOUT_MS);

  // The aggregator had NO shutdown handler at all until SPC-30 -- it died hard on every redeploy,
  // severing in-flight requests and dropping its AMQP channel without a drain. Ingest itself
  // survived that (an unacked message is redelivered), but nothing else did, and both
  // consumer.stop() and the pool's own close were written and then never called from here.
  const { beforeDrain, stop } = createTeardown({
    consumer,
    wss,
    endPool: () => db.$client.end(),
  });
  const shutdown = createShutdownHandler({
    name: "aggregator",
    server,
    beforeDrain,
    stop,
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
