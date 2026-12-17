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
  historyRoute,
  KEEP_ALIVE_TIMEOUT_MS,
  listChatsRoute,
  readPort,
  registerSendRoute,
  requireEnv,
  searchRoute,
} from "@parole/standard";
import {
  createBaileysSocketFactory,
  createWhatsAppConnection,
  // biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/socket.js";
// biome-ignore lint/style/noRestrictedImports: server.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { WhatsAppBackend } from "./internal/whatsappBackend.js";
import { Service } from "./service.js";

const HTTP_OK = 200;
const DEFAULT_PORT = 3001;

// Takes the Service and NOTHING else (SPC-52, same shape as the aggregator's SPC-50). This used to
// take an optional `capabilities` too, backed by a module-level DEFAULT_CAPABILITIES literal that
// restated WhatsAppBackend.getCapabilities() field for field with nothing tying the two together —
// so /capabilities was a second, undeclared server→backend edge while the other six routes went
// through Service, and a fallback the tests exercised could disagree with what production answers.
export function createApp(service: Service): OpenAPIHono {
  const app = new OpenAPIHono();

  // Shared, not re-inlined: the bodyLimit wiring, the 413 body shape and the malformed-body
  // ValidationError were copy-pasted into all three server.ts files and had to be kept in agreement
  // by hand. See @parole/standard's sendRoute.ts (SPC-60).
  registerSendRoute(app, {
    platform: "whatsapp",
    send: (formData) => service.send(formData),
  });

  app.openapi(listChatsRoute, async (c) => {
    const chats = await service.listChats();
    return c.json({ chats }, HTTP_OK);
  });

  app.openapi(historyRoute, async (c) => {
    const { chatId } = c.req.valid("param");
    const { cursor, limit } = c.req.valid("query");
    const { messages, nextCursor } = await service.history(chatId, {
      cursor,
      limit: limit ? Number(limit) : undefined,
    });
    return c.json({ messages, nextCursor }, HTTP_OK);
  });

  app.openapi(searchRoute, async (c) => {
    const { q, cursor, limit } = c.req.valid("query");
    const { messages, nextCursor } = await service.search(q, {
      cursor,
      limit: limit ? Number(limit) : undefined,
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

  app.openapi(capabilitiesRoute, (c) =>
    c.json(service.getCapabilities(), HTTP_OK),
  );

  // Shared, not re-inlined -- see @parole/standard's httpErrorHandler.ts (SPC-45). Note this
  // adapter's listChats/history/search answer 501 NOT_SUPPORTED by design (the adapter rule: reads
  // are the aggregator's job), and the shared handler deliberately does NOT log those -- an
  // advertised refusal is not an incident.
  app.onError(createHttpErrorHandler({ name: "whatsapp-adapter" }));

  return app;
}

export interface WhatsAppEnv {
  authDir: string;
  mediaDir: string;
  amqpUrl: string;
  port: number;
  testSocketUrl?: string;
}

export function readEnvConfig(
  env: Record<string, string | undefined>,
): WhatsAppEnv {
  return {
    authDir: requireEnv(env, "WHATSAPP_AUTH_DIR"),
    mediaDir: requireEnv(env, "WHATSAPP_MEDIA_DIR"),
    // Required, not optional: with the WS /events stream gone, AMQP is the only way events leave
    // this adapter. Booting without it would silently discard every message forever.
    amqpUrl: requireEnv(env, "AMQP_URL"),
    // readPort, NOT `Number(env.PORT ?? DEFAULT_PORT)`: `??` misses the empty string, Number("") is
    // 0, and listen(0) silently binds a random ephemeral port. See @parole/standard's env.ts.
    port: readPort(env, DEFAULT_PORT),
    // Optional, test-only escape hatch (SPC-35) -- undefined in production.
    testSocketUrl: env.WHATSAPP_TEST_SOCKET_URL,
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  const env = readEnvConfig(process.env);
  const connection = createWhatsAppConnection(
    createBaileysSocketFactory(
      env.authDir,
      env.testSocketUrl ? { waWebSocketUrl: env.testSocketUrl } : {},
    ),
  );
  // Order is load-bearing: connection.start() goes LAST, after the publisher and the backend exist.
  //
  // socket.ts's dispatch() fans out to whatever listeners are registered at dispatch time and
  // buffers NOTHING, and it is `new WhatsAppBackend(...)` below that constructs the EventBridge
  // which registers onEvent(). So anything Baileys emits between start() and that constructor is
  // dropped on the floor, irrecoverably. Starting the socket first made that window unbounded,
  // because connectAmqpPublisher retries on a backoff until the broker shows up -- a RabbitMQ that
  // is slow to boot (or briefly down) silently widened it to minutes.
  //
  // What falls into the window is the worst possible thing to lose: `messaging-history.set` is
  // WhatsApp's ONLY backfill and its only source of chat names, it is delivered once at
  // pairing-time, and it is never re-sent. Missing it means a permanently empty, permanently
  // unnamed history -- with no way to ask for it again short of re-pairing the device.
  const publisher = await connectAmqpPublisher(env.amqpUrl);
  const backend = new WhatsAppBackend({
    connection,
    mediaDir: env.mediaDir,
    publisher,
  });
  await connection.start();
  const service = new Service(backend);
  const app = createApp(service);
  const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
    // biome-ignore lint/suspicious/noConsole: process-entrypoint startup log, not debug output.
    console.log(`whatsapp-adapter listening on port ${info.port}`);
  });

  applyKeepAliveTimeout(server, KEEP_ALIVE_TIMEOUT_MS);

  // WhatsApp has no cursor to protect, but an unclosed Baileys socket and an unclosed AMQP
  // connection both keep the process alive past the point it was asked to exit.
  const shutdown = createShutdownHandler({
    name: "whatsapp-adapter",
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
