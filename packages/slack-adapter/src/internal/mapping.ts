import type {
  Attachment,
  Chat,
  ChatAccess,
  Emoji,
  Message,
  MessageRegular,
  MessageThread,
  Participant,
  ParticipantId,
  SystemAction,
  ThreadReplyChain,
  Workspace,
} from "@parole/standard";
import { renderSlackText } from "./render.js";
import { SlackIds, tsToIso } from "./slackIds.js";
import type {
  SlackChannel,
  SlackFile,
  SlackMessage,
  SlackTeam,
  SlackUser,
} from "./slackTypes.js";

const DEFAULT_MIME_TYPE = "application/octet-stream";

/** Subtypes that are a person's (or a bot's) message, published as `MessageRegular`. */
const REGULAR_SUBTYPES = new Set([
  "file_share",
  "thread_broadcast",
  "me_message",
  "bot_message",
]);

/** Subtypes that describe another message (edit, delete, reply notice), never a timeline entry. */
const META_SUBTYPES = new Set([
  "message_changed",
  "message_deleted",
  "message_replied",
]);

export type MessageClass = "regular" | "system" | "meta" | "tombstone";

export function classifyMessage(message: SlackMessage): MessageClass {
  const { subtype } = message;
  if (subtype === undefined || REGULAR_SUBTYPES.has(subtype)) {
    return "regular";
  }
  if (subtype === "tombstone") {
    return "tombstone";
  }
  return META_SUBTYPES.has(subtype) ? "meta" : "system";
}

/** What a mapper may look up; every value is already resolved, so mapping stays synchronous. */
export interface MappingContext {
  ids: SlackIds;
  userName(userId: string): string | undefined;
  channelName(slackChannelId: string): string | undefined;
}

export function mapTeam(team: SlackTeam): Workspace {
  return {
    id: SlackIds.workspace(team.id),
    platform: "slack",
    name: team.name,
    ...(team.domain ? { url: `https://${team.domain}.slack.com` } : {}),
    ...(team.icon?.image_132 ? { iconUrl: team.icon.image_132 } : {}),
  };
}

export function mapUser(user: SlackUser): Participant {
  const displayName =
    user.profile?.display_name ||
    user.profile?.real_name ||
    user.real_name ||
    user.name;
  return {
    id: SlackIds.user(user.id),
    kind: user.is_bot ? "bot" : "person",
    ...(displayName ? { displayName } : {}),
    ...(user.profile?.image_192 ? { avatarUrl: user.profile.image_192 } : {}),
  };
}

/** Slack exposes no reliable "can I post" field, so a visible channel starts fully writable (slack.md §2). */
export function activeAccess(canSend = true): ChatAccess {
  return {
    state: "active",
    canSend,
    canSendInThreads: canSend,
    canReadHistory: true,
    canCreateThread: canSend,
  };
}

export function lostAccess(since: string): ChatAccess {
  return { state: "lost", since };
}

export interface ChannelContext {
  ids: SlackIds;
  teamId: string;
  /** conversations.members, for a DM or group DM. */
  memberUserIds: string[];
}

export function mapChannel(channel: SlackChannel, ctx: ChannelContext): Chat {
  const id = ctx.ids.chat(channel.id);
  const workspaceId = SlackIds.workspace(ctx.teamId);
  const participantIds = ctx.memberUserIds.map(SlackIds.user);
  if (channel.is_im) {
    return {
      kind: "dm",
      id,
      isGroup: false,
      participantIds,
      workspaceId,
    };
  }
  if (channel.is_mpim) {
    return {
      kind: "group",
      id,
      isGroup: true,
      participantIds,
      platformKind: "mpim",
      workspaceId,
      ...(channel.name ? { name: channel.name } : {}),
    };
  }
  const isPrivate = channel.is_private === true || channel.is_group === true;
  return {
    kind: "channel",
    id,
    isGroup: true,
    participantIds: [],
    name: channel.name ?? channel.id,
    workspaceId,
    platformKind: isPrivate ? "private_channel" : "public_channel",
    visibility: isPrivate ? "private" : "public",
    archived: channel.is_archived === true,
    ...(channel.topic?.value ? { topic: channel.topic.value } : {}),
    ...(channel.num_members !== undefined
      ? { memberCount: channel.num_members }
      : {}),
    posting: { mode: "messages" },
    access: activeAccess(),
  };
}

export function mapFile(file: SlackFile): Attachment {
  return {
    id: SlackIds.attachment(file.id),
    filename: file.name ?? file.id,
    mimeType: file.mimetype ?? DEFAULT_MIME_TYPE,
    ...(file.size !== undefined ? { sizeBytes: file.size } : {}),
  };
}

export function senderOf(message: SlackMessage): ParticipantId {
  if (message.user) {
    return SlackIds.user(message.user);
  }
  if (message.bot_id) {
    return SlackIds.bot(message.bot_id);
  }
  return SlackIds.user("USLACKBOT");
}

/** True for a thread reply; a root (thread_ts === ts) and a plain message are not. */
export function isReply(message: SlackMessage): boolean {
  return message.thread_ts !== undefined && message.thread_ts !== message.ts;
}

/** True for a message that roots a thread with at least one reply. */
export function isThreadRoot(message: SlackMessage): boolean {
  return message.thread_ts === message.ts && (message.reply_count ?? 0) > 0;
}

function threadOf(
  slackChannelId: string,
  message: SlackMessage,
  ids: SlackIds,
): MessageThread | undefined {
  if (!isReply(message) || message.thread_ts === undefined) {
    return undefined;
  }
  return {
    id: ids.thread(slackChannelId, message.thread_ts),
    alsoInChannel: message.subtype === "thread_broadcast",
  };
}

export function mapRegular(
  slackChannelId: string,
  message: SlackMessage,
  ctx: MappingContext,
): MessageRegular {
  const rendered = renderSlackText(message.text ?? "", ctx);
  const thread = threadOf(slackChannelId, message, ctx.ids);
  const avatarUrl =
    message.icons?.image_48 ??
    message.icons?.image_72 ??
    message.icons?.image_36;
  return {
    kind: "regular",
    id: ctx.ids.message(slackChannelId, message.ts),
    chatId: ctx.ids.chat(slackChannelId),
    senderId: senderOf(message),
    text: rendered.text,
    attachments: (message.files ?? []).map(mapFile),
    sentAt: tsToIso(message.ts),
    platform: "slack",
    mentions: rendered.mentionedUserIds.map(SlackIds.user),
    ...(thread ? { thread } : {}),
    ...(message.edited ? { editedAt: tsToIso(message.edited.ts) } : {}),
    ...(message.username
      ? {
          senderDisplay: {
            name: message.username,
            ...(avatarUrl ? { avatarUrl } : {}),
          },
        }
      : {}),
  };
}

export function systemActionOf(
  slackChannelId: string,
  message: SlackMessage,
  ids: SlackIds,
): SystemAction {
  const actor = senderOf(message);
  switch (message.subtype) {
    case "channel_join":
    case "group_join":
      return { action: "participant_joined", participantId: actor };
    case "channel_leave":
    case "group_leave":
      return { action: "participant_left", participantId: actor };
    case "channel_topic":
      return { action: "topic_changed", topic: message.topic ?? "" };
    case "channel_purpose":
      return { action: "topic_changed", topic: message.purpose ?? "" };
    case "channel_name":
      return { action: "name_changed", name: message.name ?? "" };
    case "pinned_item":
      return message.item?.ts
        ? {
            action: "message_pinned",
            messageId: ids.message(slackChannelId, message.item.ts),
          }
        : { action: "other", platformType: "pinned_item" };
    default:
      return { action: "other", platformType: message.subtype ?? "unknown" };
  }
}

export function mapSystem(
  slackChannelId: string,
  message: SlackMessage,
  ctx: MappingContext,
): Message {
  const thread = threadOf(slackChannelId, message, ctx.ids);
  return {
    kind: "system",
    id: ctx.ids.message(slackChannelId, message.ts),
    chatId: ctx.ids.chat(slackChannelId),
    senderId: senderOf(message),
    // Slack already renders the sentence ("<@U1> has joined the channel"); only its markup changes.
    text: renderSlackText(message.text ?? "", ctx).text,
    attachments: [],
    sentAt: tsToIso(message.ts),
    platform: "slack",
    ...(thread ? { thread } : {}),
    action: systemActionOf(slackChannelId, message, ctx.ids),
  };
}

/** A timeline message, or null for one that only describes another (edit, delete, tombstone). */
export function mapMessage(
  slackChannelId: string,
  message: SlackMessage,
  ctx: MappingContext,
): Message | null {
  switch (classifyMessage(message)) {
    case "regular":
      return mapRegular(slackChannelId, message, ctx);
    case "system":
      return mapSystem(slackChannelId, message, ctx);
    default:
      return null;
  }
}

export function mapThread(
  slackChannelId: string,
  root: SlackMessage,
  ids: SlackIds,
): ThreadReplyChain {
  const threadTs = root.thread_ts ?? root.ts;
  return {
    kind: "reply_chain",
    id: ids.thread(slackChannelId, threadTs),
    chatId: ids.chat(slackChannelId),
    rootMessageId: ids.message(slackChannelId, threadTs),
    ...(root.reply_count !== undefined ? { replyCount: root.reply_count } : {}),
    ...(root.latest_reply ? { lastReplyAt: tsToIso(root.latest_reply) } : {}),
  };
}

/**
 * `emoji.list` maps a custom emoji to its image URL or to `alias:<other>`. A standard emoji is
 * absent from it and keeps its shortcode: Slack gives no shortcode -> unicode table to apps.
 */
export function reactionDisplay(
  reaction: string,
  customEmoji: Record<string, string>,
): Emoji {
  const [base = reaction] = reaction.split("::", 1);
  let value = customEmoji[base];
  for (let hops = 0; value?.startsWith("alias:") && hops < 5; hops += 1) {
    value = customEmoji[value.slice("alias:".length)];
  }
  if (value === undefined) {
    return { kind: "shortcode", name: reaction };
  }
  return { kind: "custom", name: base, imageUrl: value };
}

export interface ReactionEntry {
  participantId: ParticipantId;
  reaction: string;
  display: Emoji;
}

/**
 * A message's current reactions, or null when Slack truncated a reactor list (`count` above the
 * listed users): a partial set published as full state would delete real reactions.
 */
export function mapReactions(
  message: SlackMessage,
  customEmoji: Record<string, string>,
): ReactionEntry[] | null {
  const entries: ReactionEntry[] = [];
  for (const reaction of message.reactions ?? []) {
    const users = reaction.users ?? [];
    if (users.length < reaction.count) {
      return null;
    }
    const display = reactionDisplay(reaction.name, customEmoji);
    for (const user of users) {
      entries.push({
        participantId: SlackIds.user(user),
        reaction: reaction.name,
        display,
      });
    }
  }
  return entries;
}
