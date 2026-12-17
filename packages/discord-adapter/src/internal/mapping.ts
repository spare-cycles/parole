import type {
  Attachment,
  ChannelPosting,
  ChatAccess,
  ChatChannel,
  ChatDm,
  Emoji,
  MessageRegular,
  MessageSystem,
  Participant,
  SystemAction,
  ThreadAccess,
  ThreadNamed,
  ThreadRoot,
  Workspace,
} from "@parole/standard";
import {
  type APIAttachment,
  type APIDMChannel,
  type APIGuildForumChannel,
  type APIGuildMediaChannel,
  type APIMessageReference,
  type APIPartialEmoji,
  type APIThreadChannel,
  type APIUser,
  type APIUserWithMember,
  ChannelType,
  type GatewayMessageCreateDispatchData,
  MessageReferenceType,
  MessageType,
  PermissionFlagsBits,
} from "discord-api-types/v10";
import {
  attachmentIdOf,
  chatIdOf,
  messageIdOf,
  PLATFORM,
  threadIdOf,
  userIdOf,
  webhookIdOf,
  workspaceIdOf,
} from "./discordIds.js";
import type { BridgedGuildChannel, GuildRecord } from "./guildDirectory.js";
import { everyoneCanView, has } from "./permissions.js";
import { snowflakeToIso } from "./snowflake.js";

const CDN = "https://cdn.discordapp.com";
const DEFAULT_MIME_TYPE = "application/octet-stream";

/**
 * A message as the adapter receives it: a gateway MESSAGE_CREATE/UPDATE (which carries `member` and
 * mentions with their members) or a REST history entry (which carries neither).
 */
export type DiscordMessage = Omit<
  GatewayMessageCreateDispatchData,
  "member" | "mentions"
> &
  Partial<Pick<GatewayMessageCreateDispatchData, "member">> & {
    mentions: APIUserWithMember[];
  };

export function mapWorkspace(guild: GuildRecord): Workspace {
  return {
    id: workspaceIdOf(guild.id),
    platform: PLATFORM,
    name: guild.name,
    ...(guild.icon
      ? { iconUrl: `${CDN}/icons/${guild.id}/${guild.icon}.png` }
      : {}),
  };
}

const PLATFORM_KIND: Record<BridgedGuildChannel["type"], string> = {
  [ChannelType.GuildText]: "text",
  [ChannelType.GuildAnnouncement]: "announcement",
  [ChannelType.GuildVoice]: "voice",
  [ChannelType.GuildStageVoice]: "voice",
  [ChannelType.GuildForum]: "forum",
  [ChannelType.GuildMedia]: "media",
};

function isThreadsOnly(
  channel: BridgedGuildChannel,
): channel is APIGuildForumChannel | APIGuildMediaChannel {
  return (
    channel.type === ChannelType.GuildForum ||
    channel.type === ChannelType.GuildMedia
  );
}

export function mapPosting(channel: BridgedGuildChannel): ChannelPosting {
  if (!isThreadsOnly(channel)) {
    return { mode: "messages" };
  }
  // A media channel is "similar to GUILD_FORUM" and still in development: treated as a forum.
  return {
    mode: "threads_only",
    requiresTitle: true,
    availableTags: channel.available_tags.map((tag) => tag.name),
  };
}

/**
 * The bot's rights in a channel from its resolved permission bits (spec §5). Without VIEW_CHANNEL
 * Discord stops sending the channel's events: that is access loss, never a deletion.
 */
export function mapChatAccess(
  channel: BridgedGuildChannel,
  permissions: bigint,
  now: string,
): ChatAccess {
  if (!has(permissions, PermissionFlagsBits.ViewChannel)) {
    return { state: "lost", since: now };
  }
  const canSend = has(permissions, PermissionFlagsBits.SendMessages);
  return {
    state: "active",
    // A forum takes no plain messages: what SEND_MESSAGES grants there is creating a post.
    canSend: canSend && !isThreadsOnly(channel),
    canSendInThreads: has(
      permissions,
      PermissionFlagsBits.SendMessagesInThreads,
    ),
    canReadHistory: has(permissions, PermissionFlagsBits.ReadMessageHistory),
    canCreateThread: isThreadsOnly(channel)
      ? canSend
      : has(permissions, PermissionFlagsBits.CreatePublicThreads),
  };
}

export function mapChannel(options: {
  channel: BridgedGuildChannel;
  guild: GuildRecord;
  categoryName: string | undefined;
  access: ChatAccess;
}): ChatChannel {
  const { channel, guild, categoryName, access } = options;
  const topic = "topic" in channel ? channel.topic : null;
  return {
    kind: "channel",
    id: chatIdOf(channel.id),
    isGroup: true,
    participantIds: [],
    name: channel.name,
    ...(channel.last_message_id
      ? { lastMessageAt: snowflakeToIso(channel.last_message_id) }
      : {}),
    workspaceId: workspaceIdOf(guild.id),
    platformKind: PLATFORM_KIND[channel.type],
    visibility: everyoneCanView(
      guild.id,
      guild.roles,
      channel.permission_overwrites ?? [],
    )
      ? "public"
      : "private",
    // Discord has no archived channels: a channel is live until CHANNEL_DELETE.
    archived: false,
    ...(topic ? { topic } : {}),
    ...(channel.parent_id && categoryName !== undefined
      ? { category: { id: channel.parent_id, name: categoryName } }
      : {}),
    posting: mapPosting(channel),
    access,
  };
}

export function displayNameOf(user: APIUser, nick?: string | null): string {
  return nick ?? user.global_name ?? user.username;
}

export function mapDm(channel: APIDMChannel): ChatDm {
  const recipients = channel.recipients ?? [];
  const first = recipients[0];
  return {
    kind: "dm",
    id: chatIdOf(channel.id),
    isGroup: false,
    participantIds: recipients.map((user) => userIdOf(user.id)),
    ...(first ? { name: displayNameOf(first) } : {}),
    ...(channel.last_message_id
      ? { lastMessageAt: snowflakeToIso(channel.last_message_id) }
      : {}),
  };
}

/**
 * Where a thread's root lives (spec §3.2). A forum or media post's root is its own first message,
 * whose id equals the thread id; otherwise the caller says whether the parent channel holds a
 * message with the thread's id (a message-started thread) or not (a standalone thread).
 */
export function mapThreadRoot(options: {
  thread: APIThreadChannel;
  parent: BridgedGuildChannel | undefined;
  startedFromMessage: boolean;
}): ThreadRoot {
  const { thread, parent, startedFromMessage } = options;
  if (parent && isThreadsOnly(parent)) {
    const tagNames = new Map(
      parent.available_tags.map((tag) => [tag.id, tag.name]),
    );
    return {
      placement: "thread",
      messageId: messageIdOf(thread.id),
      tags: (thread.applied_tags ?? []).flatMap((id) => {
        const name = tagNames.get(id);
        return name === undefined ? [] : [name];
      }),
    };
  }
  return startedFromMessage
    ? { placement: "chat", messageId: messageIdOf(thread.id) }
    : { placement: "none" };
}

/**
 * A locked thread refuses sends from members without MANAGE_THREADS, which a client cannot see, so
 * a locked thread publishes its own access; an unlocked one omits it and inherits the chat's
 * `canSendInThreads` (spec §3.4).
 */
export function mapThreadAccess(
  thread: APIThreadChannel,
  permissions: bigint | undefined,
): ThreadAccess | undefined {
  if (!thread.thread_metadata?.locked) {
    return undefined;
  }
  const canManage =
    permissions !== undefined &&
    has(permissions, PermissionFlagsBits.ManageThreads);
  const canSend =
    permissions !== undefined &&
    has(permissions, PermissionFlagsBits.SendMessagesInThreads);
  return { state: "active", canSend: canSend && canManage };
}

export function mapThread(options: {
  thread: APIThreadChannel;
  parentId: string;
  root: ThreadRoot;
  access: ThreadAccess | undefined;
}): ThreadNamed {
  const { thread, parentId, root, access } = options;
  const metadata = thread.thread_metadata;
  return {
    kind: "named",
    id: threadIdOf(thread.id),
    chatId: chatIdOf(parentId),
    title: thread.name,
    root,
    visibility:
      thread.type === ChannelType.PrivateThread ? "private" : "public",
    archive: metadata?.archived
      ? { state: "archived", at: metadata.archive_timestamp }
      : { state: "open" },
    locked: metadata?.locked ?? false,
    // Threads created before 2022-01-09 have no create_timestamp; the snowflake carries the time.
    createdAt: metadata?.create_timestamp ?? snowflakeToIso(thread.id),
    ...(thread.message_count === undefined
      ? {}
      : { replyCount: thread.message_count }),
    ...(thread.last_message_id
      ? { lastReplyAt: snowflakeToIso(thread.last_message_id) }
      : {}),
    ...(access ? { access } : {}),
  };
}

/** `name:id` for a custom emoji, the unicode character itself otherwise (spec §6). */
export function reactionKeyOf(emoji: APIPartialEmoji): string {
  return emoji.id ? `${emoji.name ?? ""}:${emoji.id}` : (emoji.name ?? "");
}

export function emojiDisplayOf(emoji: APIPartialEmoji): Emoji {
  if (!emoji.id) {
    return { kind: "unicode", value: emoji.name ?? "" };
  }
  return {
    kind: "custom",
    name: emoji.name ?? "",
    imageUrl: `${CDN}/emojis/${emoji.id}.${emoji.animated ? "gif" : "png"}`,
  };
}

export function mapParticipant(
  user: APIUser,
  nick?: string | null,
): Participant {
  return {
    id: userIdOf(user.id),
    kind: user.bot ? "bot" : "person",
    displayName: displayNameOf(user, nick),
    ...(user.avatar
      ? { avatarUrl: `${CDN}/avatars/${user.id}/${user.avatar}.png` }
      : {}),
  };
}

/** Names the text renderer resolves markup against. Missing entries render the raw id. */
export interface TextLookups {
  channelName(channelId: string): string | undefined;
  roleName(roleId: string): string | undefined;
}

const MARKUP =
  /<@!?(\d+)>|<@&(\d+)>|<#(\d+)>|<a?:(\w+):\d+>|<\/([\w -]+):\d+>|<t:(-?\d+)(?::[tTdDfFR])?>/g;
const MS_PER_SECOND = 1000;

/**
 * Discord markup → readable plain text (contract §4.6): `<@id>` → `@<display name>` (the id joins
 * `mentions`, in order of first appearance), `<#id>` → `#<name>`, `<@&id>` → `@<role>`, custom
 * emoji → `:name:`, slash-command mentions → `/name`, timestamps → ISO.
 */
export function renderText(
  message: DiscordMessage,
  lookups: TextLookups,
): { text: string; mentions: string[] } {
  const users = new Map(message.mentions.map((user) => [user.id, user]));
  const mentions: string[] = [];
  const text = message.content.replace(
    MARKUP,
    (whole, user, role, channel, emoji, command, timestamp) => {
      if (user) {
        if (!mentions.includes(user)) {
          mentions.push(user);
        }
        return `@${userLabel(users.get(user), user)}`;
      }
      const other = renderOtherMarkup(
        { role, channel, emoji, command, timestamp },
        lookups,
      );
      return other ?? whole;
    },
  );
  return { text, mentions };
}

function userLabel(known: APIUserWithMember | undefined, id: string): string {
  return known ? displayNameOf(known, known.member?.nick) : id;
}

interface OtherMarkup {
  role?: string;
  channel?: string;
  emoji?: string;
  command?: string;
  timestamp?: string;
}

function renderOtherMarkup(
  markup: OtherMarkup,
  lookups: TextLookups,
): string | null {
  if (markup.role) {
    return `@${lookups.roleName(markup.role) ?? markup.role}`;
  }
  if (markup.channel) {
    return `#${lookups.channelName(markup.channel) ?? markup.channel}`;
  }
  if (markup.emoji) {
    return `:${markup.emoji}:`;
  }
  if (markup.command) {
    return `/${markup.command}`;
  }
  if (markup.timestamp) {
    return new Date(Number(markup.timestamp) * MS_PER_SECOND).toISOString();
  }
  return null;
}

function mapAttachment(
  channelId: string,
  messageId: string,
  attachment: APIAttachment,
): Attachment {
  return {
    id: attachmentIdOf(channelId, messageId, attachment.id),
    filename: attachment.filename,
    mimeType: attachment.content_type ?? DEFAULT_MIME_TYPE,
    sizeBytes: attachment.size,
  };
}

/** Where a message lives in Parole: its chat (the parent channel for a thread) and its thread. */
export interface MessageLocation {
  chatChannelId: string;
  threadChannelId: string | null;
}

function isReply(reference: APIMessageReference | undefined): boolean {
  return (
    reference !== undefined &&
    (reference.type ?? MessageReferenceType.Default) ===
      MessageReferenceType.Default
  );
}

function systemActionOf(
  message: DiscordMessage,
): { action: SystemAction; verb: string } | null {
  const actor = message.author;
  const target = message.mentions[0];
  switch (message.type) {
    case MessageType.UserJoin:
      return {
        action: {
          action: "participant_joined",
          participantId: userIdOf(actor.id),
        },
        verb: "joined the server",
      };
    case MessageType.RecipientAdd:
      return target
        ? {
            action: {
              action: "participant_added",
              participantId: userIdOf(target.id),
            },
            verb: `added ${displayNameOf(target, target.member?.nick)} to the thread`,
          }
        : null;
    case MessageType.RecipientRemove:
      return target
        ? {
            action: {
              action: "participant_removed",
              participantId: userIdOf(target.id),
            },
            verb: `removed ${displayNameOf(target, target.member?.nick)} from the thread`,
          }
        : null;
    case MessageType.ChannelNameChange:
      return {
        action: { action: "name_changed", name: message.content },
        verb: `changed the channel name to ${message.content}`,
      };
    case MessageType.ChannelPinnedMessage: {
      const pinned = message.message_reference?.message_id;
      return pinned
        ? {
            action: {
              action: "message_pinned",
              messageId: messageIdOf(pinned),
            },
            verb: "pinned a message",
          }
        : null;
    }
    case MessageType.ThreadCreated: {
      const thread = message.message_reference?.channel_id;
      return thread
        ? {
            action: { action: "thread_started", threadId: threadIdOf(thread) },
            verb: `started a thread: ${message.content}`,
          }
        : null;
    }
    default:
      return null;
  }
}

function otherSystemAction(type: MessageType): {
  action: SystemAction;
  verb: string;
} {
  const platformType = MessageType[type] ?? `TYPE_${type}`;
  return {
    action: { action: "other", platformType },
    verb: `posted a ${platformType} event`,
  };
}

const REGULAR_TYPES = new Set<MessageType>([
  MessageType.Default,
  MessageType.Reply,
]);

/**
 * One Discord message → the contract (spec §6). `DEFAULT` and `REPLY` are `MessageRegular`;
 * `THREAD_STARTER_MESSAGE` is a pointer to a root named by `ThreadNamed.root` instead, so it maps
 * to nothing; every other type is a `MessageSystem` with the rendered line as `text`.
 */
export function mapMessage(
  message: DiscordMessage,
  location: MessageLocation,
  lookups: TextLookups,
): MessageRegular | MessageSystem | null {
  if (message.type === MessageType.ThreadStarterMessage) {
    return null;
  }
  const common = {
    id: messageIdOf(message.id),
    chatId: chatIdOf(location.chatChannelId),
    sentAt: message.timestamp,
    platform: PLATFORM,
    ...(location.threadChannelId
      ? {
          thread: {
            id: threadIdOf(location.threadChannelId),
            // Discord has no "also send to channel".
            alsoInChannel: false,
          },
        }
      : {}),
  };
  const senderId = message.webhook_id
    ? webhookIdOf(message.webhook_id)
    : userIdOf(message.author.id);

  if (!REGULAR_TYPES.has(message.type)) {
    const system = systemActionOf(message) ?? otherSystemAction(message.type);
    const actorName = displayNameOf(message.author, message.member?.nick);
    return {
      kind: "system",
      ...common,
      senderId,
      text: `${actorName} ${system.verb}`,
      attachments: [],
      action: system.action,
    };
  }

  const { text, mentions } = renderText(message, lookups);
  const replyTo = message.message_reference?.message_id;
  return {
    kind: "regular",
    ...common,
    senderId,
    text,
    attachments: message.attachments.map((attachment) =>
      mapAttachment(message.channel_id, message.id, attachment),
    ),
    ...(replyTo && isReply(message.message_reference)
      ? { replyToId: messageIdOf(replyTo) }
      : {}),
    mentions: mentions.map(userIdOf),
    ...(message.edited_timestamp ? { editedAt: message.edited_timestamp } : {}),
    // A webhook posts many names under one id; the per-message name wins over any profile.
    ...(message.webhook_id
      ? {
          senderDisplay: {
            name: message.author.username,
            ...(message.author.avatar
              ? {
                  avatarUrl: `${CDN}/avatars/${message.author.id}/${message.author.avatar}.png`,
                }
              : {}),
          },
        }
      : {}),
  };
}
