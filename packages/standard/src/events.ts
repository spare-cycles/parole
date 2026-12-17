import { z } from "@hono/zod-openapi";
import {
  ChatId,
  MessageId,
  ParticipantId,
  ThreadId,
  WorkspaceId,
} from "./ids.js";
import {
  ChannelCategory,
  ChannelPosting,
  ChannelVisibility,
  Chat,
  ChatAccess,
  Message,
  MessageRegular,
  Participant,
  Thread,
  Workspace,
} from "./message.js";

export const Emoji = z
  .discriminatedUnion("kind", [
    z
      .strictObject({ kind: z.literal("unicode"), value: z.string() })
      .openapi("EmojiUnicode"),
    z
      .strictObject({
        kind: z.literal("custom"),
        name: z.string(),
        imageUrl: z.string().optional(),
      })
      .openapi("EmojiCustom"),
    z
      .strictObject({ kind: z.literal("shortcode"), name: z.string() })
      .openapi("EmojiShortcode"),
  ])
  .openapi("Emoji");
export type Emoji = z.infer<typeof Emoji>;

const base = {
  eventId: z.string(),
  platform: z.string(),
  occurredAt: z.iso.datetime(),
};

export const MessageCreatedEvent = z
  .object({
    ...base,
    type: z.literal("message.created"),
    chatId: ChatId,
    message: Message,
  })
  .openapi("MessageCreatedEvent");
export type MessageCreatedEvent = z.infer<typeof MessageCreatedEvent>;

export const MessageEditedEvent = z
  .object({
    ...base,
    type: z.literal("message.edited"),
    chatId: ChatId,
    messageId: MessageId,
    previousText: z.string().nullable().optional(),
    newText: z.string(),
    editedAt: z.iso.datetime(),
    // Required tag: "text" when only the new text is known (iMessage, WhatsApp, Slack gap healing),
    // "message" when the platform delivered the full new message.
    content: z
      .discriminatedUnion("scope", [
        z
          .strictObject({ scope: z.literal("text") })
          .openapi("MessageEditedContentText"),
        z
          .strictObject({
            scope: z.literal("message"),
            message: MessageRegular,
          })
          .openapi("MessageEditedContentMessage"),
      ])
      .openapi("MessageEditedContent"),
  })
  .openapi("MessageEditedEvent");
export type MessageEditedEvent = z.infer<typeof MessageEditedEvent>;

export const MessageDeletedEvent = z
  .object({
    ...base,
    type: z.literal("message.deleted"),
    chatId: ChatId,
    messageId: MessageId,
    deletedAt: z.iso.datetime(),
  })
  .openapi("MessageDeletedEvent");
export type MessageDeletedEvent = z.infer<typeof MessageDeletedEvent>;

export const ReactionAddedEvent = z
  .object({
    ...base,
    type: z.literal("reaction.added"),
    chatId: ChatId,
    messageId: MessageId,
    participantId: ParticipantId,
    // The opaque platform key (shortcode, Discord `name:id`, iMessage tapback type).
    reaction: z.string(),
    display: Emoji.optional(),
    reactedAt: z.iso.datetime(),
  })
  .openapi("ReactionAddedEvent");
export type ReactionAddedEvent = z.infer<typeof ReactionAddedEvent>;

export const ReactionRemovedEvent = z
  .object({
    ...base,
    type: z.literal("reaction.removed"),
    chatId: ChatId,
    messageId: MessageId,
    participantId: ParticipantId,
    reaction: z.string(),
    display: Emoji.optional(),
    removedAt: z.iso.datetime(),
  })
  .openapi("ReactionRemovedEvent");
export type ReactionRemovedEvent = z.infer<typeof ReactionRemovedEvent>;

export const ReceiptReadEvent = z
  .object({
    ...base,
    type: z.literal("receipt.read"),
    chatId: ChatId,
    messageId: MessageId,
    participantId: ParticipantId,
    readAt: z.iso.datetime(),
  })
  .openapi("ReceiptReadEvent");
export type ReceiptReadEvent = z.infer<typeof ReceiptReadEvent>;

export const ReceiptDeliveredEvent = z
  .object({
    ...base,
    type: z.literal("receipt.delivered"),
    chatId: ChatId,
    messageId: MessageId,
    participantId: ParticipantId,
    deliveredAt: z.iso.datetime(),
  })
  .openapi("ReceiptDeliveredEvent");
export type ReceiptDeliveredEvent = z.infer<typeof ReceiptDeliveredEvent>;

export const TypingStartedEvent = z
  .object({
    ...base,
    type: z.literal("typing.started"),
    chatId: ChatId,
    threadId: ThreadId.optional(),
    participantId: ParticipantId,
  })
  .openapi("TypingStartedEvent");
export type TypingStartedEvent = z.infer<typeof TypingStartedEvent>;

export const TypingStoppedEvent = z
  .object({
    ...base,
    type: z.literal("typing.stopped"),
    chatId: ChatId,
    threadId: ThreadId.optional(),
    participantId: ParticipantId,
  })
  .openapi("TypingStoppedEvent");
export type TypingStoppedEvent = z.infer<typeof TypingStoppedEvent>;

// Not chat-scoped: presence is a participant/contact-level concept.
export const PresenceChangedEvent = z
  .object({
    ...base,
    type: z.literal("presence.changed"),
    chatId: ChatId.optional(),
    participantId: ParticipantId,
    status: z.enum(["online", "offline"]),
  })
  .openapi("PresenceChangedEvent");
export type PresenceChangedEvent = z.infer<typeof PresenceChangedEvent>;
/** See GroupChangeType -- same reason, same shape. */
export type PresenceStatus = PresenceChangedEvent["status"];

export const GroupChangedEvent = z
  .object({
    ...base,
    type: z.literal("group.changed"),
    chatId: ChatId,
    changeType: z.enum([
      "participant_added",
      "participant_removed",
      "participant_left",
      "name_changed",
      "icon_changed",
      "icon_removed",
      "background_changed",
      "background_removed",
      "phone_number_changed",
    ]),
    details: z.record(z.string(), z.unknown()),
  })
  .openapi("GroupChangedEvent");
export type GroupChangedEvent = z.infer<typeof GroupChangedEvent>;
/**
 * Derived from the schema above, never re-declared (SPC-54).
 *
 * Both adapters hand-copied this nine-member union verbatim -- whatsapp-adapter's
 * eventBridge.types.ts imported nothing from this package at all -- so adding a member here
 * silently left two stale copies behind, and the compiler had no way to say so.
 */
export type GroupChangeType = GroupChangedEvent["changeType"];

// Not chat-scoped: a connection-lifecycle event is socket-level, global to the adapter.
export const ConnectionStatusEvent = z
  .object({
    ...base,
    type: z.literal("connection.status"),
    chatId: ChatId.optional(),
    state: z.enum([
      "connecting",
      "connected",
      "disconnected",
      "reconnecting",
      "authRequired",
      "error",
    ]),
    detail: z.string().optional(),
  })
  .openapi("ConnectionStatusEvent");
export type ConnectionStatusEvent = z.infer<typeof ConnectionStatusEvent>;
/** See GroupChangeType -- same reason, same shape. */
export type ConnectionState = ConnectionStatusEvent["state"];

// The only event able to assert that a chat EXISTS. Every other event carries `chatId` as a bare
// string, so without this a consumer can never learn a chat's name, whether it's a group, or who
// is in it -- which is why the aggregator's chats table stayed empty and every message.created
// violated messages.chat_id's foreign key (SPC-27).
//
// Contract obligation: an adapter MUST publish chat.upserted for a chat before publishing any
// other event that references it.
export const ChatUpsertedEvent = z
  .object({
    ...base,
    type: z.literal("chat.upserted"),
    chatId: ChatId,
    chat: Chat,
  })
  .openapi("ChatUpsertedEvent");
export type ChatUpsertedEvent = z.infer<typeof ChatUpsertedEvent>;

// Workspaces, channels and threads (spec §5). Ordering obligations: workspace.upserted before a
// chat.upserted naming it; thread.upserted before any event naming the thread; a state event
// before its system message; one message.deleted per message.

export const WorkspaceUpsertedEvent = z
  .object({
    ...base,
    type: z.literal("workspace.upserted"),
    workspace: Workspace,
  })
  .openapi("WorkspaceUpsertedEvent");
export type WorkspaceUpsertedEvent = z.infer<typeof WorkspaceUpsertedEvent>;

// "access_lost" covers an uninstalled app, a revoked token, a kicked bot: rows are kept.
export const WorkspaceRemovedEvent = z
  .object({
    ...base,
    type: z.literal("workspace.removed"),
    workspaceId: WorkspaceId,
    reason: z.enum(["deleted", "access_lost"]),
  })
  .openapi("WorkspaceRemovedEvent");
export type WorkspaceRemovedEvent = z.infer<typeof WorkspaceRemovedEvent>;

/** A patch on a ChatChannel: an absent key is unchanged, `null` clears `topic` or `category`. */
export const ChannelChanges = z
  .strictObject({
    name: z.string().optional(),
    topic: z.string().nullable().optional(),
    visibility: ChannelVisibility.optional(),
    archived: z.boolean().optional(),
    workspaceId: WorkspaceId.optional(),
    platformKind: z.string().optional(),
    category: ChannelCategory.nullable().optional(),
    posting: ChannelPosting.optional(),
    access: ChatAccess.optional(),
  })
  .openapi("ChannelChanges");
export type ChannelChanges = z.infer<typeof ChannelChanges>;

export const ChannelChangedEvent = z
  .object({
    ...base,
    type: z.literal("channel.changed"),
    chatId: ChatId,
    changes: ChannelChanges,
  })
  .openapi("ChannelChangedEvent");
export type ChannelChangedEvent = z.infer<typeof ChannelChangedEvent>;

/** Only for a deletion the platform reports as such; losing access is a channel.changed. */
export const ChatDeletedEvent = z
  .object({
    ...base,
    type: z.literal("chat.deleted"),
    chatId: ChatId,
    deletedAt: z.iso.datetime(),
  })
  .openapi("ChatDeletedEvent");
export type ChatDeletedEvent = z.infer<typeof ChatDeletedEvent>;

export const ThreadUpsertedEvent = z
  .object({
    ...base,
    type: z.literal("thread.upserted"),
    thread: Thread,
  })
  .openapi("ThreadUpsertedEvent");
export type ThreadUpsertedEvent = z.infer<typeof ThreadUpsertedEvent>;

/** The platform deleted the thread and every reply in it. */
export const ThreadDeletedEvent = z
  .object({
    ...base,
    type: z.literal("thread.deleted"),
    chatId: ChatId,
    threadId: ThreadId,
    deletedAt: z.iso.datetime(),
  })
  .openapi("ThreadDeletedEvent");
export type ThreadDeletedEvent = z.infer<typeof ThreadDeletedEvent>;

export const ReactionClearedEvent = z
  .object({
    ...base,
    type: z.literal("reaction.cleared"),
    chatId: ChatId,
    messageId: MessageId,
    scope: z
      .discriminatedUnion("kind", [
        z
          .strictObject({ kind: z.literal("all") })
          .openapi("ReactionClearedScopeAll"),
        z
          .strictObject({ kind: z.literal("emoji"), reaction: z.string() })
          .openapi("ReactionClearedScopeEmoji"),
      ])
      .openapi("ReactionClearedScope"),
  })
  .openapi("ReactionClearedEvent");
export type ReactionClearedEvent = z.infer<typeof ReactionClearedEvent>;

/** Full state of one message's reactions, from a backfill or gap-healing read. */
export const ReactionsReplacedEvent = z
  .object({
    ...base,
    type: z.literal("reactions.replaced"),
    chatId: ChatId,
    messageId: MessageId,
    reactions: z.array(
      z.strictObject({
        participantId: ParticipantId,
        reaction: z.string(),
        display: Emoji.optional(),
      }),
    ),
  })
  .openapi("ReactionsReplacedEvent");
export type ReactionsReplacedEvent = z.infer<typeof ReactionsReplacedEvent>;

export const ParticipantScope = z
  .discriminatedUnion("kind", [
    z
      .strictObject({ kind: z.literal("platform") })
      .openapi("ParticipantScopePlatform"),
    z
      .strictObject({ kind: z.literal("workspace"), workspaceId: WorkspaceId })
      .openapi("ParticipantScopeWorkspace"),
  ])
  .openapi("ParticipantScope");
export type ParticipantScope = z.infer<typeof ParticipantScope>;

export const ParticipantUpsertedEvent = z
  .object({
    ...base,
    type: z.literal("participant.upserted"),
    participant: Participant,
    scope: ParticipantScope,
  })
  .openapi("ParticipantUpsertedEvent");
export type ParticipantUpsertedEvent = z.infer<typeof ParticipantUpsertedEvent>;

export const StandardEvent = z.discriminatedUnion("type", [
  ChatUpsertedEvent,
  MessageCreatedEvent,
  MessageEditedEvent,
  MessageDeletedEvent,
  ReactionAddedEvent,
  ReactionRemovedEvent,
  ReceiptReadEvent,
  ReceiptDeliveredEvent,
  TypingStartedEvent,
  TypingStoppedEvent,
  PresenceChangedEvent,
  GroupChangedEvent,
  ConnectionStatusEvent,
  WorkspaceUpsertedEvent,
  WorkspaceRemovedEvent,
  ChannelChangedEvent,
  ChatDeletedEvent,
  ThreadUpsertedEvent,
  ThreadDeletedEvent,
  ReactionClearedEvent,
  ReactionsReplacedEvent,
  ParticipantUpsertedEvent,
]);
export type StandardEvent = z.infer<typeof StandardEvent>;

/**
 * The chat an event refers to, for the "chat.upserted before any event naming the chat" rule:
 * `thread.upserted` names it inside its thread, and the workspace and participant events name
 * none. One switch here rather than `event.chatId` at every adapter's fan-out path, which stopped
 * compiling the moment events without a top-level chatId joined the union.
 */
export function chatIdOf(event: StandardEvent): ChatId | undefined {
  switch (event.type) {
    case "thread.upserted":
      return event.thread.chatId;
    case "workspace.upserted":
    case "workspace.removed":
    case "participant.upserted":
      return undefined;
    default:
      return event.chatId;
  }
}
