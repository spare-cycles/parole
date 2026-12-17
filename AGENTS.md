# Parole

pnpm + Turborepo TypeScript monorepo, three parts:

1. **The standard**: `packages/standard` (`@parole/standard`): the Zod wire contract (REST routes, AMQP/WS events, generated OpenAPI/AsyncAPI), the shared runtime modules every service uses, and the conformance suite in `@parole/standard/testing` that every implementation must pass.
2. **Reference implementations**: `packages/imessage-adapter`, `packages/whatsapp-adapter` (platform adapters) and `packages/aggregator` (stores every adapter's events, serves the unified view).
3. **Client**: `packages/web` (`@parole/web`), a read-only React browser client for any Parole server.

Channels/threads spec: `docs/specs/2026-12-16-channels-threads-design.md` (contract and aggregator), with one file per platform beside it (`-slack.md`, `-discord.md`, `-mattermost.md`).

## Contents

- Critical constraints
- Commands and CI
- Required environment variables
- Architecture: the adapter rule
- Architecture: AMQP event flow
- Contract model: workspaces, chats, threads, messages
- Contract rules in `@parole/standard`
- Lint and type rules
- Tests: unit, PGlite, manual, subprocess
- Test mocking rules
- Aggregator: Postgres schema and Drizzle
- Aggregator: ingestion and the queue consumer
- Aggregator: HTTP routes, send proxy, `/events`
- Process lifecycle: `shutdown.ts`
- Reconnect lifecycle: `reconnect.ts` and `amqpPublisher.ts`
- HTTP errors: `httpErrorHandler.ts` and `errors.ts`
- WhatsApp adapter
- iMessage adapter
- Slack adapter
- Discord adapter
- Mattermost adapter
- Web client
- Verifying platform semantics
- Issue references
- Critical constraints (repeat)

## Critical constraints

- **Adapter rule.** An adapter never keeps a store of its own and never serves a live `/events` stream. It publishes events to AMQP and serves `send`, `getAttachment` and `getCapabilities`, plus reads (`listChats`, `history`, `search`) only from a store the platform itself owns (iMessage's `chat.db`). Reads it cannot serve throw `NotSupportedError` (501) and report `false` in `/capabilities`. Reads and the durable `/events` stream belong to the aggregator.
- **The contract has one home: `packages/standard`.** Change a route, event or entity schema there, then regenerate and commit the artifacts: `pnpm --filter @parole/standard generate:asyncapi` after editing `events.ts`; `pnpm --filter @parole/standard generate:openapi` after editing anything a route schema reaches (`operations.ts`, `message.ts`, `capabilities.ts`, …). `asyncapi.test.ts` and `openapi.test.ts` fail when the committed `asyncapi.yaml`/`openapi.yaml` differ from the generator output.
- **Announce before you reference.** Publish `workspace.upserted` before a `chat.upserted` naming it, `chat.upserted` before any event naming the chat, `thread.upserted` before any event naming the thread, and a state event (`group.changed`, `channel.changed`) before the system message that renders it. Enforce it inside the adapter's single `emit()` (`EventBridge.emit` for WhatsApp, `Watcher.emit` for iMessage), never at call sites. `checkOrdering` in `@parole/standard/testing` checks it.
- **Reuse the shared modules in `@parole/standard`; do not re-inline them**: `shutdown.ts` (`createShutdownHandler`), `reconnect.ts`, `amqpPublisher.ts` (`connectAmqpPublisher`), `httpErrorHandler.ts` (`createHttpErrorHandler`), `sendRoute.ts` (`registerSendRoute`, `registerCreateThreadRoute`), `pagination.ts` (`resolveLimit`), `ids.ts` (`requireChatId`, …), `logging.ts` (`consoleErrorSink`), `sendMessage.ts` (`buildOptimisticSentMessage`).
- **No `as` casts in non-test `.ts` files** (`biome-plugins/no-as-cast.grit`). Use `!`, a type guard or a Zod parse.
- **`internal/` is package-private.** Import a package's `internal/` only from that package's own `server.ts`, `service.ts` or `testing/`, with `// biome-ignore lint/style/noRestrictedImports: <reason>`. Never import another package's `internal/`.
- **A `MessagingError`'s `message` is a fixed authored string.** Put the raw failure in `cause` and log it with `consoleErrorSink`; `message` goes verbatim into the HTTP response, and raw causes carry phone numbers, message text and file paths.
- **Run `*.manual.test.ts` only through `test:manual`** (`pnpm --filter @parole/<pkg> run test:manual <file>`). `vitest run <file>.manual.test.ts` matches zero files and exits green.
- **Irreversible or disruptive commands:**
  - `docker compose down -v` deletes the `postgres-data`, `rabbitmq-data` and `minio-data` volumes (all local data).
  - Renaming a column with `drizzle-kit generate` without `--hints '[{"type":"rename",…}]'` generates drop-and-create: data loss. Check the migration says `RENAME COLUMN`.
  - `MANUAL_SUBPROCESS_DESTRUCTIVE=1` pauses the local `rabbitmq` container for about 11 s; run it only when nothing else uses that container.
  - WhatsApp tests connect only to `WHATSAPP_TEST_SOCKET_URL` with a fresh, never-paired auth dir, never to WhatsApp's production servers (account risk).

## Commands and CI

```bash
pnpm install --frozen-lockfile
pnpm build      # turbo run build, dependency-ordered
pnpm typecheck  # turbo run typecheck (tsc --noEmit per package), depends on ^build
pnpm test       # turbo run test, depends on build
pnpm lint       # turbo run lint (biome check . per package)
pnpm format     # biome format --write . (root only)

pnpm --filter @parole/<standard|imessage-adapter|whatsapp-adapter|slack-adapter|discord-adapter|mattermost-adapter|aggregator|web> <build|test|typecheck|lint>
pnpm --filter @parole/web dev                           # web client on http://localhost:5173 (Bun.serve, HMR)
pnpm --filter @parole/aggregator run db:generate        # after editing schema.ts
pnpm --filter @parole/standard generate:asyncapi        # after editing events.ts
pnpm --filter @parole/standard generate:openapi         # after editing a route schema
pnpm --filter @parole/whatsapp-adapter run pair         # pair a WhatsApp account (scripts/pair.ts)
docker compose up -d postgres rabbitmq minio            # local infra (root docker-compose.yml)
```

CI is Woodpecker, `.woodpecker/check.yaml`: install, `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm lint` on every push and PR. Node 22 or later (`node:sqlite`). Biome warnings do not fail `pnpm lint`; errors do.

## Required environment variables

`requireEnv` (`@parole/standard`'s `env.ts`) throws at boot when one is unset.

| Service | Variables |
|---|---|
|aggregator|`DATABASE_URL`, `AMQP_URL`, `S3_BUCKET`, `ADAPTER_IMESSAGE_URL`, `ADAPTER_WHATSAPP_URL`; optional `CORS_ALLOWED_ORIGINS` (comma-separated bare origins a browser may call from; unset allows none)|
| imessage-adapter | `CHAT_DB_PATH`, `ATTACHMENTS_SANDBOX_ROOT`, `STATE_DIR`, `AMQP_URL` |
| whatsapp-adapter | `WHATSAPP_AUTH_DIR`, `WHATSAPP_MEDIA_DIR`, `AMQP_URL`; optional `WHATSAPP_TEST_SOCKET_URL` |
| slack-adapter | `SLACK_WORKSPACES`, `STATE_DIR`, `AMQP_URL`; optional `SLACK_BACKFILL_DAYS`, `SLACK_REPLY_WINDOW_DAYS`, `PORT` (3003) |
| discord-adapter | `DISCORD_BOT_TOKEN`, `STATE_DIR`, `AMQP_URL`; optional `DISCORD_GUILD_MEMBERS_INTENT`, `DISCORD_BACKFILL_DAYS`, `PORT` (3004) |
| mattermost-adapter | `MATTERMOST_SERVERS` plus each entry's `tokenRef` variable, `STATE_DIR`, `AMQP_URL`; optional `MATTERMOST_BACKFILL_DAYS`, `PORT` (3005) |

An unreachable broker does not fail boot: each adapter awaits `connectAmqpPublisher()` before `serve()`, and its retry loop never gives up, so the HTTP server does not start until RabbitMQ answers. The aggregator instead fails loudly at `consumer.start()`.

`STATE_DIR` (iMessage, Slack, Discord, Mattermost) must be persistent storage; see "iMessage adapter".

## Architecture: the adapter rule

- WhatsApp's `Backend` declares `listChats`/`history`/`search` and implements them by throwing `NotSupportedError`; its `/capabilities` reports them `false`. iMessage serves them from `chat.db`.
- Neither adapter serves WS `/events`; clients subscribe to the aggregator's `/events`.
- Each package's request path is `server.ts` (Hono `OpenAPIHono`, REST) → `service.ts` (`Service`: request validation with `@parole/standard` schemas) → `internal/<platform>Backend.ts` (`Backend`, declared in `internal/backend.ts`).
- Every `createApp` takes only the `Service`. Capabilities flow `Backend.getCapabilities()` → `Service.getCapabilities()` → `/capabilities`; never pass the backend or a capabilities literal to `createApp`. Test such a route with `vi.spyOn(service, "getCapabilities")` and test the `Service` pass-through with `toBe` against one stable const, because the response body is identical either way.
- The aggregator serves `listWorkspaces`, `listChats`, `history`, `search`, `listThreads`, `getThread`, `threadHistory`, `getAttachment` and `watch` from Postgres/S3; `send` and `createThread` proxy to the owning adapter, resolved from the id's platform prefix. Its `/capabilities` is the union across configured adapters.

## Architecture: AMQP event flow

- Exchange `EVENTS_EXCHANGE` = `openmsg.events` (topic); queue `INGEST_QUEUE` = `aggregator.openmsg.events`; `RETRY_EXCHANGE` = `openmsg.events.retry`. All in `packages/standard/src/amqp.ts`.
- Publish only through `connectAmqpPublisher` (`packages/standard/src/amqpPublisher.ts`). It asserts and binds `INGEST_QUEUE` itself before publishing, because a topic exchange drops messages no binding matches and delivery must not depend on which process started first. It reconnects with backoff and drains a FIFO outbox on a confirm channel; `publish()` resolves only after the broker confirms.
- The aggregator's consumer and every publisher assert `INGEST_QUEUE` with identical arguments, including `x-dead-letter-exchange` = `RETRY_EXCHANGE`. Import `RETRY_EXCHANGE`; never restate it. AMQP refuses a redeclare with different arguments (406 `PRECONDITION_FAILED`). When a local broker refuses the assert after a queue-argument change, delete `aggregator.openmsg.events` in the management UI (`localhost:15672`).
- Backfill: iMessage replays all of `chat.db` on a first run (see "iMessage adapter"). WhatsApp gets one bounded backfill at pairing only (see "WhatsApp adapter").

## Contract model: workspaces, chats, threads, messages

```
Workspace (optional)   Slack team · Discord guild · Mattermost team; an attribute of a chat, never in an id
  └─ Chat              kind: dm | group | channel — a channel IS a Chat (ChatId, /chats, chats table)
       └─ Thread       kind: reply_chain (Slack, Mattermost) | named (Discord); depth exactly 1
            └─ Message kind: regular | system (published); the aggregator also serves deleted tombstones
```

- Every entity with variants is a `z.discriminatedUnion` on a required tag (`kind`; nested choices use their own tag: `access.state`, `posting.mode`, `root.placement`, `archive.state`, `content.scope`). Every variant is a `z.strictObject`, so a key from another variant is rejected, not stripped.
- Register every variant with `.openapi("Name")`. One unregistered variant makes zod-to-openapi drop the discriminator; `channelsThreads.test.ts` fails on any `oneOf` without a `discriminator` in either generated document.
- Ids are `<platform>:<kind>:<native>`. `WorkspaceId` uses kind `ws`, `ThreadId` kind `thread`. A thread id is opaque; never derive it from a message id. `ParticipantId`'s kind is an open token (each adapter names its own namespace, e.g. `handle`, `jid`) except the reserved `chat|msg|att|ws|thread`.
- A thread's messages carry `chatId` = the parent chat and `thread: { id, alsoInChannel }`. `replyToId` is a separate single "in reply to" link (iMessage `thread_originator_guid`, WhatsApp `contextInfo.stanzaId`, Discord `message_reference`); Slack and Mattermost never set it.
- `Message.platform` names the platform (the field is `platform`, never `service`; `Service` is the validation class).
- Keep the flat fields until a contract v2: `isGroup`, a channel's empty `participantIds`, a system message's `text`/`senderId`/`attachments`. Tombstones come back only on routes that ask for them.
- Losing access never deletes. A removed bot, uninstalled app or revoked token publishes a lost `access` state or `workspace.removed { reason: "access_lost" }`. `chat.deleted`/`thread.deleted` are only for deletions the platform reports; deleted chats are kept with `deleted_at`.
- Slack, Discord and Mattermost adapters report `send`/`sendToThread`/`createThread` `false` and answer 501 until the aggregator has auth. Outbound edit, delete and reactions are phase 2: the `editMessage`/`deleteMessage`/`react` capability flags exist, every adapter reports them `false`, and their routes are reserved.
- Import `GroupChangeType`, `ConnectionState`, `PresenceStatus` from `@parole/standard` (derived from the event schemas); never hand-copy those unions.
- The aggregator's consumer runs `upgradeLegacyEvent()` (`packages/standard/src/legacyEvent.ts`) before `StandardEvent.parse` for events queued under the pre-channels/threads shape. Delete it one release after the channels/threads deploy.

## Contract rules in `@parole/standard`

- **Pagination** (`pagination.ts`): `history`/`search`/thread history return `HistoryPage` `{ messages, nextCursor }`. Run every caller-supplied `limit` through `resolveLimit()` (0, negative and non-integer fall back to the default) and fetch `limit + 1` rows to detect more. Its `fallback` parameter is `DEFAULT_HISTORY_LIMIT` (50) for pages and 500 for iMessage's `queryChanges()` backfill chunks. Never write a local limit helper.
- **Shared types**: import `HistoryOptions`, `HistoryPage` (`pagination.ts`) and `AttachmentPayload` (`message.ts`, `getAttachment`'s `{ data, mimeType, filename }`) from `@parole/standard`; never redeclare them. `AttachmentPayload` stays separate from the wire `Attachment` schema (metadata inside every `Message`). After touching `operations.ts`'s `HistoryPageResponse`, rerun the openapi drift guard.
- **Drift guard scope**: `openapi.test.ts` checks `buildOpenApiDocument()`'s docs-only manifest built from the shared route objects, not each `server.ts`'s own `OpenAPIHono`; drift between a server and the published document is not caught.
- **`POST /messages`**: register it only with `registerSendRoute` (`sendRoute.ts`); thread creation with `registerCreateThreadRoute`. Pass any gating as the `admit` wrapper: it runs before `c.req.formData()` buffers the body (pinned by "runs admit before the body is read, and only then buffers it" in `sendRoute.test.ts`). Keep the generic `E extends Env` parameter: a plain `Hono` parameter forces an `as` cast at every call site; `sendRoute.test.ts` uses `OpenAPIHono` for that reason. Bodies over `MAX_TOTAL_ATTACHMENT_BYTES` (100 MB, `sendMessage.ts`) get 413 from `bodyLimit`; 413 is not in `ErrorHttpStatus`. Each server's "not multipart" test asserts the full 400 body, platform included.
- **Send result**: answer an adapter's successful `send()` with `buildOptimisticSentMessage` (`sendMessage.ts`). Keep `attachments: []` (an upload has no `AttachmentId` until the platform's row is read back) and `sentAt` an ISO string. Each adapter's send test asserts the result's `platform`, `senderId` and `id` prefix; those catch a pasted `platform`/`participantKind` pair.
- **Id validation**: each `Service` validates incoming ids with the `require*Id` helpers in `ids.ts` (`requireChatId`, `requireAttachmentId`; the aggregator also `requireThreadId`), and those methods are `async`, so a bad id is a rejected promise, not a synchronous throw. `search()` takes free text and is not validated.
- **Error lines**: log through `consoleErrorSink` (`logging.ts`); `console.error(message, undefined)` prints a bare `undefined`.
- **Two entry points besides `testing`**: `@parole/standard` (everything) and `@parole/standard/contract` (`contract.ts`: schemas, ids, routes, error classes, events, pagination, send/thread form helpers), which a browser bundles. Nothing reachable from `contract.ts` may import a Node built-in, `amqplib` or `hono`: `contract.test.ts` walks its import graph and allows only `@hono/zod-openapi`. Use the Web Crypto global (`crypto.randomUUID()`), never `node:crypto`, in those modules. A new schema module the client needs goes in `contract.ts`'s export list; server runtime goes in `index.ts`.
- **CORS** (`cors.ts`): `readAllowedOrigins(env)` parses `CORS_ALLOWED_ORIGINS` (bare origins only, a path or `*` throws at boot); `applyAllowedOrigins(app, origins)` installs Hono's `cors` for GET/HEAD/POST/OPTIONS and skips WebSocket upgrades. Call it in `createApp` before any route. Only the aggregator wires it (`createApp(service, { allowedOrigins })`); an adapter that a browser must call would wire it the same way.
- **Test helpers**: test-only code goes in `packages/standard/src/testing/` (subpath export `@parole/standard/testing`, its own tsup entry), never re-exported from `index.ts`. It holds the `form()` FormData helper and the conformance checkers (`checkOrdering`, `checkStableIds`, `checkCapabilityHonesty`, `checkAccessLossNotDeletion`, …), which return violation sentences: assert `toEqual([])`.

## Lint and type rules

- Biome (`biome.json`) runs `preset: "recommended"`, `a11y` off, plus these at `error`: `noFloatingPromises`, `noMisusedPromises`, `noExplicitAny`, `noConsole`, `noExcessiveCognitiveComplexity`, `noSecrets`, `useImportType`, `useExportType`, `noRestrictedImports` (the `internal/` ban). `noNonNullAssertion` is off: `!` is the sanctioned replacement for `as`. Warn level: `useImportExtensions` (`.js` extensions), `noAccumulatingSpread`, `noAwaitInLoops`.
- Overrides: `*.test.ts` turns off `noSecrets`, `noMagicNumbers`, `noParameterProperties`, `useNamingConvention` and is exempt from the `as` ban; `**/scripts/**` allows `console` and Node modules; `**/errors.ts` allows 8 classes per file.
- The `noRestrictedImports` group lists `**/internal/*`, `**/internal` and `@parole/*/internal/*`; update the last entry if the npm scope changes.
- `vcs.useIgnoreFile: true` keeps `.turbo/` and `dist/` out of `biome check .`. `turbo.json` lists `biome.json` and `biome-plugins/**` in `globalDependencies` so a lint-config edit invalidates the lint cache.
- Raise a Biome rule to `error` only when it has caught a real defect here; do not switch to `preset: "all"`.
- `tsconfig.base.json` sets `noUncheckedIndexedAccess: true` and CI typechecks: guard `arr[0]` and `mock.calls[0][0]` with `?.` or `!`.

## Tests: unit, PGlite, manual, subprocess

- `pnpm test` runs every `*.test.ts` except `*.manual.test.ts`.
- **PGlite** (in `pnpm test` and CI): `packages/aggregator/src/internal/channelsThreads.pglite.test.ts` (helper `pgliteTestDb.ts`) applies the committed migrations statement by statement, so FKs, CHECKs, jsonb and the `(sent_at, id)` keyset comparison all apply; it also replays an existing iMessage/WhatsApp database through the channels/threads migration (spec case 25). Add new aggregator query and ingestion tests there rather than as positional `rowMode: "array"` mocks. Any change to `ingestion/upsert.ts` or `schema.ts` needs a PGlite case: a mocked `pg` pool has no FK constraints and accepts a reaction for a missing message.
- **Manual suites** (`*.manual.test.ts`): excluded by each `vitest.config.ts` unless `VITEST_MANUAL=1`, which `test:manual` sets; a config `exclude` beats a CLI filename and `--exclude` appends. Each suite also `describe.skipIf`s itself into a silent no-op unless its guard is set:

  | Guard | Suites |
  |---|---|
  | `MANUAL_DATABASE_URL`, `MANUAL_AMQP_URL`, `MANUAL_S3_ENDPOINT` | aggregator `postgres.manual.test.ts`, `rabbitmqDeadLetter.manual.test.ts`, `s3.manual.test.ts` |
  | `WHATSAPP_MANUAL_AUTH_DIR` | WhatsApp |
  | a real `~/Library/Messages/chat.db` | iMessage (so the exclude glob is what keeps it out of `pnpm test` on a Mac without Full Disk Access) |
  | `MANUAL_SUBPROCESS` | each service's `src/internal/serverSubprocess.manual.test.ts` |
  | `MANUAL_SUBPROCESS_DESTRUCTIVE` | one aggregator scenario that `docker pause`s `rabbitmq` |
  | `DATABASE_URL` and `AMQP_URL` | web `e2e/aggregator.manual.test.ts` (also needs `pnpm build` and a Chromium) |

  ```bash
  MANUAL_DATABASE_URL=postgres://openmsg:openmsg@localhost:5432/openmsg \
    pnpm --filter @parole/aggregator run test:manual src/internal/postgres.manual.test.ts
  ```
- `postgres.manual.test.ts` covers the real node-postgres driver against a real server; run it when driver behaviour matters (`docker compose up -d postgres`).
- **Subprocess suites** (`MANUAL_SUBPROCESS=1`): run `pnpm build` first; each spawns the built `dist/server.js` and drives boot → in-flight request racing `SIGTERM` → exit. They are the only tests of the `isMainModule` composition roots. All three need a reachable RabbitMQ (`docker compose up -d rabbitmq`, `MANUAL_AMQP_URL`); the aggregator also needs Postgres and MinIO. The WhatsApp suite uses a fresh auth dir and `WHATSAPP_TEST_SOCKET_URL`, never WhatsApp's servers.
- The destructive scenario uses `docker pause`, not `docker stop`: a graceful RabbitMQ stop sends clients `connection.close`, which returns `queueConsumer.stop()` instantly and proves nothing; `pause` leaves the TCP connection open and unanswered, so the forced-exit timer is really exercised.
- **Composition roots**: the `isMainModule` blocks in the three `server.ts` files run in no CI test. When adding a dependency there, extract the wiring into an exported, unit-tested function (existing: `readEnvConfig` in all three, `createBackendConfig` in iMessage, `createTeardown` in the aggregator); an unwired dependency otherwise leaves typecheck, tests and lint green.

## Test mocking rules

- Mock state referenced from a `vi.mock` factory comes from `vi.hoisted()`: `const { fn } = vi.hoisted(() => ({ fn: vi.fn() }))`. Factories are hoisted above plain `const`s.
- `vi.mock` cannot intercept a call inside the same module: mock at the module boundary (WhatsApp tests mock `cacheWaAttachment`, not `downloadWaAttachment`).
- Restore spies in a `finally`: `vi.spyOn(console, "error")` → `spy.mockRestore()`, and `process.off("unhandledRejection", …)`. A failing `expect()` before a non-`finally` restore leaves `console.error` stubbed for every later test in the file. Do not enable `restoreMocks`: it also resets the module-level `vi.hoisted()` mocks.
- Aggregator tests that `vi.mock("pg")` need `test.server.deps.inline: ["pg", "drizzle-orm"]` in `packages/aggregator/vitest.config.ts`; otherwise Drizzle's internal `require("pg")` bypasses the mock and tests run against a real, unconnected `pg.Pool`.
- Drizzle's node-postgres driver runs `.select()` with `rowMode: "array"`: a mocked `pg.Pool.query()` returns `rows` as positional arrays in the selected column order (schema order for `.select().from(table)`, object-literal key order for `.select({...})`). `aggregatorBackend.test.ts`'s `attachmentWithS3RowArray()` is the pattern. Drizzle binds a value interpolated twice in `sql\`…\`` as two parameters.
- `packages/standard/src/amqpPublisher.test.ts`'s fake broker: a closed channel rejects a second `close()`. Any new failure mode must set `connection.channel.state.closed = true`, as `drop()` and `breakChannel()` do, or double-close bugs become invisible.
- `imessageBackend.test.ts` mocks `node:fs/promises` as `{ ...actual, readFile: readFileMock }` with the real `readFile` as default; inject `EACCES`/`EPERM` with `readFileMock.mockRejectedValueOnce(...)`. Do not use a `chmod 000` fixture: CI runs as root and reads it.
- `/events` tests: `packages/aggregator/src/serverEvents.test.ts` boots the real `createApp` over `serve()` with a real `ws` socket and a real `AggregatorBackend` whose `db` is `{}` (it drives `typing.started`, which persists nothing). Wait for a disconnect on the server's `wss.clients.size`, not the client's close event; assert delivery on a client that stayed, since `ws.send()` on a closed socket is a silent no-op. `serverShutdown.test.ts` boots a trivial WS handler on purpose and does not cover `createApp`'s.

## Aggregator: Postgres schema and Drizzle

- Drizzle ORM, `drizzle-orm` and `drizzle-kit` pinned to exactly `1.0.0-rc.4`. Schema: `packages/aggregator/src/internal/schema.ts`. Migrations: `packages/aggregator/drizzle/<timestamp>_<name>/` (committed). Edit `schema.ts`, run `pnpm --filter @parole/aggregator run db:generate`, commit the new folder. `migrate()` applies them in-process at every boot.
- Renames: `drizzle-kit generate --hints '[{"type":"rename",…}]'`, then check the SQL is `RENAME COLUMN`.
- Row types are `typeof <table>.$inferSelect` (camelCase properties), never hand-written interfaces.
- `timestamp({ withTimezone: true })` reads back as a JS `Date`; pass every timestamptz read through `aggregatorBackend.ts`'s `toIsoString()` before it reaches a `Message`, `Chat` or `nextCursor`.
- `messages.chat_id` and `chat_participants.chat_id` reference `chats(id)`. `ensureChat()` (`ingestion/upsert.ts`, called from message, `group.changed` and thread upserts) inserts a minimal placeholder chat (`kind` `dm`, no name, `onConflictDoNothing`) before any FK-dependent write, so an out-of-order event does not stall; the real `chat.upserted` overwrites it. `upsertChat()` coalesces optional columns (`coalesce(excluded.name, chats.name)` and the like) so a nameless re-announce after an adapter restart never blanks stored values.
- `participants` holds ids only. Per-participant profile data lives in `participant_profiles` (keyed by participant and workspace scope), fed by `participant.upserted`.

## Aggregator: ingestion and the queue consumer

File: `packages/aggregator/src/internal/ingestion/queueConsumer.ts`.

- `channel.prefetch(PREFETCH_COUNT)` (= 1) on every (re)connect. Without it amqplib dispatches deliveries concurrently, and a fast `reaction.added` races ahead of the slow `upsertMessage()` (attachment fetch + S3 upload) it references and hits the FK.
- Retry and dead-letter: a failed event is `nack`ed to the retry queue `<queue>.retry` (bound to `RETRY_EXCHANGE`, 30 s TTL = `RETRY_DELAY_MS`, dead-lettering back to `EVENTS_EXCHANGE`). `countPriorAttempts()` (`retryTopology.ts`) reads the main queue's own `{queue, reason: "rejected"}` `x-death` entry, not the retry queue's `expired` one. After `MAX_RETRY_ATTEMPTS` (5) the event is published to `<EVENTS_EXCHANGE>.dead` / `<queue>.dead` (nothing consumes it; inspect by hand), logged with the full event and final error, then acked. Nacking to the retry queue frees the prefetch slot, so other messages flow during a failing one's cooldown.
- The consumer runs on a confirm channel: the dead-letter park is `publishConfirmed` and the delivery is acked only after the broker confirms; an unconfirmed park is nacked back through the retry queue. The park is the only point an event leaves the pipeline for good. The parking exchange and queue are durable.
- An event naming a message the aggregator has not stored throws instead of being dropped: `assertMessageExists(db, messageId, event.type)` in `applyReactionAdded`, `applyReactionsReplaced`, `applyReceipt`. Pass `event.type`, never a literal: the message is the operator's only record of what dead-lettered. `persistAttachment` takes the whole `Message`, not two swappable strings.
- `persistAttachment` returns early when the stored row's `s3_key` is non-null (guard on the column, not on the row: a NULL `s3_key` is the state a redelivery must repair). `upsertMessage` has no transaction, so a later failure redelivers the whole event; the guard keeps already-uploaded attachments from being fetched again. A `fetchAttachmentBytes` failure is logged and leaves `s3_key` NULL with no retry. `s3_key` is written only after `s3.upload()` resolves, and any code that deletes an S3 object deletes the attachment rows in the same step (`applyMessageDeleted`, `removeAttachments`, `applyThreadDeleted` do), so a non-null key means the bytes exist. Known gap: an `s3_key` update that fails for its own attachment leaves bytes in S3 that no row records.
- `queueConsumer.stop()` order: `channel.cancel(consumerTag)` (`.catch()`-guarded) → drain in-flight deliveries → `channel.close()` → `connection.close()`; the aggregator's teardown then runs `endPool()`. The cancel is what makes the drain finite under `prefetch(1)`. `track()` wraps the whole delivery handler including the ack, and tracks the caught promise so `stop()` never rejects (a delivery without `properties` makes `countPriorAttempts` throw outside every guard). `INGEST_DRAIN_TIMEOUT_MS` (1.5 s) ≤ `MIN_TEARDOWN_HEADROOM_MS - INGEST_DRAIN_TIMEOUT_MS`, asserted in `queueConsumer.test.ts`; overrunning it logs the in-flight count and falls back to redelivery, which is safe because every apply path is an idempotent upsert.
- `watchSessionLoss` is wired so one broker failure opens exactly one new session ("reconnects exactly once when one failure fires every watched event"); concurrent sessions would each get their own prefetch and restore the FK race.

## Aggregator: HTTP routes, send proxy, `/events`

- **Routing** (`routing.ts`): `findRouteForPlatform(routes, platform)` takes a bare platform (ingestion's `createFetchAttachmentBytes` in `internal/attachmentFetch.ts`); `resolveAdapterRoute(routes, platformPrefixedId)` strips the `<platform>:` prefix of any branded id. `getAttachment()` calls it with a message id; never restrict it to chat ids, and never make `findRouteForPlatform` strip a prefix.
- **Send admission**: unbounded concurrent large sends would OOM the process and take `/events` down with it. `POST /messages` and thread creation pass `admit` = `createSendBudget` (`internal/sendBudget.ts`), capped at `MAX_INFLIGHT_SEND_BYTES` (128 MB, `server.ts`). Cost = `Content-Length`, or the full `MAX_TOTAL_ATTACHMENT_BYTES` when absent. A waiter gives up after `SEND_ADMISSION_TIMEOUT_MS` (2 s) with 503, kept short to fit the shutdown drain budget. The FIFO queue never lets a smaller send overtake a waiting large one. The proxy holds about two copies of each attachment (parsed form + re-serialised forward), so the real high-water is about 256 MB. A new multipart route on the aggregator passes the same `admit`.
- **Capabilities**: `getCapabilities()` fans out with `Promise.all`; one unreachable adapter rejects the whole call, on purpose (a partial union under-reports). Changing that is a design decision; update the pinning tests in `aggregatorBackend.test.ts`. Probe readiness with `GET /chats`, not `/capabilities`.
- **502 for routing failures**: the aggregator answers 502 `SendFailedError` for an unknown attachment id (known wrong status, not yet changed), an unroutable message platform and an unroutable chatId.
- **`/events`** is live-only. It closes with 1008 when a `cursors` query param is present; never accept and ignore a resume token. The aggregator stores state, not an append-only event log, so replay needs a schema change. The gate keys on the `cursors` name only; a test pins both directions.
- **Shutdown**: `createTeardown`'s `beforeDrain` (`packages/aggregator/src/server.ts`) runs `wss.close()` then `client.terminate()` on every `wss.clients` entry before the HTTP drain. A live WebSocket never ends on its own, so `server.close()` would never call back. `wss.close()` alone, `server.closeAllConnections()` (cannot see upgraded sockets) and `client.close()` (30 s `closeTimeout` against a silent peer) all hang; `@hono/node-server`'s own `server.on("close", () => wss.close())` fires too late to help. The adapters have no WS server and pass no `beforeDrain`.

## Process lifecycle: `shutdown.ts`

All three services build their `SIGINT`/`SIGTERM` handler with `createShutdownHandler` (`packages/standard/src/shutdown.ts`). Keep these properties; each is pinned in `shutdown.test.ts`:

- A re-entrancy guard: a SIGINT-then-SIGTERM escalation runs the teardown once (`DatabaseSync.close()` throws on a closed handle).
- Drain, then teardown: `await stop()` runs strictly after the `server.close` drain ("drains the server BEFORE tearing the backend down"); concurrent teardown 500s every in-flight request.
- On failure, `process.exitCode = 1`, never `process.exit(1)`: a piped stderr is not flushed by `process.exit()`.
- The forced-exit timer is `.unref()`'d and stays armed when the teardown fails: the `catch` never sets the `exited` flag ("a failed teardown does NOT disarm the forced exit"). A rejected `stop()` usually leaves a handle open, so only the timer can end the process.
- The returned handler never rejects ("a beforeDrain that throws is caught -- the returned promise never rejects"), because call sites are `void shutdown("SIGTERM")` and an unhandled rejection kills the process before drain and teardown. `beforeDrain?.()` runs inside the `try`.
- Budget: `FORCED_EXIT_MS` (8000) − (`MAX_INFLIGHT_REQUEST_MS` (4000) + `KEEP_ALIVE_TIMEOUT_MS` (1000)) ≥ `MIN_TEARDOWN_HEADROOM_MS` (3000), asserted in `shutdown.test.ts`, with zero slack. Drain cost ≈ longest in-flight request + `KEEP_ALIVE_TIMEOUT_MS`: idle keep-alive sockets are closed immediately by `server.close()`, a socket mid-request is reaped `keepAliveTimeout` after its response. Every `server.ts` calls `applyKeepAliveTimeout(server, KEEP_ALIVE_TIMEOUT_MS)`. Keep `FORCED_EXIT_MS` below Docker's default 10 s `stop_grace_period`; a future Dockerfile/compose service must set `stop_grace_period` well above it.

## Reconnect lifecycle: `reconnect.ts` and `amqpPublisher.ts`

- `nextReconnectDelayMs`, `createSleepers` and `watchSessionLoss` live in `packages/standard/src/reconnect.ts`. `amqpPublisher.ts` and the aggregator's `queueConsumer.ts` use all three; WhatsApp's `socket.ts` uses `nextReconnectDelayMs`. Never re-inline them.
- `createSleepers().cancelAll()` both clears each timer and wakes its sleeper; a retry loop parked on `await sleep(...)` must resume to see its `closing` flag. Both halves are tested ("cancelAll() resolves a pending sleep instead of abandoning it forever", "cancelAll() clears the pending timers").
- `watchSessionLoss` listens to `error` and `close` on both the channel and the connection (a channel-level error closes only the channel), and its fire-once `lost` flag is declared inside the function so each new session is armed.
- The publisher's `Session` has a `dead` flag that `onPublishFailed` reads to tell a nack (schedule a retry) from a session that died mid-publish (`onLost` is already reconnecting). The consumer's `Session` has no `dead` flag; once-ness is `watchSessionLoss`'s job.
- `drain()` starts with `if (retryScheduled && !closing) return;`: a `publish()` during a nack's backoff must not republish the failing head immediately, while `close()`'s bounded flush still retries at once.
- `AmqpPublisher.close()` always resolves: when the outbox is non-empty it first flushes, bounded by `CLOSE_FLUSH_TIMEOUT_MS`; then both `channel.close()` and `connection.close()` are `.catch(() => undefined)`-guarded, and the connection close never depends on the channel close. The session can die during the flush, and amqplib rejects a second `close()` on a closed channel. A retry timer firing after `close()` does nothing.

## HTTP errors: `httpErrorHandler.ts` and `errors.ts`

- Every `createApp` installs `app.onError(createHttpErrorHandler({ name }))`. Installing any `onError` replaces Hono's default logging, and `@hono/node-server` logs nothing.
- Mapped `MessagingError`s are answered with their status and are not logged. Do not key logging on HTTP status: the aggregator has no auth, so logging 5xx gives any caller a stderr-spam lever, and proxied adapter 400/501s become the aggregator's own `ValidationError`/`NotSupportedError` (so a proxy bug that fails every send is also unlogged; fixing that needs an error taxonomy that tells local from proxied failures).
- Unmapped errors are logged and re-thrown unchanged; never answer them with `c.json(...)`, which would leak internal exception text.
- The log line carries the route pattern (`describeRoute(c)`), never `c.req.path` or the query string: a branded id's native segment can be a phone-number JID, and `/search?q=` is message content. It names no status (the runtime answers 504 for an error named `TimeoutError`).
- Dedup is keyed on the (Context, error) pair, per handler instance: Hono's `compose()` calls `onError` once per middleware frame as a re-throw unwinds. Routes without validators take a single-handler fast path and call it once, so test dedup on a validated route.
- `HTTPException` is forwarded via `getResponse()`, before the log-and-rethrow branch.
- Not reached by `onError`: a thrown non-`Error` value.
- `httpStatusForError` returns `ErrorHttpStatus` = `400 | 404 | 500 | 501 | 502 | 503`, never `number`; the literal union keeps `c.json(body, status)` cast-free. Every route documents these statuses through `operations.ts`'s `errorResponses`.
- Platform send seams wrap only the platform call in `try`/`catch` → `SendFailedError` (502) with a fixed message (`"osascript send failed"`, `"WhatsApp send failed"`), raw failure in `cause`, logged with `consoleErrorSink`. This includes WhatsApp's `Error("WhatsApp connection not started")`, thrown for the whole reconnect backoff. Unwrapped, it becomes an empty-body 500 that clients do not retry. WhatsApp's `parseJid()` stays before the `try`, so a malformed `chatId` stays a 400 `VALIDATION_ERROR`.

## WhatsApp adapter

Baileys `7.0.0-rc13` (pinned exactly in `packages/whatsapp-adapter/package.json`).

- **Attachments** (`internal/attachmentTracker.ts`, `internal/media.ts`): `EventBridge.extractMessage` is pure and returns `{ message, attachment }`; `handleUpsert` awaits `this.attachments.capture(attachment)` before `emit()`. `AttachmentTracker.capture()` records `{ mediaKey, directPath, url }` in its two Maps (keyed by the WhatsApp native message id) before downloading, downloads into `WHATSAPP_MEDIA_DIR`, and logs and swallows a download failure so a cold cache never aborts the broadcast; it never requests a reupload. `WhatsAppBackend.getAttachment()` serves the cached file first, else downloads with `downloadContentFromMessage` and writes through. `EventBridge` keeps thin `resolveAttachmentSource`/`reuploadAttachmentSource` delegates so `WhatsAppBackend` depends only on `EventBridge`.
- **Expired media**: when the download throws a Boom whose `output.statusCode` is 404 or 410 (`isExpiredMediaError`), `getAttachment()` requests a reupload over the live socket (`EventBridge.reuploadAttachmentSource()` → `updateMediaMessage`) and retries. Do not pass `reuploadRequest` to Baileys' `downloadMediaMessage`: it checks `error.status`, which a Boom does not set. `updateMediaMessage` has no timeout of its own; keep it bounded by `timeoutAfter(MEDIA_REUPLOAD_TIMEOUT_MS)` (8000). `timeoutAfter` lives in `internal/timeout.ts` because `EventBridge` constructs `AttachmentTracker`.
- **History sync** happens only at pairing: Baileys requests it in the registration node, sent only when `!creds.me`; a reconnect with saved creds never re-requests it. `handleHistorySet` forwards `messaging-history.set` to AMQP as ordinary `chat.upserted`/`message.created` events, bounded by Baileys' default history window. A chat that went quiet during downtime stays missing until new activity; re-pairing (a QR rescan by the user) is the only re-trigger.
- **Offline queue** is separate and does redeliver on every reconnect: queued messages arrive as `messages.upsert` with `type: "append"`. `EventBridge` passes `historical = payload.type === "append"` to `handleUpsert` so a replayed message keeps its real `sentAt`. Unknown: the server's retention window and whether it truncates past one 100-message `offline_batch`.
- **`OfflineQueueMonitor`** (`internal/offlineQueueMonitor.ts`) compares two server numbers: the `offline_preview` node's per-category `message` attr (queued) against the `CB:ib,,offline` node's `count` (handed over), and logs a shortfall. Never use the preview's `count` attr (it is `message + 1`). Never compare against messages received, at any point (the `offline` node, `receivedPendingNotifications`, or after a settle window): Baileys decrypts the queue on a detached loop, so ingestion lags, and `append` also tags notification and newsletter upserts. The `offline` count may be a category total, which can only under-report. Word the alarm as an observation ("if no further offline_preview follows..."): a multi-batch drain can look like a shortfall, and silence proves nothing if the server caps its own preview. Probe 2 in `docs/runbooks/whatsapp-offline-queue.md` (about 10 minutes, no account risk) is the live check.
- `OfflineQueueMonitor` stays pure; socket wiring is the module function `wireOfflineQueueMonitor()` in the same file. Its `CB:ib,,offline` listener always calls `monitor.onHandover(count)`, passing `NaN` when `count` is missing ("still disarms on a malformed offline node"); an early return leaves a stale `advertised` armed.
- **Shutdown**: `WhatsAppBackend.stop()` closes the socket, then `bridge.flush()`, then `publisher.close()`, each wrapped in `settleShutdownStep`, so a throwing `connection.update` listener (dispatched unguarded by `socket.ts`) cannot skip the flush or the publisher close.
- `EventBridge.trackUpsert()` takes an error message string and logs it itself, so a tracked promise never rejects. `drainPending()` loops `do { await Promise.all(pendingUpserts) } while (size > 0)` (`Promise.all` snapshots the Set; the loop ends because `trackUpsert` attaches its removing `.finally()` first), then `flush()` awaits `this.chain`, bounded by `CHAIN_FLUSH_TIMEOUT_MS`.
- Naming: `classify*` decides from a platform signal and may decline (`classifyGroupUpdate`, `classifyParticipantAction` → `GroupChangeType | null`; also `classifyReactionText`, `classifyPresence`, and iMessage's `classifyGroupAction`); `map*` is a total shape conversion.

## iMessage adapter

- Reads `chat.db` read-only with `node:sqlite` (experimental: tests print a harmless `ExperimentalWarning`); sends with `osascript`.
- **Change tracking**: `Watcher` keeps five cursors, seeded from `cursorStore.load() ?? ZERO_CURSORS`. With no persisted cursor (a first run) it replays all of `chat.db` and logs `imessage-adapter: no persisted cursor found -- backfilling chat.db from ROWID 0`. `queryChanges(cursors, limit)` fetches at most `DEFAULT_CHANGES_LIMIT` (500) rows `ORDER BY ROWID ASC` per poll; the `setInterval` poll paces chunks, and cursors are persisted only after the chunk's publishes are confirmed, so a crash resumes at the last chunk boundary. `nextCursors()` advances each cursor to its column's max over the chunk; the five-way `OR` in the `WHERE` re-picks a row mutated after its chunk passed.
- `STATE_DIR` must be persistent: on an ephemeral volume every boot replays the full history into AMQP, S3 and the aggregator, and the boot log line above repeats. Cursors are saved on shutdown only if the `SIGINT`/`SIGTERM` handler runs `backend.stop()`.
- **Watcher shutdown invariants** (`watcher.ts`, pinned in `watcher.test.ts` "Watcher: unguarded shutdown/async edges"): `runPoll()` builds `pending` with a `for` loop, not `events.map(...)` (a synchronous throw from `emit()` would abort `.map` and orphan started publishes); `Watcher.stop()` calls `clearInterval` first and synchronously, then wraps `publisher.close()` in `try`/`catch` and still awaits the in-flight poll before `ImessageBackend.stop()` closes `chat.db`.
- **Event derivation** (`internal/eventMapper.ts`): `rowsToEvents(rows, since, lookups)` is stateless. `EventMapperLookups` holds only `queryParticipantsForChat`, `resolveHandleNativeId` and the injected `mapRowToMessage`; never widen it to the database. Keep `mapRowToMessage` injected (`ImessageBackend`'s variant hydrates attachments; importing `./mapping.js`'s drops them). Call it inside `runPoll`'s `try` (it reads `chat.db` while Messages.app writes; `SQLITE_BUSY` is ordinary). Output order is row order, which is wire order.
- **Mapping** (`internal/mapping.ts`): `mapChatRow` derives `isGroup` from participant count via `chat_handle_join`, never from `chat.style`/`room_name`. `classifyGroupAction` maps `item_type=3` codes with a lookup keyed exactly 0, 1, 2, 4, 6; 3 and 5 are not group actions and return `null`. `replyToId` comes from `thread_originator_guid` (a bare guid, unlike tapback targets' `p:N/`/`bp:` prefixes).
- **Attachment read errors** (`ImessageBackend.getAttachment`): `ENOENT` → `AttachmentUnavailableError` (404, permanent: macOS evicts old blobs and keeps the row and path). `EACCES`/`EPERM` → `AuthenticationError` (503, recoverable: Full Disk Access revoked), with an authored message; `cause` holds the sandbox path. Every other errno rethrows unmapped. The aggregator's `createFetchAttachmentBytes` turns an adapter 404 into `AttachmentUnavailableError` and logs it as permanent; the attachment row keeps a NULL `s3_key`.
- **Outbound temp files**: `send()` writes uploads to a `parole-imessage-send-*` temp dir and deletes it `OUTBOUND_RETENTION_MS` (5 min) later with an `.unref()`'d timer, because whether `osascript` returns before Messages.app has copied the file is unverified (deleting too early delivers the text without the attachment while `send()` answers 200; settling it needs a real outbound iMessage with an attachment). It deletes immediately only when the AppleScript send itself failed. `stop()` cancels pending cleanup timers instead of running them. The constructor's `sweepOutboundTempDirs()` removes leftovers matching both the prefix and an age threshold, so it never touches a live send's dir.

## Slack adapter

The Slack adapter (`packages/slack-adapter`) is read-only and follows the adapter rule: reads are
the aggregator's, `/capabilities` reports every operation but `getAttachment` as `false`. Setup and
env are in its README. Five things are load-bearing, each pinned by `src/testing/replay.test.ts`
(fixture replay through the real adapter, checked by `@parole/standard/testing`'s conformance
checkers):
1. **An envelope is acknowledged only after the broker confirmed the publish** (`socketMode.ts`),
   and `LiveHandler` dedups redeliveries by `event_id`. Acking early loses the event: Slack keeps
   nothing for a disconnected app.
2. **Publishing goes through one queue (`WorkspaceContext.exclusive`)**, and every announcement
   (workspace, chat, thread, queued participant profiles) happens inside it, right before the event
   that needs it. A profile lookup must never call `exclusive` itself (it would wait on the queue
   it is running in): `Directory` queues the profile and the next `emit` flushes it.
3. **Channel ids go through `STATE_DIR`'s alias table** (`SlackIds`). A Slack-side id change
   (`channel_id_changed`, or a vanished private channel whose `created`/`creator` match a new one
   during gap healing) records `new -> original`; every Parole id keeps the original, every Slack
   call uses the current one. Skipping `SlackIds` anywhere splits a chat in two.
4. **The sync cursor moves past replies as well as top-level messages**, and a first-run backfill
   saves its page position (`backfill.resumeBefore`) until it finishes; only then does `cursor`
   exist. A channel with a cursor is healed, one without is backfilled.
5. **Replayed history republishes state events** (`channel_topic`, `channel_name`, joins) before
   their system messages, as the contract requires, so `syncChannel` ends by re-announcing the
   channel: otherwise a backfill, which runs newest to oldest, leaves the OLDEST topic as the
   stored one. Membership from replayed join/leave posts is not repaired the same way.

## Discord adapter

one bot, gateway via `@discordjs/ws`, REST via `@discordjs/rest` (per-route
buckets), each behind a seam (`DiscordGateway`, `DiscordApi`) that tests replace. Keeps only
position in `STATE_DIR/discord-cursors.json` (per-channel high-water id, backfill progress), never
content. Read-only bridging: every send and read route answers 501. A thread is a `ThreadNamed`
whose messages carry `chatId` = the parent channel. `CHANNEL_DELETE`/`THREAD_DELETE` also arrive
when the bot merely loses `VIEW_CHANNEL`, so the adapter asks REST: 404 is a deletion, anything
else is published as lost access. Details: `packages/discord-adapter/README.md`.

## Mattermost adapter

Read-only bridge for N Mattermost servers in one process (`MATTERMOST_SERVERS`; each entry's `tokenRef` names the env var holding its token). Details, setup and the behaviours still unconfirmed against a live server: `packages/mattermost-adapter/README.md`.

- **Ids** embed the server key: `mattermost:<kind>:<serverKey>~<mattermostId>` (`internal/ids.ts`). A server's `key` must never change once ingested; no id embeds a team (channels move between teams).
- **501s**: sends, thread creation, edit, delete, react (read-only bridging), and also `history`/`search`/`listThreads`/`threadHistory`: Mattermost only pages newest-first while the contract pages oldest-first, so the aggregator serves those from what the adapter publishes.
- **One `ServerBridge` per server** (`internal/serverBridge.ts`) owns the live socket, the announce-once promise maps (workspace, chat, thread, participant: process-local, so every restart re-announces) and lookup caches. Live frames run on one serial chain; `ChannelSync` (backfill, catch-up) runs on its own job queue beside it so a 90-day backfill never holds live events back. Both publish through the same announce-before-use methods.
- **Cursors** in `STATE_DIR/mattermost-<serverKey>.json` (`internal/stateStore.ts`): per channel `lastUpdateAt` for `posts?since=`, first-run backfill progress, `lostAt`; plus known teams. A corrupt file refuses boot rather than re-backfilling or skipping a gap.
- **`posts?since=` returns edit-history rows** (`original_id` set, `delete_at > 0`): skip them or they read as deletions. It is capped at 1000 posts with no order; at the cap the adapter pages by creation time instead.
- A **pin/unpin fires `post_edited`** with `edit_at` unchanged: `message.edited` only when `update_at - edit_at` <= 2 s. **`channel_deleted` is the same frame for archive and permanent delete**: the adapter asks `GET /channels/{id}` (404 → `chat.deleted`, else `archived: true`). A root's `post_deleted` deletes the whole thread: `message.deleted` then `thread.deleted`.
- A **backfilled system post** is published as `action: other` without its state event: pages arrive newest-first, so replaying state events would overwrite the present.

## Web client

`packages/web` (`@parole/web`): React 19, Bun as dev server and bundler (`src/dev.ts` is `Bun.serve` with an HTML import; `build` is `bun build src/index.html`). pnpm installs Bun as a devDependency (`bun` is in the root `pnpm.onlyBuiltDependencies` so its postinstall fetches the binary), so CI needs nothing extra. Details: `packages/web/README.md`.

- **Implementation-agnostic.** Import only `@parole/standard/contract` (never the root entry, which pulls amqplib and hono, and never another package). Decide what to show from `GET /capabilities` through `supports()` in `src/api.ts`; never from a platform name or the server's identity.
- **Zod both ways.** Every response goes through `createClient`'s `get()`, which parses it with the standard's schema (`ChatListResponse`, `HistoryPageResponse`, `ThreadPageResponse`, `ThreadView`, `AdapterCapabilities`) and throws `ApiFailure` with an `ApiError` kind: `network`, `server` (a standard `ErrorResponse`), `http` (non-standard error body), `contract` (a 2xx outside the standard, with the failing path). Never read `response.json()` elsewhere, never cast a body.
- **Read-only.** No send, search or realtime in v1 (the aggregator has no auth).
- **Threads**: a reply chain is found from its `rootMessageId`, a named thread rooted in the chat from `root.messageId`; a named thread whose root lives in the thread (a forum post) is listed above the timeline. History is asked with `scope=top` and `includeDeleted=true` when threads are supported.
- **Tests**: `vitest.setup.ts` replaces Node 22+'s own `localStorage` global, which shadows jsdom's and throws without `--localstorage-file`. Route stubs in `App.test.tsx` key on `encodeURIComponent`-ed ids (`:` is encoded in path segments).
- **End-to-end** (`e2e/aggregator.manual.test.ts`, `pnpm --filter @parole/web run test:manual e2e/aggregator.manual.test.ts`, needs `pnpm build`, `DATABASE_URL`, `AMQP_URL`, a Chromium): boots the built aggregator with stub adapters and `CORS_ALLOWED_ORIGINS`, the Bun dev server, seeds over AMQP, drives headless Chromium through `playwright-core`. Names are unique per run because the database outlives it. The aggregator reports `listChats`/`history`/`search` as the union of its adapters' flags, so the stub iMessage adapter reports them `true` as the real one does. `e2e/local-infra.sh` gives Postgres and an AMQP broker (LavinMQ) without Docker or root. Chromium on a host without its shared libraries: extract the Debian packages into a directory and set `LD_LIBRARY_PATH` and `FONTCONFIG_FILE`; with a `TMPDIR` path over ~80 characters Chromium aborts on "Socket path too long", so give the run a short `TMPDIR`.

## Verifying platform semantics

Check platform behaviour against real sources, never guesses or search summaries:

- Baileys message and event shapes: the installed package, `node_modules/.pnpm/baileys@*/node_modules/baileys/{WAProto/index.d.ts,lib/Types/*.d.ts}`.
- `chat.db` semantics: ReagentX/imessage-exporter's source:
  `gh api search/code -f q='<term> repo:ReagentX/imessage-exporter'`, then
  `curl -s raw.githubusercontent.com/ReagentX/imessage-exporter/develop/<path>`.

## Issue references

- `SPC-<n>` in comments and docs names an issue in the maintainers' tracker, which is not public. The code is the authority: verify any cited issue's claim against it.
- `docs/superpowers/plans/` and `docs/superpowers/specs/` keep only the 2026-07-15 files; a reference to a 2026-07-11..14 file there points at a deleted file.

## Critical constraints (repeat)

- **Adapter rule.** An adapter never keeps a store of its own and never serves a live `/events` stream. It publishes events to AMQP and serves `send`, `getAttachment` and `getCapabilities`, plus reads (`listChats`, `history`, `search`) only from a store the platform itself owns (iMessage's `chat.db`). Reads it cannot serve throw `NotSupportedError` (501) and report `false` in `/capabilities`. Reads and the durable `/events` stream belong to the aggregator.
- **The contract has one home: `packages/standard`.** Change a route, event or entity schema there, then regenerate and commit the artifacts: `pnpm --filter @parole/standard generate:asyncapi` after editing `events.ts`; `pnpm --filter @parole/standard generate:openapi` after editing anything a route schema reaches (`operations.ts`, `message.ts`, `capabilities.ts`, …). `asyncapi.test.ts` and `openapi.test.ts` fail when the committed `asyncapi.yaml`/`openapi.yaml` differ from the generator output.
- **Announce before you reference.** Publish `workspace.upserted` before a `chat.upserted` naming it, `chat.upserted` before any event naming the chat, `thread.upserted` before any event naming the thread, and a state event (`group.changed`, `channel.changed`) before the system message that renders it. Enforce it inside the adapter's single `emit()` (`EventBridge.emit` for WhatsApp, `Watcher.emit` for iMessage), never at call sites. `checkOrdering` in `@parole/standard/testing` checks it.
- **Reuse the shared modules in `@parole/standard`; do not re-inline them**: `shutdown.ts` (`createShutdownHandler`), `reconnect.ts`, `amqpPublisher.ts` (`connectAmqpPublisher`), `httpErrorHandler.ts` (`createHttpErrorHandler`), `sendRoute.ts` (`registerSendRoute`, `registerCreateThreadRoute`), `pagination.ts` (`resolveLimit`), `ids.ts` (`requireChatId`, …), `logging.ts` (`consoleErrorSink`), `sendMessage.ts` (`buildOptimisticSentMessage`).
- **No `as` casts in non-test `.ts` files** (`biome-plugins/no-as-cast.grit`). Use `!`, a type guard or a Zod parse.
- **`internal/` is package-private.** Import a package's `internal/` only from that package's own `server.ts`, `service.ts` or `testing/`, with `// biome-ignore lint/style/noRestrictedImports: <reason>`. Never import another package's `internal/`.
- **A `MessagingError`'s `message` is a fixed authored string.** Put the raw failure in `cause` and log it with `consoleErrorSink`; `message` goes verbatim into the HTTP response, and raw causes carry phone numbers, message text and file paths.
- **Run `*.manual.test.ts` only through `test:manual`** (`pnpm --filter @parole/<pkg> run test:manual <file>`). `vitest run <file>.manual.test.ts` matches zero files and exits green.
- **Irreversible or disruptive commands:**
  - `docker compose down -v` deletes the `postgres-data`, `rabbitmq-data` and `minio-data` volumes (all local data).
  - Renaming a column with `drizzle-kit generate` without `--hints '[{"type":"rename",…}]'` generates drop-and-create: data loss. Check the migration says `RENAME COLUMN`.
  - `MANUAL_SUBPROCESS_DESTRUCTIVE=1` pauses the local `rabbitmq` container for about 11 s; run it only when nothing else uses that container.
  - WhatsApp tests connect only to `WHATSAPP_TEST_SOCKET_URL` with a fresh, never-paired auth dir, never to WhatsApp's production servers (account risk).
