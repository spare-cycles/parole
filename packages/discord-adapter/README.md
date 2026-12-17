# @parole/discord-adapter

Event source for Discord, as one bot. It maps guilds to workspaces, channels to `ChatChannel`s and
Discord threads (forum posts included) to `ThreadNamed`s, publishes everything to the
`openmsg.events` exchange, and keeps no message store. Design:
`docs/specs/2026-12-16-channels-threads-discord.md`.

What it serves over HTTP is deliberately small, per the decisions in the design's §11:

| Route | Answer |
| --- | --- |
| `GET /capabilities` | the flags below |
| `GET /attachments/{id}` | re-reads the message (fresh signed CDN URL) and streams the file; 404 if the message or file is gone |
| `POST /messages`, `POST /chats/{id}/threads` | **501**: read-only bridging until the aggregator has authentication (Q5) |
| `PATCH`/`DELETE /messages/{id}`, reaction routes | **501**: outbound edit, delete and reactions are phase 2 (Q3, Q4) |
| every read (`/chats`, history, search, workspaces, threads) | **501**: the aggregator serves reads (the adapter rule) |

Attachment ids contain `/` (`discord:att:<channel>/<message>/<attachment>`), so callers must
URL-encode them, as the aggregator already does.

## Create the Discord application and bot

1. <https://discord.com/developers/applications> → **New Application** (owned by the person who
   will run Parole).
2. **Bot** tab → **Reset Token**, copy it. This is `DISCORD_BOT_TOKEN`; treat it as a password.
3. **Bot → Privileged Gateway Intents**:
   - **Message Content Intent**: required. Without it Discord sends empty `content` for every
     message but DMs and mentions, and the bridge would publish blank messages.
   - **Server Members Intent**: optional. It adds join events (`group.changed`) and nickname
     updates. If you enable it in the portal, also set `DISCORD_GUILD_MEMBERS_INTENT=true`.
     Identifying with an intent the portal has not enabled closes the gateway with 4014 and the
     adapter exits, so the two must agree. Below 100 guilds both are a toggle; at 100 or more
     Discord requires verification.
4. **Installation / OAuth2 URL generator**: scope `bot`, with these permissions, then open the URL
   as a guild admin to add the bot to a guild:
   - View Channels, Read Message History (needed to see and backfill anything)
   - Send Messages, Send Messages in Threads, Create Public Threads, Attach Files (only used when
     sending is enabled later; harmless now)

   Do **not** grant Manage Threads: the adapter then sees only the private threads the bot is
   added to, which keeps moderators' private threads private (design Q4).
5. Per-channel permission overwrites still apply; a channel the bot cannot view is invisible to it.

## Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | yes | The bot token from step 2 |
| `AMQP_URL` | yes | RabbitMQ the aggregator consumes from |
| `STATE_DIR` | yes | **Persistent** directory for `discord-cursors.json` (see below) |
| `PORT` | no | Defaults to `3004` |
| `DISCORD_GUILD_MEMBERS_INTENT` | no | `true` only if the Server Members intent is enabled in the portal |
| `DISCORD_BACKFILL_DAYS` | no | History depth on first run, default `90` |

```bash
pnpm --filter @parole/discord-adapter build
node packages/discord-adapter/dist/server.js
```

## State, backfill and gap healing

`STATE_DIR/discord-cursors.json` holds position only: per channel and thread, the newest message id
the broker confirmed, how far the first-run backfill got, and when archived threads were last
scanned. A corrupt file stops the adapter at boot; delete it to force a fresh backfill.

- **First run** (no cursor file): every channel, active thread and archived thread (public, plus
  private ones the bot joined) is walked newest-first down to `DISCORD_BACKFILL_DAYS`, paced by
  Discord's per-route rate-limit buckets, while live events keep flowing. A restart resumes the walk
  where it stopped.
- **After downtime**: the gateway resumes and Discord replays missed events itself. If the session
  cannot resume, a fresh `GUILD_CREATE` arrives and the adapter pages each channel `after` its
  stored id.
- **Lossy by construction**: deletes made while the adapter was down are invisible; an edit to a
  message older than the stored id is invisible; REST history carries reaction counts, not who
  reacted, so reactions made during a gap are not recovered; a channel the bot lost access to
  while it was down is not reported until it is seen again.
- On an ephemeral `STATE_DIR` the adapter backfills 90 days on every boot (it logs
  `no persisted cursors found`).

## Access loss is not deletion

`CHANNEL_DELETE` and `THREAD_DELETE` also arrive when the bot merely loses `VIEW_CHANNEL`. The
adapter asks Discord: a 404 is a real deletion (`chat.deleted`, `thread.deleted`); anything else is
published as lost access (`channel.changed` / `thread.upserted` with `access.state: "lost"`) and the
history is kept. `GUILD_DELETE` is always `workspace.removed { reason: "access_lost" }`.

## Tests

`pnpm --filter @parole/discord-adapter test` runs against hand-written payloads in the shape
Discord documents (`src/internal/testFixtures.ts`) through a fake gateway and REST client, and runs
the shared conformance checkers from `@parole/standard/testing`. Nothing talks to Discord.

## What a live run needs

1. A Discord application and bot as above, added to at least one guild, and its token.
2. Message Content intent enabled in the portal (Server Members optional, flag set to match).
3. A reachable RabbitMQ and a persistent `STATE_DIR`.
4. The aggregator configured to route `discord` attachment fetches and capabilities to this
   adapter's base URL (an `ADAPTER_DISCORD_URL`-style setting; see the aggregator package).
5. Verification no fixture can give: that real payloads from the guild match the documented shapes
   (first thing to check: forum posts, message-started threads, a deleted channel), and that the
   per-route rate limits hold under a real 90-day backfill.
