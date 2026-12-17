import process from "node:process";
import type { DatabaseSync } from "node:sqlite";
import { serve } from "@hono/node-server";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  type AmqpPublisher,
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
// biome-ignore lint/style/noRestrictedImports: server.ts is the one file in this package (besides service.ts) allowed to reach into its own internal/ — see the rule's message.
import { createCursorStore } from "./internal/cursorStore.js";
import {
  ImessageBackend,
  type ImessageBackendConfig,
  // biome-ignore lint/style/noRestrictedImports: server.ts is the one file in this package (besides service.ts) allowed to reach into its own internal/ — see the rule's message.
} from "./internal/imessageBackend.js";
import { Service } from "./service.js";

const HTTP_OK = 200;
const DEFAULT_PORT = 3000;

// Takes the Service and NOTHING else (SPC-52, same shape as the aggregator's SPC-50). This used to
// take an optional `capabilities` too, backed by a module-level DEFAULT_CAPABILITIES literal that
// restated ImessageBackend.getCapabilities() field for field with nothing tying the two together —
// so /capabilities was a second, undeclared server→backend edge while the other six routes went
// through Service, and a fallback the tests exercised could disagree with what production answers.
export function createApp(service: Service): OpenAPIHono {
  const app = new OpenAPIHono();

  // Shared, not re-inlined: the bodyLimit wiring, the 413 body shape and the malformed-body
  // ValidationError were copy-pasted into all three server.ts files and had to be kept in agreement
  // by hand. See @parole/standard's sendRoute.ts (SPC-60).
  registerSendRoute(app, {
    platform: "imessage",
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

  // Shared, not re-inlined -- this handler was copy-pasted into all three server.ts files and every
  // copy carried the same bug: it logged nothing, in either branch, so an unmapped exception reached
  // an operator only as an opaque empty-body 500. See @parole/standard's httpErrorHandler.ts (SPC-45).
  app.onError(createHttpErrorHandler({ name: "imessage-adapter" }));

  return app;
}

// tsup's esbuild "node-protocol" plugin unconditionally strips the "node:" prefix from every
// statically-analyzable "node:*" import specifier, including this one — but unlike most core
// modules, node:sqlite has no bare-name registration, so the bundled "sqlite" specifier fails to
// resolve at runtime. Routing the specifier through a variable keeps it out of esbuild's static
// resolution (the "node:" prefix survives into dist/server.js); the type annotation on `dbModule`
// keeps the destructured DatabaseSync fully typed regardless.
const NODE_SQLITE_MODULE_SPECIFIER = "node:sqlite";

export interface ImessageEnv {
  chatDbPath: string;
  attachmentsSandboxRoot: string;
  stateDir: string;
  amqpUrl: string;
  port: number;
}

export function readEnvConfig(
  env: Record<string, string | undefined>,
): ImessageEnv {
  return {
    chatDbPath: requireEnv(env, "CHAT_DB_PATH"),
    attachmentsSandboxRoot: requireEnv(env, "ATTACHMENTS_SANDBOX_ROOT"),
    // Required, not optional. This is where the poll cursors survive a restart -- without them the
    // watcher re-seeds from chat.db's tip on every boot and silently drops everything that arrived
    // while it was down (SPC-28). It MUST be a persistent directory: point it at a container's
    // ephemeral layer and the fix is void, with no error to tell you so.
    stateDir: requireEnv(env, "STATE_DIR"),
    // Required, not optional: with the WS /events stream gone, AMQP is the only way events leave
    // this adapter. Booting without it would silently discard every message forever.
    amqpUrl: requireEnv(env, "AMQP_URL"),
    // readPort, NOT `Number(env.PORT ?? DEFAULT_PORT)`: `??` misses the empty string, Number("") is
    // 0, and listen(0) silently binds a random ephemeral port. See @parole/standard's env.ts.
    port: readPort(env, DEFAULT_PORT),
  };
}

// Exported for serverBoot.test.ts, and that is the whole point: the `cursorStore` line below is the
// single wire that makes SPC-28's fix live in production, and until this function existed no test
// could see it. Deleting it left typecheck, all 328 tests and lint green.
export function createBackendConfig(
  env: ImessageEnv,
  deps: { db: DatabaseSync; publisher: AmqpPublisher },
): ImessageBackendConfig {
  return {
    db: deps.db,
    attachmentsSandboxRoot: env.attachmentsSandboxRoot,
    publisher: deps.publisher,
    cursorStore: createCursorStore(env.stateDir),
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  const env = readEnvConfig(process.env);
  const dbModule: typeof import("node:sqlite") = await import(
    NODE_SQLITE_MODULE_SPECIFIER
  );
  const db = new dbModule.DatabaseSync(env.chatDbPath, { readOnly: true });
  const publisher = await connectAmqpPublisher(env.amqpUrl);
  const backend = new ImessageBackend(
    createBackendConfig(env, { db, publisher }),
  );
  const service = new Service(backend);
  const app = createApp(service);
  const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
    // biome-ignore lint/suspicious/noConsole: process-entrypoint startup log, not debug output.
    console.log(`imessage-adapter listening on port ${info.port}`);
  });

  // 1s, pinned, NOT Node's 5s default -- and this line is load-bearing, not tidiness. A socket that
  // is mid-request survives server.close()'s idle sweep; when its response finishes it goes idle and
  // is then reaped after keepAliveTimeout, so that time is paid ON TOP of the request. Measured: a 2s
  // in-flight request drains in 7902ms at Node's default and 1908ms at 1s. Leave it at the default
  // and the forced exit fires before the teardown ever runs. See @parole/standard's shutdown.ts.
  applyKeepAliveTimeout(server, KEEP_ALIVE_TIMEOUT_MS);

  // Without this, SPC-28's fix only ever covers crashes. A redeploy or a supervisor SIGTERM would
  // kill the process mid-poll, losing whatever the broker had not yet confirmed -- and nothing would
  // ever close the publisher. backend.stop() closes it (unwinding a poll parked on a confirm), waits
  // for that poll to unwind, and only then closes chat.db.
  const shutdown = createShutdownHandler({
    name: "imessage-adapter",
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
