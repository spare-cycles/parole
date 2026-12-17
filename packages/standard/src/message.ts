// biome-ignore-all lint/security/noSecrets: OpenAPI ref names (CamelCase variants) read as high-entropy strings
import { z } from "@hono/zod-openapi";
import {
  AttachmentId,
  ChatId,
  MessageId,
  ParticipantId,
  ThreadId,
  WorkspaceId,
} from "./ids.js";

export const Attachment = z.object({
  id: AttachmentId,
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export type Attachment = z.infer<typeof Attachment>;

/**
 * What `getAttachment` resolves to: the raw bytes plus the two headers a caller must set to serve
 * them. Declared once, here, rather than as an anonymous object literal at every site (SPC-51).
 *
 * It was written out longhand in twelve places -- each of the three `Backend` interfaces, each of
 * the three concrete backends, each of the three `Service` classes, the aggregator's ingestion
 * `fetchAttachmentBytes` port, WhatsApp's private `downloadAttachment`, and one local
 * `FetchedAttachment` alias -- so the shape that decides two response headers had no owner at all.
 *
 * Deliberately NOT the `Attachment` schema above: that one is metadata *about* an attachment as it
 * appears inside a `Message` (it carries an `AttachmentId` and a size, and no bytes), while this is
 * the payload of one fetch. Merging them would put a `Buffer` in every message on the wire.
 */
export interface AttachmentPayload {
  data: Buffer;
  mimeType: string;
  filename: string;
}

/**
 * A profile, wired for the first time by `participant.upserted`. `kind` is a plain enum, not a
 * union: no kind carries fields of its own.
 */
export const Participant = z
  .object({
    id: ParticipantId,
    kind: z.enum(["person", "bot", "webhook"]),
    displayName: z.string().optional(),
    avatarUrl: z.string().optional(),
  })
  .openapi("Participant");
export type Participant = z.infer<typeof Participant>;

/** Set on every message inside a thread, except a root that lives in the chat itself. */
export const MessageThread = z
  .strictObject({
    id: ThreadId,
    // Slack's "also send to #channel": the reply also shows in the chat's top-level timeline.
    alsoInChannel: z.boolean(),
  })
  .openapi("MessageThread");
export type MessageThread = z.infer<typeof MessageThread>;

/** Computed by the aggregator on a message that roots a thread in its chat; never published. */
export const ReplySummary = z
  .strictObject({
    count: z.number().int().nonnegative(),
    lastReplyAt: z.iso.datetime(),
  })
  .openapi("ReplySummary");
export type ReplySummary = z.infer<typeof ReplySummary>;

const participantAction = <T extends string>(action: T, name: string) =>
  z
    .strictObject({ action: z.literal(action), participantId: ParticipantId })
    .openapi(name);

export const SystemAction = z
  .discriminatedUnion("action", [
    participantAction("participant_joined", "SystemActionParticipantJoined"),
    participantAction("participant_left", "SystemActionParticipantLeft"),
    participantAction("participant_added", "SystemActionParticipantAdded"),
    participantAction("participant_removed", "SystemActionParticipantRemoved"),
    z
      .strictObject({ action: z.literal("name_changed"), name: z.string() })
      .openapi("SystemActionNameChanged"),
    z
      .strictObject({ action: z.literal("topic_changed"), topic: z.string() })
      .openapi("SystemActionTopicChanged"),
    z
      .strictObject({
        action: z.literal("message_pinned"),
        messageId: MessageId,
      })
      .openapi("SystemActionMessagePinned"),
    z
      .strictObject({
        action: z.literal("thread_started"),
        threadId: ThreadId,
      })
      .openapi("SystemActionThreadStarted"),
    // A system post the contract does not name; `text` still renders it.
    z
      .strictObject({ action: z.literal("other"), platformType: z.string() })
      .openapi("SystemActionOther"),
  ])
  .openapi("SystemAction");
export type SystemAction = z.infer<typeof SystemAction>;

// Every variant an old client can receive keeps today's flat fields with their names and meanings
// (spec §4.1 rule 4), so a client parsing with the pre-union `Message` keeps working. Variants are
// strict objects: a field that belongs to another variant is rejected, not silently stripped.
const legacyMessageFields = {
  id: MessageId,
  chatId: ChatId,
  sentAt: z.iso.datetime(),
  // `platform`, matching every other place this concept appears in the contract (SPC-54). A plain
  // string, never an enum: a new adapter must not need a release of this package to name itself.
  platform: z.string(),
};

export const MessageRegular = z
  .strictObject({
    kind: z.literal("regular"),
    ...legacyMessageFields,
    senderId: ParticipantId,
    text: z.string(),
    attachments: z.array(Attachment),
    // A quoted "in reply to" link (iMessage inline reply, WhatsApp quote, Discord reply),
    // orthogonal to `thread`. Slack and Mattermost never set it.
    replyToId: MessageId.optional(),
    thread: MessageThread.optional(),
    // In order of first appearance; `text` renders each as `@<display name>`.
    mentions: z.array(ParticipantId),
    editedAt: z.iso.datetime().optional(),
    // A per-message name override (Discord webhook, Slack bot username); wins over the profile.
    senderDisplay: z
      .strictObject({ name: z.string(), avatarUrl: z.string().optional() })
      .optional(),
  })
  .openapi("MessageRegular");
export type MessageRegular = z.infer<typeof MessageRegular>;

/**
 * A platform event shown in the timeline (a join, a topic change), published in addition to the
 * state event that carries the change. The aggregator derives state from the state event only.
 */
export const MessageSystem = z
  .strictObject({
    kind: z.literal("system"),
    ...legacyMessageFields,
    senderId: ParticipantId, // the actor
    text: z.string(), // the adapter's rendered sentence: "Alice joined #general"
    attachments: z.array(Attachment).max(0),
    thread: MessageThread.optional(),
    action: SystemAction,
  })
  .openapi("MessageSystem");
export type MessageSystem = z.infer<typeof MessageSystem>;

/**
 * A tombstone. Served by the aggregator only on routes that ask for it, never published in an
 * event, so an old client never receives one (it lacks `senderId`, `text` and `attachments`).
 */
export const MessageDeleted = z
  .strictObject({
    kind: z.literal("deleted"),
    ...legacyMessageFields,
    thread: MessageThread.optional(),
    deletedAt: z.iso.datetime(),
  })
  .openapi("MessageDeleted");
export type MessageDeleted = z.infer<typeof MessageDeleted>;

/** What adapters publish and send answers with. */
export const Message = z
  .discriminatedUnion("kind", [MessageRegular, MessageSystem])
  .openapi("Message");
export type Message = z.infer<typeof Message>;

export const MessageViewRegular = MessageRegular.extend({
  replies: ReplySummary.optional(),
}).openapi("MessageViewRegular");
export const MessageViewSystem = MessageSystem.extend({
  replies: ReplySummary.optional(),
}).openapi("MessageViewSystem");

/** What the aggregator serves: a published message plus its computed reply summary, or a tombstone. */
export const MessageView = z
  .discriminatedUnion("kind", [
    MessageViewRegular,
    MessageViewSystem,
    MessageDeleted,
  ])
  .openapi("MessageView");
export type MessageView = z.infer<typeof MessageView>;

// What the bridge's own account (bot or user) may do. "lost" carries no rights, so the
// contradiction "access lost, canSend: true" cannot be built. Access lost is never a deletion.
export const ChatAccess = z
  .discriminatedUnion("state", [
    z
      .strictObject({
        state: z.literal("active"),
        canSend: z.boolean(),
        // Discord separates SEND_MESSAGES from SEND_MESSAGES_IN_THREADS; elsewhere it equals canSend.
        canSendInThreads: z.boolean(),
        canReadHistory: z.boolean(),
        canCreateThread: z.boolean(),
      })
      .openapi("ChatAccessActive"),
    z
      .strictObject({ state: z.literal("lost"), since: z.iso.datetime() })
      .openapi("ChatAccessLost"),
  ])
  .openapi("ChatAccess");
export type ChatAccess = z.infer<typeof ChatAccess>;

/** Absent on a thread means it inherits its chat's (`canSend` = the chat's `canSendInThreads`). */
export const ThreadAccess = z
  .discriminatedUnion("state", [
    z
      .strictObject({ state: z.literal("active"), canSend: z.boolean() })
      .openapi("ThreadAccessActive"),
    z
      .strictObject({ state: z.literal("lost"), since: z.iso.datetime() })
      .openapi("ThreadAccessLost"),
  ])
  .openapi("ThreadAccess");
export type ThreadAccess = z.infer<typeof ThreadAccess>;

export const Workspace = z
  .strictObject({
    id: WorkspaceId,
    platform: z.string(),
    name: z.string(),
    // Tells same-named workspaces apart: https://acme.slack.com, https://mm.acme.com/engineering.
    url: z.string().optional(),
    iconUrl: z.string().optional(),
  })
  .openapi("Workspace");
export type Workspace = z.infer<typeof Workspace>;

export const ChannelPosting = z
  .discriminatedUnion("mode", [
    z
      .strictObject({ mode: z.literal("messages") })
      .openapi("ChannelPostingMessages"),
    // A Discord forum or media channel: only threads, so a title and tags exist only here.
    z
      .strictObject({
        mode: z.literal("threads_only"),
        requiresTitle: z.boolean(),
        availableTags: z.array(z.string()),
      })
      .openapi("ChannelPostingThreadsOnly"),
  ])
  .openapi("ChannelPosting");
export type ChannelPosting = z.infer<typeof ChannelPosting>;

export const ChannelCategory = z
  .strictObject({ id: z.string(), name: z.string() })
  .openapi("ChannelCategory");
export type ChannelCategory = z.infer<typeof ChannelCategory>;

export const ChannelVisibility = z.enum(["public", "private"]);
export type ChannelVisibility = z.infer<typeof ChannelVisibility>;

// `kind` is closed on purpose (it decides which fields exist); anything platform-specific goes in
// the open `platformKind` token. `isGroup` and `participantIds` are legacy fields kept for old
// clients (spec §9), literal per variant.
export const ChatDm = z
  .strictObject({
    kind: z.literal("dm"),
    id: ChatId,
    isGroup: z.literal(false),
    participantIds: z.array(ParticipantId),
    // Legacy: the label the platform shows for this DM (WhatsApp's contact name).
    name: z.string().optional(),
    lastMessageAt: z.iso.datetime().optional(),
    // Slack only: a Slack DM lives in one team.
    workspaceId: WorkspaceId.optional(),
    // Absent = active with full rights, which is what iMessage and WhatsApp mean.
    access: ChatAccess.optional(),
  })
  .openapi("ChatDm");
export type ChatDm = z.infer<typeof ChatDm>;

export const ChatGroup = z
  .strictObject({
    kind: z.literal("group"),
    id: ChatId,
    isGroup: z.literal(true),
    participantIds: z.array(ParticipantId),
    name: z.string().optional(),
    lastMessageAt: z.iso.datetime().optional(),
    platformKind: z.string().optional(), // "mpim" (Slack), "G" (Mattermost)
    workspaceId: WorkspaceId.optional(),
    access: ChatAccess.optional(),
  })
  .openapi("ChatGroup");
export type ChatGroup = z.infer<typeof ChatGroup>;

export const ChatChannel = z
  .strictObject({
    kind: z.literal("channel"),
    id: ChatId,
    isGroup: z.literal(true),
    // Always empty: a channel's membership is not enumerable; memberCount carries its size.
    participantIds: z.array(ParticipantId).max(0),
    name: z.string(),
    lastMessageAt: z.iso.datetime().optional(),
    // Mutable (channel.changed): Mattermost and Slack Grid can move a channel between workspaces.
    workspaceId: WorkspaceId,
    platformKind: z.string(), // "text", "forum", "O", "P", "public_channel"...
    visibility: ChannelVisibility,
    archived: z.boolean(),
    topic: z.string().optional(),
    memberCount: z.number().int().nonnegative().optional(),
    category: ChannelCategory.optional(), // a Discord category: a label, never a chat
    posting: ChannelPosting,
    access: ChatAccess,
  })
  .openapi("ChatChannel");
export type ChatChannel = z.infer<typeof ChatChannel>;

export const Chat = z
  .discriminatedUnion("kind", [ChatDm, ChatGroup, ChatChannel])
  .openapi("Chat");
export type Chat = z.infer<typeof Chat>;
export type ChatKind = Chat["kind"];

export const ThreadArchive = z
  .discriminatedUnion("state", [
    z.strictObject({ state: z.literal("open") }).openapi("ThreadArchiveOpen"),
    z
      .strictObject({ state: z.literal("archived"), at: z.iso.datetime() })
      .openapi("ThreadArchiveArchived"),
  ])
  .openapi("ThreadArchive");
export type ThreadArchive = z.infer<typeof ThreadArchive>;

export const ThreadRoot = z
  .discriminatedUnion("placement", [
    // Started from a message of the parent channel.
    z
      .strictObject({ placement: z.literal("chat"), messageId: MessageId })
      .openapi("ThreadRootChat"),
    // A forum or media post: the root is the thread's own first message.
    z
      .strictObject({
        placement: z.literal("thread"),
        messageId: MessageId,
        tags: z.array(z.string()),
      })
      .openapi("ThreadRootThread"),
    // A standalone thread.
    z.strictObject({ placement: z.literal("none") }).openapi("ThreadRootNone"),
  ])
  .openapi("ThreadRoot");
export type ThreadRoot = z.infer<typeof ThreadRoot>;

/** Slack, Mattermost: replies under a top-level message of the chat. */
export const ThreadReplyChain = z
  .strictObject({
    kind: z.literal("reply_chain"),
    id: ThreadId,
    chatId: ChatId,
    rootMessageId: MessageId,
    // As the platform reports it; the aggregator serves its own count.
    replyCount: z.number().int().nonnegative().optional(),
    lastReplyAt: z.iso.datetime().optional(),
  })
  .openapi("ThreadReplyChain");
export type ThreadReplyChain = z.infer<typeof ThreadReplyChain>;

/** Discord: a thread object with its own name and lifecycle. `chatId` is the parent channel. */
export const ThreadNamed = z
  .strictObject({
    kind: z.literal("named"),
    id: ThreadId,
    chatId: ChatId,
    title: z.string(),
    root: ThreadRoot,
    visibility: ChannelVisibility,
    archive: ThreadArchive,
    locked: z.boolean(), // independent of archive on Discord
    createdAt: z.iso.datetime(),
    replyCount: z.number().int().nonnegative().optional(),
    lastReplyAt: z.iso.datetime().optional(),
    access: ThreadAccess.optional(),
  })
  .openapi("ThreadNamed");
export type ThreadNamed = z.infer<typeof ThreadNamed>;

export const Thread = z
  .discriminatedUnion("kind", [ThreadReplyChain, ThreadNamed])
  .openapi("Thread");
export type Thread = z.infer<typeof Thread>;

/** `root` is the root wherever it lives, a tombstone if deleted, null if none or never stored. */
export const ThreadView = z
  .strictObject({ thread: Thread, root: MessageView.nullable() })
  .openapi("ThreadView");
export type ThreadView = z.infer<typeof ThreadView>;
