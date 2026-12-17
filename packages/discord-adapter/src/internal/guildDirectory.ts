import {
  type APIChannel,
  type APIDMChannel,
  type APIGuildCategoryChannel,
  type APIGuildForumChannel,
  type APIGuildMediaChannel,
  type APIGuildStageVoiceChannel,
  type APIGuildVoiceChannel,
  type APINewsChannel,
  type APIRole,
  type APITextChannel,
  type APIThreadChannel,
  ChannelType,
} from "discord-api-types/v10";
import { computeChannelPermissions } from "./permissions.js";

/** A guild channel that maps to a `ChatChannel`. Categories and directories never do. */
export type BridgedGuildChannel =
  | APITextChannel
  | APINewsChannel
  | APIGuildVoiceChannel
  | APIGuildStageVoiceChannel
  | APIGuildForumChannel
  | APIGuildMediaChannel;

export interface GuildRecord {
  id: string;
  name: string;
  icon: string | null;
  ownerId: string;
  roles: Map<string, APIRole>;
  botRoleIds: string[];
}

export type ClassifiedChannel =
  | { kind: "bridged"; channel: BridgedGuildChannel }
  | { kind: "category"; channel: APIGuildCategoryChannel }
  | { kind: "thread"; channel: APIThreadChannel }
  | { kind: "dm"; channel: APIDMChannel }
  | { kind: "ignored" };

export function classifyChannel(channel: APIChannel): ClassifiedChannel {
  switch (channel.type) {
    case ChannelType.GuildText:
    case ChannelType.GuildAnnouncement:
    case ChannelType.GuildVoice:
    case ChannelType.GuildStageVoice:
    case ChannelType.GuildForum:
    case ChannelType.GuildMedia:
      return { kind: "bridged", channel };
    case ChannelType.GuildCategory:
      return { kind: "category", channel };
    case ChannelType.PublicThread:
    case ChannelType.PrivateThread:
    case ChannelType.AnnouncementThread:
      return { kind: "thread", channel };
    case ChannelType.DM:
      return { kind: "dm", channel };
    default:
      // Group DMs (bots cannot join them) and directory channels (hub-only): spec §2, "skipped".
      return { kind: "ignored" };
  }
}

/**
 * What the adapter currently knows of Discord's own state: guilds, their roles, channels and
 * threads, learned from GUILD_CREATE and kept current by the gateway. Process-local and rebuilt on
 * every connect — it is the platform's metadata, needed to translate a thread's `channel_id` into
 * its parent chat and to compute the bot's permissions, never a store of messages.
 */
export class GuildDirectory {
  botUserId: string | null = null;
  private readonly guilds = new Map<string, GuildRecord>();
  private readonly channels = new Map<string, BridgedGuildChannel>();
  private readonly categories = new Map<string, APIGuildCategoryChannel>();
  private readonly threads = new Map<string, APIThreadChannel>();
  private readonly dms = new Map<string, APIDMChannel>();
  // GUILD_CREATE's channel objects omit guild_id, so the owning guild is tracked here.
  private readonly channelGuild = new Map<string, string>();

  upsertGuild(record: GuildRecord): void {
    this.guilds.set(record.id, record);
  }

  guild(guildId: string): GuildRecord | undefined {
    return this.guilds.get(guildId);
  }

  guildIds(): string[] {
    return [...this.guilds.keys()];
  }

  /** Forgets a guild and everything in it; returns the bridged channel ids it held. */
  removeGuild(guildId: string): string[] {
    this.guilds.delete(guildId);
    const removed: string[] = [];
    for (const [channelId, owner] of this.channelGuild) {
      if (owner !== guildId) {
        continue;
      }
      this.channelGuild.delete(channelId);
      if (this.channels.delete(channelId)) {
        removed.push(channelId);
      }
      this.categories.delete(channelId);
      this.threads.delete(channelId);
    }
    return removed;
  }

  upsertChannel(
    guildId: string | null,
    channel: APIChannel,
  ): ClassifiedChannel {
    const classified = classifyChannel(channel);
    const owner = guildId ?? ("guild_id" in channel ? channel.guild_id : null);
    if (owner) {
      this.channelGuild.set(channel.id, owner);
    }
    switch (classified.kind) {
      case "bridged":
        this.channels.set(channel.id, classified.channel);
        break;
      case "category":
        this.categories.set(channel.id, classified.channel);
        break;
      case "thread":
        this.threads.set(channel.id, classified.channel);
        break;
      case "dm":
        this.dms.set(channel.id, classified.channel);
        break;
      case "ignored":
        break;
      default:
        classified satisfies never;
    }
    return classified;
  }

  removeChannel(channelId: string): void {
    this.channels.delete(channelId);
    this.categories.delete(channelId);
    this.threads.delete(channelId);
    this.dms.delete(channelId);
    this.channelGuild.delete(channelId);
  }

  channel(channelId: string): BridgedGuildChannel | undefined {
    return this.channels.get(channelId);
  }

  category(categoryId: string): APIGuildCategoryChannel | undefined {
    return this.categories.get(categoryId);
  }

  thread(threadId: string): APIThreadChannel | undefined {
    return this.threads.get(threadId);
  }

  dm(channelId: string): APIDMChannel | undefined {
    return this.dms.get(channelId);
  }

  guildOf(channelId: string): string | undefined {
    return this.channelGuild.get(channelId);
  }

  channelsOfGuild(guildId: string): BridgedGuildChannel[] {
    return [...this.channels.values()].filter(
      (channel) => this.channelGuild.get(channel.id) === guildId,
    );
  }

  threadsOfChannel(channelId: string): APIThreadChannel[] {
    return [...this.threads.values()].filter(
      (thread) => thread.parent_id === channelId,
    );
  }

  /**
   * The bot's resolved permissions in a bridged channel or a thread (a thread resolves against its
   * parent's overwrites). Undefined when the guild or channel is unknown.
   */
  botPermissions(channelId: string): bigint | undefined {
    const thread = this.threads.get(channelId);
    const targetId = thread?.parent_id ?? channelId;
    const channel = this.channels.get(targetId);
    const guildId = this.channelGuild.get(targetId);
    const guild = guildId ? this.guilds.get(guildId) : undefined;
    if (!(channel && guild && this.botUserId)) {
      return undefined;
    }
    return computeChannelPermissions(
      {
        guildId: guild.id,
        ownerId: guild.ownerId,
        roles: guild.roles,
        memberId: this.botUserId,
        memberRoleIds: guild.botRoleIds,
      },
      channel.permission_overwrites ?? [],
    );
  }
}
