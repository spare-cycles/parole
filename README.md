# Parole

*A standard wire contract for messaging platforms, with reference adapter and aggregator
implementations.*

![Node.js](https://img.shields.io/badge/Node.js->=22-3c873a?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue?style=flat-square&logo=typescript&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-10-f69220?style=flat-square&logo=pnpm&logoColor=white)

[Overview](#overview) • [Architecture](#architecture) • [Getting started](#getting-started) •
[API surface](#api-surface) • [Development](#development)

## Overview

Parole is two things:

1. **A standard**: [`packages/standard`](packages/standard), one Zod-driven REST + AMQP/WebSocket
   contract any chat platform can implement, plus the conformance suite
   (`@parole/standard/testing`) every implementation must pass.
2. **Reference implementations** of it: the platform adapters and the aggregator.

The model is workspace → chat (DM, group or channel) → thread → message, every entity with
variants a discriminated union on an explicit tag; see
[the channels/threads design](docs/specs/2026-12-16-channels-threads-design.md) and its per-platform
files. Reference servers: an **iMessage adapter** (reads a local `chat.db`, sends via
`osascript`), a **WhatsApp adapter** (a [Baileys](https://github.com/WhiskeySockets/Baileys) socket
wrapper), and an **aggregator** that durably ingests both platforms' events into Postgres/S3 and
serves the same contract as a single unified history/search/attachments API.

The adapters feed the aggregator over RabbitMQ; the aggregator is what clients talk to. A client
that speaks the standard once gets a merged view across every connected platform — including the
parts of it the underlying adapter cannot answer itself (the WhatsApp adapter has no local store,
so it `501`s on history/search/listChats; the aggregator serves them from Postgres).

## Architecture

The adapters are **event sources, not query APIs**. Each one publishes every event it observes onto
a shared RabbitMQ topic exchange (`openmsg.events`) — that is their only fan-out, so `AMQP_URL` is
required, not optional: an adapter booted without one would silently discard every event forever.
The aggregator consumes that exchange, persists chats, messages, and attachments to Postgres and
S3, and is the component that serves the read side — history, search, and listing over REST, with
live updates over its WebSocket. Its `send()` doesn't touch storage: it proxies live to whichever
adapter owns the target chat, resolved from the chat id's platform prefix.

```mermaid
flowchart TB
    STD["packages/standard<br/>Zod schemas → REST + WS/AMQP contract"]
    IM["imessage-adapter<br/>chat.db (read-only)"]
    WA["whatsapp-adapter<br/>Baileys socket"]
    MQ{{"openmsg.events<br/>RabbitMQ topic exchange"}}
    AGG["aggregator<br/>Postgres + S3, unified view"]
    CLI(["clients"])

    STD -. implements .-> IM
    STD -. implements .-> WA
    STD -. implements .-> AGG
    IM -- AMQP publish --> MQ
    WA -- AMQP publish --> MQ
    MQ --> AGG
    AGG -- send&#40;&#41; proxies live --> IM
    AGG -- send&#40;&#41; proxies live --> WA
    AGG -- REST + WebSocket --> CLI
```

| Package | What it is |
| --- | --- |
| [`packages/standard`](packages/standard) | The wire contract: Zod schemas, REST routes, WS/AMQP event types, generated OpenAPI + AsyncAPI docs. |
| [`packages/imessage-adapter`](packages/imessage-adapter) | Event source for iMessage. Reads `chat.db` read-only via `node:sqlite`, sends messages through `osascript`, publishes events to RabbitMQ. |
| [`packages/whatsapp-adapter`](packages/whatsapp-adapter) | Event source for WhatsApp, wrapping a Baileys socket with reconnect backoff. Send-only over REST — it does not serve history/search/listChats. |
| [`packages/slack-adapter`](packages/slack-adapter) | Event source for Slack workspaces over Socket Mode, with a 90-day first-run backfill and gap healing from per-channel cursors. Read-only: every operation but attachments answers `501`. |
| [`packages/discord-adapter`](packages/discord-adapter) | Event source for Discord, as one bot: guilds, channels, threads and forum posts, with a 90-day first-run backfill and gap healing from persisted cursors. Read-only for now. |
| [`packages/aggregator`](packages/aggregator) | Durable, cross-platform backend. Consumes both adapters' events off RabbitMQ, persists to Postgres/S3, and serves the full standard contract over REST + WebSocket with a unified view. |
| [`packages/web`](packages/web) | Read-only browser client (React, Bun) for any Parole server: settings, chats, paged history, threads. Depends only on `@parole/standard/contract` and HTTP. |

> [!NOTE]
> There is no historical **backfill**: the aggregator only ever sees events from whenever each
> **adapter first started publishing** onward, so a chat that existed beforehand stays empty until
> new activity happens in it.
>
> Adapter *downtime* is a different question, and the two platforms differ. **iMessage is covered**:
> the adapter persists its poll cursors, advances them only once RabbitMQ has confirmed, and resumes
> from them — `chat.db` is the durable outbox, so a restart re-reads rather than skips.
> **WhatsApp is covered only for short outages**: its server-side offline queue is redelivered on
> every reconnect, but the server's retention window is unmeasured, and whether that queue truncates
> past 100 items is unknown — so a long enough outage is still lossy. See
> [the runbook](docs/runbooks/whatsapp-offline-queue.md) and [`AGENTS.md`](AGENTS.md) for the
> remaining known gaps.

## Getting started

### Prerequisites

- [Node.js](https://nodejs.org) 22+ (the iMessage adapter uses `node:sqlite`)
- [pnpm](https://pnpm.io) 10
- [Docker](https://www.docker.com/get-started/) (for local Postgres/RabbitMQ/MinIO)

### Install and build

```bash
pnpm install
pnpm build
```

### Local infrastructure

The aggregator needs Postgres, RabbitMQ, and an S3-compatible store. Bring them up with:

```bash
docker compose up -d
```

This starts Postgres on `5432`, RabbitMQ on `5672` (management UI on `15672`), and MinIO on `9000`
(console on `9001`) with credentials matching the example environment variables below.

### Running a service

Each package builds to a single `node dist/server.js` entry point, configured entirely through
environment variables:

**iMessage adapter**

| Variable | Required | Description |
| --- | --- | --- |
| `CHAT_DB_PATH` | yes | Path to macOS Messages' `chat.db` |
| `ATTACHMENTS_SANDBOX_ROOT` | yes | Root directory Messages stores attachments under |
| `STATE_DIR` | yes | Directory the poll cursors persist to (`cursors.json`). **Must survive a restart** — on ephemeral storage the adapter re-seeds from `chat.db`'s tip every boot and silently drops anything that arrived while it was down |
| `AMQP_URL` | yes | RabbitMQ connection string. The adapter's only fan-out — without it, events go nowhere |
| `PORT` | no | Defaults to `3000` |

**WhatsApp adapter**

| Variable | Required | Description |
| --- | --- | --- |
| `WHATSAPP_AUTH_DIR` | yes | Directory Baileys persists auth/session state in |
| `WHATSAPP_MEDIA_DIR` | yes | Directory downloaded media is cached in |
| `AMQP_URL` | yes | RabbitMQ connection string. The adapter's only fan-out — without it, events go nowhere |
| `PORT` | no | Defaults to `3001` |

**Slack adapter** (setup of the Slack app: [its README](packages/slack-adapter/README.md))

| Variable | Required | Description |
| --- | --- | --- |
| `SLACK_WORKSPACES` | yes | JSON array, one entry per workspace: `[{"appToken":"xapp-…","userToken":"xoxp-…"}]` (or `botToken` instead of `userToken`) |
| `STATE_DIR` | yes | Directory the channel cursors and channel-id aliases persist to (`slack-state.json`). **Must survive a restart** — otherwise every boot backfills every channel again |
| `AMQP_URL` | yes | RabbitMQ connection string. The adapter's only fan-out |
| `SLACK_BACKFILL_DAYS` | no | First-run history depth, defaults to `90` |
| `SLACK_REPLY_WINDOW_DAYS` | no | How far before the cursor gap healing re-reads for late replies and edits, defaults to `7` |
| `PORT` | no | Defaults to `3003` |

**Discord adapter** (see [its README](packages/discord-adapter/README.md) for the bot setup)

| Variable | Required | Description |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | yes | The bot token |
| `AMQP_URL` | yes | RabbitMQ connection string |
| `STATE_DIR` | yes | Where `discord-cursors.json` persists. **Must survive a restart**, or every boot backfills again |
| `DISCORD_GUILD_MEMBERS_INTENT` | no | `true` only if the Server Members intent is enabled in the developer portal |
| `DISCORD_BACKFILL_DAYS` | no | First-run history depth, default `90` |
| `PORT` | no | Defaults to `3004` |

**Mattermost adapter** (setup and details: [`packages/mattermost-adapter/README.md`](packages/mattermost-adapter/README.md))

| Variable | Required | Description |
| --- | --- | --- |
| `MATTERMOST_SERVERS` | yes | JSON `[{"key","url","tokenRef"}]`, one entry per server. `key` (`[a-z][a-z0-9-]*`) is part of every id and must never change; `tokenRef` names the variable holding that server's token |
| *(each `tokenRef`)* | yes | A personal access token (or bot token) for that server |
| `STATE_DIR` | yes | Directory the per-server cursors persist to (`mattermost-<key>.json`). **Must survive a restart**, or every boot re-runs the first-run backfill |
| `AMQP_URL` | yes | RabbitMQ connection string. The adapter's only fan-out |
| `MATTERMOST_BACKFILL_DAYS` | no | First-run backfill depth, defaults to `90`; `0` disables it |
| `PORT` | no | Defaults to `3005` |

**Aggregator**

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | yes | Postgres connection string |
| `AMQP_URL` | yes | RabbitMQ connection string |
| `S3_BUCKET` | yes | Bucket attachments are uploaded to |
| `ADAPTER_IMESSAGE_URL` | yes | Base URL of a running iMessage adapter (for `send()` and attachment fallback) |
| `ADAPTER_WHATSAPP_URL` | yes | Base URL of a running WhatsApp adapter |
| `ADAPTER_DISCORD_URL`, `ADAPTER_SLACK_URL`, `ADAPTER_MATTERMOST_URL` | no | Base URL of each other adapter you run; its sends and attachment fetches route there |
| `S3_REGION` | no | Defaults to `us-east-1` |
| `S3_ENDPOINT` | no | Custom S3 endpoint, e.g. MinIO's `http://localhost:9000` |
| `S3_FORCE_PATH_STYLE` | no | Set to `"true"` for MinIO |
| `CORS_ALLOWED_ORIGINS` | no | Comma-separated bare origins a browser client may call from (`http://localhost:5173`); unset allows none |
| `PORT` | no | Defaults to `3002` |

> [!IMPORTANT]
> S3 credentials aren't read from these variables — the AWS SDK resolves them from its own default
> chain (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, a shared credentials file, etc.). Against
> the local MinIO container, export `AWS_ACCESS_KEY_ID=openmsg` and
> `AWS_SECRET_ACCESS_KEY=openmsg123` to match `docker-compose.yml`.

```bash
node packages/imessage-adapter/dist/server.js
node packages/whatsapp-adapter/dist/server.js
node packages/slack-adapter/dist/server.js
node packages/discord-adapter/dist/server.js
node packages/mattermost-adapter/dist/server.js
node packages/aggregator/dist/server.js
```

**Web client**: `pnpm --filter @parole/web dev` serves it on `http://localhost:5173`; point it at
the aggregator in its settings page (the aggregator needs `CORS_ALLOWED_ORIGINS` for that origin).
See [its README](packages/web/README.md).

## API surface

Every server exposes the same REST routes, defined in `packages/standard` — but they do not all
*serve* all of them. `GET /capabilities` is how a client finds out which; the table below is what each
one reports today.

| Method | Path | | iMessage | WhatsApp | Mattermost | Aggregator |
| --- | --- | --- | --- | --- | --- | --- |
| `POST` | `/messages` | Send a message | ✅ | ✅ | `501` | ✅ (proxies to the owning adapter) |
| `GET` | `/chats` | List chats | ✅ | `501` | ✅ | ✅ |
| `GET` | `/chats/{chatId}/history` | Cursor-paginated message history | ✅ | `501` | `501` | ✅ |
| `GET` | `/search` | Cursor-paginated full-text search | ✅ | `501` | `501` | ✅ |
| `GET` | `/attachments/{attachmentId}` | Fetch attachment bytes | ✅ | ✅ | ✅ | ✅ |
| `GET` | `/workspaces` | List workspaces | `501` | `501` | ✅ | ✅ |
| `GET` | `/chats/{chatId}/threads` | Threads of a chat, most recent reply first | `501` | `501` | `501` | ✅ |
| `GET` | `/threads/{threadId}` | A thread and its root message | `501` | `501` | `501` | ✅ |
| `GET` | `/threads/{threadId}/history` | A thread's replies, oldest first | `501` | `501` | `501` | ✅ |
| `POST` | `/chats/{chatId}/threads` | Open a thread or post a new root | `501` | `501` | `501` | ✅ (proxies to the owning adapter) |
| `GET` | `/capabilities` | Report which operations/events this server supports | ✅ | ✅ | ✅ | ✅ (union across adapters) |

`GET /chats` takes `workspaceId`/`kind` filters; history takes `scope=all|top` and
`includeDeleted`; search takes `workspaceId`/`chatId`/`threadId`. Every cursor is opaque and keyset
(two messages sharing a millisecond are never skipped). Adapter-specific rows live in each adapter's
README.

Sending to Slack, Discord and Mattermost is off (read-only bridging) until the aggregator has
authentication. Losing access to a channel, a workspace or a thread never deletes its history.

The WhatsApp adapter's three `501`s are structural, not a to-do: it ships no production
`MessageStore`, so it has nothing to read a chat list or a history *out of*. Read the WhatsApp side
through the aggregator, which does.

The Mattermost adapter's history, search and thread reads are `501` for a different reason: Mattermost
only pages newest-first while the contract pages oldest-first, so the aggregator serves them from
what the adapter publishes.

**Sending messages.** `POST /messages` accepts `multipart/form-data` with a `chatId` form field,
an optional `text` field, optional `threadId` and `alsoInChannel` fields, and zero or more
`attachments` file parts (raw bytes). The service
accepts file bytes only — **it never reads files from the host filesystem on a caller's behalf** —
so caller-supplied file paths are not accepted. The send contract lives in `@parole/standard`
(`operations.ts`'s `sendRoute` and `sendMessage.ts`'s parser/serializer).

**Live updates.** The adapters no longer serve a WebSocket at all — they publish to RabbitMQ, and
that is the only way events leave them. The **aggregator** is the one server that streams live
updates to clients over WebSocket, after it has durably persisted them. Both paths carry the same
`StandardEvent` types: `chat.upserted`, `message.created/edited/deleted`, `reaction.added/removed`,
`receipt.read/delivered`, `typing.started/stopped`, `presence.changed`, `group.changed`,
`connection.status`, and for workspaces, channels and threads `workspace.upserted/removed`,
`channel.changed`, `chat.deleted`, `thread.upserted/deleted`, `reaction.cleared`,
`reactions.replaced` and `participant.upserted`.

The generated [OpenAPI](packages/standard/src/openapi.yaml) and
[AsyncAPI](packages/standard/src/asyncapi.yaml) documents are the authoritative schema; every union
renders as `oneOf` with a `discriminator`. Regenerate them with
`pnpm --filter @parole/standard generate:openapi` / `generate:asyncapi`.

## Development

```bash
pnpm build      # turbo run build — all packages, dependency-ordered
pnpm test       # turbo run test — depends on build
pnpm typecheck  # turbo run typecheck — tsc --noEmit, per package
pnpm lint       # turbo run lint — biome check, per package
pnpm format     # biome format --write . (root only)

# scope any of the above to one package:
pnpm --filter @parole/<standard|imessage-adapter|whatsapp-adapter|aggregator|web> <build|test|typecheck|lint>
```

`build`, `typecheck`, `test`, and `lint` all run in CI and all gate a merge — `pnpm typecheck` in
particular is not optional local hygiene, so run it before pushing.

Fast unit tests run with mocked platform/DB/AMQP clients. Real-infrastructure integration tests
live alongside them as `*.manual.test.ts`, excluded from `pnpm test`/CI. Run them with the
`test:manual` script, which is the *only* thing that runs them — a bare
`vitest run <file>.manual.test.ts` matches nothing, because a config `exclude` beats a CLI filename
filter:

```bash
docker compose up -d postgres   # or rabbitmq / minio, per suite

# Each suite needs its own env var; without it the suite skips itself and reports zero failures.
MANUAL_DATABASE_URL=postgres://openmsg:openmsg@localhost:5432/openmsg \
  pnpm --filter @parole/aggregator run test:manual src/internal/postgres.manual.test.ts
```

Pass a path to run one file, or omit it to run every manual suite in that package. The other guard
env vars are `MANUAL_AMQP_URL`, `MANUAL_S3_ENDPOINT` (aggregator) and `WHATSAPP_MANUAL_AUTH_DIR`
(WhatsApp); the iMessage suite guards on a real `~/Library/Messages/chat.db` being readable, which
needs Full Disk Access for your terminal.

> [!IMPORTANT]
> The aggregator's `channelsThreads.pglite.test.ts` runs ingestion and reads against a real,
> in-process Postgres (PGlite) inside `pnpm test`, and `postgres.manual.test.ts` against a real
> server: they are the only places a foreign-key or CHECK violation is reachable (the other unit
> tests mock `pg`). Add a case there after touching `ingestion/upsert.ts` or `schema.ts`.

The WhatsApp suites need a **paired** session, and the adapter has no pairing path of its own (it
never renders Baileys' QR string). Pair one with
`pnpm --filter @parole/whatsapp-adapter run pair`, which uses a phone-entered pairing code instead.

### Runbooks

- [Measuring WhatsApp's offline queue](docs/runbooks/whatsapp-offline-queue.md) — pairing, and the
  four probes behind SPC-28. WhatsApp redelivers to an offline linked device on every reconnect, so
  short outages already heal themselves; the probes measure what that self-healing does **not**
  cover (retention window, truncation past 100).
  The adapter now ships a detector for the second of those (`OfflineQueueMonitor`) — if WhatsApp
  ever hands over fewer messages than it advertised, the adapter says so loudly rather than losing
  them silently.

> [!TIP]
> [`AGENTS.md`](AGENTS.md) documents this repo's conventions, lint rules, and non-obvious gotchas
> in depth — read it before making structural changes.

## Project structure

```
packages/
  standard/           the standard: schemas, REST routes, events, OpenAPI/AsyncAPI, conformance suite
  imessage-adapter/    server.ts, service.ts, internal/, testing/
  whatsapp-adapter/    server.ts, service.ts, internal/, testing/
  discord-adapter/     server.ts, service.ts, internal/
  mattermost-adapter/  server.ts, service.ts, internal/, testing/, scripts/seed-local.sh
  aggregator/          server.ts, service.ts, internal/ (ingestion, schema, db)
  web/                 browser client: src/ (api.ts, React screens), e2e/ (end-to-end against the aggregator)
docs/specs/           the channels/threads design and its per-platform mappings
docker-compose.yml     local Postgres + RabbitMQ + MinIO, and a Mattermost for manual tests
```
