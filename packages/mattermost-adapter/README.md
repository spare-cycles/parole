# @parole/mattermost-adapter

Bridges Mattermost servers into Parole: it publishes every post, edit, deletion, reaction, thread,
channel and membership change to the `openmsg.events` exchange, and serves the attachment and
listing reads. Design: `docs/specs/2026-12-16-channels-threads-mattermost.md` and the shared
contract `docs/specs/2026-12-16-channels-threads-design.md`.

One process serves any number of servers. Every id embeds the server key
(`mattermost:chat:<serverKey>~<channelId>`), so **a server's `key` must never change** once its
data has been ingested.

## What this adapter does and does not do

| | |
|---|---|
| Live events | WebSocket `/api/v4/websocket` (Bearer header), resumed with `connection_id` + `sequence_number` after a drop |
| First run | Backfill of the last `MATTERMOST_BACKFILL_DAYS` (default 90) per channel, newest page first, one confirmed page at a time |
| Downtime | `posts?since=<cursor>` per channel on boot and after every reconnect: created, edited and deleted posts, plus `reactions.replaced` for each returned post |
| Access lost | Removed from a channel: `channel.changed { access: lost }`. Left a team: `workspace.removed { access_lost }`. Never a deletion; history stays |
| Sending | **Refused.** `POST /messages`, thread creation, edit, delete and reactions answer 501 (decisions 3-5: read-only until the aggregator authenticates callers) |
| Reads | `GET /chats`, `GET /workspaces`, `GET /attachments/{id}` are served. `history`, `search`, `listThreads`, `threadHistory` answer 501: Mattermost only pages newest-first and the contract is oldest-first, so the aggregator serves them (deviation from spec §6, approved by the main session) |

`GET /capabilities` reports exactly this, and the shared conformance suite (case 12) checks every
`false` flag really answers 501.

## Setup

Create the credential the adapter acts as ("me"). Decision 1 is a **user personal access token**,
which sees everything that user sees, DMs and group DMs included.

1. System Console, Integrations, Integration Management: enable **Personal Access Tokens**
   (`ServiceSettings.EnableUserAccessTokens`).
2. A system admin grants the user the `create_user_access_token` permission (System Console, Users,
   the user, Manage roles).
3. As that user: Profile, Security, Personal Access Tokens, Create Token. Copy it once.

A **bot account** also works and runs the same code: System Console, Integrations, Bot Accounts
(`EnableBotAccountCreation`), create the bot, add it to every team and channel to bridge, create a
token. A bot sees only the channels it was added to and no one's DMs. Bot tokens do not need
`EnableUserAccessTokens` (verified in the server source).

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `MATTERMOST_SERVERS` | yes | JSON `[{"key":"acme","url":"https://mm.acme.com","tokenRef":"MM_ACME_TOKEN"}]`. `key` matches `[a-z][a-z0-9-]*`; `tokenRef` is the **name** of the variable holding the token, never the token |
| `MM_ACME_TOKEN` (one per `tokenRef`) | yes | the access token |
| `AMQP_URL` | yes | RabbitMQ; an unreachable broker does not stop boot, the publisher retries |
| `STATE_DIR` | yes | persistent directory for `mattermost-<serverKey>.json` (cursors). On an ephemeral volume every boot is a first run and re-backfills |
| `MATTERMOST_BACKFILL_DAYS` | no | default 90; `0` disables backfill |
| `PORT` | no | default 3005 |

A server whose token is rejected (401) publishes `connection.status: authRequired` and stays down
until the token is replaced and the process restarted; the other servers keep running. An
unreachable server is retried with backoff.

## Local server and tests

```bash
docker compose up -d mattermost         # http://localhost:8065, rate limiting on
packages/mattermost-adapter/scripts/seed-local.sh   # prints MANUAL_MATTERMOST_URL / _TOKEN exports
```

- `pnpm --filter @parole/mattermost-adapter test`: unit tests, no network. The REST client and the
  WebSocket are injected; the fixtures in `src/testing/fixtures/` are API payloads written from the
  Mattermost server source (`server/public/model`, `server/channels/app`), **not captured from a live
  server** (none was available when this was written). `conformance.test.ts` runs the shared checkers
  from `@parole/standard/testing` (cases 6-12, 15) over them. Cases 13 and 14 are about sends, which
  this adapter refuses.
- `pnpm --filter @parole/mattermost-adapter test:manual`: `mattermost.manual.test.ts`, guarded by
  `MANUAL_MATTERMOST_URL` + `MANUAL_MATTERMOST_TOKEN`. Not run in CI.

## Live run: what it needs

1. Per server: its URL and an access token (above). On a server the owner does not administer, an admin
   must enable personal access tokens and grant `create_user_access_token`.
2. A persistent `STATE_DIR`, RabbitMQ reachable at `AMQP_URL`, and the aggregator running.
3. The owner's decision on which servers to bridge and each one's `key`, which is permanent.

## Not yet confirmed against a real server

These are read from the server source, not observed:

- **A pin or unpin fires `post_edited`** with `edit_at` unchanged. The adapter publishes
  `message.edited` only when `edit_at > 0` and `update_at - edit_at <= 2s`.
- **`channel_deleted` is identical for an archive and a permanent delete.** The adapter asks the
  server (`GET /channels/{id}`: 404 means `chat.deleted`, anything else `archived: true`).
- **Reading a channel's posting rights** goes through `GET /channels/{id}/members/me` and
  `POST /roles/names`; if a non-admin token cannot read roles the adapter logs it and assumes
  posting is allowed (the value only labels the chat, since sends are refused).
- **`posts?since=` returns at most 1000 posts.** At the cap the adapter pages by creation time and
  logs that edits and deletions of older posts may be missed.
- `post_deleted` carries `delete_at = 0`, so the deletion time is the adapter's clock.
- A **historical system post in the backfill** is published as `action: other` without its state
  event: pages arrive newest-first, so replaying state events could overwrite the present.
