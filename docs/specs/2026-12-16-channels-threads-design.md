# Channels and threads: contract and aggregator design

Status: revision 2, awaiting the owner's approval. Revision 1 was frozen by the three platform sessions on
2026-12-16; revision 2 applies the owner's request that every entity with variants be a Zod discriminated
union on an explicit tag (section 4). Design only: no code, no adapter change, nothing on `main`.
Owner: branch `feat/parole-threads-slack`. Platform mappings that test this contract:
[Slack](2026-12-16-channels-threads-slack.md),
[Discord](2026-12-16-channels-threads-discord.md) (branch `feat/parole-threads-discord`),
[Mattermost](2026-12-16-channels-threads-mattermost.md) (branch `feat/parole-threads-mm`).

## 1. Decision and scope

Parole **bridges** existing Slack, Discord and Mattermost workspaces. It hosts nothing. It stays
what it is today: an adapter contract (`@parole/standard`) and one aggregator that stores every
adapter's events and serves a unified view. The adapter rule in `AGENTS.md` still holds: an
adapter keeps no store of its own and serves no live event stream. Reads are served by the
aggregator.

This change adds three concepts to the contract: **workspace**, **channel** and **thread**, and
turns `Chat`, `Message`, `Thread` and the event payloads that have variants into discriminated
unions. A client written against today's flat `Chat` and `Message` keeps parsing every response and
every event (section 9).

Out of scope: hosting channels in Parole, voice and video, Slack canvases, lists and workflows,
Discord stage events, moderation (kick, ban, timeouts), and any cross-platform channel mirroring.

## 2. Model

```
Workspace (optional)        Slack team · Discord guild · Mattermost team
  └─ Chat                   kind: dm | group | channel; still the unit every message belongs to
       └─ Thread            kind: reply_chain | named; depth exactly 1
            └─ Message      kind: regular | system | deleted
```

Five rules hold the model together. Each one comes from a counter-example a platform session sent.

1. **A channel is a `Chat`.** There is no separate channel entity and no separate `ChannelId`.
   Today's `ChatId`, `/chats`, `/chats/{chatId}/history`, `chat.upserted` and the aggregator's
   `chats` table all keep working for channels. A channel is the `Chat` variant `kind: "channel"`.
2. **Workspace is an attribute of a chat, never part of its id.** A channel always has one (Slack
   team, Discord guild, Mattermost team), so it is required on the channel variant. A DM or group
   DM has one on Slack only (a Slack DM lives in one team) and none on Discord or Mattermost, so it
   is optional there. Mattermost can move a channel to another team, and Slack Enterprise Grid can
   move a channel to another workspace, while the channel id stays the same: `workspaceId` is
   mutable (`channel.changed`) and no id embeds a workspace. No synthetic "direct messages"
   workspace exists. A chat shared between workspaces (a Slack Connect channel, a channel in
   several workspaces of a Slack Enterprise Grid org) is one chat with one id; its `workspaceId`
   is the host workspace, and an adapter that sees it through two installs publishes the same
   `chatId` from both, which the aggregator's upserts already merge.
3. **A thread has its own opaque id.** `ThreadId` is never derived from a message id by a
   consumer. On Slack and Mattermost the adapter builds it from the root message's native id. On
   Discord it is the thread channel's snowflake, which can equal the starter message's snowflake.
   The kind segment (`thread` vs `msg`) keeps the two apart.
4. **A thread belongs to exactly one chat, and the chat is the thread's parent channel.** A
   Discord thread is a channel on Discord's side. In Parole its messages still carry
   `chatId` = the parent channel and `thread.id` = the thread. The Discord adapter translates.
   Threads do not nest. Inside a thread, `replyToId` still expresses a quoted reply (Discord
   `message_reference`), orthogonal to the thread.
5. **Where a thread's root lives is part of the thread's variant.** A Slack or Mattermost thread
   is a reply chain under a top-level message of the chat (`kind: "reply_chain"`, root required).
   A Discord thread is a named object (`kind: "named"`) whose root is in the parent channel
   (started from a message), inside the thread (a forum post), or absent (a standalone thread).
   "Is a root" is derived state: no adapter marks a message as a root when it publishes it.

`replyToId` keeps its meaning: one quoted "in reply to" link (iMessage inline reply, WhatsApp
quote, Discord reply). Slack and Mattermost never set it: a reply there is a thread reply.

## 3. Ids

Every branded id stays `<platform>:<kind>:<native>`. Two kinds are added.

| Schema        | Pattern                        | Example                                        |
|---------------|--------------------------------|------------------------------------------------|
| `WorkspaceId` | `<platform>:ws:<native>`       | `slack:ws:T024BE7LD`, `discord:ws:81384788765712384` |
| `ThreadId`    | `<platform>:thread:<native>`   | `slack:thread:C0123ABCD-1765900000.000100`     |

The native segment is the adapter's business. Constraints:

- It must be stable for the object's lifetime and unique within the platform slug. **When the
  platform itself changes a native id** (Slack gives a private channel a new id, permanently, when
  it is shared through Slack Connect), the adapter keeps publishing the Parole id it first
  published, and translates the new native id back to it. The translation table lives in the
  adapter's `STATE_DIR`, next to its cursors: it is id bookkeeping, not a message store, so the
  adapter rule holds. Every id that embeds the changed native id (Slack message and thread ids embed
  the channel id) stays stable with it. Without this, one platform-side rename would split a chat,
  and every thread in it, into two.
- It must not embed a workspace (section 2, rule 2).
- An adapter process serving several platform instances prefixes the instance key itself. One
  Mattermost adapter serving N servers writes `mattermost:chat:<serverKey>~<channelId>`. The
  platform slug never names an instance (`mattermost_acme` is wrong): `routing.ts` resolves the
  adapter from the slug, and one adapter owns one slug.
- **Reserved participant kinds.** `ParticipantId`'s kind segment is an open token (SPC-54). It must
  now exclude `chat`, `msg`, `att`, `ws` and `thread`, or `slack:thread:X` would parse as both a
  `ThreadId` and a `ParticipantId`. `ids.ts` adds that exclusion to the `ParticipantId` regex. No
  existing adapter uses those words (`handle`, `jid`).

## 4. Schemas

### 4.1 Modelling rules

Every schema below follows four rules. A reviewer checks a new field against them.

1. **A field valid only in some cases lives in a variant.** The entity is a
   `z.discriminatedUnion` on a required literal tag, and each variant carries exactly its own
   fields. Entities use `kind`; a nested choice uses a tag named after the concept (`access.state`,
   `posting.mode`, `root.placement`, `archive.state`, `change.scope`). Events keep `type`, as today.
   An invalid combination (a channel with no workspace, access lost but `canSend: true`, a forum
   post with no title) cannot be built: the schema rejects it.
2. **An optional field remains only where absence has exactly one meaning**: "never edited"
   (`editedAt`), "not in a thread" (`thread`), "unknown" (`memberCount`, `topic`, `url`), or a
   legacy field that is optional today. Every remaining optional field is listed in §4.10 with
   the meaning of its absence.
3. **Every variant is registered** with `.openapi("<Entity><Variant>")` (`ChatDm`, `ChatChannel`,
   `MessageSystem`, `ThreadNamed`, `ChatAccessLost`...). The OpenAPI generator emits the
   `discriminator` mapping only when every option of a union is registered (§4.11).
4. **Legacy fields stay where they are.** A field today's flat `Chat` or `Message` carries keeps its
   name and meaning on every variant an old client can receive, so an old client's schema still
   parses it (§9). Dropping a legacy field is a contract v2, not part of this design.

### 4.2 Workspace (new)

No variants.

```ts
Workspace = {
  id: WorkspaceId,
  platform: string,
  name: string,
  url?: string,          // https://acme.slack.com, https://mm.acme.com/engineering: tells same-named workspaces apart
  iconUrl?: string,
}
```

### 4.3 Access (new, shared by chats and threads)

What the bridge's own account (bot or user, open question 1) may do. "Lost" replaces revision 1's
`accessLost: boolean` beside a `permissions` object, which allowed the contradiction "access lost,
`canSend: true`".

```ts
ChatAccess = z.discriminatedUnion("state", [
  { state: "active", canSend: boolean, canSendInThreads: boolean, canReadHistory: boolean, canCreateThread: boolean },
  { state: "lost", since: iso datetime },      // the account can no longer see the chat; history is kept
])
ThreadAccess = z.discriminatedUnion("state", [
  { state: "active", canSend: boolean },       // a locked Discord thread needs MANAGE_THREADS to send
  { state: "lost", since: iso datetime },      // e.g. the bot was dropped from a private thread
])
```

`canSendInThreads` exists because Discord separates `SEND_MESSAGES` from `SEND_MESSAGES_IN_THREADS`;
on Slack and Mattermost it equals `canSend`. A thread without `access` inherits its chat's
(`canSend` = the chat's `canSendInThreads`). Access lost is never a deletion (§5).

### 4.4 Chat (union on `kind`)

```ts
Chat = z.discriminatedUnion("kind", [ChatDm, ChatGroup, ChatChannel])

ChatDm = {
  kind: "dm",
  id: ChatId,
  isGroup: false,                    // legacy, literal per variant
  participantIds: ParticipantId[],   // legacy, as today (iMessage lists the counterpart only)
  name?: string,                     // legacy: the label the platform shows for this DM (WhatsApp's contact name)
  lastMessageAt?: iso datetime,      // legacy
  workspaceId?: WorkspaceId,         // Slack only: a Slack DM lives in one team
  access?: ChatAccess,
}

ChatGroup = {
  kind: "group",
  id: ChatId,
  isGroup: true,                     // legacy
  participantIds: ParticipantId[],   // legacy: the members, authoritative
  name?: string,                     // legacy: the group's own name, when it has one
  lastMessageAt?: iso datetime,      // legacy
  platformKind?: string,             // open token: "mpim" (Slack), "G" (Mattermost)
  workspaceId?: WorkspaceId,         // Slack only
  access?: ChatAccess,
}

ChatChannel = {
  kind: "channel",
  id: ChatId,
  isGroup: true,                     // legacy
  participantIds: [],                // legacy, always empty: membership is not enumerable for a channel
  name: string,                      // legacy field, required here: every channel has a name
  lastMessageAt?: iso datetime,      // legacy
  workspaceId: WorkspaceId,
  platformKind: string,              // open token: "text", "announcement", "forum", "media", "O", "P", "public_channel"
  visibility: "public" | "private",
  archived: boolean,
  topic?: string,
  memberCount?: number,
  category?: { id: string, name: string },   // a Discord category: a label, never a chat
  posting: ChannelPosting,
  access: ChatAccess,
}

ChannelPosting = z.discriminatedUnion("mode", [
  { mode: "messages" },                                          // a normal channel
  { mode: "threads_only", requiresTitle: boolean, availableTags: string[] },  // a Discord forum or media channel
])
```

- `kind` is a closed enum on purpose: it decides which fields exist. Everything platform-specific
  goes into the open `platformKind`, for the same reason `ParticipantId`'s kind is open (SPC-54).
- A channel's members are not listed (a Slack channel can hold tens of thousands): `participantIds`
  is `[]` and `memberCount` carries the size. Membership changes still flow as `group.changed`, and
  the aggregator stores them in `chat_participants`.
- `access` is optional on a DM or group (absent = active, full rights, which is what iMessage and
  WhatsApp mean today) and required on a channel, where Discord and Slack routinely let the account
  read and not post.
- `posting` replaces revision 1's `acceptsMessages` and `threadsRequireTitle` booleans:
  `requiresTitle` and the forum tags only exist when the channel takes no plain messages.

**Where this differs from the brief**, both for the legacy wire: a DM keeps `name`, because the
WhatsApp adapter publishes the contact's name there today (`eventBridge.ts`, the
`messaging-history.set` path) and old clients display it; and a DM or group DM keeps an optional
`workspaceId`, because a Slack DM belongs to exactly one team and the same two people have a
separate DM in each workspace they share.

### 4.5 Thread (union on `kind`)

```ts
Thread = z.discriminatedUnion("kind", [ThreadReplyChain, ThreadNamed])

ThreadReplyChain = {                  // Slack, Mattermost: replies under a top-level message
  kind: "reply_chain",
  id: ThreadId,
  chatId: ChatId,
  rootMessageId: MessageId,           // always a top-level message of chatId
  replyCount?: number,                // as the platform reports it; the aggregator counts its own
  lastReplyAt?: iso datetime,
}

ThreadNamed = {                       // Discord: a thread object with its own name and lifecycle
  kind: "named",
  id: ThreadId,
  chatId: ChatId,                     // the parent channel
  title: string,
  root: ThreadRoot,
  visibility: "public" | "private",
  archive: z.discriminatedUnion("state", [{ state: "open" }, { state: "archived", at: iso datetime }]),
  locked: boolean,                    // independent of archive on Discord
  createdAt: iso datetime,
  replyCount?: number,
  lastReplyAt?: iso datetime,
  access?: ThreadAccess,              // absent = inherits the chat's
}

ThreadRoot = z.discriminatedUnion("placement", [
  { placement: "chat", messageId: MessageId },                    // started from a message of the parent channel
  { placement: "thread", messageId: MessageId, tags: string[] },  // a forum or media post: the root is the thread's first message
  { placement: "none" },                                          // a standalone thread
])
```

A Mattermost thread has no title, state or tags, and a Slack thread has none either: both are
`reply_chain`, and those fields do not exist on that variant.

### 4.6 Message (union on `kind`)

```ts
Message = z.discriminatedUnion("kind", [MessageRegular, MessageSystem])   // what adapters publish
MessageView = z.discriminatedUnion("kind", [                               // what the aggregator serves
  MessageRegular.extend({ replies?: ReplySummary }),
  MessageSystem.extend({ replies?: ReplySummary }),
  MessageDeleted,
])

MessageRegular = {
  kind: "regular",
  // legacy, unchanged
  id: MessageId, chatId: ChatId, senderId: ParticipantId, text: string,
  attachments: Attachment[], replyToId?: MessageId, sentAt: iso datetime, platform: string,
  // new
  thread?: MessageThread,
  mentions: ParticipantId[],          // people the message mentions, in order of first appearance; [] when none
  editedAt?: iso datetime,
  senderDisplay?: { name: string, avatarUrl?: string },   // per-message name override, wins over the profile
}

MessageSystem = {                     // a platform event shown in the timeline: joins, topic changes...
  kind: "system",
  // legacy, so an old client can still render the line
  id: MessageId, chatId: ChatId,
  senderId: ParticipantId,            // the actor
  text: string,                       // the adapter's rendered sentence: "Alice joined #general"
  attachments: [],                    // always empty
  sentAt: iso datetime, platform: string,
  // new
  thread?: MessageThread,
  action: SystemAction,
}

MessageDeleted = {                    // a tombstone; served by the aggregator, never published
  kind: "deleted",
  id: MessageId, chatId: ChatId, sentAt: iso datetime, platform: string,
  thread?: MessageThread,
  deletedAt: iso datetime,
}

MessageThread = { id: ThreadId, alsoInChannel: boolean }   // alsoInChannel: Slack "also send to #channel"
ReplySummary = { count: number, lastReplyAt: iso datetime }  // set on a message that roots a thread in its chat

SystemAction = z.discriminatedUnion("action", [
  { action: "participant_joined", participantId: ParticipantId },
  { action: "participant_left", participantId: ParticipantId },
  { action: "participant_added", participantId: ParticipantId },
  { action: "participant_removed", participantId: ParticipantId },
  { action: "name_changed", name: string },
  { action: "topic_changed", topic: string },
  { action: "message_pinned", messageId: MessageId },
  { action: "thread_started", threadId: ThreadId },
  { action: "other", platformType: string },   // a system post the contract does not name; text still renders it
])
```

- **`thread` is set on every message inside a thread**, except a root that lives in the chat (a
  `reply_chain` root, or a Discord thread started from a message). A forum post's root is inside
  its thread, so it carries `thread`.
- **`text` stays readable plain text.** Platform mention markup (`<@U024BE7LD>` on Slack and
  Discord, `@username` on Mattermost) renders as `@<display name>`, and the mentioned ids go into
  `mentions`. Channel links render as `#<name>`. Rich formatting (Slack blocks, Discord embeds) is
  reduced to its text.
- **`senderDisplay`** covers one sender id posting under many names: a Discord webhook's
  per-message `username`/`avatar`, a Slack bot message with `username`/`icon_url` overrides.
- **System messages**, revision 2: revision 1 dropped system posts after mapping them to state
  events. They are now kept in the timeline as `MessageSystem` **in addition to** the state event
  that carries the change (`group.changed`, `channel.changed`); the aggregator derives state from
  the state event only. They have a native id on every platform (a Slack `ts`, a Mattermost post
  id, a Discord message id), and on Slack people reply to and react to them. iMessage and WhatsApp
  publish none today; their group actions stay `group.changed` only, and either could add
  system messages later without a contract change.
- **Tombstones.** When a stored message is deleted, the aggregator replaces it with a
  `MessageDeleted` row (text, attachments, S3 objects, reactions and receipts are removed). A thread
  whose root is deleted therefore keeps a root to show, which is what Slack itself displays. A
  tombstone is returned only by routes that ask for it (§6), so an old client never receives one,
  and it is never published in an event.
- `replies` is computed by the aggregator ("12 replies"); adapters never publish it.

### 4.7 Participant (wired for the first time)

`Participant` exists in `message.ts` and nothing uses it today. No variant carries extra fields,
so `kind` is a plain enum, not a union:

```ts
Participant = {
  id: ParticipantId,
  kind: "person" | "bot" | "webhook",
  displayName?: string,
  avatarUrl?: string,
}
```

Display names can be workspace-scoped (a Discord nickname per guild, a Slack display name per
workspace on Enterprise Grid); the event that carries a profile says which scope it applies to (§5).

### 4.8 Requests

Multipart forms cannot carry nested objects, so a route's form fields stay flat and its parser builds
the union. The OpenAPI document shows the flat form with a refinement; the union is what the
`Service` and `Backend` methods take.

```ts
SendTarget = z.discriminatedUnion("in", [
  { in: "chat", chatId: ChatId },                                         // form: chatId
  { in: "thread", chatId: ChatId, threadId: ThreadId, alsoInChannel: boolean },  // form: chatId, threadId, alsoInChannel?
])

CreateThreadRequest = z.discriminatedUnion("from", [
  { from: "message", messageId: MessageId, title?: string, text?: string },   // open a thread on a message
  { from: "new", title?: string, text?: string, tags: string[] },             // post a new root / forum post
])   // form: from, messageId?, title?, text?, tags?, attachments
```

`alsoInChannel` without `threadId`, or `messageId` with `from: "new"`, is a 400.

### 4.9 Capabilities (extended)

A new optional `conversations` group. Absent means every flag is `false`, so iMessage and WhatsApp
report nothing new.

```ts
AdapterCapabilities.conversations?: {
  operations: {
    listWorkspaces: boolean, listThreads: boolean, threadHistory: boolean,
    sendToThread: boolean, createThread: boolean, alsoInChannel: boolean,
    editMessage: boolean, deleteMessage: boolean, react: boolean,   // outbound, open questions 3 and 4
  },
  events: {
    workspaceUpserted: boolean, channelChanged: boolean, chatDeleted: boolean,
    threadUpserted: boolean, threadDeleted: boolean,
    reactionCleared: boolean, reactionsReplaced: boolean, participantUpserted: boolean,
    systemMessages: boolean,
  },
}
```

The aggregator reports the union across adapters, as it does for the existing groups.

### 4.10 Remaining optional fields

Every optional field left after rule 1, and what its absence means.

| Field | Absent means |
|-------|--------------|
| `Chat*.name` (dm, group), `lastMessageAt`, `Message*.replyToId` | legacy, unchanged: no name / no message yet / not a quoted reply |
| `ChatDm.workspaceId`, `ChatGroup.workspaceId` | the platform has no workspace for DMs (Discord, Mattermost, iMessage, WhatsApp) |
| `ChatDm.access`, `ChatGroup.access`, `ThreadNamed.access` | active with full rights / inherited from the chat |
| `ChatGroup.platformKind` | nothing platform-specific to say |
| `ChatChannel.topic`, `memberCount`, `category` | not set on the platform / unknown / not in a category |
| `Workspace.url`, `iconUrl` | unknown |
| `Thread*.replyCount`, `lastReplyAt` | the platform did not report it (the aggregator serves its own count) |
| `Message*.thread` | not in a thread |
| `MessageRegular.editedAt` | never edited |
| `MessageRegular.senderDisplay` | use the sender's profile |
| `MessageView.replies` | the message roots no thread |
| `Participant.displayName`, `avatarUrl` | unknown |
| `typing.*.threadId`, `reaction.*.display` | not in a thread / no display form beyond the key |
| `presence.changed.chatId`, `connection.status.chatId`, `connection.status.detail`, `message.edited.previousText`, `group.changed.details` | legacy, unchanged |

### 4.11 How OpenAPI and AsyncAPI render the unions

Verified against the locked versions (`@hono/zod-openapi` 1.4.0, which uses
`@asteasolutions/zod-to-openapi` 8.5.0, and `zod` 4.4.3).

- **OpenAPI** (`openapi.yaml`): zod-to-openapi's `DiscriminatedUnionTransformer` renders a
  `z.discriminatedUnion` as `oneOf` plus `discriminator: { propertyName, mapping }`, mapping each
  tag value to its variant's `$ref`, **but only when every option has a registered ref id**. One
  unregistered variant and the discriminator is silently omitted, leaving a bare `oneOf`. Hence
  rule 3, and a test that walks `openapi.yaml` and fails on any `oneOf` without a `discriminator`:
  the existing drift guard alone would just pin the bad output.
- **AsyncAPI** (`asyncapi.yaml`): `buildAsyncApiDocument()` uses `z.toJSONSchema(..., { target:
  "draft-7" })`. Zod renders a discriminated union as `oneOf` (it marks discriminated unions
  exclusive, `def.inclusive === false`), with no discriminator keyword, because JSON Schema has
  none. AsyncAPI 2.6's Schema Object adds `discriminator` as a string naming the property. The
  builder therefore passes zod's `override` hook, which sees each zod node beside its JSON output,
  and writes `discriminator: <def.discriminator>` next to every `oneOf` that came from a
  discriminated union. The same "no `oneOf` without `discriminator`" test runs on `asyncapi.yaml`.
- `StandardEvent` was already a discriminated union on `type`; its options are registered too, so
  both documents gain an event-level mapping.
- Both files are regenerated (`generate:openapi`, `generate:asyncapi`) and their drift guards
  updated in the same change, as `AGENTS.md` requires.

## 5. Events

Every event keeps the existing envelope (`eventId`, `platform`, `occurredAt`) and `StandardEvent`
stays a discriminated union on `type`.

New events:

| Type                  | Payload                                                                 | Notes |
|-----------------------|-------------------------------------------------------------------------|-------|
| `workspace.upserted`  | `workspace: Workspace`                                                   | full state |
| `workspace.removed`   | `workspaceId`, `reason: "deleted" \| "access_lost"`                      | Slack app uninstalled or token revoked, Discord bot kicked (`GUILD_DELETE` without `unavailable`) = `access_lost` |
| `channel.changed`     | `chatId`, `changes: Partial<{ name, topic \| null, visibility, archived, workspaceId, platformKind, category \| null, posting, access }>` | a patch on a `ChatChannel`: an absent key is unchanged, `null` clears the two clearable fields |
| `chat.deleted`        | `chatId`, `deletedAt`                                                    | the platform deleted the chat (not archived, not access lost) |
| `thread.upserted`     | `thread: Thread`                                                         | full state; create or refresh |
| `thread.deleted`      | `chatId`, `threadId`, `deletedAt`                                        | the platform deleted the thread and every reply in it |
| `reaction.cleared`    | `chatId`, `messageId`, `scope: { kind: "all" } \| { kind: "emoji", reaction: string }` | a moderator cleared every reaction, or every one of one emoji |
| `reactions.replaced`  | `chatId`, `messageId`, `reactions: [{ participantId, reaction, display? }]` | full state of one message's reactions, from a backfill or gap-healing read |
| `participant.upserted`| `participant: Participant`, `scope: { kind: "platform" } \| { kind: "workspace", workspaceId }` | a profile, platform-wide or for one workspace |

Changes to existing events:

- `chat.upserted` carries the `Chat` union, `message.created` the `Message` union. Both keep every
  legacy field (§9).
- `message.edited` keeps its legacy top-level fields (`messageId`, `newText`, `previousText?`,
  `editedAt`) and gains a required `content`:
  `{ scope: "text" }` (only the text is known: iMessage, WhatsApp, Slack gap healing) or
  `{ scope: "message", message: MessageRegular }` (the platform delivered the full new message:
  Discord `MESSAGE_UPDATE`, Mattermost `post_edited`, Slack `message_changed`). An adapter
  publishes nothing for an update that changed neither text nor attachments (a Discord unfurl).
- `reaction.added` / `reaction.removed` gain `display?: Emoji`, where
  `Emoji = { kind: "unicode", value } | { kind: "custom", name, imageUrl? } | { kind: "shortcode", name }`.
  `reaction` stays the opaque platform key (Slack and Mattermost shortcode, Discord `name:id` for a
  custom emoji, iMessage tapback type); the aggregator's primary key stays
  `(message, participant, reaction)`.
- `typing.started` / `typing.stopped` gain `threadId?`. Discord and Slack have no typing-stop event:
  consumers expire a `typing.started` after 10 seconds without a repeat.

Why `reactions.replaced` exists: no platform reports the reactions added and removed while an
adapter was down. Slack `conversations.history` and Mattermost `posts?since=` return each message's
current reactions only, and an adapter has no store to diff against.

`channel.changed` is a patch by nature, so its keys are optional; it applies to channels only. A DM
or group rename keeps using `group.changed` `name_changed`, as today. A chat never changes `kind`.

### Access lost is not deleted

An admin removing the bot must never erase the owner's history. `chat.deleted`, `thread.deleted` and
`workspace.removed { reason: "deleted" }` are published **only** for a deletion the platform reports
as such. Losing access (bot kicked or removed from a channel, app uninstalled, token revoked, a
permission overwrite, a dropped private-thread membership) is published as
`workspace.removed { reason: "access_lost" }`,
`channel.changed { changes: { access: { state: "lost", since } } }`, or a `thread.upserted` whose
`access` is lost. The aggregator keeps every row and message of an access-lost object; any purge
(open question 6) applies to real deletions only. Regaining access publishes `access.state:
"active"` again, and the adapter heals the gap like any downtime.

### Ordering obligations

Today's rule stays: `chat.upserted` before any event referencing the chat. Added:

1. **`thread.upserted` before any event naming the thread.** An adapter honours this the way it
   honours the chat rule: a process-local "announced threads" `Set`, re-announcing after a restart.
   This needs no store and no knowledge of whether a reply is the first or the tenth: on Slack and
   Mattermost, before publishing a reply whose root is R, the adapter publishes
   `thread.upserted { thread: { kind: "reply_chain", id, chatId, rootMessageId: R } }` if R is not
   in the set. Re-announcing is harmless: the aggregator's upsert never blanks a stored optional
   field with an absent one.
2. **`workspace.upserted` before a `chat.upserted` that names it**, same technique.
3. **The state event before its system message.** A join publishes `group.changed` first, then the
   `message.created` carrying the `MessageSystem`.
4. **One `message.deleted` per message.** A platform bulk delete (Discord `MESSAGE_DELETE_BULK`) fans
   out to one event per id.
5. **A platform that deletes a thread with its root publishes `thread.deleted`** after the root's
   `message.deleted` (Mattermost). A platform that keeps replies when the root goes (Slack,
   Discord) publishes only `message.deleted`, and the root becomes a tombstone. The adapter knows
   its platform's rule; the aggregator does not guess it.

As a second line of defence, the aggregator inserts placeholder rows when an event beats its parent
(§7), as `ensureChat()` does today. Ordering mistakes heal; they do not stall the queue.

## 6. REST routes

Served by the aggregator for every platform, and by an adapter only for what it can read from a
store its platform owns (the adapter rule). New routes answer 501 `NOT_SUPPORTED` where the matching
capability is `false`.

| Route | Change | Response |
|-------|--------|----------|
| `GET /workspaces` | new | `{ workspaces: Workspace[] }` |
| `GET /chats?workspaceId=&kind=` | new optional filters | `{ chats: Chat[] }` |
| `GET /chats/{chatId}/history?scope=all\|top&includeDeleted&cursor&limit` | new optional `scope`, `includeDeleted` | `{ messages: MessageView[], nextCursor? }`. Default `scope=all`: every message of the chat, thread replies included, which is today's meaning. `top`: messages without `thread`, plus replies with `alsoInChannel`. Tombstones only with `includeDeleted=true` |
| `GET /chats/{chatId}/threads?archived=&cursor&limit` | new | `{ threads: Thread[], nextCursor? }`, most recent `lastReplyAt` first |
| `GET /threads/{threadId}` | new | `ThreadView = { thread: Thread, root: MessageView \| null }`. `root` is the root message wherever it lives, a tombstone if it was deleted, `null` for `placement: "none"` or a root the aggregator never stored |
| `GET /threads/{threadId}/history?cursor&limit` | new | `{ messages: MessageView[], nextCursor? }`: the replies, oldest first, never the root, tombstones included |
| `POST /messages` | new optional form fields `threadId`, `alsoInChannel` (parsed into `SendTarget`) | `MessageRegular` |
| `POST /chats/{chatId}/threads` | new, multipart (`CreateThreadRequest`) | `{ thread: Thread, message: MessageRegular \| null }` |
| `GET /search?q&workspaceId&chatId&threadId` | new optional filters | `{ messages: MessageView[], nextCursor? }`, never tombstones |

`POST /chats/{chatId}/threads` with `from: "message"` opens a thread on that message (Discord "start
thread"; on Slack and Mattermost the same as sending the first reply). With `from: "new"` it posts a
new root (a Discord forum post, a standalone thread, or a plain Slack or Mattermost root, whose
thread exists once it has a reply). Without `title`, an adapter whose platform needs a thread name
MAY derive one (Discord's client uses the root text, truncated to 100 characters). The route answers
400 when the chat's `posting` is `threads_only` with `requiresTitle: true` and no title came, and
when a `title` or `tags` came for a platform whose threads have neither (Slack, Mattermost): the
adapter refuses rather than silently drop them.

**Refuse locally what published state already says will fail.** `POST /messages` into a channel
whose `posting.mode` is `threads_only`, into a chat whose `access` is lost or has `canSend: false`,
or into a thread whose effective access (its own, else the chat's `canSendInThreads`) is lost or
forbids sending, answers 400 `VALIDATION_ERROR` without calling the platform. Discord bans an IP
after 10,000 invalid (401/403/429) requests in 10 minutes, and Slack counts failed calls against the
app's rate limit. Sending into an archived (not locked) thread is allowed; on Discord and Slack it
reopens or bumps the thread, which the adapter reports through `thread.upserted`.

**Threads do not nest, for every platform.** Opening a thread on a message that is itself a thread
reply, or sending into a thread whose root is deleted or unknown (on a platform whose threads hang
off a root), answers 400 `VALIDATION_ERROR`. The adapter checks this before calling the platform
where it can; otherwise it maps the platform's refusal to 400, never 502.

**Send returns the real message when the platform gives one.** Slack's `chat.postMessage`, Discord
and Mattermost all return the created message with its real id; their adapters answer with it, and
the `message.created` that follows carries the same id. `buildOptimisticSentMessage` stays for a
send whose platform returns no message id (iMessage via `osascript`; a Slack file upload, which
returns file ids and posts its message asynchronously). Its random id never matches the
`message.created` that follows, so a client reconciles a placeholder by chat, text and time, never
by id. An adapter may wait a short, bounded time for the platform's echo (Slack's `file_share`
message carrying the uploaded file id) to return the real message instead.

Outbound edit, delete and reaction routes (`PATCH /messages/{id}`, `DELETE /messages/{id}`,
`PUT|DELETE /messages/{id}/reactions/{reaction}`) are reserved paths behind the `editMessage`,
`deleteMessage` and `react` flags (open questions 3 and 4).

Pagination keeps `HistoryPage`'s opaque `nextCursor` and `resolveLimit()`. Every history route uses
a keyset cursor on `(sent_at, id)`, not `sent_at` alone: two Discord messages can share a
millisecond, and today's strict `sent_at >` cursor silently skips the second. Old ISO-only cursors
stay accepted, since clients treat the cursor as opaque. `HistoryPage` gains its element type as a
parameter (`HistoryPage<MessageView>`), so the existing history and search routes keep one shared
page shape.

## 7. Aggregator

### Storage (one Drizzle migration, additive)

A union is stored in one table per entity: a `kind` text column with `CHECK` constraints tying each
variant's columns to its `kind`, and a nested union (access, posting, a thread's root and archive
state, a system action) in one `jsonb` column parsed by its Zod schema on read. Each table has one
read mapper (`toChat(row)`, `toThread(row)`, `toMessageView(row)`) that switches on `kind` and ends
in an exhaustive `satisfies never` default, so adding a variant is a compile error until every
mapper handles it.

```
workspaces          id pk, platform, name, url, icon_url, removed_reason, updated_at
chats         +     kind text not null (backfilled: is_group ? 'group' : 'dm'),
                    workspace_id (fk workspaces, nullable), platform_kind, topic, visibility,
                    archived bool, member_count int, category_id, category_name,
                    posting jsonb, access jsonb, deleted_at
                    check (kind <> 'channel' or (workspace_id, name, platform_kind, visibility,
                           archived, posting, access) all not null)
                    check (kind = 'channel' or (visibility, archived, posting, topic,
                           member_count, category_id) all null)
threads             id pk, chat_id fk chats, kind text (null = placeholder, see Ingestion),
                    root_message_id text (no fk: a root can arrive after its replies, the same
                    reason messages.reply_to_id has none), title, root jsonb, visibility,
                    archive jsonb, locked bool, access jsonb, created_at,
                    platform_reply_count int, last_reply_at
                    check (kind <> 'reply_chain' or root_message_id is not null)
                    check (kind <> 'named' or (title, root, visibility, archive, locked) all not null)
                    index (chat_id, last_reply_at desc); index (root_message_id)
messages      +     kind text not null default 'regular', thread_id text fk threads (nullable),
                    also_in_channel bool not null default false, edited_at, sender_display_name,
                    sender_avatar_url, mentions text[] not null default '{}', system_action jsonb,
                    deleted_at
                    check ((kind = 'system') = (system_action is not null))
                    check ((kind = 'deleted') = (deleted_at is not null))
                    index (thread_id, sent_at, id); index (chat_id, sent_at, id) replaces (chat_id, sent_at)
participant_profiles participant_id fk participants, workspace_id text ('' = platform-wide),
                    kind, display_name, avatar_url; pk (participant_id, workspace_id)
```

`threads.root_message_id` duplicates the root's message id out of `root` jsonb so the reply summary
is an indexed join. Every new column is nullable or has a default, so the migration runs on a live
table with one backfill (`chats.kind`). It is verified against real Postgres with
`postgres.manual.test.ts` before it merges (the only place an FK violation or a `CHECK` violation is
reachable).

### Ingestion (`ingestion/upsert.ts`)

- `ensureThread(threadId, chatId)` inserts a placeholder `threads` row (`kind` null) before any
  insert that references a thread, mirroring `ensureChat()`. A placeholder is not a valid `Thread`,
  so it is never served: thread lists skip it and `GET /threads/{id}` answers 404 until the real
  `thread.upserted` lands; its messages are still served by both history routes. `upsertThread()`
  writes the whole variant and never blanks a stored optional field with an absent one.
- `ensureWorkspace(workspaceId, platform)` likewise, with `name` set to the id until
  `workspace.upserted` lands (a valid `Workspace`, so it is served).
- `message.created` with a `MessageSystem` stores the row and its `system_action`, and changes no
  chat state: state comes from the state event published before it.
- `message.deleted` turns a stored message into a tombstone: `kind = 'deleted'`, `deleted_at` set,
  text emptied, attachments, their S3 objects, reactions and receipts deleted, in one transaction
  (S3 deletes after commit). The row keeps `id`, `chat_id`, `thread_id`, `sent_at`, `platform`.
- `thread.deleted` deletes the thread's messages outright (rows, attachments, S3 objects), then the
  thread row: the platform deleted the whole discussion, so no tombstone is kept.
- `chat.deleted` marks `deleted_at`; messages stay readable until open question 6 decides retention.
- `workspace.removed` and every lost `access` only mark rows (`removed_reason`, `access`); they never
  delete anything.
- **A delete of something unknown is a no-op.** `thread.deleted` for a thread never stored, and
  `message.deleted` for a message never stored, change nothing and create no placeholder
  (`ensureThread`/`ensureChat` run only for events that add data). A Mattermost root deleted with
  zero replies, and a catch-up pass re-reporting replies a `thread.deleted` already removed, rely on
  this.
- `reactions.replaced` deletes the message's reaction rows and inserts the given set in one
  transaction. Like `reaction.added`, it retries (SPC-16) while the message is not stored yet.
  `reaction.cleared` deletes all of a message's reaction rows, or one emoji's.
- The queue stays `prefetch(1)` with the SPC-16 retry path. A reaction or receipt that beats its
  message still retries and dead-letters as today.
- For one release only, the consumer passes each delivery through `upgradeLegacyEvent()` before
  `StandardEvent.parse`, to accept events published by today's adapters that were still in the main,
  retry or parking queue at deploy time (§9). It lives outside the schemas, so the generated
  documents show only the tagged form, and it is deleted in the next release.

### Reads

`AggregatorBackend` gains `listWorkspaces`, `listThreads`, `getThread` (returns `ThreadView`),
`threadHistory`, `createThread`; `history` gains `scope` and `includeDeleted`; `send` takes a
`SendTarget`. Sending into a thread resolves the adapter from the `ThreadId`'s platform prefix
through the existing `resolveAdapterRoute` (it already works on any prefixed id). `replies` on a
root is a left join on `threads.root_message_id`, for `reply_chain` threads and `named` threads
whose root placement is `chat`.

### Throughput

A Slack or Discord backfill publishes far more events than a phone's chat history. `prefetch(1)`
caps ingestion at one event per round trip to Postgres (plus S3 for attachments). That ceiling is
accepted: backfill is paced by platform rate limits, which are slower still. If it ever binds, the
fix is per-chat ordering with parallelism across chats, not a higher prefetch.

## 8. Live stream

The aggregator's `/events` WebSocket carries the new event types and the tagged payloads unchanged.
It stays live-only and keeps refusing `cursors` (SPC-55). A client filters by `workspaceId`,
`chatId` or thread itself.

## 9. Compatibility: the unions and today's flat shapes

### Clients of the aggregator (REST and `/events`): nothing breaks

Every variant an old client can receive carries every field today's flat schema requires, with the
same name and meaning (rule 4). Zod's `z.object()` strips unknown keys, and any JSON reader ignores
them, so a client parsing with today's `Chat` or `Message` keeps working.

| Today's flat field | `ChatDm` | `ChatGroup` | `ChatChannel` |
|--------------------|----------|-------------|---------------|
| `id` | same | same | same |
| `name?` | same | same | required (every channel has one) |
| `isGroup` | literal `false` | literal `true` | literal `true` |
| `participantIds` | as today (the counterpart) | the members | `[]` |
| `lastMessageAt?` | same | same | same |

| Today's flat field | `MessageRegular` | `MessageSystem` | `MessageDeleted` |
|--------------------|------------------|-----------------|------------------|
| `id`, `chatId`, `sentAt`, `platform` | same | same | same |
| `senderId` | same | the actor | absent |
| `text` | same | the rendered sentence | absent |
| `attachments` | same | `[]` | absent |
| `replyToId?` | same | absent | absent |

`MessageDeleted` lacks legacy fields, and an old client never receives one: tombstones are returned
only with `includeDeleted=true` and by the two new thread routes, and never published in an event.
`message.edited` keeps `newText`, `previousText` and `editedAt` at the top level. Every other change
an old client sees is a new optional key or a new event `type` (which a client switching on `type`
already ignores).

For iMessage and WhatsApp data specifically: no workspace, no threads, no system messages, no
`conversations` capability, and default history unchanged (no tombstones by default, `scope=all`).
Conformance test 25 proves every existing route answers byte-identically for those rows apart
from the added tag and keys.

### Adapters publishing to the aggregator: tags become required

Each event's tag (`Chat.kind`, `Message.kind`, `message.edited.content`) is required in the new
contract. The iMessage and WhatsApp adapters set them in the same change that ships the new
schemas: `kind` from their existing `isGroup`, `kind: "regular"`, `mentions: []`,
`content: { scope: "text" }`. That is a few lines in each adapter's mapping. All three services
ship together from this repository, which is what made SPC-54's wire rename safe, and the same
argument holds here.

The AMQP queues are the one place an old-shape event can outlive the deploy: the main queue, the
30-second retry queue and the `.dead` parking queue may hold events published by the previous
adapter build. `upgradeLegacyEvent()` (§7) upgrades them for one release (missing `Chat.kind` from
`isGroup`, missing `Message.kind` = `regular`, missing `mentions` = `[]`, missing
`message.edited.content` = `{ scope: "text" }`) and is then deleted.

### Contract v2

Dropping the legacy fields (`isGroup`, a channel's empty `participantIds`, a system message's
`text`, `senderId` and `attachments`) would make each variant carry only what it means. That breaks
old clients, so it is not part of this design. It would ship as versioned routes (`/v2/...`) and a
versioned `/events` subprotocol alongside the current ones.

## 10. Conformance tests

A shared suite in `@parole/standard/testing` that each adapter runs against a recorded fixture of
its platform, plus aggregator tests. Every case is a behaviour a counter-example showed can break.

Contract (`@parole/standard`):
1. Every new id round-trips through its schema, and `slack:thread:X` does not parse as a
   `ParticipantId` (reserved kinds).
2. `openapi.yaml` and `asyncapi.yaml` are regenerated; the drift guards pass.
3. No `oneOf` in either document lacks a `discriminator` (OpenAPI: a `mapping` covering every tag
   value; AsyncAPI: the property name).
4. Invalid combinations are rejected: a channel without `workspaceId`, `posting` or `access`; a DM
   with `posting`; lost access carrying `canSend`; a `named` thread without `title`; a
   `reply_chain` thread without `rootMessageId`; a system message without `action`; `alsoInChannel`
   without `threadId` in a send form.
5. Today's flat `Chat` and `Message` schemas (copied from the current `message.ts` into the test)
   parse every `Chat` variant and the `regular` and `system` `MessageView` variants.

Adapter (fixture-driven, per platform):
6. Ordering: for every published sequence, `workspace.upserted` precedes the first `chat.upserted`
   naming it, `chat.upserted` precedes everything naming the chat, `thread.upserted` precedes
   everything naming the thread, and a state event precedes its system message. Checked after a
   simulated restart too (re-announce happens).
7. Thread replies carry `chatId` = parent channel, never the thread's own platform channel (Discord).
8. After a platform-side id change (Slack `channel_id_changed`), new messages, replies into old
   threads, and gap-healing reads all publish the original `chatId`, `ThreadId` and `MessageId`
   prefixes, including after a restart.
9. A bulk delete fans out to one `message.deleted` per id.
10. A system post publishes its state event and a `MessageSystem`, never a `MessageRegular`.
11. An update that changes neither text nor attachments produces no `message.edited`.
12. Capability honesty: every operation reported `false` answers 501; every event type reported
    `false` is never published.
13. `send` into a thread returns a `MessageRegular` whose `thread.id` matches; when the platform
    returned a message id, its `id` equals the one later published in `message.created`.
14. A send that published state forbids (`posting.mode: threads_only`, lost access, `canSend: false`,
    a thread whose effective access forbids it) answers 400 and never reaches the platform (the
    fake platform records zero calls). Opening a thread on a reply, or sending into a thread whose
    root is gone, answers 400.
15. Removing the bot from a channel, a workspace or a private thread publishes lost access, never
    `chat.deleted`, `thread.deleted` or `workspace.removed { reason: "deleted" }`.

Aggregator:
16. A reply that arrives before its `thread.upserted` and before its root is stored, and heals when
    both arrive (placeholder thread, no FK stall, thread 404 until announced). Against real Postgres.
17. `scope=all` returns replies; `scope=top` returns roots and `alsoInChannel` replies only.
18. `GET /threads/{id}` returns the root for each placement (`reply_chain` root in the chat, a forum
    root in the thread, `placement: none` → `null`); thread history never repeats the root.
19. Keyset cursor: two messages with the same `sent_at` both come back across a page boundary.
20. `message.deleted` turns the message into a tombstone and removes its attachments, S3 objects,
    reactions and receipts; default history omits it; `includeDeleted=true` and thread routes
    return it; a thread whose root is deleted still lists its replies.
21. `thread.deleted` removes the thread's messages and their S3 objects, leaving no tombstone.
22. Lost access and `workspace.removed { reason: "access_lost" }` delete no row.
23. `thread.deleted` and `message.deleted` for unknown ids are no-ops: no row created, no retry,
    no dead letter. `reactions.replaced` leaves exactly the given set.
24. `upgradeLegacyEvent()` turns each old-shape event (untagged chat, message, edit) into a valid
    tagged event.
25. Migration: an existing database with iMessage and WhatsApp rows migrates, every chat gets the
    right `kind`, and every existing route answers byte-identically for those rows apart from the
    added tags and keys.

## 11. Open questions for the owner

1. **Auth: whose account does the bridge use?** A bot sees only channels it was added to, never the
   user's DMs, and posts as a bot. A user token (Slack user OAuth token, Mattermost personal access
   token) sees everything the user sees and posts as the user, the way iMessage and WhatsApp work
   today. Discord forbids user tokens for automation, so Discord is bot-only (or bot plus webhooks).
   Recommendation: user token on Slack and Mattermost, because Parole is the user's own inbox; bot
   on Discord.
2. **Backfill depth.** Mattermost and Slack can heal downtime and backfill as far as retention
   allows; Discord can page back per channel and per thread. A full workspace backfill is slow
   (rate limits) and large (S3). Recommendation: last 90 days on first install (Slack's free plan
   hides older messages anyway), then gap healing from a per-channel cursor on every restart,
   configurable per adapter.
3. **Outbound edit and delete.** Inbound edits and deletes are in this design. Should a Parole client
   be able to edit or delete its own messages? Recommendation: yes, as phase 2, behind the
   `editMessage`/`deleteMessage` flags; the routes are reserved.
4. **Reactions.** Inbound reactions are in. Outbound reactions from a Parole client?
   Recommendation: yes, phase 2, `react` flag.
5. **Who can send.** Any client of the aggregator can send today; the aggregator has no auth. With a
   user token, that means anyone who reaches the aggregator posts as the owner in a work Slack.
   Recommendation: no send to Slack, Discord or Mattermost until the aggregator has authentication,
   or read-only bridging in phase 1.
6. **Deleted channels.** When the platform really deletes a channel, thread or workspace, keep its
   history readable in Parole (`deleted_at`), or purge it as the platform did? Access loss (bot
   removed, app uninstalled) never purges, whatever the answer. Recommendation: keep, marked
   deleted; Parole is the owner's archive, and a purge can be added later while a lost history cannot be
   restored. (Deleted messages are already purged of content: only a tombstone stays.)
7. **Legacy fields on the unions (revision 2).** Keep `isGroup`, a channel's empty
   `participantIds`, and a system message's `text`/`senderId`/`attachments` until a contract v2
   (§9), or break old clients now for leaner variants? Recommendation: keep; the cost is five
   redundant fields, and no client has to change. Related: a DM keeps the legacy `name` (WhatsApp's
   contact name) and a Slack DM keeps a `workspaceId` (§4.4), which is narrower than the brief's
   "a DM has no name and no workspace".
8. **Platform-specific questions.** Each platform file ends with the questions only that platform
   raises; they refine questions 1, 2 and 5 above:
   [Slack §8.1](2026-12-16-channels-threads-slack.md#81-slack-questions-for-the-owner) (which workspaces
   and whether the owner owns them, token type, horizon and reply window),
   [Discord §12](2026-12-16-channels-threads-discord.md#12-open-questions-for-the-owner-discord-specific)
   (bot ownership, privileged intents, archived threads in the backfill, `MANAGE_THREADS` for
   private threads, webhook send-as, outbound delete scope), and
   [Mattermost §11](2026-12-16-channels-threads-mattermost.md#11-open-questions-for-the-owner) (which
   servers and whether the owner is admin on them, one process for N servers, nightly CI against
   Docker, supported versions).
