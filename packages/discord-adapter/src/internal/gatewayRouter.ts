import type { AmqpPublisher } from "@parole/standard";
import type {
  APIChannel,
  APIRole,
  GatewayDispatchPayload,
  GatewayGuildCreateDispatchData,
  GatewayGuildMemberUpdateDispatchData,
  GatewayThreadListSync,
  GatewayThreadMembersUpdateDispatchData,
} from "discord-api-types/v10";
import type { CursorTracker } from "./cursorTracker.js";
import {
  type DiscordApi,
  isDiscordForbidden,
  isDiscordNotFound,
} from "./discordApi.js";
import type { EventBridge, Log } from "./eventBridge.js";
import type { GuildDirectory, GuildRecord } from "./guildDirectory.js";
import type { Synchronizer } from "./sync.js";

type DeletionVerdict = "deleted" | "access_lost";

export interface RouterDeps {
  bridge: EventBridge;
  directory: GuildDirectory;
  api: DiscordApi;
  tracker: CursorTracker;
  sync: Synchronizer;
  publisher: AmqpPublisher;
  now: () => Date;
  log: Log;
}

/**
 * Routes gateway dispatches. Message-level events go to the `EventBridge`; this class owns the
 * structural ones (guild, channel, thread, role, member), which change the `GuildDirectory` first
 * and publish second. Dispatches run strictly one at a time, so an event is never published before
 * the state it depends on is in the directory.
 */
export class GatewayRouter {
  private chain: Promise<void> = Promise.resolve();
  private readonly deps: RouterDeps;

  constructor(deps: RouterDeps) {
    this.deps = deps;
  }

  /** Queues one dispatch; failures are logged, never thrown into the gateway library. */
  dispatch(payload: GatewayDispatchPayload): Promise<void> {
    this.chain = this.chain.then(async () => {
      try {
        await this.route(payload);
      } catch (error) {
        this.deps.log(`discord-adapter: failed handling ${payload.t}`, error);
      }
    });
    return this.chain;
  }

  idle(): Promise<void> {
    return this.chain;
  }

  private async route(payload: GatewayDispatchPayload): Promise<void> {
    const { bridge, directory } = this.deps;
    switch (payload.t) {
      case "READY":
        directory.botUserId = payload.d.user.id;
        this.deps.sync.syncKnownDms();
        return;
      case "GUILD_CREATE":
        return this.guildCreated(payload.d);
      case "GUILD_UPDATE":
        return this.guildUpdated(payload.d);
      case "GUILD_DELETE":
        return this.guildDeleted(payload.d.id, payload.d.unavailable === true);
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
        return this.channelUpserted(payload.d);
      case "CHANNEL_DELETE":
        return this.channelDeleted(payload.d);
      case "THREAD_CREATE":
        return this.threadUpserted(payload.d, payload.d.newly_created === true);
      case "THREAD_UPDATE":
        return this.threadUpserted(payload.d, false);
      case "THREAD_LIST_SYNC":
        return this.threadListSynced(payload.d);
      case "THREAD_DELETE":
        return this.threadDeleted(payload.d.id);
      case "THREAD_MEMBERS_UPDATE":
        return this.threadMembersChanged(payload.d);
      case "GUILD_ROLE_CREATE":
      case "GUILD_ROLE_UPDATE":
        return this.roleChanged(payload.d.guild_id, payload.d.role);
      case "GUILD_ROLE_DELETE":
        return this.roleDeleted(payload.d.guild_id, payload.d.role_id);
      case "GUILD_MEMBER_UPDATE":
        return this.memberUpdated(payload.d.guild_id, payload.d);
      default:
        return bridge.handle(payload);
    }
  }

  // ---- guilds -------------------------------------------------------------------------------

  private async guildRecordOf(
    data:
      | GatewayGuildCreateDispatchData
      | {
          id: string;
          name: string;
          icon: string | null;
          owner_id: string;
          roles: APIRole[];
        },
  ): Promise<GuildRecord> {
    const { directory, api, log } = this.deps;
    let botRoleIds: string[] = [];
    if (directory.botUserId) {
      try {
        botRoleIds = (await api.getGuildMember(data.id, directory.botUserId))
          .roles;
      } catch (error) {
        log(
          `discord-adapter: cannot read the bot's own roles in ${data.id}`,
          error,
        );
      }
    }
    return {
      id: data.id,
      name: data.name,
      icon: data.icon,
      ownerId: data.owner_id,
      roles: new Map(data.roles.map((role) => [role.id, role])),
      botRoleIds,
    };
  }

  private async guildCreated(
    data: GatewayGuildCreateDispatchData,
  ): Promise<void> {
    if (data.unavailable) {
      return;
    }
    const { directory, bridge, sync } = this.deps;
    directory.upsertGuild(await this.guildRecordOf(data));
    for (const channel of [...data.channels, ...data.threads]) {
      directory.upsertChannel(data.id, channel);
    }
    await bridge.announceWorkspace(data.id);
    for (const channel of directory.channelsOfGuild(data.id)) {
      await bridge.upsertChat({
        kind: "chat",
        channelId: channel.id,
        guildId: data.id,
      });
    }
    for (const channel of directory.channelsOfGuild(data.id)) {
      for (const thread of directory.threadsOfChannel(channel.id)) {
        await bridge.upsertThread(thread.id);
      }
    }
    sync.syncGuild(data.id);
  }

  private async guildUpdated(data: {
    id: string;
    name: string;
    icon: string | null;
    owner_id: string;
    roles: APIRole[];
  }): Promise<void> {
    const { directory, bridge } = this.deps;
    directory.upsertGuild(await this.guildRecordOf(data));
    await bridge.announceWorkspace(data.id);
    await bridge.refreshAccess(data.id);
  }

  private async guildDeleted(
    guildId: string,
    unavailable: boolean,
  ): Promise<void> {
    if (unavailable) {
      return;
    }
    const { directory, bridge } = this.deps;
    directory.removeGuild(guildId);
    await bridge.publishWorkspaceRemoved(guildId);
  }

  // ---- roles and the bot's member --------------------------------------------------------------

  private async roleChanged(guildId: string, role: APIRole): Promise<void> {
    const guild = this.deps.directory.guild(guildId);
    if (!guild) {
      return;
    }
    guild.roles.set(role.id, role);
    await this.deps.bridge.refreshAccess(guildId);
  }

  private async roleDeleted(guildId: string, roleId: string): Promise<void> {
    const guild = this.deps.directory.guild(guildId);
    if (!guild) {
      return;
    }
    guild.roles.delete(roleId);
    guild.botRoleIds = guild.botRoleIds.filter((id) => id !== roleId);
    await this.deps.bridge.refreshAccess(guildId);
  }

  private async memberUpdated(
    guildId: string,
    member: GatewayGuildMemberUpdateDispatchData,
  ): Promise<void> {
    const { directory, bridge } = this.deps;
    const guild = directory.guild(guildId);
    if (!guild) {
      return;
    }
    if (member.user.id === directory.botUserId) {
      guild.botRoleIds = member.roles;
      await bridge.refreshAccess(guildId);
      return;
    }
    await bridge.publishMemberProfile(guildId, member.user, member.nick);
  }

  // ---- channels -----------------------------------------------------------------------------

  private async channelUpserted(
    channel: APIChannel & { guild_id?: string },
  ): Promise<void> {
    const { directory, bridge, sync } = this.deps;
    const classified = directory.upsertChannel(
      channel.guild_id ?? null,
      channel,
    );
    if (classified.kind === "category") {
      await this.categoryChanged(channel.id);
    } else if (classified.kind === "bridged" && channel.guild_id) {
      const wasKnown = bridge.isChannelAnnounced(channel.id);
      await bridge.upsertChat({
        kind: "chat",
        channelId: channel.id,
        guildId: channel.guild_id,
      });
      if (!wasKnown) {
        sync.syncOne(channel.id);
      }
    } else if (classified.kind === "dm") {
      await bridge.upsertChat({ kind: "dm", channelId: channel.id });
    }
  }

  // A renamed category changes `ChatChannel.category` of every announced channel under it.
  private async categoryChanged(categoryId: string): Promise<void> {
    const { directory, bridge } = this.deps;
    const guildId = directory.guildOf(categoryId);
    if (!guildId) {
      return;
    }
    const children = directory
      .channelsOfGuild(guildId)
      .filter(
        (child) =>
          child.parent_id === categoryId && bridge.isChannelAnnounced(child.id),
      );
    for (const child of children) {
      await bridge.upsertChat({ kind: "chat", channelId: child.id, guildId });
    }
  }

  /**
   * Discord also sends CHANNEL_DELETE (and THREAD_DELETE) when the bot merely loses VIEW_CHANNEL,
   * and the payload does not say which. Asking the REST API settles it: 404 is a real deletion,
   * anything else (403 Missing Access, an outage) is treated as access lost — the side on which the
   * aggregator never purges.
   */
  private async deletionVerdict(channelId: string): Promise<DeletionVerdict> {
    try {
      await this.deps.api.getChannel(channelId);
      return "access_lost";
    } catch (error) {
      return isDiscordNotFound(error) && !isDiscordForbidden(error)
        ? "deleted"
        : "access_lost";
    }
  }

  private async channelDeleted(channel: {
    id: string;
    guild_id?: string;
  }): Promise<void> {
    const { directory, bridge, tracker } = this.deps;
    if (!directory.channel(channel.id) && !directory.dm(channel.id)) {
      directory.removeChannel(channel.id);
      return;
    }
    const verdict = await this.deletionVerdict(channel.id);
    directory.removeChannel(channel.id);
    if (verdict === "deleted") {
      await bridge.publishChannelDeleted(channel.id);
      await tracker.remove(channel.id);
      return;
    }
    await bridge.publishChannelAccessLost(channel.id);
  }

  // ---- threads ------------------------------------------------------------------------------

  private async threadUpserted(
    thread: APIChannel & { guild_id?: string },
    newlyCreated: boolean,
  ): Promise<void> {
    const { directory, bridge, sync } = this.deps;
    directory.upsertChannel(thread.guild_id ?? null, thread);
    const resolved = await bridge.resolve(thread.id);
    if (resolved?.kind !== "thread") {
      return;
    }
    await bridge.upsertThread(thread.id);
    if (newlyCreated) {
      sync.markNewlyCreated(thread.id, resolved);
    } else {
      sync.syncOne(thread.id);
    }
  }

  private async threadListSynced(data: GatewayThreadListSync): Promise<void> {
    const { directory, bridge, sync } = this.deps;
    for (const thread of data.threads) {
      directory.upsertChannel(data.guild_id, thread);
      await bridge.upsertThread(thread.id);
      sync.syncOne(thread.id);
    }
  }

  private async threadDeleted(threadId: string): Promise<void> {
    const { directory, bridge, tracker } = this.deps;
    const parentId = directory.thread(threadId)?.parent_id;
    if (!parentId) {
      return;
    }
    const verdict = await this.deletionVerdict(threadId);
    if (verdict === "deleted") {
      directory.removeChannel(threadId);
      await bridge.publishThreadDeleted(threadId, parentId);
      await tracker.remove(threadId);
      return;
    }
    // Dropped from a private thread (or hidden by a permission change): the history stays.
    await bridge.upsertThread(threadId, {
      lostSince: this.deps.now().toISOString(),
    });
  }

  private async threadMembersChanged(
    data: GatewayThreadMembersUpdateDispatchData,
  ): Promise<void> {
    const botId = this.deps.directory.botUserId;
    if (botId && data.removed_member_ids?.includes(botId)) {
      await this.deps.bridge.upsertThread(data.id, {
        lostSince: this.deps.now().toISOString(),
      });
    }
  }
}
