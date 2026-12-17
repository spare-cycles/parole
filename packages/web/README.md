# @parole/web

A read-only browser client for any Parole server. It speaks only the standard: it imports
`@parole/standard/contract` (schemas, ids, routes, error shapes) and HTTP, never an adapter or the
aggregator, and reads `GET /capabilities` to decide what to show.

![Settings](../../docs/screenshots/web/settings.png)
![A channel](../../docs/screenshots/web/chat.png)
![A reply thread](../../docs/screenshots/web/thread.png)

## What it does

- **Settings**: the server's base URL, stored in `localStorage` (`parole.settings`). "Test
  connection" calls `GET /capabilities` and lists what the server supports. The standard defines no
  authentication, so there is no token field.
- **Chats**: `GET /chats`, every `Chat` kind (dm, group, channel). Selecting one pages its history
  oldest first with the standard's cursor ("Load more"), tombstones included, and renders every
  `MessageView` variant (regular, system, deleted).
- **Threads**, only when `/capabilities` reports both `listThreads` and `threadHistory`: a reply
  chain opens from its root message's "N replies", a named thread from the chat's thread list; the
  thread view shows the root (`GET /threads/{id}`) then the replies. The chat timeline then asks for
  `scope=top`, so replies stay in their thread.
- No sending, search or live updates.

Every response goes through the standard's Zod schema before React sees it (`src/api.ts`). A body
that fails is shown as "The server sent something outside the Parole standard (<path>): <field>:
<issue>", never cast; a non-2xx body is parsed as the standard's `ErrorResponse`.

## Run it

The server must allow the client's origin: start the aggregator with
`CORS_ALLOWED_ORIGINS=http://localhost:5173` (comma-separated bare origins; unset allows none).

```bash
pnpm --filter @parole/web dev      # Bun dev server with HMR on http://localhost:5173 (PORT to change)
pnpm --filter @parole/web build    # static bundle in dist/ (index.html + hashed JS/CSS), serve anywhere
```

## Tests

- `pnpm --filter @parole/web test`: the API layer against good and bad payloads (every chat kind,
  every message variant, a variant carrying another's field, non-JSON, standard and non-standard
  errors, an unreachable server), settings parsing, and the app rendered in jsdom.
- `pnpm --filter @parole/web run test:manual e2e/aggregator.manual.test.ts` (`e2e/aggregator.manual.test.ts`): the app in headless
  Chromium against the real aggregator on real Postgres and AMQP, with stub adapters answering
  `/capabilities`. It seeds a DM of 55 messages (two pages) and a Slack-shaped channel (system
  message, tombstone, reply thread) through `connectAmqpPublisher`, then drives settings, the chat
  list, "Load more" and a thread. It needs `pnpm build`, `DATABASE_URL`, `AMQP_URL` and a Chromium
  (`CHROME_PATH`, else Playwright's cache); `SCREENSHOT_DIR` writes the screenshots above.
  Infrastructure: `docker compose up -d postgres rabbitmq`, or without Docker or root
  `e2e/local-infra.sh` (embedded Postgres and LavinMQ under `$TMPDIR/parole-e2e`; prints the env
  lines; `e2e/local-infra.sh stop`).

## Stack

React 19, plain component state (two screens need no router), one `useAsync` hook instead of a
query library, one CSS file. Bun is the dev server and bundler (`Bun.serve` with an HTML import,
`bun build`); pnpm installs it like any dependency, so CI needs no Bun of its own. Vitest + jsdom for
unit tests, `playwright-core` for the end-to-end check.
