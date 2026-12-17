# Parole channels and threads: Discord mapping

Status: draft, phase 1 (design only), revision 2. Platform file for Discord. The shared contract (workspace →
channel → thread → message, ids, events, routes, storage) is owned by
`docs/specs/2026-12-16-channels-threads-design.md` (branch `feat/parole-threads-slack`). This file maps Discord
onto that contract and lists where the contract is too narrow. Where the contract and this file disagree, the
contract wins and this file is updated. Revision 2 maps onto the contract's discriminated unions (`ChatChannel`,
`ThreadNamed` with a `root.placement`, `MessageSystem`, `access.state`); revision 1's flat flags
(`acceptsMessages`, `threadsRequireTitle`, `accessLost`, `permissions`, `Thread.state`) no longer exist.

Discord facts below are from the Discord developer documentation (API v10, `discord.com/developers/docs`):
topics *Gateway*, *Threads*, *Permissions*, *Rate Limits*, resources *Channel*, *Message*, *Guild*, *Webhook*,
and *Reference* (snowflakes, signed CDN URLs, upload limits). Threads, message types, upload limits, signed
URLs and rate-limit rules were re-read on 2026-12-16; intent bit values and gateway limits are from the
*Gateway* topic and must be re-checked when the adapter is written.

## 1. Decisions

- **Bridge, bot account.** Parole connects as one Discord **bot application** (bot token), never a user token
  (self-bots violate Discord's Terms of Service and get the account banned). One adapter process = one bot,
  any number of guilds it was invited to.
- **Adapter rule holds.** The Discord adapter keeps no message store. It publishes AMQP events and serves
  `send`, `createThread`, `getAttachment` and `capabilities`. Every read (`listChats`, `history`, `search`,
  `listWorkspaces`, `listThreads`, `threadHistory`) is aggregator-served: `false` in `/capabilities`,
  `NotSupportedError` → 501, as for WhatsApp. The aggregator learns every workspace, chat and thread from
  events (the `GUILD_CREATE` snapshot), so the adapter needs no read routes. Discord has no search API for bots.
- **Vocabulary** is the contract's: a Discord channel is a `ChatChannel` (`kind: "channel"`) with an open
  `platformKind`; every Discord thread is a `ThreadNamed` (`kind: "named"`) whose `chatId` is its parent
  channel. Discord never produces the `reply_chain` thread variant.
- **Gateway only, no HTTP interactions endpoint.** Phase 2 needs no slash commands.
- **State the adapter persists:** per-channel/thread high-water message id (a snowflake) under `STATE_DIR`,
  for downtime catch-up (§8). Same category as iMessage's cursor store: position, not content.

## 2. Object mapping

| Discord | Channel `type` | Contract object | Notes |
|---|---|---|---|
| Guild | — | `Workspace` | `discord:ws:<guild_id>` |
| Category | 4 `GUILD_CATEGORY` | `ChatChannel.category {id, name}` label, never a chat | No messages. |
| Text channel | 0 `GUILD_TEXT` | `ChatChannel`, `platformKind: "text"`, `posting: { mode: "messages" }` | |
| Announcement channel | 5 `GUILD_ANNOUNCEMENT` | `ChatChannel`, `platformKind: "announcement"`, `posting: { mode: "messages" }` | Crossposted copies in follower guilds are ordinary messages there. |
| Voice / stage text chat | 2 `GUILD_VOICE`, 13 `GUILD_STAGE_VOICE` | `ChatChannel`, `platformKind: "voice"`, `posting: { mode: "messages" }` | Text chat only; voice is out of scope. |
| Forum channel | 15 `GUILD_FORUM` | `ChatChannel`, `platformKind: "forum"`, `posting: { mode: "threads_only", requiresTitle: true, availableTags }` | Every post is a thread (§4). `availableTags` = the names of `available_tags`. |
| Media channel | 16 `GUILD_MEDIA` | `ChatChannel`, `platformKind: "media"`, same `posting` as a forum | "Can only contain threads, similar to GUILD_FORUM"; Discord marks the type as still in active development, so phase 2 treats it exactly as a forum. |
| Public thread | 11 `PUBLIC_THREAD` | `ThreadNamed`, `chatId` = `parent_id`, `visibility: "public"` | `root.placement` is `chat` (started from a message) or `none` (standalone). |
| Private thread | 12 `PRIVATE_THREAD` | `ThreadNamed`, `visibility: "private"` | Visible only to members and `MANAGE_THREADS`. |
| Announcement thread | 10 `ANNOUNCEMENT_THREAD` | `ThreadNamed`, `visibility: "public"` | Thread under an announcement channel. |
| Forum post | 11 `PUBLIC_THREAD` with forum parent | `ThreadNamed`, `root: { placement: "thread", messageId, tags }` | First message is the post body and carries `thread`. |
| DM | 1 `DM` | `ChatDm`, no `workspaceId` | Bots can only DM users sharing a guild with them. |
| Group DM | 3 `GROUP_DM` | Not reachable | Bots cannot join group DMs. |
| Directory channel | 14 `GUILD_DIRECTORY` | Skipped | Hub-only. |
| Message | — | `MessageRegular` (types 0 `DEFAULT`, 19 `REPLY`), `MessageSystem` (other types, §6) | `discord:msg:<message_id>` |
| User | — | `Participant` `kind: "person"` (`kind: "bot"` when `user.bot`) | `discord:user:<user_id>`; global across guilds. |
| Guild member nickname | — | `participant.upserted` with `scope: { kind: "workspace", workspaceId }` | Same user, different name per guild. |
| Webhook author | — | `Participant` `kind: "webhook"`, `discord:webhook:<webhook_id>` | Display name is per message: `MessageRegular.senderDisplay {name, avatarUrl}`. |

### Ids

Every Discord id is a 64-bit snowflake; its top 42 bits are a millisecond timestamp since 2015-01-01, so ids
sort by creation time. Native ids are decimal strings, never JS numbers (they exceed 2^53).

| Contract id | Discord form |
|---|---|
| WorkspaceId | `discord:ws:<guild_id>` |
| ChatId (channels and DMs) | `discord:chat:<channel_id>` |
| ThreadId | `discord:thread:<thread_channel_id>` |
| MessageId | `discord:msg:<message_id>` |
| ParticipantId | `discord:user:<user_id>`, `discord:webhook:<webhook_id>` |
| AttachmentId | `discord:att:<channel_id>/<message_id>/<attachment_id>` |

Two collisions the contract must tolerate, both handled by the kind segment:

- **A thread started from a message has the same snowflake as that message.** `discord:thread:X` and
  `discord:msg:X` are different objects. The contract must never derive a thread id from a message id or the
  reverse.
- **A thread is a channel on Discord, not in Parole.** Every gateway payload for a thread message names the
  thread's channel id as `channel_id`. The adapter translates: `chatId` = the thread's `parent_id`,
  `thread.id` = `discord:thread:<channel_id>` (`alsoInChannel: false`: Discord has no broadcast). It learns
  `parent_id` from the `GUILD_CREATE`/`THREAD_*` cache, or `GET /channels/{id}` on a miss. Outbound, a send
  whose `SendTarget` is `{ in: "thread", threadId }` posts to
  `POST /channels/{thread_id}/messages`. The AttachmentId carries the Discord channel id (the thread's, for a
  thread message) because refreshing an expired URL needs it (§7).

## 3. Threads in Discord, and what that demands of the contract

1. **A thread is its own addressable channel**, with `parent_id`, a `name`, `owner_id`, `message_count`,
   `member_count`, `thread_metadata {archived, auto_archive_duration, archive_timestamp, locked, invitable,
   create_timestamp}`. It is not a reply chain. The contract's `ThreadNamed` (own id, `title`, `root`,
   `archive`, `locked`, `visibility`) covers it; Parole does not make it a `Chat`. `title` = `name`;
   `createdAt` = `create_timestamp`, or the thread id's snowflake timestamp for threads created before
   2022-01-09, which Discord gives no `create_timestamp`. Discord threads carry no permission overwrites of
   their own (they inherit the parent's), so the parent chat's `access` plus §5's two thread-specific
   permissions are enough.
2. **Three root shapes.**
   - Started from a message (`POST /channels/{id}/messages/{msg_id}/threads`): the root message stays in the
     **parent channel's** history; the thread's first message is type 21 `THREAD_STARTER_MESSAGE`, a pointer
     to the root. When the thread is created from an *older* message, the parent channel also gets a system
     message type 18 `THREAD_CREATED` whose content is the thread name and whose `message_reference` points at
     the thread.
   - Standalone (`POST /channels/{id}/threads` without a message): no root message at all.
   - Forum post: the root is the thread's own first message, and its id equals the thread id.
   Contract mapping: the three shapes are `ThreadNamed.root` = `{ placement: "chat", messageId }`,
   `{ placement: "none" }` and `{ placement: "thread", messageId, tags }`. The adapter drops type 21 pointer
   messages (they carry no content; the root is named by `root.messageId` instead). Type 18 becomes a
   `MessageSystem` in the parent channel with `action: { action: "thread_started", threadId }`, after the
   `thread.upserted` it refers to. A message-started thread's root carries no `thread` (it lives in the chat),
   a forum post's root carries `thread`, and the contract's `GET /threads/{id}` returns the root either way;
   thread history never includes it.
3. **Depth is exactly one.** A thread cannot contain threads. Replies inside a thread use `message_reference`,
   which maps to `Message.replyToId` unchanged.
4. **Archived and locked.** A thread auto-archives after `auto_archive_duration` (60, 1440, 4320 or 10080
   minutes) without activity. Archived threads are absent from `GUILD_CREATE` and from
   `GET /guilds/{id}/threads/active`; they are listed by
   `GET /channels/{id}/threads/archived/public`, `.../archived/private` (needs `MANAGE_THREADS`) and
   `GET /channels/{id}/users/@me/threads/archived/private`, paginated by `before` = archive timestamp.
   Sending into an archived, unlocked thread **unarchives it** as a side effect; a locked thread rejects sends
   from members without `MANAGE_THREADS` (403). Contract: `archive` = `{ state: "open" }` or
   `{ state: "archived", at: archive_timestamp }`, and `locked` = `thread_metadata.locked`, independently,
   as Discord stores them; `GET /chats/{id}/threads?archived=true`; changes as full-state `thread.upserted`.
   Send into an archived thread is allowed and unarchives it. Whether the bot may send into a locked thread
   depends on `MANAGE_THREADS`, which a client cannot see, so the adapter publishes the thread's
   `access: { state: "active", canSend }` (false for a locked thread unless the bot has `MANAGE_THREADS`);
   an unlocked thread omits `access` and inherits the chat's `canSendInThreads`.
5. **Private threads** have explicit membership. Private threads are synced only to members and moderators
   (`MANAGE_THREADS`); when the bot is added to one, the gateway sends `THREAD_CREATE` for it. More generally
   the gateway never informs the bot of a thread it lacks permission to view. Contract:
   `ThreadNamed.visibility: "private"`; a private thread the bot cannot see simply does not exist for Parole.
   Being removed from one (`THREAD_MEMBERS_UPDATE` naming the bot in `removed_member_ids`) is access loss: a
   `thread.upserted` whose `access` is `{ state: "lost", since }`, never `thread.deleted`.
6. **Thread lifecycle events from the gateway:** `THREAD_CREATE` (also sent when the bot is added to a private
   thread, with `newly_created` false), `THREAD_UPDATE` (rename, archive, lock, tags), `THREAD_DELETE`,
   `THREAD_LIST_SYNC` (sent when the bot gains access to a channel, lists its active threads),
   `THREAD_MEMBER_UPDATE`, `THREAD_MEMBERS_UPDATE` (needs `GUILD_MEMBERS`).
   Mapping: `THREAD_CREATE`, `THREAD_UPDATE` (full thread object) and each entry of `THREAD_LIST_SYNC` →
   `thread.upserted`; `THREAD_DELETE` → `thread.deleted` (Discord deletes the thread's messages with it; a
   message-started thread's root stays in the parent chat, untouched). Member events are dropped in phase 2.

## 4. Forum channels

- A forum channel holds no messages. `POST /channels/{forum_id}/messages` fails; a post is created with
  `POST /channels/{forum_id}/threads` carrying `name` (the title, ≤ 100 chars), `message` (the body) and
  optional `applied_tags` (≤ 5 tag ids from the forum's `available_tags`).
- Contract: `POST /chats/{chatId}/threads` with a `CreateThreadRequest` → `{ thread, message }`, capability
  `conversations.operations.createThread`. On a forum, `from: "new"` creates a post (title required by the
  chat's `posting.requiresTitle: true`; 400 without it). On a text channel, `from: "new"` creates a
  standalone thread and `from: "message"` a message-started one
  (`POST /channels/{id}/messages/{msg_id}/threads`). `tags` with `from: "new"` outside a forum is a 400.
- **Every Discord thread needs a `name`**, not only forum posts. Without a `title` on a text channel the
  adapter derives one: the first 100 characters of `text`, else of the `messageId` message, else
  `"Thread"`. The contract allows this: `requiresTitle` means the *client* must supply a title.
- Tags map by name: the adapter resolves names to the forum's `available_tags` ids and answers 400 for an
  unknown name, or for a missing tag when the forum has the `REQUIRE_TAG` flag. At most 5.
- `POST /messages` into a forum chat (`SendTarget` `{ in: "chat" }`, as the chat's `posting.mode` is
  `threads_only`) answers 400 `VALIDATION_ERROR` locally, without calling Discord (contract §6 "Refuse
  locally").
- `available_tags` and other forum changes arrive as `CHANNEL_UPDATE` → `chat.upserted` (full state).
- A forum post's body (its root) is served by `GET /threads/{id}`; `GET /threads/{id}/history` serves the
  replies only (§3.2).

## 5. Gateway intents and bot permissions

### Intents (identify payload)

| Intent | Bit | Privileged | Why |
|---|---|---|---|
| `GUILDS` | 1 << 0 | no | Guild, channel, thread, role lifecycle; `GUILD_CREATE` snapshot |
| `GUILD_MESSAGES` | 1 << 9 | no | `MESSAGE_CREATE/UPDATE/DELETE/DELETE_BULK` in guild channels and threads |
| `MESSAGE_CONTENT` | 1 << 15 | **yes** | Without it, `content`, `embeds`, `attachments`, `components` are empty except in DMs, messages mentioning the bot and the bot's own |
| `GUILD_MESSAGE_REACTIONS` | 1 << 10 | no | Reaction events |
| `DIRECT_MESSAGES` | 1 << 12 | no | DM messages |
| `DIRECT_MESSAGE_REACTIONS` | 1 << 13 | no | DM reactions |
| `GUILD_MESSAGE_TYPING`, `DIRECT_MESSAGE_TYPING` | 1 << 11, 1 << 14 | no | `typing` events (optional; high volume) |
| `GUILD_MEMBERS` | 1 << 1 | **yes** | Member nicknames, `THREAD_MEMBERS_UPDATE`, `group.changed`-like joins/leaves (optional) |
| `GUILD_PRESENCES` | 1 << 8 | **yes** | `presence` events (not requested: high volume, low value) |

`MESSAGE_CONTENT` is non-negotiable for a bridge. Privileged intents are a toggle in the developer portal
while the bot is in fewer than 100 guilds; at 100+ the bot must pass Discord's verification and justify each
privileged intent. For a personal or team bridge this is a toggle.

### Bot permissions (install URL `permissions=` bitfield, then per-channel overwrites)

| Permission | Needed for |
|---|---|
| `VIEW_CHANNEL` | See a channel or thread at all |
| `READ_MESSAGE_HISTORY` | REST history (backfill, catch-up); without it only live events |
| `SEND_MESSAGES` | Send into channels |
| `SEND_MESSAGES_IN_THREADS` | Send into threads (separate from `SEND_MESSAGES`: a bot can post in a channel and not its threads, or the reverse) |
| `CREATE_PUBLIC_THREADS` | `createThread` on text channels; a forum post needs `SEND_MESSAGES` instead |
| `CREATE_PRIVATE_THREADS` | Optional |
| `MANAGE_THREADS` | Optional: list private archived threads, see all private threads, unarchive locked ones |
| `ATTACH_FILES` | Outbound attachments |
| `ADD_REACTIONS` | Outbound reactions, if the contract sends them |
| `MANAGE_WEBHOOKS` | Optional: send-as-name via webhooks (§10) |

Permissions resolve per channel (role permissions, then channel overwrites; threads inherit the parent's).
A bot can see a channel and not send, or send and not read history. The adapter computes the channel's
`access: { state: "active", canSend, canSendInThreads, canReadHistory, canCreateThread }` from the resolved
set (`canSend` ← `SEND_MESSAGES`, `canSendInThreads` ← `SEND_MESSAGES_IN_THREADS`, `canReadHistory` ←
`READ_MESSAGE_HISTORY`, `canCreateThread` ← `CREATE_PUBLIC_THREADS` on a text channel, `SEND_MESSAGES` on a
forum), and publishes `channel.changed { changes: { access } }` when `CHANNEL_UPDATE`, `GUILD_ROLE_UPDATE` or
`GUILD_MEMBER_UPDATE` (for the bot) changes them. Losing `VIEW_CHANNEL` (Discord then stops sending the
channel's events) is access loss: `channel.changed { changes: { access: { state: "lost", since } } }`; the
chat's history stays.

## 6. Events: gateway → contract

| Gateway event | Contract event | Notes |
|---|---|---|
| `GUILD_CREATE` (on connect, on join) | `workspace.upserted`, then `chat.upserted` per channel, `thread.upserted` per active thread | Snapshot; the ordering rule "upserted before referenced" holds at all three levels. |
| `GUILD_UPDATE` | `workspace.upserted` | Full state. |
| `GUILD_DELETE` | `workspace.removed {workspaceId, reason: "access_lost"}` | `unavailable: true` is an outage: ignore. Otherwise the bot was kicked or the guild was deleted, and the payload does not say which, so the adapter always reports `access_lost` (the safe side: the aggregator never deletes on it). Never `chat.deleted` per channel. |
| `CHANNEL_CREATE/UPDATE` | `chat.upserted` (`ChatChannel`, or `ChatDm` for type 1) | Full channel object. Permission-only changes may go as `channel.changed { changes: { access } }`. |
| `CHANNEL_DELETE` | `chat.deleted` | Real deletion. |
| `THREAD_*` | see §3.6 | |
| `MESSAGE_CREATE` | `message.created` (`MessageRegular`, or `MessageSystem` per the table below) | Adapter publishes the chat/thread upsert first if not yet announced this process (same rule as today's `chat.upserted`). |
| `MESSAGE_UPDATE` | `message.edited` with `content: { scope: "message", message }` | Partial payload, merged by the adapter into a full `MessageRegular` (a miss on fields it needs → `GET /channels/{c}/messages/{m}`). Emit only when `edited_timestamp` is set and newer; embed unfurls (no `edited_timestamp`) produce nothing. `previousText` absent. |
| `MESSAGE_DELETE` | `message.deleted` | No previous content. |
| `MESSAGE_DELETE_BULK` | one `message.deleted` per id | Up to 100 ids; adapter fans out. |
| `MESSAGE_REACTION_ADD/REMOVE` | `reaction.added` / `reaction.removed` | Emoji key: unicode string, or `<name>:<id>` for custom emoji; `display` = `{ kind: "unicode", value }` or `{ kind: "custom", name, imageUrl }` (CDN emoji URL). `burst: true` (super reaction) mapped as a normal reaction. |
| `MESSAGE_REACTION_REMOVE_ALL` | `reaction.cleared { messageId, scope: { kind: "all" } }` | Moderator action, no per-user list. |
| `MESSAGE_REACTION_REMOVE_EMOJI` | `reaction.cleared { messageId, scope: { kind: "emoji", reaction } }` | Same, one emoji. |
| `TYPING_START` | `typing.started` (with `threadId` in a thread) | No stop event on Discord; `typing.stopped` never published; consumers expire typing (~10 s). |
| `GUILD_MEMBER_UPDATE`, message `member` field | `participant.upserted { participant, scope: { kind: "workspace", workspaceId } }` | Nickname per guild: `member.nick` ?? `user.global_name` ?? `user.username`. |
| `CHANNEL_PINS_UPDATE` | — | Dropped: it names no message. The pin itself arrives as a type 6 system message (below). |
| Receipts | — | Discord has no read/delivered receipts for bots: `receiptRead`/`receiptDelivered` false. |

Message types other than `DEFAULT` (0) and `REPLY` (19) are system messages. Revision 2 keeps them in the
timeline as `MessageSystem` (contract §4.6), with `text` the rendered line and `senderId` the author:

| Discord message type | `SystemAction` | State event published first |
|---|---|---|
| 7 `USER_JOIN` | `participant_joined` | `group.changed participant_added`, only if `GUILD_MEMBERS` is granted |
| 1 `RECIPIENT_ADD` / 2 `RECIPIENT_REMOVE` (in a thread) | `participant_added` / `participant_removed` | none (thread membership is not modelled) |
| 4 `CHANNEL_NAME_CHANGE` | `name_changed` | none: `CHANNEL_UPDATE` → `chat.upserted` already carries it |
| 6 `CHANNEL_PINNED_MESSAGE` | `message_pinned` (`message_reference.message_id`) | none |
| 18 `THREAD_CREATED` | `thread_started` | `thread.upserted` (§3.2) |
| 21 `THREAD_STARTER_MESSAGE` | not published: a pointer, replaced by `ThreadNamed.root` | — |
| any other (boosts, follows, polls results, auto-moderation...) | `other`, `platformType` = the type's name | none |

Messages with empty `content` but stickers or polls are `MessageRegular` with `text: ""` and their
attachments; embeds are not mapped in phase 2.

## 7. Sending, attachments, limits

- **Send into a channel or thread:** `POST /channels/{id}/messages` with `content` (≤ 2000 chars),
  `message_reference` for `replyToId`, `allowed_mentions: { parse: [] }` so bridged text never pings
  `@everyone` or roles, and up to 10 files as multipart. Text over 2000 chars is rejected with 400, not split
   (splitting changes message identity; the contract's `send` returns one message).
- **Upload size limits:** 20 MiB per file by default, higher with the guild's boost tier; 25 MiB maximum per
  send request. The adapter reports oversize as `ValidationError` (400).
- **Response:** Discord returns the created message, so unlike iMessage/WhatsApp the adapter can answer
  `send` with the real message and its real `AttachmentId`s instead of `buildOptimisticSentMessage`.
- **Attachment URLs expire.** CDN URLs carry signed `ex` (expiry), `is` (issued) and `hm` (signature) query
  parameters with a preset expiry time.
  `getAttachment(discord:att:<channel>/<message>/<attachment>)` re-fetches the message
  (`GET /channels/{c}/messages/{m}`): Discord documents that a fetched payload always carries a valid signed
  URL. Then it downloads. The aggregator's existing eager S3 upload at ingest stays the primary path, so
  this only matters for a failed eager fetch. Same failure class as WhatsApp's expired media (SPC-18); a
  deleted message maps to `AttachmentUnavailableError` → 404.

## 8. Rate limits

- **Per-route buckets.** Every REST response carries `X-RateLimit-Bucket`, `-Limit`, `-Remaining`,
  `-Reset-After`. The adapter keeps an in-memory bucket map keyed by bucket id + top-level resource
  (`channel_id`, `guild_id`, `webhook_id`) and waits rather than spending requests. Discord does not publish
  per-route numbers and tells apps not to hard-code them: the adapter reads the headers, never a constant.
- **Global:** 50 requests/s per bot token.
- **429** carries `retry_after` (seconds, float) and `global`; honour it, never retry sooner.
- **Invalid requests:** 10 000 responses with status 401, 403 or 429 per 10 minutes per IP triggers a
  Cloudflare ban of the IP (about an hour). A bridge that keeps sending into a channel it lost permission for
  is the realistic way to hit this. Hence the contract's "refuse locally" rule: a send that the published
  `access` (lost, or `canSend`/`canSendInThreads` false) already forbids answers 400 without a Discord call.
  A 403 that still comes back
  (permissions changed between event and send) triggers a `channel.changed` refresh, so the next send is
  refused locally.
- **Gateway:** 120 sent events per 60 s per connection; identify limited by `session_start_limit`
  (1000/day by default) and `max_concurrency`. Sharding is required from 2500 guilds; one shard is enough for
  this bridge.
- **Backfill budget:** history is 100 messages per request, so a channel of 100k messages is 1000 requests,
  and a guild of 50 such channels is 50 000 requests paced by per-route buckets: hours. Backfill therefore runs
  as a paced background queue, live events first, and its depth is a owner question (§12).

## 9. Backfill and downtime catch-up

Three distinct mechanisms; the contract should not conflate them (same lesson as WhatsApp's history sync vs
offline queue).

1. **Gateway resume.** After a disconnect the adapter resumes with `session_id` + last `seq` on
   `resume_gateway_url`; Discord replays the missed dispatches. Lossless while the session is resumable.
2. **Failed resume (`INVALID_SESSION` with `d: false`, or downtime beyond the session's life).** Events in
   the gap are lost from the gateway. Catch-up: for every channel and active thread, page
   `GET /channels/{id}/messages?after=<persisted high-water id>&limit=100` until caught up, publishing
   `message.created` in id order. Requires `READ_MESSAGE_HISTORY`. **Lossy by construction:** edits are
   visible only as `edited_timestamp` on fetched messages (the adapter emits `message.edited` when it is newer
   than the high-water time), deletes made during the gap are invisible, and REST reactions carry counts, not
   who reacted (per-user lists need `GET .../reactions/{emoji}` per emoji per message — too expensive; skipped).
   Threads that were created and archived during the gap are found only via the archived-threads endpoints.
3. **Initial backfill (first run, or a newly joined guild/channel).** `GET /channels/{id}/messages?before=`
   from the newest message backwards, for each channel, each active thread and each archived thread
   (public; private with `MANAGE_THREADS`). Newest-first is deliberate: the recent window is useful soonest and
   a depth cap cuts the old tail. The publish order must still satisfy "workspace/channel/thread upserted before
   message". Backfilled messages are `historical` (true `sentAt`), as for WhatsApp's offline queue.

Cursor state: per channel/thread high-water snowflake, persisted after the broker confirms the publish
(the iMessage confirm-then-persist pattern). It is position, not content, so the adapter rule holds.

## 10. Identity, who can send, and impersonation

- Messages sent through the bot appear as the bot. A bot cannot post as a Discord user.
- **Webhooks** can post with a per-message `username` and `avatar_url`, into a thread (`?thread_id=`) or as a
  new forum post (`thread_name`). A bridge that relays other platforms' users into Discord would use one
  webhook per channel (needs `MANAGE_WEBHOOKS`; webhook messages show an "APP" badge). Webhook messages come
  back on the gateway with `webhook_id` set. If Parole ever posts through its own webhooks, the adapter must
  recognise those ids, or a future platform-to-platform bridge would loop its own messages back in.
- Inbound webhook messages (other bridges, integrations) use `senderId = discord:webhook:<id>` and
  `MessageRegular.senderDisplay {name: author.username, avatarUrl}`, which wins over the profile for that
  message.
- Phase 2 proposal: bot identity only; webhook send-as is a later option. owner question (§12).
- Display names are per guild: `member.nick` ?? `user.global_name` ?? `user.username`, published as
  `participant.upserted { participant, scope: { kind: "workspace", workspaceId } }` (aggregator
  `participant_profiles`).

## 11. Challenges to the contract and how they were settled

All sent to the contract owner (Slack session) on 2026-12-16; the contract draft on
`feat/parole-threads-slack` (59cebdb) takes every one. Cross-checked with the Mattermost session. The right
column gives the revision 2 (discriminated unions) form.

| # | Discord case | Settled in the contract as |
|---|---|---|
| 1 | A thread is a channel with its own id, name, state | `ThreadNamed`, `ThreadId = <platform>:thread:<native>`, not a `Chat`; thread messages carry `chatId` = parent |
| 2 | Thread id == starter message id | kind segment separates them; no id derived from another |
| 3 | Root in parent, in thread (forum), or absent | `ThreadNamed.root` = `{ placement: "chat" \| "thread" \| "none" }`; `GET /threads/{id}` returns the root wherever it lives |
| 4 | Forum/media channels hold only threads | `platformKind`, `posting: { mode: "threads_only", requiresTitle, availableTags }`, `POST /chats/{id}/threads` with tags |
| 5 | Archived and locked threads | `ThreadNamed.archive` + `locked`, `?archived=true` listing, full-state `thread.upserted` |
| 6 | Depth one, replies inside threads | `replyToId` orthogonal to `thread` |
| 7 | Categories | `ChatChannel.category` label |
| 8 | DMs have no guild | `ChatDm.workspaceId` optional (set only by Slack), no synthetic workspace |
| 9 | Nickname per guild | `participant.upserted { scope: { kind: "workspace", workspaceId } }` |
| 10 | Per-channel permissions | `ChatChannel.access` (`state: "active"` with the four flags) |
| 11 | Partial edits, unfurls, bulk delete | `message.edited { content: { scope: "message", message } }`, no event for unfurls, fan-out per id |
| 12 | Moderator reaction clears | `reaction.cleared` |
| 13 | No search API | aggregator-served |
| 14–15 | Lossy, per-thread backfill; expiring CDN URLs | open question 2; eager S3 at ingest |
| 16 | Send returns the real message | adapters answer with it |
| A | Bot kicked / channel hidden ≠ deleted | `workspace.removed {reason}`, `access: { state: "lost" }` on chat and thread, aggregator never deletes on access loss |
| B | Webhook posts many names under one id | `MessageRegular.senderDisplay` |
| C | Private threads | `ThreadNamed.visibility` |
| D | Every Discord thread needs a name | `ThreadNamed.title` required; adapter MAY derive it; `posting.requiresTitle` = client must supply |
| E | Cloudflare ban on repeated 401/403/429 | "refuse locally": 400, no platform call |
| F | No typing stop | `typing.stopped` optional, consumers expire after 10 s |
| G | `SEND_MESSAGES_IN_THREADS` separate | `ChatAccess.canSendInThreads` |
| H | Locked thread send depends on `MANAGE_THREADS` | `ThreadNamed.access: { state: "active", canSend }` |
| — | System messages (joins, pins, thread created) | `MessageSystem` with a `SystemAction` (revision 2; revision 1 dropped them) |
| — | `thread.upserted` mandatory? | Discord always sends it first; contract keeps a placeholder (`ensureThread`) for platforms without the signal |

## 12. Open questions for the owner (Discord-specific)

The contract file's §11 holds the shared list (auth, backfill depth, outbound edit/delete, reactions, who can
send, deleted chats). Discord adds:

1. **Bot ownership:** one Parole Discord application owned by the owner, invited to each guild by a guild admin?
   (Alternative: each user brings their own bot token. Recommendation: one application.)
2. **Privileged intents:** accept `MESSAGE_CONTENT` (required for any bridging) and `GUILD_MEMBERS` (nicknames,
   joins/leaves)? Both are a portal toggle below 100 guilds. Recommendation: both.
3. **Backfill scope on Discord:** the contract recommends 90 days. Discord pages per channel AND per thread,
   archived threads included, so 90 days of a busy guild is thousands of requests. Include archived threads?
   Recommendation: yes, within the same 90-day window (by `archive_timestamp`).
4. **Private threads:** grant `MANAGE_THREADS` so Parole sees every private thread, or only those the bot is
   added to? Recommendation: only added-to (least privilege; moderators' private threads stay private).
5. **Who can send on Discord:** bot identity only, or webhook send-as with the Parole user's name and avatar
   (needs `MANAGE_WEBHOOKS`, shows an "APP" badge)? Recommendation: bot identity only.
6. **Outbound delete scope:** the bot can edit and delete only its own messages; deleting others needs
   `MANAGE_MESSAGES`. Recommendation: own messages only, if outbound edit/delete is built at all.
