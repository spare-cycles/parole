import {
  type APIAttachment,
  type APIGuildCategoryChannel,
  type APIGuildForumChannel,
  type APIMessage,
  type APIOverwrite,
  type APIRole,
  type APITextChannel,
  type APIThreadChannel,
  type APIUser,
  ChannelType,
  MessageType,
  OverwriteType,
  PermissionFlagsBits,
  ThreadAutoArchiveDuration,
} from "discord-api-types/v10";

// Payloads in the shape Discord documents (API v10 "Channel", "Message" and "Guild" topics), with
// ids of real snowflake magnitude. They are written from the documentation, not captured from a
// live bot; the README's live-run list says so.

export const GUILD_ID = "81384788765712384";
export const BOT_ID = "900000000000000001";
export const OWNER_ID = "900000000000000002";
export const ALICE_ID = "900000000000000003";
export const BOT_ROLE_ID = "81384788765712385";
export const CATEGORY_ID = "100000000000000001";
export const TEXT_ID = "100000000000000002";
export const FORUM_ID = "100000000000000003";

const DISCORD_EPOCH_MS = 1_420_070_400_000n;
// 2026-12-10T12:00:00Z, so a fixture sits inside the 90-day window of the tests' fixed clock.
const BASE = (1_796_904_000_000n - DISCORD_EPOCH_MS) << 22n;

/** A snowflake `offset` seconds after a fixed base time; ids sort by offset. */
export function snowflake(offset: number): string {
  return (BASE + (BigInt(offset * 1000) << 22n)).toString();
}

export function snowflakeIso(id: string): string {
  return new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS)).toISOString();
}

export const alice: APIUser = {
  id: ALICE_ID,
  username: "alice",
  discriminator: "0",
  global_name: "Alice",
  avatar: "a1b2",
};

export const bot: APIUser = {
  id: BOT_ID,
  username: "parole",
  discriminator: "0",
  global_name: null,
  avatar: null,
  bot: true,
};

const EVERYONE_PERMISSIONS =
  PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.SendMessagesInThreads |
  PermissionFlagsBits.CreatePublicThreads;

export const roles: APIRole[] = [
  {
    id: GUILD_ID,
    name: "@everyone",
    permissions: EVERYONE_PERMISSIONS.toString(),
    position: 0,
    color: 0,
    hoist: false,
    managed: false,
    mentionable: false,
    flags: 0,
    colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
  },
  {
    id: BOT_ROLE_ID,
    name: "parole",
    permissions: "0",
    position: 1,
    color: 0,
    hoist: false,
    managed: true,
    mentionable: false,
    flags: 0,
    colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
  },
];

export const category: APIGuildCategoryChannel = {
  id: CATEGORY_ID,
  type: ChannelType.GuildCategory,
  name: "Engineering",
  position: 0,
};

export function textChannel(
  overrides: Partial<APITextChannel> = {},
): APITextChannel {
  return {
    id: TEXT_ID,
    type: ChannelType.GuildText,
    name: "general",
    position: 1,
    parent_id: CATEGORY_ID,
    topic: "Day to day",
    permission_overwrites: [],
    last_message_id: snowflake(50),
    ...overrides,
  };
}

export const forumChannel: APIGuildForumChannel = {
  id: FORUM_ID,
  type: ChannelType.GuildForum,
  name: "help",
  position: 2,
  parent_id: CATEGORY_ID,
  permission_overwrites: [],
  available_tags: [
    {
      id: "700000000000000001",
      name: "solved",
      moderated: false,
      emoji_id: null,
      emoji_name: null,
    },
    {
      id: "700000000000000002",
      name: "bug",
      moderated: false,
      emoji_id: null,
      emoji_name: null,
    },
  ],
  default_reaction_emoji: null,
  default_sort_order: null,
  default_forum_layout: 0,
};

/** @everyone cannot see the channel; the bot reaches it through its own role. */
export function privateOverwrites(): APIOverwrite[] {
  return [
    {
      id: GUILD_ID,
      type: OverwriteType.Role,
      allow: "0",
      deny: PermissionFlagsBits.ViewChannel.toString(),
    },
    {
      id: BOT_ROLE_ID,
      type: OverwriteType.Role,
      allow: (
        PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory
      ).toString(),
      deny: "0",
    },
  ];
}

export function thread(
  id: string,
  parentId: string,
  overrides: Partial<APIThreadChannel> = {},
): APIThreadChannel {
  return {
    id,
    type: ChannelType.PublicThread,
    name: "release plan",
    parent_id: parentId,
    guild_id: GUILD_ID,
    owner_id: ALICE_ID,
    message_count: 2,
    member_count: 2,
    last_message_id: snowflake(70),
    thread_metadata: {
      archived: false,
      auto_archive_duration: ThreadAutoArchiveDuration.OneDay,
      archive_timestamp: "2026-12-10T12:00:00.000Z",
      locked: false,
      create_timestamp: "2026-12-10T12:05:00.000Z",
    },
    ...overrides,
  };
}

export function message(
  id: string,
  channelId: string,
  overrides: Partial<APIMessage> = {},
): APIMessage {
  return {
    id,
    channel_id: channelId,
    author: alice,
    content: "hello",
    timestamp: snowflakeIso(id),
    edited_timestamp: null,
    tts: false,
    mention_everyone: false,
    mention_roles: [],
    mentions: [],
    attachments: [],
    embeds: [],
    pinned: false,
    type: MessageType.Default,
    ...overrides,
  };
}

export function attachment(id: string, filename: string): APIAttachment {
  return {
    id,
    filename,
    size: 4,
    url: `https://cdn.discordapp.com/attachments/1/2/${filename}?ex=1&is=2&hm=sig`,
    proxy_url: `https://media.discordapp.net/attachments/1/2/${filename}`,
    content_type: "image/png",
  };
}
