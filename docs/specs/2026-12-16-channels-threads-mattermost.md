# Channels and threads: Mattermost adapter

Status: draft for the owner's approval (phase 1, design only). Companion of the shared contract
[`2026-12-16-channels-threads-design.md`](2026-12-16-channels-threads-design.md) (owner: Slack
session, branch `feat/parole-threads-slack`; checked against its draft `ffa3b3f`, updated to its
revision 2, where `Chat`, `Thread` and `Message` are discriminated unions). Terms follow the
contract: a channel is a `ChatChannel` (`kind: "channel"`, `workspaceId` required), a D or G
channel is a `ChatDm` or `ChatGroup` with no `workspaceId`, every Mattermost thread is a
`ThreadReplyChain` with an opaque `ThreadId`, and the events are `workspace.upserted`, `channel.changed`,
`chat.deleted`, `thread.upserted`, `thread.deleted`, `participant.upserted`, `workspace.removed`,
`reactions.replaced`. §9 lists what
Mattermost needs from the contract and whether the draft takes it.

Claims about Mattermost come from the API v4 reference (`https://api.mattermost.com`) and the
server's WebSocket event list. Those marked **[verify]** are believed true but must be checked
against the local Docker instance (§10) before implementation.

## 1. Object mapping

| Mattermost | Parole | Notes |
|---|---|---|
| Server (self-hosted URL + token) | adapter *connection*, keyed by `serverKey` | One adapter process serves N servers (§2). Not a contract object. |
| Team | `Workspace` (`workspace.upserted`) | `GET /api/v4/users/me/teams`. `name` = team `display_name`, `url` = `<server url>/<team name>`. |
| Channel type `O` (public) | `ChatChannel`, `platformKind: "O"`, `visibility: "public"`, `posting: { mode: "messages" }` | `topic` = channel `header` (`purpose` is dropped). |
| Channel type `P` (private) | `ChatChannel`, `platformKind: "P"`, `visibility: "private"`, `posting: { mode: "messages" }` | |
| Channel type `D` (1:1 DM) | `ChatDm`, **no `workspaceId`** | `team_id` is `""`; visible from every team. `name` is `<uid>__<uid>`, so the legacy `name` is the other user's display name. |
| Channel type `G` (group DM, 3–8 people) | `ChatGroup`, `platformKind: "G"`, **no `workspaceId`** | Membership is fixed: adding someone creates a *new* G channel, so `participantIds` is complete. |
| Channel moderation / read-only channel | `ChatChannel.access: { state: "active", canSend: false, ... }` | Computed from "me"'s channel roles. `canSendInThreads` and `canCreateThread` = `canSend` (anyone who can post can reply). A `ThreadReplyChain` has no `access`: it inherits its channel's. |
| `@username` in post text | `@<display name>` in `text`, the user in `MessageRegular.mentions` | Resolved with `POST /api/v4/users/usernames` (batch) through an in-memory profile cache, which is a lookup cache rather than a message store. `@channel`/`@here`/`@all` stay literal and mention no participant. `~channel-name` renders as `#<display name>`. Markdown otherwise passes through as text. |
| `props.override_username` / `override_icon_url` (webhooks, bots) | `MessageRegular.senderDisplay { name, avatarUrl }` | The sender id stays the webhook's or bot's owner user. |
| Post with `root_id == ""` | `MessageRegular`, no `thread` | Becomes a thread root once a reply exists (derived, §4). |
| Post with `root_id != ""` | `MessageRegular` with `thread: { id, alsoInChannel: false }` | Mattermost stores a reply to a reply with the root's id: depth 1, as the contract requires. |
| Thread | `ThreadReplyChain` (`thread.upserted`), native part = root post id, `rootMessageId` = the root post | No separate object on the platform; the variant has no title, archive state or tags. `replyCount`/`lastReplyAt` come from the root's `reply_count`/`last_reply_at` when known. |
| `edit_at` | `MessageRegular.editedAt` | `0` means never edited. |
| Reaction (`user_id`, `post_id`, `emoji_name`) | `reaction.added` / `reaction.removed` | `reaction` = shortcode (`thumbsup`, or a custom emoji name). `display` = `{ kind: "shortcode", name }`, or `{ kind: "custom", name, imageUrl }` for a custom emoji (`/api/v4/emoji/name/{name}/image`). |
| File (`file_ids` on the post) | `Attachment` | `GET /api/v4/files/{id}`, `/files/{id}/info`. |
| User (`is_bot` flag) | `Participant` (`participant.upserted`, `scope: { kind: "platform" }`), `kind: "person"` or `"bot"` | `displayName` from nickname, else first+last, else username; profiles are server-wide, not per team. `avatarUrl` = `/api/v4/users/{id}/image` (needs the token, so the aggregator would proxy it). |
| Sidebar categories | not mapped | Per-user in Mattermost, so not a channel attribute: `ChatChannel.category` stays absent. |
| System post (`type: "system_*"`) | its state event (`channel.changed` / `group.changed`), then a `MessageSystem` | §5.3. |
| Ephemeral post | not bridged | Only exists on one client, never persisted or broadcast. |

Every Mattermost channel is also a legacy `Chat` (`chat.upserted`), so an iMessage/WhatsApp-era
client keeps seeing a flat chat list with no change.

## 2. Ids

Mattermost ids are 26-character `[a-z0-9]` strings, unique within one server. Self-hosting means
several servers, and the aggregator routes by platform (`routing.ts` `findRouteForPlatform`: one
adapter per `platform`). Chosen design, which needs no contract change:

- **One `mattermost` adapter process serves every configured server.** `platform` stays
  `"mattermost"` everywhere, so routing and `Message.platform` keep their meaning.
- **Every native segment starts with the server key**, separated by `~` (URL-unreserved, absent
  from both server keys and Mattermost ids):

| Id | Shape |
|---|---|
| WorkspaceId | `mattermost:ws:<serverKey>~<teamId>` |
| ChatId / ChannelId | `mattermost:chat:<serverKey>~<channelId>` |
| ThreadId | `mattermost:thread:<serverKey>~<rootPostId>` |
| MessageId | `mattermost:msg:<serverKey>~<postId>` |
| ParticipantId | `mattermost:user:<serverKey>~<userId>` |
| AttachmentId | `mattermost:att:<serverKey>~<fileId>` |

`serverKey` matches `[a-z][a-z0-9-]*`, comes from config, and must never change once ids are
stored. Changing it orphans every row.

**The channel id must not embed the team.** A system admin can move a channel to another team and
its id stays the same. The workspace is a mutable attribute of the channel, carried by
`channel.changed`.

Rejected: one process per server, with `platform: "mattermost_<key>"`. That would make `platform`
name an instance instead of a platform, and break every consumer that branches on
`platform === "mattermost"`.

## 3. Auth and setup

Both modes use the same code, a `Authorization: Bearer <token>` header on REST and on the
WebSocket. They differ in which user the adapter is ("me") and what it can see.

| Mode | Sees | Sends as | Setup |
|---|---|---|---|
| **Bot account** | Channels the bot is a member of. It can join public channels itself; it must be invited to private ones. DMs only with the bot. | the bot | System Console → Integrations → Bot Accounts → create, then add the bot to teams/channels, then create an access token. Needs `ServiceSettings.EnableBotAccountCreation` and `EnableUserAccessTokens` **[verify the latter is required for bot tokens]**. |
| **User personal access token** | Everything the user sees, their DMs included | the user | Needs `EnableUserAccessTokens`. Profile → Security → Personal Access Tokens. A sysadmin must grant the user the `create_user_access_token` role. |

The user-token mode matches how iMessage/WhatsApp are bridged today: the user's own account. The
bot mode suits a team-wide integration. Which one is the default is an open question for the owner (§11).

Config, one entry per server: `MATTERMOST_SERVERS` = JSON `[{ "key", "url", "tokenRef" }]`.
`url` is the self-hosted base URL. `tokenRef` names a secret resolved at boot, never a literal
token in config. `AMQP_URL` and `STATE_DIR` stay required, the same as the other adapters.

At boot the adapter calls, for each server, `GET /api/v4/users/me` (who "me" is),
`GET /api/v4/system/ping` and `GET /api/v4/config/client?format=old` (server version, CRT, max post
size). A server whose token fails gets `connection.status: authRequired` scoped to that server, and
the other servers keep running.

## 4. Threads

- `ThreadId` is opaque and kind-prefixed (`mattermost:thread:<serverKey>~<rootPostId>`). For
  Mattermost its native part is the root post id, as Slack's is `thread_ts`. The contract must not
  define a ThreadId as "the root message id": a Discord thread is a channel, whose id differs from
  the root message id for some thread kinds.
- **Mattermost never sends a thread-created signal; the adapter announces threads the way it
  announces chats.** Before publishing a post whose `root_id` is R, `emit()` publishes
  `thread.upserted { thread: { kind: "reply_chain", id: mattermost:thread:<serverKey>~R, chatId,
  rootMessageId: R } }` if R is not in
  a process-local announced-threads `Set` (contract ordering rule 1). This needs no store and no
  idea of first vs tenth reply. Re-announcing after a restart is harmless, because
  `thread.upserted` coalesces. During a newest-first backfill the replies, and so the
  `thread.upserted`, reach the aggregator before the root's `message.created`. That is fine:
  `threads.root_message_id` has no FK. The aggregator's `ensureThread()` heals any miss.
- **A root's thread status is derived.** The root is published before any reply exists, so
  `message.created` for a root never says "is a root".
- Thread metadata (reply count, last reply time, participants): the root post carries
  `reply_count` and `last_reply_at`, and the per-user CRT endpoint
  `GET /api/v4/users/{uid}/teams/{tid}/threads` lists only threads "me" follows. The aggregator
  computes these from its own rows instead, so no per-user follow state leaks into the contract.
- **Root deletion deletes the whole thread on the server**, and only the root's `post_deleted` is
  broadcast **[verify]**. The adapter cannot list replies after deletion. So, following contract
  ordering rule 5, it publishes the root's `message.deleted` then
  `thread.deleted { chatId, threadId, deletedAt }`; the aggregator turns the root into a tombstone and
  removes the replies outright. The
  adapter publishes `thread.deleted` even when it cannot tell whether the root had replies. This
  relies on `thread.deleted` for an unknown thread being a no-op (§9). The catch-up pass may later
  re-report each reply as deleted (`delete_at` set), which relies on `message.deleted` for an
  unknown message being a no-op as well.
- `replyToId` stays unset. Mattermost has no quoted reply distinct from a thread reply, so a
  thread reply sets only `thread`.
- Flat channel history (`GET /channels/{id}/posts`) contains thread replies unless
  `collapsedThreads=true`. Thread history is `GET /api/v4/posts/{rootId}/thread`
  (paginated with `perPage`, `fromPost`, `fromCreateAt`, `direction` on recent servers **[verify]**).

## 5. Live events (WebSocket)

`wss://<host>/api/v4/websocket`, authenticated by the Bearer header, or by an
`authentication_challenge` frame `{seq, action: "authentication_challenge", data: {token}}`.
Event `data` fields such as `post` are JSON-encoded strings and get parsed twice. The adapter
validates them with Zod at that boundary.

### 5.1 Mapping

| WS event | Parole event(s) |
|---|---|
| `posted` | `workspace.upserted` / `chat.upserted` / `thread.upserted` first for whichever is unannounced, then `message.created` (system posts: §5.3) |
| `post_edited` | `message.edited` with `content: { scope: "message", message }` (the full post), `previousText: null`, `editedAt` = `edit_at`. **Skipped when `edit_at` did not move**: pin/unpin and reaction bookkeeping also fire `post_edited` **[verify]**, and the contract forbids `message.edited` for a change that touched neither text nor attachments. |
| `post_deleted` | `message.deleted` (`deletedAt` = `delete_at`); for a root also `thread.deleted` (§4) |
| `reaction_added` / `reaction_removed` | `reaction.added` / `reaction.removed` (`reactions.replaced` is for catch-up only, §7.2) |
| `channel_created`, `direct_added`, `group_added` | `chat.upserted` (full state) |
| `channel_updated`, `channel_converted` | `channel.changed` (`name`, `topic`, `visibility`, `workspaceId` on a team move) |
| `channel_deleted` (archive) / `channel_restored` | `channel.changed { changes: { archived: true / false } }`; a permanent delete (API `?permanent=true`) is `chat.deleted` if the event tells them apart **[verify]** |
| `user_added` / `user_removed` (channel) | `group.changed` `participant_added` / `participant_removed`. When the removed user is "me": `channel.changed { changes: { access: { state: "lost", since } } }`, never `chat.deleted`. Being added back: `access: { state: "active", ... }`, then the gap is healed (§7.2) |
| `added_to_team`, `update_team` | `workspace.upserted` |
| `leave_team` ("me" removed from a team) | `workspace.removed { reason: "access_lost" }` |
| `delete_team` | `workspace.removed { reason: "deleted" }` **[verify: a team delete is a soft archive by default, and whether "me" gets the event]** |
| `user_updated` | `participant.upserted` with `scope: { kind: "platform" }` |
| `typing` | `typing.started` with `threadId` from `parent_id`. Mattermost has no "stopped" event, so the adapter never publishes `typing.stopped`; consumers expire `typing.started` after 10 s, as the contract says. |
| `status_change` | `presence.changed` (`away`/`dnd` collapse to `online`, or the contract widens `status`) |
| `hello` | `connection.status: connected` for that server |
| `channel_viewed`, `thread_read_changed`, `thread_follow_changed`, `preferences_changed` | ignored (per-user UI state) |

The publish-order rule holds through one `emit()`, as in `EventBridge.emit` and `Watcher.emit`:
`chat.upserted` (and the workspace) before any event referencing the channel. The announced set is
process-local, as it is for the other adapters.

### 5.2 Reconnect

The socket reconnects with the shared `reconnect.ts` backoff. Mattermost lets a client resume with
`connection_id` + `sequence_number` query params and replays a short server-side buffer of missed
events **[verify buffer size; believed ~128 events]**. The buffer can overflow, so on every
reconnect the adapter also runs a catch-up pass (§7.2). Catch-up is what guarantees no loss; resume
only makes it cheap.

### 5.3 System and special posts

- `type` starting `system_` publishes its state event first, then a `MessageSystem` (contract §4.6:
  `text` = the post's own `message`, which Mattermost fills with the rendered line; `senderId` = the
  post's `user_id`). It is never a `MessageRegular`.

  | Post `type` | `SystemAction` | State event first |
  |---|---|---|
  | `system_join_channel` | `participant_joined` | `group.changed participant_added` |
  | `system_leave_channel` | `participant_left` | `group.changed participant_left` |
  | `system_add_to_channel` | `participant_added` (`props.addedUserId`) | `group.changed participant_added` |
  | `system_remove_from_channel` | `participant_removed` (`props.removedUserId`) | `group.changed participant_removed` |
  | `system_displayname_change` | `name_changed` | `channel.changed { name }` |
  | `system_header_change` | `topic_changed` | `channel.changed { topic }` |
  | `system_channel_deleted` / `system_channel_restored` | `other` | `channel.changed { archived }` |
  | any other `system_*` (purpose change, team join/leave, ...) | `other`, `platformType` = the post type | none |

  The prop names are **[verify]** against the Docker instance.
- `props.attachments` (Slack-compatible message attachments from integrations) can carry all the
  content while `message` is empty. The text becomes `message` + the attachments' `fallback`/`text`
  fields, and the raw props are not forwarded.
- Plugin post types (`custom_*`) are published as messages with their `message` text.
- `props.from_webhook` / `override_username`: the sender stays the webhook's owner user id. The
  override name is display-only.

## 6. Operations (REST)

| Parole operation | Mattermost call |
|---|---|
| `send` (`SendTarget` `{ in: "chat" }`, or `{ in: "thread", threadId }`; `alsoInChannel: true` → 400) | `POST /api/v4/files` (multipart, `channel_id`) for each attachment, then `POST /api/v4/posts {channel_id, message, root_id?, file_ids}` |
| `createThread` (`POST /chats/{chatId}/threads`) | `from: "message"`: the same as sending the first reply (`root_id` = that post). `from: "new"`: a plain root post, returned as `{ thread, message }`. A `title` or `tags` → 400, since Mattermost has neither. A `messageId` naming a reply, or a `threadId` whose root was deleted → 400 `VALIDATION_ERROR` (the server rejects a `root_id` that is not a live top-level post) |
| edit own message | `PUT /api/v4/posts/{id}/patch {message}`. Only the author can edit (bot mode: bot posts only). |
| delete own message | `DELETE /api/v4/posts/{id}` |
| react / unreact | `POST /api/v4/reactions {user_id: me, post_id, emoji_name}` / `DELETE /api/v4/users/me/posts/{id}/reactions/{emoji}` |
| `getAttachment` | `GET /api/v4/files/{fileId}` (bytes) + `/info` (name, mime) |
| list workspaces | `GET /api/v4/users/me/teams` |
| list channels | `GET /api/v4/users/me/teams/{tid}/channels` + `GET /api/v4/users/me/channels` for D/G |
| history / thread history / search | `GET /channels/{id}/posts`, `GET /posts/{id}/thread`, `POST /api/v4/teams/{tid}/posts/search` |

`send()` returns the **real** created post, mapped to `MessageRegular` with its real id, instead of
`buildOptimisticSentMessage`'s placeholder. The `posted` echo of our own post then arrives on the
socket with the same id, as the contract requires (conformance case 13), and the aggregator's
upsert is idempotent on the id. Mattermost always returns the post (files are uploaded first and
attached by id), so the Mattermost adapter never uses the optimistic placeholder.

Sends that published state already forbids (`access` lost or `canSend: false`, a thread whose root
is gone) are refused locally with 400, without calling the server (contract §6).

Capabilities (`conversations` group): `listWorkspaces`, `listThreads`, `threadHistory`,
`sendToThread`, `createThread` are `true`. `alsoInChannel` is `false`, since Mattermost has no
"also send to channel". `editMessage`, `deleteMessage` and `react` are platform-possible (own posts
only) and stay `false` until contract open questions 3 and 4 are decided. Events: `workspaceUpserted`,
`channelChanged`, `chatDeleted`, `threadUpserted`, `threadDeleted`, `participantUpserted`,
`systemMessages` are `true`; `reactionCleared` is `false` (no such platform event);
`reactionsReplaced` is `true` (§7.2).

Send errors follow the existing rules: platform failure → `SendFailedError` with an authored
message, raw detail in `cause` and logged (SPC-42/56). An unknown channel or an over-length message
(server `MaxPostSize`, default 16383 characters) → `ValidationError`. A `403` (not a channel member)
→ `ValidationError` with "not a member of this channel". A `401` → `AuthenticationError` (503).

Reads: the adapter rule allows an adapter to serve reads from a store the platform owns, which is
how iMessage serves `chat.db`. The Mattermost server is such a store. The adapter therefore reports
`listChats`/`history`/`search` as `true` and proxies them to the REST API, while clients keep using
the aggregator's Postgres-backed view as the primary one.

## 7. Backfill and catch-up

### 7.1 Initial backfill

Per channel, newest-first: `GET /channels/{id}/posts?per_page=200&before=<oldest seen post id>`
until empty or until the configured depth (`MATTERMOST_BACKFILL_DAYS`, default open question §11).
History is limited only by the server's data-retention policy (an Enterprise feature). Events are
published as ordinary `message.created` with their true `create_at`, the way WhatsApp's
`handleHistorySet` does it. Paced by the same chunk-per-tick approach as iMessage's SPC-14 backfill,
so AMQP/S3 are not flooded. A cursor is persisted after each confirmed chunk.

### 7.2 Catch-up after downtime

`GET /channels/{id}/posts?since=<ms>` returns every post created, **edited or deleted** since that
instant (deleted posts carry `delete_at`), so Mattermost, unlike WhatsApp, can heal a downtime gap
fully. The adapter persists one `lastUpdateAt` per channel in `STATE_DIR`, using iMessage's
confirm-then-persist cursor discipline. That is cursor state, not a message store, and the adapter
rule allows it. On boot and after every reconnect it replays `since` per channel, and also lists
channels again to pick up channels created or joined while it was down.

`since` is not paginated **[verify: believed capped server-side at 1000 posts]**. When a response
hits the cap, the adapter falls back to `before`/`after` paging for that channel.

Per post returned by `since`: `message.created` if `create_at` > cursor (the upsert is
idempotent anyway; a `system_*` post becomes a `MessageSystem`, §5.3), `message.edited` with
`content: { scope: "message", message }` if `edit_at` > cursor, and `message.deleted`
(+ `thread.deleted` for a root) if `delete_at` > cursor. Channels present in `STATE_DIR`'s cursors
but absent from the fresh channel list lost the bridge's access while it was down:
`channel.changed { changes: { access: { state: "lost", since } } }`.
Teams likewise: `workspace.removed { reason: "access_lost" }`.

**Reactions heal with `reactions.replaced`.** `since` returns each post's *current* reactions
(`metadata.reactions`), never the adds and removes made during the gap, and the adapter has no
store to diff against. So for every post the catch-up returns, the adapter publishes
`reactions.replaced { chatId, messageId, reactions }` with that current set, and the aggregator
replaces the message's rows. Live changes keep using `reaction.added` / `reaction.removed`. The
initial backfill (§7.1) uses `reactions.replaced` as well.

## 8. Rate limits

Self-hosted servers ship with `RateLimitSettings.Enable = false`. When enabled, the defaults are
`PerSec: 10`, `MaxBurst: 100`, keyed by token or IP. A rejected request gets HTTP 429 with
`X-Ratelimit-Limit/Remaining/Reset`. The adapter keeps one token bucket per server, honours `Reset`
on 429, and paces backfill to at most half the advertised rate, so live sends are never starved. The
read-only boot probe reads `X-Ratelimit-*` from the first response.

## 9. Contract requirements and their status

The Mattermost cases the shared contract must accept, as sent to the owner (Slack session) on
2026-12-16, and how the contract takes each one as of draft `ffa3b3f`. Revision 2 of the contract
(discriminated unions) keeps every one; where it changed the form, the cell says so.

| # | Mattermost case | Contract `ffa3b3f` (revision 2 form) |
|---|---|---|
| 1 | N servers of one platform: instance key in the native segment, never in the slug | adopted (§3) |
| 2 | `Chat.workspaceId` optional (D/G channels have no team) | adopted (model rule 2); revision 2: optional on `ChatDm`/`ChatGroup`, required on `ChatChannel` (every Mattermost O/P channel has a team) |
| 3 | No id embeds a workspace (channels move between teams) | adopted (model rule 2, §3) |
| 4 | No thread-created signal on the platform | resolved differently: `thread.upserted` stays must-precede, honoured with a process-local announced-threads `Set` (§4 here). Works for Mattermost, accepted. Revision 2: the announced thread is a `ThreadReplyChain` |
| 5 | Root deletion removes the thread | adopted as ordering rule 5 (revision 2 numbering): the adapter publishes `thread.deleted` after the root's `message.deleted`; the root stays as a tombstone, replies are removed |
| 6 | `threadId` separate from `replyToId` | adopted (revision 2: `MessageRegular.thread`) |
| 7 | Flat legacy history includes replies; top-level filter; per-thread history | adopted (`scope=all\|top`, `/threads/{id}/history`) |
| 8 | `reaction` opaque shortcode | adopted (revision 2: `display?: Emoji` union) |
| 9 | `channel.changed` with reversible `archived`, visibility, workspace move | adopted |
| 10 | System posts are not messages | **reversed in revision 2** at the owner's request: a system post publishes its state event (as asked) and then a `MessageSystem` for the timeline; never a regular message (§5.3) |
| 11 | `send()` returns the real message | adopted (same id required in `message.created`) |
| 12 | No typing-stop event; `away`/`dnd` presence | typing: adopted (consumers expire `typing.started` after 10 s, adapters may never send `stopped`). Presence: the adapter collapses `away`/`dnd` to `online`, no change asked. |
| 13 | `thread.deleted` / `message.deleted` on an unknown thread or message are no-ops, never placeholders | adopted (§7 "A delete of something unknown is a no-op", conformance 23) |
| 14 | Full-state `reactions.replaced` event to heal reaction gaps after downtime (Slack has the same need) | adopted (`reactions.replaced` + `reactionsReplaced` flag, conformance 23) |
| 15 | `fromMessageId` naming a reply, or `threadId` with a deleted root → 400 `VALIDATION_ERROR` on every platform | adopted (§6 "Threads do not nest", conformance 14; revision 2: `CreateThreadRequest` `from: "message"`) |
| 16 | `Workspace.url?` to tell same-named teams on two servers apart | adopted |
| 17 | Access lost (bridge removed from a channel) is never `chat.deleted`; history kept | adopted (revision 2: `access: { state: "lost", since }`, conformance 15, 22) |
| 18 | "Bridge left a team" (`leave_team`) | adopted (`workspace.removed { reason: "access_lost" }`) |

Contract additions after `5e85f39`, checked against Mattermost: `MessageRegular.mentions` and the
plain-text mention rule (mapped in §1), `MessageRegular.senderDisplay` (webhook/bot overrides, §1),
`ChatAccess.canSendInThreads` (= `canSend`), the `named` thread variant's visibility, archive and
access (not produced by Mattermost), the optimistic placeholder used only when no id comes back
(never for Mattermost), and the local refusal of sends that published state forbids (§6). None
conflicts with Mattermost.

## 10. Local testing with Docker

Three layers, following the repo's existing conventions.

1. **Unit tests (`pnpm test`, CI)**: no network. The REST client and the WebSocket are injected
   factories, like WhatsApp's `createBaileysSocketFactory`. Fixtures are real JSON responses and WS
   frames captured once from the local instance below and committed under `src/testing/fixtures/`.
   They pin the mapping (§1, §5.1), the id format (§2), the publish order, cursor persistence and the
   429 handling.
2. **Manual integration tests (`*.manual.test.ts`, `test:manual`)**, guarded by
   `MANUAL_MATTERMOST_URL` + `MANUAL_MATTERMOST_TOKEN`, against a real server. They cover: post →
   `message.created`; thread reply → `threadId`; edit/delete/reaction round-trips; root deletion
   (settles the §4 **[verify]**); `since` catch-up after the adapter was stopped; reconnect resume.
3. **`serverSubprocess.manual.test.ts`** (`MANUAL_SUBPROCESS`), like the other services: built
   `dist/server.js` against the local server and RabbitMQ.

Local server: a `mattermost` service added to the root `docker-compose.yml`, using
`mattermost/mattermost-team-edition` with its own Postgres database, port 8065. The all-in-one
`mattermost/mattermost-preview` image is fine for a quick look, but it is not used by the tests,
since it is unsupported for anything else. Settings are passed by env:

```
MM_SQLSETTINGS_DRIVERNAME=postgres
MM_SQLSETTINGS_DATASOURCE=postgres://mmuser:mmpass@postgres:5432/mattermost?sslmode=disable
MM_SERVICESETTINGS_SITEURL=http://localhost:8065
MM_SERVICESETTINGS_ENABLELOCALMODE=true
MM_SERVICESETTINGS_ENABLEBOTACCOUNTCREATION=true
MM_SERVICESETTINGS_ENABLEUSERACCESSTOKENS=true
MM_RATELIMITSETTINGS_ENABLE=true        # so 429 handling is exercised
```

A seed script `packages/mattermost-adapter/scripts/seed-local.sh` runs `mmctl --local` inside the
container. Local mode is a unix socket with no auth, for local dev only. The script creates a
sysadmin, two teams, public/private channels, two users, a DM and a group DM, a bot added to the
channels, and a bot token. It prints the `MANUAL_MATTERMOST_*` exports. It is idempotent, and
`docker compose down -v` resets everything. Readiness: `GET /api/v4/system/ping` returns
`{"status":"OK"}` (the first boot takes about 30–60 s while migrations run).

Not in CI at first: a Mattermost container plus its migrations add about a minute and some
flakiness to every pipeline. Running layer 2 as a Woodpecker service on a nightly pipeline is an
open question (§11).

## 11. Open questions for the owner

The shared questions live in the contract's §11. Their Mattermost answers:

- **Contract Q1, auth.** Both modes run the same code (§3). Recommendation, as in the contract:
  a user personal access token, so the user's DMs and every channel they are in are bridged.
- **Contract Q2, backfill depth.** Full history is available on Mattermost.
  `MATTERMOST_BACKFILL_DAYS` defaults to 90, and gaps are healed from per-channel cursors (§7.2).
- **Contract Q3/Q4, outbound edit, delete and reactions.** All are possible on own posts. The flags
  stay `false` until decided.
- **Contract Q5, who can send.** With a user token, an unauthenticated aggregator lets anyone post as
  the owner on a work server. Same recommendation: no send until the aggregator has auth.

Mattermost-only:

1. **Which servers, and are you an admin on them?** The bridge needs, per server, its URL and a
   token. A user personal access token needs `EnableUserAccessTokens` turned on and the
   `create_user_access_token` permission granted, both by a system admin. A bot needs
   `EnableBotAccountCreation` and someone to add it to every team and channel. On a server you
   don't administer, both depend on its admin.
2. **Multiple servers in one process** (§2), versus one process per server with a separate platform
   name. Recommendation: one process, `serverKey` in ids. The contract draft already assumes it.
3. **Nightly CI job against a Dockerised Mattermost** (§10)? Recommendation: yes, once the adapter
   exists.
4. **Which Mattermost versions are supported?** Recommendation: the current ESR and newer. Thread
   endpoints, CRT and WebSocket resume depend on it.
