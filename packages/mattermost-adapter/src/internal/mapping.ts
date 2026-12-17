import type {
  Attachment,
  Chat,
  ChatAccess,
  ChatChannel,
  Emoji,
  MessageRegular,
  MessageSystem,
  Participant,
  ParticipantId,
  SystemAction,
  Workspace,
} from "@parole/standard";
import { PLATFORM } from "./config.js";
import type { ServerIds } from "./ids.js";
import type {
  MmChannel,
  MmFileInfo,
  MmPost,
  MmTeam,
  MmUser,
} from "./mmSchemas.js";

/**
 * Pure Mattermost → Parole conversions (spec §1, §5.3). Everything that needs the network (user
 * profiles, file infos, channel members, roles) is fetched by the caller first and handed in, so
 * every function here is a plain call in a test.
 */

export function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

export function displayNameOf(user: MmUser): string {
  if (user.nickname) {
    return user.nickname;
  }
  const full = `${user.first_name} ${user.last_name}`.trim();
  return full || user.username;
}

export function mapTeam(
  team: MmTeam,
  serverUrl: string,
  ids: ServerIds,
): Workspace {
  return {
    id: ids.workspace(team.id),
    platform: PLATFORM,
    name: team.display_name || team.name,
    url: `${serverUrl}/${team.name}`,
  };
}

export function mapUser(
  user: MmUser,
  serverUrl: string,
  ids: ServerIds,
): Participant {
  return {
    id: ids.participant(user.id),
    kind: user.is_bot ? "bot" : "person",
    displayName: displayNameOf(user),
    avatarUrl: `${serverUrl}/api/v4/users/${user.id}/image`,
  };
}

/** The other member of a D channel, from its `<uid>__<uid>` name; "me" for a DM with oneself. */
export function dmCounterpartId(channel: MmChannel, meId: string): string {
  const [a = "", b = ""] = channel.name.split("__");
  return a === meId ? b || meId : a;
}

/**
 * Everything a chat needs beyond the channel row. `canPost` is "me"'s `create_post` permission in
 * the channel (from its member roles); `memberIds` lists a G channel's members, `counterpart` a D
 * channel's other user.
 */
export interface ChatExtras {
  canPost: boolean;
  memberIds: string[];
  counterpart: MmUser | null;
}

export function channelAccess(
  channel: MmChannel,
  canPost: boolean,
): ChatAccess {
  const canSend = canPost && channel.delete_at === 0;
  return {
    state: "active",
    canSend,
    // Anyone who can post in a Mattermost channel can reply in its threads and start one.
    canSendInThreads: canSend,
    canReadHistory: true,
    canCreateThread: canSend,
  };
}

export function mapChannel(
  channel: MmChannel,
  extras: ChatExtras,
  ids: ServerIds,
): Chat {
  const id = ids.chat(channel.id);
  const lastMessageAt =
    channel.last_post_at > 0 ? toIso(channel.last_post_at) : undefined;
  const recency = lastMessageAt ? { lastMessageAt } : {};
  switch (channel.type) {
    case "D":
      return {
        kind: "dm",
        id,
        isGroup: false,
        participantIds: extras.counterpart
          ? [ids.participant(extras.counterpart.id)]
          : [],
        ...(extras.counterpart
          ? { name: displayNameOf(extras.counterpart) }
          : {}),
        ...recency,
      };
    case "G":
      return {
        kind: "group",
        id,
        isGroup: true,
        participantIds: extras.memberIds.map((userId) =>
          ids.participant(userId),
        ),
        ...(channel.display_name ? { name: channel.display_name } : {}),
        ...recency,
        platformKind: "G",
      };
    case "O":
    case "P":
      return mapTeamChannel(channel, extras, ids, recency);
  }
}

function mapTeamChannel(
  channel: MmChannel,
  extras: ChatExtras,
  ids: ServerIds,
  recency: { lastMessageAt?: string },
): ChatChannel {
  return {
    kind: "channel",
    id: ids.chat(channel.id),
    isGroup: true,
    participantIds: [],
    name: channel.display_name || channel.name,
    ...recency,
    workspaceId: ids.workspace(channel.team_id),
    platformKind: channel.type,
    visibility: channel.type === "O" ? "public" : "private",
    archived: channel.delete_at > 0,
    ...(channel.header ? { topic: channel.header } : {}),
    posting: { mode: "messages" },
    access: channelAccess(channel, extras.canPost),
  };
}

// --- text: mentions and channel links -------------------------------------------------------

// Mattermost usernames: lowercase letters, digits, `.`, `-`, `_`; a trailing `.` ends a sentence.
const MENTION = /(^|[^\w@~])@([a-z0-9][a-z0-9._-]*[a-z0-9_-]|[a-z0-9])/gi;
const CHANNEL_LINK = /(^|[^\w@~])~([a-z0-9][a-z0-9_-]*)/gi;
const SPECIAL_MENTIONS = ["channel", "here", "all"];

/** The `@username` tokens of a text, lowercased, special mentions excluded. */
export function mentionedUsernames(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(MENTION)) {
    const name = match[2]?.toLowerCase();
    if (name && !SPECIAL_MENTIONS.includes(name) && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

export interface TextLookups {
  /** By lowercased username. */
  userByUsername(username: string): MmUser | undefined;
  /** A channel's display name by its URL name, within the post's team. */
  channelDisplayName(name: string): string | undefined;
}

/**
 * Renders `@username` as `@<display name>` and `~channel-name` as `#<display name>`, and returns
 * the mentioned users in order of first appearance. Unknown names and `@channel`/`@here`/`@all`
 * stay literal and mention no one.
 */
export function renderText(
  text: string,
  lookups: TextLookups,
  ids: ServerIds,
): { text: string; mentions: ParticipantId[] } {
  const mentions: ParticipantId[] = [];
  const withUsers = text.replace(
    MENTION,
    (whole, lead: string, name: string) => {
      const user = lookups.userByUsername(name.toLowerCase());
      if (!user) {
        return whole;
      }
      const id = ids.participant(user.id);
      if (!mentions.includes(id)) {
        mentions.push(id);
      }
      return `${lead}@${displayNameOf(user)}`;
    },
  );
  const rendered = withUsers.replace(
    CHANNEL_LINK,
    (whole, lead: string, name: string) => {
      const display = lookups.channelDisplayName(name.toLowerCase());
      return display ? `${lead}#${display}` : whole;
    },
  );
  return { text: rendered, mentions };
}

// --- posts ----------------------------------------------------------------------------------

const integrationAttachment = (value: unknown): string[] => {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const parts: string[] = [];
  for (const key of ["pretext", "title", "text", "fallback"]) {
    const field: unknown = Reflect.get(value, key);
    if (typeof field === "string" && field && !parts.includes(field)) {
      parts.push(field);
    }
  }
  // fallback restates the others when present; keep it only when it is all there is.
  return parts.length > 1
    ? parts.filter((part) => part !== Reflect.get(value, "fallback"))
    : parts;
};

/** `message` plus the text of Slack-compatible `props.attachments` an integration posted (§5.3). */
export function postBodyText(post: MmPost): string {
  const attachments = post.props.attachments;
  const extra = Array.isArray(attachments)
    ? attachments.flatMap(integrationAttachment)
    : [];
  return [post.message, ...extra].filter((part) => part !== "").join("\n");
}

function propString(post: MmPost, key: string): string | undefined {
  const value = post.props[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function isSystemPost(post: MmPost): boolean {
  return post.type.startsWith("system_");
}

export function mapAttachment(file: MmFileInfo, ids: ServerIds): Attachment {
  return {
    id: ids.attachment(file.id),
    filename: file.name,
    mimeType: file.mime_type,
    sizeBytes: file.size,
  };
}

export function mapRegularPost(
  post: MmPost,
  files: MmFileInfo[],
  lookups: TextLookups,
  ids: ServerIds,
): MessageRegular {
  const { text, mentions } = renderText(postBodyText(post), lookups, ids);
  const overrideName = propString(post, "override_username");
  const overrideIcon = propString(post, "override_icon_url");
  return {
    kind: "regular",
    id: ids.message(post.id),
    chatId: ids.chat(post.channel_id),
    // A webhook or bot override changes the shown name only; the sender stays the owner user.
    senderId: ids.participant(post.user_id),
    text,
    attachments: files.map((file) => mapAttachment(file, ids)),
    sentAt: toIso(post.create_at),
    platform: PLATFORM,
    ...(post.root_id
      ? { thread: { id: ids.thread(post.root_id), alsoInChannel: false } }
      : {}),
    mentions,
    ...(post.edit_at > 0 ? { editedAt: toIso(post.edit_at) } : {}),
    ...(overrideName
      ? {
          senderDisplay: {
            name: overrideName,
            ...(overrideIcon ? { avatarUrl: overrideIcon } : {}),
          },
        }
      : {}),
  };
}

/**
 * What a system post means for chat state, published BEFORE its `MessageSystem` (contract
 * ordering rule 3). `group` is a `group.changed`, `channel` a `channel.changed` patch (channels
 * only: a D/G rename is a `group.changed name_changed`).
 */
export type SystemStateChange =
  | {
      kind: "group";
      changeType:
        | "participant_added"
        | "participant_removed"
        | "participant_left"
        | "name_changed";
      details: Record<string, unknown>;
    }
  | {
      kind: "channel";
      changes: { name?: string; topic?: string | null; archived?: boolean };
    }
  | null;

export interface MappedSystemPost {
  message: MessageSystem;
  state: SystemStateChange;
}

interface SystemBuild {
  action: SystemAction;
  state: SystemStateChange;
}

interface SystemContext {
  post: MmPost;
  channel: MmChannel;
  isChannel: boolean;
  ids: ServerIds;
  /** The user a prop names, else the actor. */
  user: (prop: string | undefined) => ParticipantId;
}

function groupState(
  changeType:
    | "participant_added"
    | "participant_removed"
    | "participant_left"
    | "name_changed",
  details: Record<string, unknown>,
): SystemStateChange {
  return { kind: "group", changeType, details };
}

function participantBuild(
  action:
    | "participant_joined"
    | "participant_left"
    | "participant_added"
    | "participant_removed",
  changeType: "participant_added" | "participant_removed" | "participant_left",
  prop: string | undefined,
): (context: SystemContext) => SystemBuild {
  return (context) => {
    const participantId = context.user(
      prop ? propString(context.post, prop) : undefined,
    );
    return {
      action: { action, participantId },
      state: groupState(changeType, { participantId }),
    };
  };
}

const SYSTEM_BUILDERS: Record<string, (context: SystemContext) => SystemBuild> =
  {
    system_join_channel: participantBuild(
      "participant_joined",
      "participant_added",
      undefined,
    ),
    system_leave_channel: participantBuild(
      "participant_left",
      "participant_left",
      undefined,
    ),
    system_add_to_channel: participantBuild(
      "participant_added",
      "participant_added",
      "addedUserId",
    ),
    system_remove_from_channel: participantBuild(
      "participant_removed",
      "participant_removed",
      "removedUserId",
    ),
    system_displayname_change: ({ post, channel, isChannel }) => {
      const name = propString(post, "new_displayname") ?? channel.display_name;
      return {
        action: { action: "name_changed", name },
        state: isChannel
          ? { kind: "channel", changes: { name } }
          : groupState("name_changed", { name }),
      };
    },
    system_header_change: ({ post, channel, isChannel }) => {
      const topic =
        typeof post.props.new_header === "string"
          ? post.props.new_header
          : channel.header;
      return {
        action: { action: "topic_changed", topic },
        state: isChannel
          ? { kind: "channel", changes: { topic: topic === "" ? null : topic } }
          : null,
      };
    },
    system_channel_deleted: ({ post, isChannel }) => ({
      action: { action: "other", platformType: post.type },
      state: isChannel
        ? { kind: "channel", changes: { archived: true } }
        : null,
    }),
    system_channel_restored: ({ post, isChannel }) => ({
      action: { action: "other", platformType: post.type },
      state: isChannel
        ? { kind: "channel", changes: { archived: false } }
        : null,
    }),
  };

export function mapSystemPost(
  post: MmPost,
  channel: MmChannel,
  ids: ServerIds,
): MappedSystemPost {
  const actor = ids.participant(post.user_id);
  const context: SystemContext = {
    post,
    channel,
    isChannel: channel.type === "O" || channel.type === "P",
    ids,
    user: (prop) => (prop ? ids.participant(prop) : actor),
  };
  const build = SYSTEM_BUILDERS[post.type]?.(context) ?? {
    action: { action: "other", platformType: post.type } satisfies SystemAction,
    state: null,
  };
  return {
    message: {
      kind: "system",
      id: ids.message(post.id),
      chatId: ids.chat(post.channel_id),
      senderId: actor,
      // Mattermost fills `message` with the rendered line ("alice joined the channel.").
      text: post.message,
      attachments: [],
      sentAt: toIso(post.create_at),
      platform: PLATFORM,
      ...(post.root_id
        ? { thread: { id: ids.thread(post.root_id), alsoInChannel: false } }
        : {}),
      action: build.action,
    },
    state: build.state,
  };
}

// --- reactions and presence -----------------------------------------------------------------

/** `imageUrl` set when the name is a server custom emoji, else a standard shortcode. */
export function emojiDisplay(
  name: string,
  customImageUrl: string | null,
): Emoji {
  return customImageUrl
    ? { kind: "custom", name, imageUrl: customImageUrl }
    : { kind: "shortcode", name };
}

/** `away` and `dnd` still mean the user is connected; the contract has online/offline only. */
export function presenceStatus(status: string): "online" | "offline" {
  return status === "offline" ? "offline" : "online";
}
