# @parole/slack-adapter

Event source for Slack. It mirrors one or more Slack workspaces into the Parole pipeline: it
publishes `workspace.upserted`, `chat.upserted`, `thread.upserted`, `message.*`, `reaction.*`,
`channel.changed` and the other events of the channels/threads contract to the `openmsg.events`
exchange, and the aggregator stores them. It keeps no message store and serves no event stream; the
only thing it keeps on disk is `STATE_DIR` (channel cursors and channel-id aliases).

Design: [`docs/specs/2026-12-16-channels-threads-slack.md`](../../docs/specs/2026-12-16-channels-threads-slack.md)
and the contract it implements,
[`docs/specs/2026-12-16-channels-threads-design.md`](../../docs/specs/2026-12-16-channels-threads-design.md).

**Read-only.** Contract decisions 3 to 5 keep sending, editing, deleting and reacting off until the
aggregator has authentication, because a user token posts as the person who installed the app. The
adapter reports every such operation `false` in `/capabilities` and answers 501. `getAttachment` is
the one live route. Reads (chats, history, threads, search) are served by the aggregator.

## What it does

- **Live**: a Socket Mode WebSocket per workspace (no public URL). An event is acknowledged only after
  the broker confirmed its publish, so an unconfirmed event is redelivered by Slack.
- **First run**: for each channel the account is a member of, `conversations.history` back 90 days
  (`SLACK_BACKFILL_DAYS`), newest first, then `conversations.replies` for every thread. Progress is
  saved per page, so a crash resumes where it stopped.
- **Every reconnect**: gap healing from the per-channel cursor. New top-level messages, replies under
  older roots (re-read over a 7 day window, `SLACK_REPLY_WINDOW_DAYS`), edits, and current reactions
  (`reactions.replaced`).
- **Access lost is not deleted**: leaving or being removed from a channel, a channel that vanishes from
  `conversations.list`, an uninstalled app or a revoked token publish lost access. Only Slack's own
  `channel_deleted` publishes `chat.deleted`.
- **Channel id changes** (a private channel shared through Slack Connect gets a new id): the original
  Parole chat, thread and message ids keep being published. The alias lives in `STATE_DIR`.

Known losses, as in the spec: a message deleted while the adapter was down stays; replies to a root
older than the reply window posted during downtime are missed; a reaction removed while down is only
corrected for a message that still has at least one reaction; rich content (blocks, unfurls) is
reduced to text.

## Slack app setup (once per workspace)

1. In the workspace, create an app from [`slack-app-manifest.yaml`](slack-app-manifest.yaml)
   (api.slack.com/apps, Create New App, From a manifest). Keep it internal to that workspace.
2. Basic Information, App-Level Tokens: create one with the `connections:write` scope. This is the
   `xapp-` token.
3. Install the app to the workspace. A workspace admin may have to approve it. Copy the **User OAuth
   Token** (`xoxp-`), under OAuth & Permissions.
4. Put both tokens in `SLACK_WORKSPACES` (below). Leave token rotation off.

User token (the decided default) sees everything the installing person sees, DMs included. To use a
bot token (`xoxb-`) instead, move the scopes to `oauth_config.scopes.bot` and the message and channel
events to `bot_events`, and give `botToken` rather than `userToken`: it then sees only channels the
bot was invited to, and never anyone's DMs.

Whether bridging a given workspace is allowed is the workspace owner's call (its app approval
settings and Slack's API terms). Start with a workspace you administer.

## Environment

| Variable | Required | Description |
| --- | --- | --- |
| `SLACK_WORKSPACES` | yes | JSON array, one entry per workspace: `[{"appToken":"xapp-…","userToken":"xoxp-…"}]`. Exactly one of `userToken` / `botToken` per entry. Secrets: never logged, never echoed in an error |
| `STATE_DIR` | yes | Directory for `slack-state.json` (cursors, backfill progress, channel-id aliases). **Must survive a restart**: on ephemeral storage every boot backfills every channel again, and a renamed channel splits in two. The adapter refuses to start on a corrupt file |
| `AMQP_URL` | yes | RabbitMQ connection string. The adapter's only event fan-out |
| `PORT` | no | Defaults to `3003` |
| `SLACK_BACKFILL_DAYS` | no | First-run history depth. Defaults to `90` |
| `SLACK_REPLY_WINDOW_DAYS` | no | How far before the cursor gap healing re-reads for replies and edits. Defaults to `7` |

```bash
pnpm --filter @parole/slack-adapter build
node packages/slack-adapter/dist/server.js
```

The aggregator needs no configuration for Slack: it reads `slack:*` ids from the events. (Its
`ADAPTER_*_URL` settings only matter for send and attachment fallback, which Slack does not use for
sending.)

## Rate limits

Slack limits per method, per workspace. `conversations.history` and `conversations.replies` are
Tier 3 (about 50 a minute) for an internal app, shared by every channel of the workspace, and replies
cost one call per thread: backfilling a large workspace takes hours to days. The client spaces calls
per method and obeys `Retry-After`; there is no other pacer. A distributed (non-internal) app gets
1 call a minute and 15 messages a call, which is why the app must be created inside each workspace.

## Tests

`pnpm --filter @parole/slack-adapter test` runs unit tests and a replay of fixture payloads through
the real adapter (fake Web API, fake socket, recording publisher), checked by the shared conformance
suite in `@parole/standard/testing` (spec §10 cases 6 to 12 and 15). Cases 13 and 14 (send into a
thread, send refused locally) do not apply while sending is off.

The fixtures in `src/testing/fixtures.ts` are written to the shapes in Slack's documentation, **not
recorded from a live workspace**. The `[verify]` items in the spec are where a real recording may
differ: the tombstone shape of a deleted root, whether `search.messages` returns thread replies, and
the exact user-event list for a user-token app.
