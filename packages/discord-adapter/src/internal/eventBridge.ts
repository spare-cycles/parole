import { randomUUID } from "node:crypto";
import type {
  AmqpPublisher,
  ChatChannel,
  MessageRegular,
  MessageSystem,
  Participant,
  StandardEvent,
  Thread,
  ThreadNamed,
} from "@parole/standard";
import {
  type APIChannel,
  type APIThreadChannel,
  ChannelType,
  type GatewayDispatchPayload,
  type GatewayMessageReactionRemoveData,
  type GatewayMessageReactionRemoveDispatchData,
  type GatewayMessageUpdateDispatchData,
  type GatewayTypingStartDispatchData,
  MessageType,
} from "discord-api-types/v10";
import {
  type DiscordApi,
  isDiscordForbidden,
  isDiscordNotFound,
} from "./discordApi.js";
import {
  chatIdOf,
  messageIdOf,
  PLATFORM,
  threadIdOf,
  userIdOf,
  webhookIdOf,
  workspaceIdOf,
} from "./discordIds.js";
import type {
  BridgedGuildChannel,
  GuildDirectory,
  GuildRecord,
} from "./guildDirectory.js";
import {
  type DiscordMessage,
  emojiDisplayOf,
  type MessageLocation,
  mapChannel,
  mapChatAccess,
  mapDm,
  mapMessage,
  mapParticipant,
  mapThread,
  mapThreadAccess,
  mapThreadRoot,
  mapWorkspace,
  reactionKeyOf,
  type TextLookups,
} from "./mapping.js";

export type Log = (message: string, cause?: unknown) => void;

export interface BridgeDeps {
  publisher: AmqpPublisher;
  api: DiscordApi;
  directory: GuildDirectory;
  /** Whether GUILD_MEMBERS is granted: it gates join events, which need member data. */
  guildMembers: boolean;
  now?: () => Date;
  log: Log;
  /** Told the id of every message the broker confirmed, for cursor tracking. */
  onPublishedMessage?: (channelId: string, messageId: string) => Promise<void>;
}

/** A Discord channel resolved to where it lives in Parole. */
export type ResolvedChannel =
  | { kind: "chat"; channelId: string; guildId: string }
  | { kind: "thread"; threadId: string; parentId: string; guildId: string }
  | { kind: "dm"; channelId: string };

const MAX_EDIT_MEMO = 10_000;

/**
 * Turns Discord state and gateway dispatches into contract events, and owns the ordering rule:
 * a workspace, a chat and a thread are each announced before any event that names them
 * (spec §5). The announced sets are process-local and reset on restart, so everything is
 * re-announced after a reboot; the aggregator's upserts make that harmless.
 */
export class EventBridge {
  private readonly announcedWorkspaces = new Set<string>();
  private readonly announcedChats = new Set<string>();
  private readonly announcedThreads = new Set<string>();
  private readonly publishedAccess = new Map<string, string>();
  private readonly startedFromMessage = new Map<string, boolean>();
  private readonly participantNames = new Map<string, string>();
  private readonly lastEdit = new Map<string, string>();
  private readonly deps: BridgeDeps;

  constructor(deps: BridgeDeps) {
    this.deps = deps;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private base(occurredAt?: string) {
    return {
      eventId: randomUUID(),
      platform: PLATFORM,
      occurredAt: occurredAt ?? this.nowIso(),
    };
  }

  private publish(event: StandardEvent): Promise<void> {
    return this.deps.publisher.publish(event);
  }

  private get directory(): GuildDirectory {
    return this.deps.directory;
  }

  lookups(): TextLookups {
    return {
      channelName: (id) =>
        this.directory.channel(id)?.name ?? this.directory.thread(id)?.name,
      roleName: (id) => {
        for (const guildId of this.directory.guildIds()) {
          const role = this.directory.guild(guildId)?.roles.get(id);
          if (role) {
            return role.name;
          }
        }
        return undefined;
      },
    };
  }

  // ---- resolution ---------------------------------------------------------------------------

  /** Where a Discord channel id lives in Parole; fetches and caches it on a directory miss. */
  async resolve(channelId: string): Promise<ResolvedChannel | null> {
    const known = this.resolveKnown(channelId);
    if (known) {
      return known;
    }
    let channel: APIChannel;
    try {
      channel = await this.deps.api.getChannel(channelId);
    } catch (error) {
      if (isDiscordNotFound(error) || isDiscordForbidden(error)) {
        return null;
      }
      throw error;
    }
    this.directory.upsertChannel(
      "guild_id" in channel ? (channel.guild_id ?? null) : null,
      channel,
    );
    return this.resolveKnown(channelId);
  }

  private resolveKnown(channelId: string): ResolvedChannel | null {
    const thread = this.directory.thread(channelId);
    const guildId = this.directory.guildOf(channelId);
    if (thread?.parent_id && guildId) {
      return {
        kind: "thread",
        threadId: channelId,
        parentId: thread.parent_id,
        guildId,
      };
    }
    if (this.directory.channel(channelId) && guildId) {
      return { kind: "chat", channelId, guildId };
    }
    if (this.directory.dm(channelId)) {
      return { kind: "dm", channelId };
    }
    return null;
  }

  locationOf(resolved: ResolvedChannel): MessageLocation {
    return resolved.kind === "thread"
      ? { chatChannelId: resolved.parentId, threadChannelId: resolved.threadId }
      : {
          chatChannelId: resolved.channelId,
          threadChannelId: null,
        };
  }

  // ---- announcements ------------------------------------------------------------------------

  async announceWorkspace(guildId: string): Promise<void> {
    const guild = this.directory.guild(guildId);
    if (!guild) {
      return;
    }
    this.announcedWorkspaces.add(guildId);
    await this.publish({
      ...this.base(),
      type: "workspace.upserted",
      workspace: mapWorkspace(guild),
    });
  }

  private categoryName(channel: BridgedGuildChannel): string | undefined {
    return channel.parent_id
      ? this.directory.category(channel.parent_id)?.name
      : undefined;
  }

  buildChannel(channelId: string): ChatChannel | null {
    const channel = this.directory.channel(channelId);
    const guild = this.guildOfChannel(channelId);
    if (!(channel && guild)) {
      return null;
    }
    const permissions = this.directory.botPermissions(channelId) ?? 0n;
    return mapChannel({
      channel,
      guild,
      categoryName: this.categoryName(channel),
      access: mapChatAccess(channel, permissions, this.nowIso()),
    });
  }

  private guildOfChannel(channelId: string): GuildRecord | undefined {
    const guildId = this.directory.guildOf(channelId);
    return guildId ? this.directory.guild(guildId) : undefined;
  }

  /** Publishes a chat's full state (workspace first if needed). Always publishes. */
  async upsertChat(resolved: ResolvedChannel): Promise<void> {
    if (resolved.kind === "thread") {
      await this.ensureChat({
        kind: "chat",
        channelId: resolved.parentId,
        guildId: resolved.guildId,
      });
      return;
    }
    if (resolved.kind === "dm") {
      const dm = this.directory.dm(resolved.channelId);
      if (dm) {
        this.announcedChats.add(resolved.channelId);
        await this.publish({
          ...this.base(),
          type: "chat.upserted",
          chatId: chatIdOf(resolved.channelId),
          chat: mapDm(dm),
        });
      }
      return;
    }
    if (!this.announcedWorkspaces.has(resolved.guildId)) {
      await this.announceWorkspace(resolved.guildId);
    }
    const chat = this.buildChannel(resolved.channelId);
    if (!chat) {
      return;
    }
    this.announcedChats.add(resolved.channelId);
    if (chat.access.state === "active") {
      this.publishedAccess.set(resolved.channelId, JSON.stringify(chat.access));
    }
    await this.publish({
      ...this.base(),
      type: "chat.upserted",
      chatId: chat.id,
      chat,
    });
  }

  async ensureChat(resolved: ResolvedChannel): Promise<void> {
    const chatChannelId =
      resolved.kind === "thread" ? resolved.parentId : resolved.channelId;
    if (this.announcedChats.has(chatChannelId)) {
      return;
    }
    await this.upsertChat(
      resolved.kind === "thread"
        ? {
            kind: "chat",
            channelId: resolved.parentId,
            guildId: resolved.guildId,
          }
        : resolved,
    );
  }

  private async rootPlacementFromMessage(
    thread: APIThreadChannel,
    parent: BridgedGuildChannel,
  ): Promise<boolean> {
    if (
      parent.type === ChannelType.GuildForum ||
      parent.type === ChannelType.GuildMedia
    ) {
      return false;
    }
    const cached = this.startedFromMessage.get(thread.id);
    if (cached !== undefined) {
      return cached;
    }
    let started = false;
    try {
      await this.deps.api.getMessage(parent.id, thread.id);
      started = true;
    } catch (error) {
      if (!(isDiscordNotFound(error) || isDiscordForbidden(error))) {
        throw error;
      }
    }
    this.startedFromMessage.set(thread.id, started);
    return started;
  }

  async buildThread(
    threadId: string,
    access?: { lostSince: string },
  ): Promise<ThreadNamed | null> {
    const thread = this.directory.thread(threadId);
    const parentId = thread?.parent_id;
    const parent = parentId ? this.directory.channel(parentId) : undefined;
    if (!(thread && parentId && parent)) {
      return null;
    }
    const root = mapThreadRoot({
      thread,
      parent,
      startedFromMessage: await this.rootPlacementFromMessage(thread, parent),
    });
    const named = mapThread({
      thread,
      parentId,
      root,
      access: mapThreadAccess(thread, this.directory.botPermissions(threadId)),
    });
    return access
      ? { ...named, access: { state: "lost", since: access.lostSince } }
      : named;
  }

  /** Publishes a thread's full state (chat first if needed). Always publishes. */
  async upsertThread(
    threadId: string,
    access?: { lostSince: string },
  ): Promise<void> {
    const resolved = this.resolveKnown(threadId);
    if (resolved?.kind !== "thread") {
      return;
    }
    await this.ensureChat(resolved);
    const thread = await this.buildThread(threadId, access);
    if (!thread) {
      return;
    }
    this.announcedThreads.add(threadId);
    await this.publish({ ...this.base(), type: "thread.upserted", thread });
  }

  async ensureLocation(resolved: ResolvedChannel): Promise<void> {
    await this.ensureChat(resolved);
    if (
      resolved.kind === "thread" &&
      !this.announcedThreads.has(resolved.threadId)
    ) {
      await this.upsertThread(resolved.threadId);
    }
  }

  // ---- participants -------------------------------------------------------------------------

  private async upsertParticipant(
    participant: Participant,
    guildId: string | null,
  ): Promise<void> {
    const key = `${guildId ?? "-"}/${participant.id}`;
    const fingerprint = `${participant.displayName ?? ""}|${participant.avatarUrl ?? ""}`;
    if (this.participantNames.get(key) === fingerprint) {
      return;
    }
    this.participantNames.set(key, fingerprint);
    await this.publish({
      ...this.base(),
      type: "participant.upserted",
      participant,
      scope: guildId
        ? { kind: "workspace", workspaceId: workspaceIdOf(guildId) }
        : { kind: "platform" },
    });
  }

  private async announceAuthor(
    message: DiscordMessage,
    guildId: string | null,
  ): Promise<void> {
    if (message.webhook_id) {
      await this.upsertParticipant(
        {
          id: webhookIdOf(message.webhook_id),
          kind: "webhook",
          displayName: message.author.username,
        },
        null,
      );
      return;
    }
    await this.upsertParticipant(
      mapParticipant(message.author, message.member?.nick),
      guildId,
    );
  }

  // ---- messages -----------------------------------------------------------------------------

  /**
   * Publishes one message (live or historical) after announcing everything it names. Returns false
   * when the message maps to nothing (a thread-starter pointer).
   */
  async publishMessage(
    message: DiscordMessage,
    resolved: ResolvedChannel,
    options: { historical: boolean },
  ): Promise<boolean> {
    const mapped = mapMessage(
      message,
      this.locationOf(resolved),
      this.lookups(),
    );
    if (!mapped) {
      await this.deps.onPublishedMessage?.(message.channel_id, message.id);
      return false;
    }
    await this.ensureLocation(resolved);
    if (message.type === MessageType.ThreadCreated) {
      const target = message.message_reference?.channel_id;
      if (target && !this.announcedThreads.has(target)) {
        await this.ensureThreadKnown(target, resolved);
        await this.upsertThread(target);
      }
    }
    await this.announceAuthor(
      message,
      resolved.kind === "dm" ? null : resolved.guildId,
    );
    if (
      mapped.kind === "system" &&
      message.type === MessageType.UserJoin &&
      this.deps.guildMembers
    ) {
      await this.publish({
        ...this.base(),
        type: "group.changed",
        chatId: mapped.chatId,
        changeType: "participant_added",
        details: { participantId: userIdOf(message.author.id) },
      });
    }
    await this.publish({
      ...this.base(options.historical ? mapped.sentAt : undefined),
      type: "message.created",
      chatId: mapped.chatId,
      message: mapped,
    });
    await this.deps.onPublishedMessage?.(message.channel_id, message.id);
    return true;
  }

  private async ensureThreadKnown(
    threadId: string,
    near: ResolvedChannel,
  ): Promise<void> {
    if (this.directory.thread(threadId)) {
      return;
    }
    const channel = await this.deps.api.getChannel(threadId);
    this.directory.upsertChannel(
      near.kind === "dm" ? null : near.guildId,
      channel,
    );
  }

  async publishEdit(
    message: DiscordMessage,
    resolved: ResolvedChannel,
  ): Promise<void> {
    if (!message.edited_timestamp) {
      return;
    }
    if (this.lastEdit.get(message.id) === message.edited_timestamp) {
      return;
    }
    const mapped = mapMessage(
      message,
      this.locationOf(resolved),
      this.lookups(),
    );
    if (mapped?.kind !== "regular") {
      return;
    }
    if (this.lastEdit.size >= MAX_EDIT_MEMO) {
      this.lastEdit.clear();
    }
    this.lastEdit.set(message.id, message.edited_timestamp);
    await this.ensureLocation(resolved);
    await this.publish({
      ...this.base(),
      type: "message.edited",
      chatId: mapped.chatId,
      messageId: mapped.id,
      newText: mapped.text,
      editedAt: message.edited_timestamp,
      content: { scope: "message", message: mapped },
    });
  }

  // ---- access -------------------------------------------------------------------------------

  /** Re-resolves the bot's rights in every channel of a guild; publishes the ones that changed. */
  async refreshAccess(guildId: string): Promise<void> {
    for (const channel of this.directory.channelsOfGuild(guildId)) {
      if (!this.announcedChats.has(channel.id)) {
        continue;
      }
      const chat = this.buildChannel(channel.id);
      if (!chat) {
        continue;
      }
      const fingerprint = JSON.stringify(chat.access);
      const previous = this.publishedAccess.get(channel.id);
      if (previous === fingerprint) {
        continue;
      }
      this.publishedAccess.set(channel.id, fingerprint);
      await this.publish({
        ...this.base(),
        type: "channel.changed",
        chatId: chat.id,
        changes: { access: chat.access },
      });
    }
  }

  // ---- gateway dispatch ---------------------------------------------------------------------

  /** One dispatch, fully handled (every resulting event confirmed) before the next starts. */
  async handle(payload: GatewayDispatchPayload): Promise<void> {
    switch (payload.t) {
      case "MESSAGE_CREATE": {
        const resolved = await this.resolve(payload.d.channel_id);
        if (resolved) {
          await this.publishMessage(payload.d, resolved, { historical: false });
        }
        return;
      }
      case "MESSAGE_UPDATE":
        return this.handleUpdate(payload.d);
      case "MESSAGE_DELETE":
        return this.publishDeletes(payload.d.channel_id, [payload.d.id]);
      case "MESSAGE_DELETE_BULK":
        return this.publishDeletes(payload.d.channel_id, payload.d.ids);
      case "MESSAGE_REACTION_ADD":
      case "MESSAGE_REACTION_REMOVE":
        return this.handleReaction(payload.t, payload.d);
      case "MESSAGE_REACTION_REMOVE_ALL":
        return this.handleReactionCleared(payload.d, { kind: "all" });
      case "MESSAGE_REACTION_REMOVE_EMOJI":
        return this.handleReactionCleared(payload.d, {
          kind: "emoji",
          reaction: reactionKeyOf(payload.d.emoji),
        });
      case "TYPING_START":
        return this.handleTyping(payload.d);
      default:
        return;
    }
  }

  private async handleUpdate(
    data: GatewayMessageUpdateDispatchData,
  ): Promise<void> {
    const resolved = await this.resolve(data.channel_id);
    if (!resolved) {
      return;
    }
    // MESSAGE_UPDATE is partial: an embed unfurl carries no content at all, an edit may omit
    // fields. Re-read the whole message only when something we need is missing.
    const full =
      data.content === undefined || data.author === undefined
        ? await this.deps.api.getMessage(data.channel_id, data.id)
        : data;
    await this.publishEdit(
      { ...full, mentions: full.mentions ?? [] },
      resolved,
    );
  }

  private async handleReaction(
    type: "MESSAGE_REACTION_ADD" | "MESSAGE_REACTION_REMOVE",
    data: GatewayMessageReactionRemoveDispatchData,
  ): Promise<void> {
    const resolved = await this.resolve(data.channel_id);
    if (!resolved) {
      return;
    }
    await this.ensureLocation(resolved);
    const common = {
      ...this.base(),
      chatId: chatIdOf(this.locationOf(resolved).chatChannelId),
      messageId: messageIdOf(data.message_id),
      participantId: userIdOf(data.user_id),
      reaction: reactionKeyOf(data.emoji),
      display: emojiDisplayOf(data.emoji),
    };
    await this.publish(
      type === "MESSAGE_REACTION_ADD"
        ? { ...common, type: "reaction.added", reactedAt: this.nowIso() }
        : { ...common, type: "reaction.removed", removedAt: this.nowIso() },
    );
  }

  private async handleReactionCleared(
    data: GatewayMessageReactionRemoveData,
    scope: { kind: "all" } | { kind: "emoji"; reaction: string },
  ): Promise<void> {
    const resolved = await this.resolve(data.channel_id);
    if (!resolved) {
      return;
    }
    await this.ensureLocation(resolved);
    await this.publish({
      ...this.base(),
      type: "reaction.cleared",
      chatId: chatIdOf(this.locationOf(resolved).chatChannelId),
      messageId: messageIdOf(data.message_id),
      scope,
    });
  }

  private async handleTyping(
    data: GatewayTypingStartDispatchData,
  ): Promise<void> {
    const resolved = await this.resolve(data.channel_id);
    if (!resolved) {
      return;
    }
    await this.ensureLocation(resolved);
    await this.publish({
      ...this.base(),
      type: "typing.started",
      chatId: chatIdOf(this.locationOf(resolved).chatChannelId),
      ...(resolved.kind === "thread"
        ? { threadId: threadIdOf(resolved.threadId) }
        : {}),
      participantId: userIdOf(data.user_id),
    });
  }

  private async publishDeletes(
    channelId: string,
    messageIds: string[],
  ): Promise<void> {
    const resolved = await this.resolve(channelId);
    if (!resolved) {
      return;
    }
    await this.ensureLocation(resolved);
    const chatId = chatIdOf(this.locationOf(resolved).chatChannelId);
    const deletedAt = this.nowIso();
    for (const id of messageIds) {
      await this.publish({
        ...this.base(),
        type: "message.deleted",
        chatId,
        messageId: messageIdOf(id),
        deletedAt,
      });
    }
  }

  // ---- structure events (guild, channel, thread) ---------------------------------------------

  async publishChannelDeleted(channelId: string): Promise<void> {
    await this.publish({
      ...this.base(),
      type: "chat.deleted",
      chatId: chatIdOf(channelId),
      deletedAt: this.nowIso(),
    });
    this.announcedChats.delete(channelId);
    this.publishedAccess.delete(channelId);
  }

  async publishThreadDeleted(
    threadId: string,
    parentId: string,
  ): Promise<void> {
    await this.publish({
      ...this.base(),
      type: "thread.deleted",
      chatId: chatIdOf(parentId),
      threadId: threadIdOf(threadId),
      deletedAt: this.nowIso(),
    });
    this.announcedThreads.delete(threadId);
    this.startedFromMessage.delete(threadId);
  }

  async publishWorkspaceRemoved(guildId: string): Promise<void> {
    await this.publish({
      ...this.base(),
      type: "workspace.removed",
      workspaceId: workspaceIdOf(guildId),
      // GUILD_DELETE does not say whether the bot was kicked or the guild deleted: the safe side.
      reason: "access_lost",
    });
    this.announcedWorkspaces.delete(guildId);
  }

  /** A chat that stopped being visible: access lost, history kept (spec §5). */
  async publishChannelAccessLost(channelId: string): Promise<void> {
    await this.publish({
      ...this.base(),
      type: "channel.changed",
      chatId: chatIdOf(channelId),
      changes: { access: { state: "lost", since: this.nowIso() } },
    });
    this.publishedAccess.delete(channelId);
  }

  isChannelAnnounced(channelId: string): boolean {
    return this.announcedChats.has(channelId);
  }

  async publishMemberProfile(
    guildId: string,
    user: Parameters<typeof mapParticipant>[0],
    nick: string | null | undefined,
  ): Promise<void> {
    await this.upsertParticipant(mapParticipant(user, nick), guildId);
  }
}

export type PublishedMessage = MessageRegular | MessageSystem;
export type PublishedThread = Thread;
