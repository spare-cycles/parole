# Channels and threads: Slack mapping

Status: draft for the owner's approval. Design only. How a future `@parole/slack-adapter` maps Slack onto
the contract in [2026-12-16-channels-threads-design.md](2026-12-16-channels-threads-design.md)
(the "contract" below). Section numbers like "contract §5" point there.

Facts about Slack are taken from Slack's developer documentation (docs.slack.dev) as of 2026-12-16.
Claims marked **[verify]** were not confirmed against the docs or a live workspace and must be
checked on a test workspace before implementation.

## 1. Summary

- One adapter process, platform slug `slack`, serving every Slack workspace the owner connects. Each
  workspace has its own app install and token; the adapter routes by `team_id`.
- Live events over **Socket Mode** (no public URL). Gap healing and backfill over the Web API
  (`conversations.history` / `conversations.replies`).
- The app must be an **internal custom app created inside each workspace**, not one distributed
  app installed into many. A distributed app outside the Slack Marketplace is limited to one
  `conversations.history`/`conversations.replies` call per minute returning at most 15 messages,
  which makes backfill and gap healing impossible in practice (section 6).
- A Slack thread is the reply chain under a root message (`thread_ts`). It maps onto the
  contract's `Thread` variant `kind: "reply_chain"`, which has a required `rootMessageId` and no
  title, archive state or tags.
- Not available to a Slack app at all: typing, presence, read receipts. The adapter reports them
  `false`.

## 2. Objects

| Slack | Contract | Native id → Parole id |
|-------|----------|----------------------|
| Workspace (team, `T…`) | `Workspace` | `slack:ws:T024BE7LD`; `url` = `https://<domain>.slack.com` (`team.info`) |
| Enterprise Grid org (`E…`) | not modelled | see §8.3 |
| Public channel (`C…`, `is_channel`) | `ChatChannel`, `platformKind: "public_channel"`, `visibility: "public"` | `slack:chat:C024BE91L` |
| Private channel (`is_private`; older ones have `G…` ids) | `ChatChannel`, `platformKind: "private_channel"`, `visibility: "private"` | `slack:chat:<id>` |
| Direct message (`D…`, `is_im`) | `ChatDm` with `workspaceId` = its team | `slack:chat:D024BFF1M` |
| Group DM (`is_mpim`) | `ChatGroup`, `platformKind: "mpim"`, `workspaceId` = its team | `slack:chat:<id>` |
| Slack Connect channel (`is_ext_shared`) | one `ChatChannel`, `workspaceId` = host team | same channel id in every org |
| Message (`ts`, unique per channel) | `MessageRegular`, or `MessageSystem` for a system subtype | `slack:msg:<channel>-<ts>`, e.g. `slack:msg:C024BE91L-1765900000.000100` |
| Thread (root `ts` = `thread_ts`) | `ThreadReplyChain` | `slack:thread:<channel>-<thread_ts>`; `rootMessageId` = `slack:msg:<channel>-<thread_ts>` |
| User (`U…`, org-wide `W…`) | `Participant` `kind: "person"` | `slack:user:U024BE7LD` |
| Bot / integration message (`bot_id`) | `Participant` `kind: "bot"` | `slack:bot:B01234567` |
| File (`F…`) | `Attachment` | `slack:att:<file id>` |

Ids never embed the team (contract §2 rule 2): Enterprise Grid can move a channel between
workspaces of an org and Slack Connect shares one channel id across orgs, so the channel id alone
is the native segment. A message `ts` is unique only within its channel, so it is prefixed with the
channel id. `-` separates them because neither a channel id nor a `ts` contains it.

**A Slack channel id can change.** When a private channel is shared externally through Slack
Connect, Slack gives it a new id permanently and sends `channel_id_changed { old_channel_id,
new_channel_id }`; Slack documents this as the only current cause. Since every message and thread
id embeds the channel id, the adapter applies the contract's id-change rule (contract §3): it
records `new → old` in `STATE_DIR` before acknowledging the event, and from then on translates the
new id back to the old one in every chat, message and thread id it publishes, and forward to the
new one in every Slack call it makes. If the adapter was down when the event fired (Socket Mode
keeps nothing), gap healing sees the old private channel vanish and a newly shared channel appear;
it treats them as the same channel when `conversations.info` reports the same `created` timestamp
and `creator`, records the alias, and otherwise publishes the new channel as new and the old one
with lost access.

`ChatChannel` fields: `name` = `name` (without `#`), `topic` = `topic.value`, `archived` =
`is_archived`, `memberCount` = `num_members` (`conversations.info` with `include_num_members`),
`participantIds` = `[]` (contract §4.4). `posting` is always `{ mode: "messages" }`: Slack has no
forum channels. `category` is never set: Slack sidebar sections are per user and not in the API.
`ChatDm` and `ChatGroup`: `participantIds` from `conversations.members`, `name` unset for a DM and
the generated `name` of a group DM. Both carry `workspaceId`, since a Slack DM lives in one team.

`access` on a channel: `{ state: "active", canReadHistory: true, canSend, canSendInThreads: canSend,
canCreateThread: canSend }`. `canSend` is true unless the channel restricts posting (an
announcement-only channel); Slack exposes no reliable "can I post" field to apps **[verify]**, so
the adapter starts at `true` and, on a `restricted_action` or `not_in_channel` refusal, answers 400
and publishes `channel.changed { changes: { access } }` with `canSend: false`. Losing the channel
publishes `access: { state: "lost", since }` (§4).

`MessageRegular` fields: `text` from `text`, mentions rendered (contract §4.6: `<@U…>` →
`@<display name>`, `<#C…|name>` → `#name`, `<!here>` → `@here`), `mentions` from the `<@U…>`
tokens (`[]` when none). `sentAt` from `ts` (seconds with microseconds; ISO keeps milliseconds,
hence the contract's keyset cursor on `(sent_at, id)`). `thread` = `{ id, alsoInChannel }` when
`thread_ts` is present and differs from `ts`, with `alsoInChannel` = subtype `thread_broadcast`; a
root carries no `thread`. `editedAt` = `edited.ts`. `senderDisplay` from `username` and `icons` on
`bot_message` (and on messages posted with `chat:write.customize` overrides). `replyToId` is never
set: Slack has no quoted reply.

`MessageSystem`: the system subtypes Slack puts in the channel's stream (§4) keep their `ts`, can be
replied to and reacted to, and become a `MessageSystem` whose `text` is the rendered line ("Alice
joined #general"), `senderId` the actor, and `action` one of the contract's `SystemAction`s:
`channel_join`/`group_join` → `participant_joined`, `channel_leave`/`group_leave` →
`participant_left`, `channel_topic`/`channel_purpose` → `topic_changed`, `channel_name` →
`name_changed`, `pinned_item` → `message_pinned`, anything else Slack marks as a system subtype →
`other` with `platformType` = the subtype.

## 3. Auth and app setup

### Token model

| Token | Prefix | Used for |
|-------|--------|----------|
| App-level token, scope `connections:write` | `xapp-` | opening the Socket Mode connection (`apps.connections.open`) |
| Bot token | `xoxb-` | reading and posting as the app's bot user |
| User token | `xoxp-` | reading and posting as the human who installed the app |

Which of bot or user token the bridge uses is contract open question 1. The difference on Slack:

- **Bot token**: sees only channels the bot is a member of (public channels it joined with
  `conversations.join`, private channels it was invited to) and DMs *with the bot*. It never sees
  the owner's DMs with colleagues. Posts appear as the app.
- **User token**: sees everything the owner sees, DMs included, and posts as the owner. It is the only way to
  get `search.messages` (`search:read` is a user scope). It is also what a colleague's workspace
  admin is most likely to refuse.

Recommendation, matching contract open question 1: user token, read-only scopes first; add
`chat:write` only once contract open question 5 (aggregator auth) is settled.

### Scopes

Read (both token types, as bot or user scopes): `channels:read`, `groups:read`, `im:read`,
`mpim:read`, `channels:history`, `groups:history`, `im:history`, `mpim:history`, `users:read`,
`team:read`, `files:read`, `reactions:read`, `emoji:read`. User token only: `search:read`.

Write (phase 2): `chat:write`, `files:write`, `reactions:write`; bot only, for per-message names:
`chat:write.customize`; bot only, to enter public channels: `channels:join`.

### Setup per workspace

1. Create an app **in that workspace** from a manifest the repo ships (scopes, event
   subscriptions, Socket Mode on). It stays an internal app: never enable public distribution
   (section 6).
2. Generate the app-level token; install the app (an admin may have to approve it, depending on
   the workspace's app approval settings).
3. Give the adapter `SLACK_WORKSPACES` = a list of `{ appToken, botToken | userToken }`. Tokens are
   secrets, read at boot like any other adapter credential, never logged. Token rotation stays off
   (tokens then do not expire); with rotation on, the adapter would need the refresh flow.
4. With a bot token, invite the bot to each private channel to bridge; public channels can be
   joined by the adapter.

On Enterprise Grid an org admin can install one app org-wide; the adapter then gets one token whose
`authorizations` cover several teams, and routes by the `team_id` (or `context_team_id`) on each
event. Slack delivers an event once per app even when several of its installations can see it (a
Slack Connect channel between two connected workspaces), naming one authorization; the adapter
publishes it once, under the channel's single `chatId`.

## 4. Live events: Socket Mode, not the Events API over HTTP

| | Events API over HTTP | Socket Mode |
|-|----------------------|-------------|
| Needs | a public HTTPS Request URL, signature verification | an outbound WebSocket; URL from `apps.connections.open`, refreshed regularly |
| Delivery on failure | a delivery not answered with 2xx within 3 s is retried 3 times: almost immediately, after 1 minute, after 5 minutes (`x-slack-retry-num`); an app answering fewer than 5% of deliveries over 60 minutes is disabled | the envelope must be acknowledged within 3 s; unacknowledged ones are redelivered on the open connection |
| While the adapter is down | retries exhaust after about 6 minutes, then events are lost | nothing is queued for a disconnected app; events are lost |
| Marketplace | allowed | not allowed (irrelevant: the app is internal) |

Choice: **Socket Mode.** Parole runs on the owner's machines with no public endpoint, and neither mode
keeps events across a real outage, so the HTTP mode's only advantage (short retries) does not
change the design. Either way the adapter heals gaps on every reconnect (section 6).

Rules for the Socket Mode client:

- Acknowledge every envelope **after** the event is handed to `connectAmqpPublisher().publish()`
  (which resolves on broker confirm), and within 3 s. If the publisher is backed off and cannot
  confirm in time, do not ack: Slack redelivers, and every aggregator upsert is idempotent.
- Deduplicate redeliveries by `event_id` in a bounded in-memory set (process-local, like the
  announced-chats set; not a store).
- Handle `disconnect` envelopes (`refresh_requested`, `warning`) by opening a new connection before
  closing the old one. Slack allows up to 10 concurrent connections per app.
- Reconnect backoff reuses `@parole/standard`'s `reconnect.ts`.
- Publish `connection.status` per workspace (`detail` names the team id, never a token).

### Event mapping

Subscribed events and what each publishes:

| Slack event | Published |
|-------------|-----------|
| `message` (no subtype, `file_share`, `thread_broadcast`, `me_message`, `bot_message`) | `message.created` with a `MessageRegular` (preceded by `thread.upserted { kind: "reply_chain" }` when `thread_ts` names a thread not yet announced, and `chat.upserted` per the existing rule) |
| `message` subtype `message_changed` | `message.edited` with `previousText` from `previous_message.text` and `content: { scope: "message", message }` (the full new message); nothing when only `attachments`/unfurls changed (contract §5); a parent's `reply_count` change publishes `thread.upserted` instead |
| `message` subtype `message_changed` to a tombstone (a root with replies was deleted) | `message.deleted` for the root, which the aggregator turns into a tombstone; the thread stays (Slack keeps the replies) **[verify the exact tombstone shape]** |
| `message` subtype `message_deleted` | `message.deleted` (`deleted_ts`) |
| `message` subtype `message_replied` | ignored: Slack documents it but the reply itself arrives as its own `message` event, which is what the adapter uses |
| `message` subtypes `channel_join`, `channel_leave`, `group_join`, `group_leave` | `group.changed` `participant_added` / `participant_left`, then `message.created` with a `MessageSystem` (§2) |
| `message` subtypes `channel_topic`, `channel_purpose`, `channel_name` | `channel.changed`, then `message.created` with a `MessageSystem` |
| `message` subtype `pinned_item` and other system subtypes | `message.created` with a `MessageSystem` (`message_pinned`, or `other`); no state event |
| `reaction_added` / `reaction_removed` (item type `message`) | `reaction.added` / `reaction.removed`; `reaction` = the shortcode including skin tone (`+1::skin-tone-2`); `display` = `{ kind: "unicode", value }` for a standard emoji, `{ kind: "custom", name, imageUrl }` for a custom one (`emoji.list`) |
| `channel_created`, `channel_rename`, `channel_archive`, `channel_unarchive`, `group_rename`, `group_archive`, `group_unarchive` | `chat.upserted` (new) or `channel.changed` |
| `channel_deleted`, `group_deleted` | `chat.deleted` |
| `channel_left`, `group_left` (the token's own account left or was removed) | `channel.changed { changes: { access: { state: "lost", since } } }`, never `chat.deleted` (contract §5) |
| `member_joined_channel` / `member_left_channel` | `group.changed`, or a `channel.changed` setting `access` when the member is the token's own user |
| `channel_shared`, `channel_unshared` | `chat.upserted` (refreshed) |
| `channel_id_changed` | nothing published: the adapter records the `new → old` alias (§2) and keeps every Parole id unchanged |
| `team_rename`, `team_domain_change` | `workspace.upserted` |
| `user_change`, `team_join` | `participant.upserted` with `scope: { kind: "workspace", workspaceId }` (a Slack profile is per team; per Grid workspace on Enterprise Grid) |
| `app_uninstalled`, `tokens_revoked` | `workspace.removed { reason: "access_lost" }`; the adapter stops that workspace's connection |

Huddle, canvas, list and workflow events are not subscribed. Ephemeral messages never reach the
app.

## 5. Sending

| Contract | Slack call |
|----------|-----------|
| `POST /messages` text | `chat.postMessage { channel, text, thread_ts?, reply_broadcast? }`; the response's `ts` gives the real message, returned to the caller (contract §6) |
| `POST /messages` with attachments | `files.getUploadURLExternal` per file, upload, then `files.completeUploadExternal { channel_id, thread_ts?, initial_comment }`. It returns file ids, not the message: the adapter waits up to 3 s for the `file_share` echo naming one of the uploaded file ids and returns that message, else the optimistic placeholder (contract §6). `files.upload` is retired and not used |
| `POST /chats/{chatId}/threads`, `from: "message"` | same as sending into that thread: `chat.postMessage` with `thread_ts` = the root's `ts`; refuses with 400 if the root is itself a reply (contract §6, threads do not nest) |
| `POST /chats/{chatId}/threads`, `from: "new"` | a plain top-level `chat.postMessage`; the thread exists once it has a reply, so the response carries `message` and a `ThreadReplyChain` with only `id`, `chatId` and `rootMessageId`. A `title` or `tags` is a 400: Slack threads have neither |
| edit / delete (phase 2) | `chat.update` / `chat.delete`, own messages only (a bot edits its own, a user token the owner's) |
| react (phase 2) | `reactions.add` / `reactions.remove` |

Mentions in outgoing text: the adapter turns `@<display name>` back into `<@U…>` only for names it
can resolve exactly; anything else is sent as typed.

Slack limits `chat.postMessage` to about one message per second per channel, with short bursts
allowed. The adapter queues sends per channel rather than failing them.

## 6. Backfill and gap healing

### Rate limits

Slack limits per method, per workspace, per app, in tiers: Tier 1 about 1 request/min, Tier 2
about 20/min, Tier 3 about 50/min, Tier 4 about 100/min. A 429 carries `Retry-After`, which the
adapter obeys per method.

| Method | Tier (internal app) | Use |
|--------|--------------------|-----|
| `conversations.list` | 2 | channel discovery at boot and on reconnect |
| `conversations.info` | 3 | channel details |
| `conversations.members` | 4 | DM and group DM members |
| `conversations.history` | 3, up to 1,000 messages per page | top-level messages and thread roots |
| `conversations.replies` | 3, up to 1,000 messages per page | one call per thread |
| `users.info` / `users.list` | 4 / 2 | profiles, mention rendering (cached in memory) |
| `reactions.get` | 3 | full reactor list when `conversations.history` truncates it |
| `chat.postMessage` | special: ~1/s per channel | sending |

**The 2025 rule that shapes this design.** Since 2025-05-29, a commercially distributed app that
is not in the Slack Marketplace gets `conversations.history` and `conversations.replies` at
**1 request per minute, 15 messages per request**, on every new install. Internal apps built by
the workspace keep 50+ requests per minute and 1,000 messages per request. One Parole app
installed in several workspaces is a distributed app, so Parole must be created as an internal app
in each workspace (section 3). Socket Mode apps cannot join the Marketplace, so that route is
closed too. Source: Slack changelog "Rate limit changes for non-Marketplace apps" (2025-05-29,
clarified 2025-06-03). Slack's updated API terms also tighten what an app may store; whether
copying a work Slack into a personal archive is allowed is a question for each workspace's owner
(§8.1).

### First-run backfill

Per channel, newest first, down to the configured horizon (contract open question 2):

1. `conversations.history` pages (`limit=1000`, `oldest` = horizon). Each message →
   `message.created` (`MessageRegular` or `MessageSystem`); each root with `reply_count > 0` →
   `thread.upserted` (`ThreadReplyChain`), then queued for replies. A tombstoned root (deleted,
   replies kept) publishes no `message.created`: the adapter never saw its content, so the
   thread's root is served as `null` until a live event says otherwise. Each message's current `reactions` → `reactions.replaced` (contract §5), except when a
   reaction's `count` exceeds its `users` list (Slack truncates it), in which case the adapter calls
   `reactions.get` first or skips that message's reactions.
2. `conversations.replies` per queued thread (`ts` = root), every page. Replies are published after
   their `thread.upserted`; they may predate the root's own `message.created` in a newest-first
   pass, which the aggregator's placeholder rows absorb (contract §7).

Cost: replies dominate. A channel with 10,000 messages and 2,000 threads needs about 10 history
calls and 2,000 replies calls: 40 minutes at Tier 3, and the 50/min budget is shared by every
channel of the workspace. A large workspace backfill takes days. The adapter paces itself on the
limits; no extra pacer is needed.

Bound by the plan: on Slack's free plan, messages older than 90 days are hidden from the API and
data older than one year is deleted, so the horizon is effectively 90 days there.

### Cursor and gap healing

The adapter persists, in `STATE_DIR`, one cursor per channel: the newest `ts` fully published.
This is the same allowance iMessage's cursors have (positions, not a message store), with the same
obligations: confirm-then-persist, and a `STATE_DIR` on persistent storage.

On every (re)connect, per channel:

1. `conversations.history` with `oldest` = cursor: everything top-level since the cursor.
2. Thread replies posted during the gap under **old** roots do not appear in step 1 (history is
   ordered by root `ts`). The adapter re-reads history over a **reply window** (default 7 days
   before the cursor) and calls `conversations.replies` with `oldest` = cursor for each root whose
   `latest_reply` is newer than the cursor. Replies to roots older than the window are missed;
   with a user token, `search.messages` with `after:` can recover them **[verify that search
   returns thread replies and how fresh its index is]**.
3. Edits during the gap show as `edited.ts` newer than the cursor on re-read messages →
   `message.edited` with `content: { scope: "message", message }` and no `previousText`.
4. Deletes during the gap are invisible: Slack returns nothing for a deleted message. Contract §7
   accepts this; Parole keeps messages deleted while the adapter was down.
5. Reactions on re-read messages → `reactions.replaced`.
6. `conversations.list` diffed against the cursor list: a channel no longer visible →
   `channel.changed` with `access: { state: "lost", since }`; a channel visible again →
   `access: { state: "active", ... }` and a gap heal from its cursor.

## 7. Capabilities

```ts
{
  platform: "slack",
  operations: { send: true, listChats: false, history: false, search: false, getAttachment: true },
  events: {
    messageCreated: true, messageEdited: true, messageDeleted: true,
    reactionAdded: true, reactionRemoved: true,
    receiptRead: false, receiptDelivered: false, typing: false, presence: false,
    groupChanged: true,
  },
  conversations: {
    operations: {
      listWorkspaces: false, listThreads: false, threadHistory: false,
      sendToThread: true, createThread: true, alsoInChannel: true,
      editMessage: false, deleteMessage: false, react: false,   // phase 2
    },
    events: {
      workspaceUpserted: true, channelChanged: true, chatDeleted: true,
      threadUpserted: true, threadDeleted: false, reactionCleared: false,
      reactionsReplaced: true, participantUpserted: true, systemMessages: true,
    },
  },
}
```

- Reads (`listChats`, `history`, `search`, threads) are served by the aggregator (adapter rule).
  Slack's API is a store Slack owns, but at Tier 3 shared with backfill it cannot serve interactive
  reads.
- `getAttachment`: `url_private_download` fetched with the token in an `Authorization` header (the
  URL alone is not public). It does not expire like Discord's CDN links, but a deleted file is gone
  (→ `AttachmentUnavailableError`, 404). The aggregator stores bytes at ingest, as today.
- `typing`, `presence`: Slack delivers `user_typing` and `presence_change` only over the legacy RTM
  API, which apps created today cannot use. `users.getPresence` polling is not worth its rate.
- Receipts: Slack exposes no read state to apps.
- `threadDeleted: false`: Slack never deletes replies with their root (§4).
- `reactionCleared: false`: Slack has no moderator "remove all reactions".

## 8. Where the contract is narrow for Slack

Settled in the contract already, from Slack cases: `ThreadId` from the root `ts` with a kind prefix;
the `reply_chain` thread variant; roots carry no `thread`; `alsoInChannel`; `scope=top` returning
broadcasts; `senderDisplay` for bot username overrides; `mentions` and plain-text rendering; a
`workspaceId` on DMs and group DMs; shared channels as one chat with a host `workspaceId`; system
subtypes kept as `MessageSystem` (they can be replied to and reacted to); tombstoned roots; the
optimistic placeholder for file sends; `reactions.replaced` for gap healing; lost access
(`channel_left`, `app_uninstalled`) kept apart from deletion; the keyset cursor for
equal-millisecond `ts`.

Left open:

1. **Workspace policy.** Slack's API terms and each workspace's app approval decide whether the owner
   may bridge a given work Slack at all, and with which token. This is per workspace and not a
   contract matter, but it gates everything here (§8.1 below is the question for the owner).
2. **Lossy gaps.** Deletes during downtime and replies to roots older than the reply window are
   lost without a user token. The contract accepts it; a client cannot tell. A future
   `chat.gapHealed { since, complete: boolean }` signal is possible; not proposed now.
3. **Enterprise Grid org.** An org (`E…`) groups workspaces, and a channel can belong to several
   of them. The contract models one level (`Workspace`); the adapter uses the channel's host team
   and drops the org. A `Workspace.parentId` can be added if a client ever needs the grouping.
4. **Rich content.** Blocks, attachments (legacy), unfurls, canvases are reduced to text. A
   client that wants to show a Slack message faithfully cannot.
5. **Message length.** Slack truncates `text` above 40,000 characters; the adapter refuses longer
   sends with 400.

### 8.1 Slack questions for the owner

These feed contract open questions 1, 2 and 5.

1. **Which Slack workspaces, and do you own them?** Bridging needs an internal app created in each
   workspace; in a workspace you do not administer, an admin must allow it, and the workspace's
   data policy (and Slack's API terms) may forbid copying messages out. Recommendation: start with
   one workspace you administer.
2. **User token or bot token per workspace?** User token gives your DMs and search, and posts as
   you; bot token gives only invited channels. Recommendation: user token, read-only scopes.
3. **Backfill horizon and reply window.** Recommendation: 90 days of history on first run, a 7-day
   reply window for gap healing.
