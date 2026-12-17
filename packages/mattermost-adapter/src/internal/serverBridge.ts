import { randomUUID } from "node:crypto";
import type {
  AmqpPublisher,
  Chat,
  ChatId,
  ErrorSink,
  Participant,
  StandardEvent,
  Workspace,
  WorkspaceId,
} from "@parole/standard";
import { z } from "zod";
import type { MattermostApi } from "./api.js";
import { ChannelSync } from "./channelSync.js";
import { PLATFORM } from "./config.js";
import { idsForServer, type ServerIds } from "./ids.js";
import {
  dmCounterpartId,
  emojiDisplay,
  isSystemPost,
  mapChannel,
  mapRegularPost,
  mapSystemPost,
  mapTeam,
  mapUser,
  mentionedUsernames,
  postBodyText,
  presenceStatus,
  type SystemStateChange,
  type TextLookups,
  toIso,
} from "./mapping.js";
import {
  type MmChannel,
  type MmFileInfo,
  type MmPost,
  type MmReaction,
  type MmTeam,
  type MmUser,
  WsChannelData,
  WsChannelIdData,
  WsPostData,
  WsPostedData,
  WsReactionData,
  WsStatusData,
  WsTeamData,
  WsTypingData,
  WsUserIdData,
  WsUserUpdatedData,
} from "./mmSchemas.js";
import { MattermostHttpError } from "./restClient.js";
import type { ServerState, StateStore } from "./stateStore.js";
import {
  MattermostWsClient,
  type SocketFactory,
  type WsEventFrame,
} from "./wsClient.js";

type DistributiveOmit<T, K extends string> = T extends unknown
  ? Omit<T, K>
  : never;
type EventBody = DistributiveOmit<
  StandardEvent,
  "eventId" | "platform" | "occurredAt"
>;

/** How a post reaches the bridge, which decides what it may publish besides the message itself. */
export type PostMode = "live" | "catchup" | "backfill";

// `update_at - edit_at` of a real edit is a few ms (two clock reads in one request). A pin or
// unpin also fires `post_edited` and bumps `update_at` while `edit_at` stays old (spec §5.1).
const EDIT_UPDATE_SKEW_MS = 2000;
// Overlaps a brand-new channel's first catch-up with its backfill instead of leaving a gap
// between "listed" and "first poll" (the upsert is idempotent either way).
const FIRST_RUN_SKEW_MS = 60_000;
const MS_PER_DAY = 86_400_000;
const HTTP_NOT_FOUND = 404;

export interface BridgeOptions {
  serverKey: string;
  baseUrl: string;
  token: string;
  api: MattermostApi;
  publisher: Pick<AmqpPublisher, "publish">;
  store: StateStore;
  socketFactory: SocketFactory;
  backfillDays: number;
  error: ErrorSink;
  now?: () => number;
  newEventId?: () => string;
}

/**
 * Everything one Mattermost server contributes: its live socket, its announced-object sets, its
 * lookup caches (profiles, channels, teams: lookups, not a message store) and its cursor state.
 * One adapter process owns one `ServerBridge` per configured server (spec §2).
 */
export class ServerBridge {
  readonly serverKey: string;
  readonly api: MattermostApi;
  readonly ids: ServerIds;
  readonly state: ServerState;
  private readonly baseUrl: string;
  private readonly publisher: Pick<AmqpPublisher, "publish">;
  private readonly store: StateStore;
  private readonly backfillDays: number;
  private readonly error: ErrorSink;
  private readonly nowMs: () => number;
  private readonly newEventId: () => string;
  private readonly ws: MattermostWsClient;
  private readonly sync: ChannelSync;

  private me: MmUser | null = null;
  private readonly users = new Map<string, MmUser>();
  private readonly usersByName = new Map<string, MmUser>();
  private readonly teams = new Map<string, MmTeam>();
  private readonly channels = new Map<string, MmChannel>();
  private readonly rolePermissions = new Map<string, string[]>();
  private readonly emojiImages = new Map<string, string | null>();

  // Announce-once promises: a concurrent caller awaits the in-flight announcement instead of
  // racing it, so nothing ever publishes ahead of the object it names. Cleared on failure so a
  // later event retries; process-local on purpose, so every restart re-announces (contract §5).
  private readonly announcedWorkspaces = new Map<string, Promise<void>>();
  private readonly announcedChats = new Map<string, Promise<void>>();
  private readonly announcedThreads = new Map<string, Promise<void>>();
  private readonly announcedParticipants = new Map<string, Promise<void>>();

  private eventChain: Promise<void> = Promise.resolve();
  private saveChain: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(options: BridgeOptions) {
    this.serverKey = options.serverKey;
    this.baseUrl = options.baseUrl;
    this.api = options.api;
    this.publisher = options.publisher;
    this.store = options.store;
    this.backfillDays = options.backfillDays;
    this.error = options.error;
    this.nowMs = options.now ?? (() => Date.now());
    this.newEventId = options.newEventId ?? randomUUID;
    this.ids = idsForServer(options.serverKey);
    this.state = options.store.load() ?? { channels: {}, teams: [] };
    this.sync = new ChannelSync(this);
    this.ws = new MattermostWsClient({
      baseUrl: options.baseUrl,
      token: options.token,
      factory: options.socketFactory,
      listener: {
        onConnected: () => {
          this.enqueue("hello", async () => {
            await this.publishEvent({
              type: "connection.status",
              state: "connected",
              detail: this.serverKey,
            });
            this.sync.scheduleFull();
          });
        },
        onDisconnected: () => {
          this.enqueue("disconnect", () =>
            this.publishEvent({
              type: "connection.status",
              state: "disconnected",
              detail: this.serverKey,
            }),
          );
        },
        onEvent: (frame) => {
          this.enqueue(frame.event, () => this.handleFrame(frame));
        },
        onUnparsable: (_raw, cause) => {
          this.error(
            `mattermost-adapter[${this.serverKey}]: unparsable websocket frame`,
            cause,
          );
        },
      },
    });
  }

  now(): number {
    return this.nowMs();
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get meId(): string {
    return this.me?.id ?? "";
  }

  log(message: string, cause?: unknown): void {
    this.error(`mattermost-adapter[${this.serverKey}]: ${message}`, cause);
  }

  // --- lifecycle ---------------------------------------------------------------------------

  /**
   * Resolves "me" and opens the socket. A rejected token publishes `connection.status:
   * authRequired` for this server and leaves it stopped; any other failure propagates so the
   * caller can retry with backoff.
   */
  async start(): Promise<void> {
    try {
      this.me = await this.api.me();
    } catch (error) {
      if (error instanceof MattermostHttpError && error.status === 401) {
        await this.publishEvent({
          type: "connection.status",
          state: "authRequired",
          detail: this.serverKey,
        });
        this.log(
          "token rejected (401); this server stays disconnected until the token is replaced",
          error,
        );
        return;
      }
      throw error;
    }
    this.users.set(this.me.id, this.me);
    this.usersByName.set(this.me.username.toLowerCase(), this.me);
    this.ws.start();
  }

  /** Stops the socket, then lets queued events and the running sync job finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.ws.stop();
    await this.eventChain;
    await this.sync.drain();
    await this.saveChain;
  }

  private enqueue(name: string, work: () => Promise<void>): void {
    this.eventChain = this.eventChain.then(work).catch((cause: unknown) => {
      this.log(`failed handling ${name}`, cause);
    });
  }

  /** Waits for the sync jobs queued so far (full pass, per-channel backfill). */
  flushSync(): Promise<void> {
    return this.sync.drain();
  }

  /** Waits for every event handled so far; tests drive the bridge through this. */
  idle(): Promise<void> {
    return this.eventChain;
  }

  // --- state -------------------------------------------------------------------------------

  /** Persists the cursor file; resolves once the write is on disk. Coalesced, ordered. */
  saveState(): Promise<void> {
    this.saveChain = this.saveChain.then(() => this.store.save(this.state));
    return this.saveChain;
  }

  /**
   * Registers a channel in the cursor state the first time it is announced. A first sight means a
   * first run for that channel: its catch-up cursor starts just behind now and the backfill walks
   * back from the newest post to `backfillDays` ago (spec §7.1).
   */
  private track(channel: MmChannel): void {
    if (this.state.channels[channel.id]) {
      return;
    }
    const now = this.now();
    this.state.channels[channel.id] = {
      type: channel.type,
      lastUpdateAt: now - FIRST_RUN_SKEW_MS,
      ...(this.backfillDays > 0
        ? {
            backfill: {
              beforePostId: null,
              cutoff: now - this.backfillDays * MS_PER_DAY,
            },
          }
        : {}),
    };
    void this.saveState().catch((cause: unknown) =>
      this.log("could not persist state", cause),
    );
    this.sync.scheduleChannel(channel.id);
  }

  /** Moves a channel's catch-up cursor forward after the event that reached `updateAt` was confirmed. */
  advance(channelId: string, updateAt: number): void {
    const entry = this.state.channels[channelId];
    if (entry && updateAt > entry.lastUpdateAt) {
      entry.lastUpdateAt = updateAt;
      void this.saveState().catch((cause: unknown) =>
        this.log("could not persist state", cause),
      );
    }
  }

  // --- publishing --------------------------------------------------------------------------

  async publishEvent(body: EventBody): Promise<void> {
    await this.publisher.publish({
      eventId: this.newEventId(),
      platform: PLATFORM,
      occurredAt: toIso(this.now()),
      ...body,
    });
  }

  private once(
    map: Map<string, Promise<void>>,
    key: string,
    force: boolean,
    work: () => Promise<void>,
  ): Promise<void> {
    if (force) {
      map.delete(key);
    }
    const existing = map.get(key);
    if (existing) {
      return existing;
    }
    const promise = work().catch((cause: unknown) => {
      map.delete(key);
      throw cause;
    });
    map.set(key, promise);
    return promise;
  }

  // --- caches ------------------------------------------------------------------------------

  cacheTeam(team: MmTeam): void {
    this.teams.set(team.id, team);
  }

  cacheChannels(channels: MmChannel[]): void {
    for (const channel of channels) {
      this.channels.set(channel.id, channel);
    }
  }

  cachedChannel(channelId: string): MmChannel | undefined {
    return this.channels.get(channelId);
  }

  async loadChannel(channelId: string, refresh = false): Promise<MmChannel> {
    const cached = this.channels.get(channelId);
    if (cached && !refresh) {
      return cached;
    }
    const channel = await this.api.channel(channelId, "live");
    this.channels.set(channelId, channel);
    return channel;
  }

  private cacheUser(user: MmUser): void {
    this.users.set(user.id, user);
    this.usersByName.set(user.username.toLowerCase(), user);
  }

  private async prefetchUsers(userIds: string[]): Promise<void> {
    const missing = [...new Set(userIds)].filter((id) => !this.users.has(id));
    if (missing.length === 0) {
      return;
    }
    for (const user of await this.api.usersByIds(missing, "live")) {
      this.cacheUser(user);
    }
  }

  /** A profile, or a stub carrying the bare id when the server no longer returns the user. */
  async getUser(userId: string): Promise<MmUser> {
    await this.prefetchUsers([userId]);
    const user = this.users.get(userId);
    if (user) {
      return user;
    }
    const stub: MmUser = {
      id: userId,
      username: userId,
      nickname: "",
      first_name: "",
      last_name: "",
      is_bot: false,
      delete_at: 0,
    };
    this.users.set(userId, stub);
    return stub;
  }

  // --- announcements -----------------------------------------------------------------------

  ensureParticipant(userId: string, force = false): Promise<void> {
    return this.once(this.announcedParticipants, userId, force, async () => {
      const user = await this.getUser(userId);
      await this.publishEvent({
        type: "participant.upserted",
        participant: mapUser(user, this.baseUrl, this.ids),
        scope: { kind: "platform" },
      });
    });
  }

  ensureWorkspace(teamId: string, force = false): Promise<void> {
    return this.once(this.announcedWorkspaces, teamId, force, async () => {
      const team =
        this.teams.get(teamId) ?? (await this.api.team(teamId, "live"));
      this.teams.set(team.id, team);
      await this.publishEvent({
        type: "workspace.upserted",
        workspace: mapTeam(team, this.baseUrl, this.ids),
      });
    });
  }

  ensureChat(channelId: string, force = false): Promise<void> {
    return this.once(this.announcedChats, channelId, force, async () => {
      const channel = await this.loadChannel(channelId, force);
      const chat = await this.buildChat(channel);
      await this.publishEvent({
        type: "chat.upserted",
        chatId: this.ids.chat(channel.id),
        chat,
      });
      this.track(channel);
    });
  }

  ensureThread(rootPostId: string, channelId: string): Promise<void> {
    return this.once(this.announcedThreads, rootPostId, false, async () => {
      await this.ensureChat(channelId);
      await this.publishEvent({
        type: "thread.upserted",
        thread: {
          kind: "reply_chain",
          id: this.ids.thread(rootPostId),
          chatId: this.ids.chat(channelId),
          rootMessageId: this.ids.message(rootPostId),
        },
      });
    });
  }

  /** The chat as Parole sees it, with every object it names (team, counterpart, members) announced first. */
  async buildChat(channel: MmChannel): Promise<Chat> {
    switch (channel.type) {
      case "O":
      case "P": {
        await this.ensureWorkspace(channel.team_id);
        return mapChannel(
          channel,
          {
            canPost: await this.canPost(channel.id),
            memberIds: [],
            counterpart: null,
          },
          this.ids,
        );
      }
      case "D": {
        const counterpart = await this.getUser(
          dmCounterpartId(channel, this.meId),
        );
        await this.ensureParticipant(counterpart.id);
        return mapChannel(
          channel,
          { canPost: true, memberIds: [], counterpart },
          this.ids,
        );
      }
      case "G": {
        const memberIds = await this.api.channelMemberIds(channel.id, "live");
        await this.prefetchUsers(memberIds);
        await Promise.all(memberIds.map((id) => this.ensureParticipant(id)));
        return mapChannel(
          channel,
          { canPost: true, memberIds, counterpart: null },
          this.ids,
        );
      }
    }
  }

  /** "me" can post when any of the channel member's roles grants `create_post` (spec §1). */
  private async canPost(channelId: string): Promise<boolean> {
    try {
      const member = await this.api.myMembership(channelId, "live");
      const names = member.roles.split(" ").filter((name) => name !== "");
      const unknown = names.filter((name) => !this.rolePermissions.has(name));
      if (unknown.length > 0) {
        for (const role of await this.api.rolesByName(unknown, "live")) {
          this.rolePermissions.set(role.name, role.permissions);
        }
      }
      return names.some((name) =>
        this.rolePermissions.get(name)?.includes("create_post"),
      );
    } catch (cause) {
      // The roles endpoint is not confirmed readable by a non-admin token. Sends are refused
      // anyway, so a wrong guess here only mislabels a chat; it must not stall ingestion.
      this.log(
        `could not resolve posting rights for a channel; assuming it allows posting`,
        cause,
      );
      return true;
    }
  }

  // --- posts -------------------------------------------------------------------------------

  private async textLookups(
    post: MmPost,
    channel: MmChannel,
  ): Promise<TextLookups> {
    const wanted = mentionedUsernames(postBodyText(post)).filter(
      (name) => !this.usersByName.has(name),
    );
    if (wanted.length > 0) {
      for (const user of await this.api.usersByUsernames(wanted, "live")) {
        this.cacheUser(user);
      }
    }
    return {
      userByUsername: (username) => this.usersByName.get(username),
      channelDisplayName: (name) => {
        for (const candidate of this.channels.values()) {
          if (
            candidate.name === name &&
            candidate.team_id === channel.team_id
          ) {
            return candidate.display_name || candidate.name;
          }
        }
        return undefined;
      },
    };
  }

  private async filesOf(post: MmPost): Promise<MmFileInfo[]> {
    if (post.metadata.files.length > 0 || post.file_ids.length === 0) {
      return post.metadata.files;
    }
    return Promise.all(
      post.file_ids.map((id) => this.api.fileInfo(id, "live")),
    );
  }

  /** Announces everything a post names: its channel, its thread, its sender. */
  private async prepare(post: MmPost): Promise<MmChannel> {
    await this.ensureChat(post.channel_id);
    if (post.root_id) {
      await this.ensureThread(post.root_id, post.channel_id);
    }
    await this.ensureParticipant(post.user_id);
    return this.loadChannel(post.channel_id);
  }

  async publishCreated(post: MmPost, mode: PostMode): Promise<void> {
    if (post.original_id !== "") {
      return;
    }
    const channel = await this.prepare(post);
    if (isSystemPost(post)) {
      await this.publishSystem(post, channel, mode);
    } else {
      const lookups = await this.textLookups(post, channel);
      const message = mapRegularPost(
        post,
        await this.filesOf(post),
        lookups,
        this.ids,
      );
      for (const id of message.mentions) {
        await this.ensureParticipant(id.slice(id.indexOf("~") + 1));
      }
      await this.publishEvent({
        type: "message.created",
        chatId: message.chatId,
        message,
      });
    }
    const heals =
      mode === "catchup" ||
      (mode === "backfill" && post.metadata.reactions.length > 0);
    if (heals) {
      await this.publishReactionsReplaced(post, channel);
    }
  }

  private async publishSystem(
    post: MmPost,
    channel: MmChannel,
    mode: PostMode,
  ): Promise<void> {
    const { message, state } = mapSystemPost(post, channel, this.ids);
    if (mode === "backfill") {
      // A post from the backlog describes a past state, and pages arrive newest-first: replaying
      // its state event could overwrite what the chat is now. It stays in the timeline as an
      // unnamed action, which the contract does not tie to a state event.
      await this.publishEvent({
        type: "message.created",
        chatId: message.chatId,
        message: {
          ...message,
          action: { action: "other", platformType: post.type },
        },
      });
      return;
    }
    await this.publishState(state, message.chatId);
    await this.publishEvent({
      type: "message.created",
      chatId: message.chatId,
      message,
    });
  }

  private async publishState(
    state: SystemStateChange,
    chatId: ChatId,
  ): Promise<void> {
    if (state?.kind === "group") {
      await this.publishEvent({
        type: "group.changed",
        chatId,
        changeType: state.changeType,
        details: state.details,
      });
    } else if (state?.kind === "channel") {
      await this.publishEvent({
        type: "channel.changed",
        chatId,
        changes: state.changes,
      });
    }
  }

  /** A real edit only: pin, unpin and reaction bookkeeping also fire `post_edited` (spec §5.1). */
  isRealEdit(post: MmPost): boolean {
    return (
      post.edit_at > 0 && post.update_at - post.edit_at <= EDIT_UPDATE_SKEW_MS
    );
  }

  async publishEdited(post: MmPost): Promise<void> {
    if (post.original_id !== "" || isSystemPost(post)) {
      return;
    }
    const channel = await this.prepare(post);
    const lookups = await this.textLookups(post, channel);
    const message = mapRegularPost(
      post,
      await this.filesOf(post),
      lookups,
      this.ids,
    );
    await this.publishEvent({
      type: "message.edited",
      chatId: message.chatId,
      messageId: message.id,
      previousText: null,
      newText: message.text,
      editedAt: toIso(post.edit_at),
      content: { scope: "message", message },
    });
  }

  /** A deleted post; deleting a root deletes the thread (spec §4), so a root also publishes `thread.deleted`. */
  async publishDeleted(post: MmPost): Promise<void> {
    if (post.original_id !== "") {
      return;
    }
    await this.ensureChat(post.channel_id);
    const chatId = this.ids.chat(post.channel_id);
    const deletedAt = toIso(post.delete_at > 0 ? post.delete_at : this.now());
    await this.publishEvent({
      type: "message.deleted",
      chatId,
      messageId: this.ids.message(post.id),
      deletedAt,
    });
    if (post.root_id === "") {
      await this.ensureThread(post.id, post.channel_id);
      await this.publishEvent({
        type: "thread.deleted",
        chatId,
        threadId: this.ids.thread(post.id),
        deletedAt,
      });
    }
  }

  async publishReactionsReplaced(
    post: MmPost,
    channel?: MmChannel,
  ): Promise<void> {
    const resolved = channel ?? (await this.prepare(post));
    const reactions = [];
    for (const reaction of post.metadata.reactions) {
      await this.ensureParticipant(reaction.user_id);
      reactions.push({
        participantId: this.ids.participant(reaction.user_id),
        reaction: reaction.emoji_name,
        display: await this.emojiFor(reaction.emoji_name),
      });
    }
    await this.publishEvent({
      type: "reactions.replaced",
      chatId: this.ids.chat(resolved.id),
      messageId: this.ids.message(post.id),
      reactions,
    });
  }

  private async emojiFor(name: string) {
    let image = this.emojiImages.get(name);
    if (image === undefined) {
      try {
        image = await this.api.customEmojiImageUrl(name);
        this.emojiImages.set(name, image);
      } catch {
        // Cosmetic: the key `reaction` is what matters, so a lookup failure must not lose the reaction.
        image = null;
      }
    }
    return emojiDisplay(name, image);
  }

  /** What `since` returned for one post of a catch-up pass (spec §7.2). */
  async replay(post: MmPost, since: number): Promise<void> {
    if (post.original_id !== "") {
      return;
    }
    if (post.delete_at > 0) {
      await this.publishDeleted(post);
    } else if (post.create_at > since) {
      await this.publishCreated(post, "catchup");
    } else {
      if (post.edit_at > since) {
        await this.publishEdited(post);
      }
      await this.publishReactionsReplaced(post);
    }
  }

  // --- teams and channels (used by sync and by live events) ----------------------------------

  async publishAccessLost(channelId: string): Promise<void> {
    await this.publishEvent({
      type: "channel.changed",
      chatId: this.ids.chat(channelId),
      changes: { access: { state: "lost", since: toIso(this.now()) } },
    });
  }

  async publishWorkspaceRemoved(
    teamId: string,
    reason: "deleted" | "access_lost",
  ): Promise<void> {
    await this.publishEvent({
      type: "workspace.removed",
      workspaceId: this.ids.workspace(teamId),
      reason,
    });
  }

  workspaceFor(team: MmTeam): Workspace {
    return mapTeam(team, this.baseUrl, this.ids);
  }

  participantFor(user: MmUser): Participant {
    return mapUser(user, this.baseUrl, this.ids);
  }

  // --- live frames -------------------------------------------------------------------------

  private async handleFrame(frame: WsEventFrame): Promise<void> {
    const channelId = frame.broadcast.channel_id ?? "";
    switch (frame.event) {
      case "posted":
        return this.onPosted(WsPostedData.parse(frame.data).post);
      case "post_edited":
        return this.onPostEdited(WsPostData.parse(frame.data).post);
      case "post_deleted":
        return this.onPostDeleted(WsPostData.parse(frame.data).post);
      case "reaction_added":
      case "reaction_removed":
        return this.onReaction(
          frame.event,
          WsReactionData.parse(frame.data).reaction,
          channelId,
        );
      case "channel_created":
      case "direct_added":
      case "group_added":
        return this.onChannelAppeared(frame, channelId);
      case "channel_updated":
        return this.onChannelUpdated(WsChannelData.parse(frame.data).channel);
      case "channel_converted":
        return this.onChannelConverted(frame);
      case "channel_deleted":
        return this.onChannelDeleted(
          WsChannelIdData.parse(frame.data).channel_id,
        );
      case "channel_restored":
        return this.onChannelRestored(
          WsChannelIdData.parse(frame.data).channel_id,
        );
      case "user_added":
        return this.onUserAdded(WsUserIdData.parse(frame.data), channelId);
      case "user_removed":
        return this.onUserRemoved(frame, channelId);
      case "added_to_team":
      case "update_team":
      case "restore_team":
        return this.onTeamChanged(frame);
      case "leave_team":
        return this.onLeaveTeam(WsUserIdData.parse(frame.data));
      case "delete_team":
        return this.publishWorkspaceRemoved(
          WsTeamData.parse(frame.data).team.id,
          "deleted",
        );
      case "user_updated":
        return this.onUserUpdated(WsUserUpdatedData.parse(frame.data).user);
      case "typing":
        return this.onTyping(WsTypingData.parse(frame.data), channelId);
      case "status_change":
        return this.onStatus(WsStatusData.parse(frame.data));
      default:
        // hello is handled by the socket listener; channel_viewed, preferences_changed and
        // thread_* are per-user UI state (spec §5.1).
        return;
    }
  }

  private async onPosted(post: MmPost): Promise<void> {
    await this.publishCreated(post, "live");
    this.advance(post.channel_id, post.update_at);
  }

  private async onPostEdited(post: MmPost): Promise<void> {
    if (this.isRealEdit(post)) {
      await this.publishEdited(post);
    }
    this.advance(post.channel_id, post.update_at);
  }

  private async onPostDeleted(post: MmPost): Promise<void> {
    await this.publishDeleted(post);
    this.advance(post.channel_id, Math.max(post.update_at, post.delete_at));
  }

  private async onReaction(
    event: "reaction_added" | "reaction_removed",
    reaction: MmReaction,
    broadcastChannelId: string,
  ): Promise<void> {
    const channelId = reaction.channel_id ?? broadcastChannelId;
    if (channelId === "") {
      this.log(`${event} named no channel; dropped`);
      return;
    }
    await this.ensureChat(channelId);
    await this.ensureParticipant(reaction.user_id);
    const common = {
      chatId: this.ids.chat(channelId),
      messageId: this.ids.message(reaction.post_id),
      participantId: this.ids.participant(reaction.user_id),
      reaction: reaction.emoji_name,
      display: await this.emojiFor(reaction.emoji_name),
    };
    await this.publishEvent(
      event === "reaction_added"
        ? {
            type: "reaction.added",
            ...common,
            reactedAt: toIso(reaction.create_at || this.now()),
          }
        : { type: "reaction.removed", ...common, removedAt: toIso(this.now()) },
    );
  }

  private async onChannelAppeared(
    frame: WsEventFrame,
    broadcastChannelId: string,
  ): Promise<void> {
    const channelId =
      z.object({ channel_id: z.string().optional() }).parse(frame.data)
        .channel_id ?? broadcastChannelId;
    if (channelId !== "") {
      await this.ensureChat(channelId, true);
    }
  }

  private async onChannelUpdated(updated: MmChannel): Promise<void> {
    const previous = this.channels.get(updated.id);
    this.channels.set(updated.id, updated);
    if (!previous || !this.announcedChats.has(updated.id)) {
      await this.ensureChat(updated.id, true);
      return;
    }
    const chatId = this.ids.chat(updated.id);
    if (updated.type === "G") {
      if (updated.display_name !== previous.display_name) {
        await this.publishEvent({
          type: "group.changed",
          chatId,
          changeType: "name_changed",
          details: { name: updated.display_name },
        });
      }
      return;
    }
    if (updated.type === "D") {
      return;
    }
    const changes = channelPatch(previous, updated, this.ids);
    if (Object.keys(changes).length > 0) {
      await this.ensureChat(updated.id);
      await this.publishEvent({ type: "channel.changed", chatId, changes });
    }
  }

  private async onChannelConverted(frame: WsEventFrame): Promise<void> {
    const { channel_id: channelId } = WsChannelIdData.parse(frame.data);
    const type = z
      .object({ channel_type: z.enum(["O", "P"]) })
      .parse(frame.data).channel_type;
    const previous = this.channels.get(channelId);
    if (previous) {
      this.channels.set(channelId, { ...previous, type });
    }
    await this.ensureChat(channelId);
    await this.publishEvent({
      type: "channel.changed",
      chatId: this.ids.chat(channelId),
      changes: {
        visibility: type === "O" ? "public" : "private",
        platformKind: type,
      },
    });
  }

  /**
   * `channel_deleted` is the same event for an archive and a permanent delete (verified in the
   * server source, not distinguishable on the wire), so ask the server: 404 means gone for good.
   */
  private async onChannelDeleted(channelId: string): Promise<void> {
    let gone = false;
    try {
      this.channels.set(channelId, await this.api.channel(channelId, "live"));
    } catch (error) {
      gone =
        error instanceof MattermostHttpError && error.status === HTTP_NOT_FOUND;
      if (!gone) {
        this.log(
          "could not tell whether a deleted channel was archived; treating it as archived",
          error,
        );
      }
    }
    const chatId = this.ids.chat(channelId);
    if (gone) {
      await this.publishEvent({
        type: "chat.deleted",
        chatId,
        deletedAt: toIso(this.now()),
      });
      return;
    }
    await this.ensureChat(channelId);
    await this.publishEvent({
      type: "channel.changed",
      chatId,
      changes: { archived: true },
    });
  }

  private async onChannelRestored(channelId: string): Promise<void> {
    await this.loadChannel(channelId, true);
    await this.ensureChat(channelId);
    await this.publishEvent({
      type: "channel.changed",
      chatId: this.ids.chat(channelId),
      changes: { archived: false },
    });
  }

  private async onUserAdded(
    data: z.infer<typeof WsUserIdData>,
    broadcastChannelId: string,
  ): Promise<void> {
    const channelId = data.channel_id ?? broadcastChannelId;
    if (channelId === "") {
      return;
    }
    if (data.user_id === this.meId) {
      // Back in a channel (or newly in one): re-announce with active access, then heal the gap.
      delete this.state.channels[channelId]?.lostAt;
      await this.ensureChat(channelId, true);
      this.sync.scheduleChannel(channelId);
      return;
    }
    await this.ensureChat(channelId);
    await this.ensureParticipant(data.user_id);
    await this.publishEvent({
      type: "group.changed",
      chatId: this.ids.chat(channelId),
      changeType: "participant_added",
      details: { participantId: this.ids.participant(data.user_id) },
    });
  }

  /** Two shapes: members of the channel get `{user_id}` with the channel in `broadcast`; the removed user gets `{channel_id}` with themselves in `broadcast` (verified in the server source). */
  private async onUserRemoved(
    frame: WsEventFrame,
    broadcastChannelId: string,
  ): Promise<void> {
    const data = z
      .object({
        user_id: z.string().optional(),
        channel_id: z.string().optional(),
      })
      .parse(frame.data);
    const channelId = data.channel_id ?? broadcastChannelId;
    const userId = data.user_id ?? frame.broadcast.user_id ?? "";
    if (channelId === "" || userId === "") {
      return;
    }
    const type =
      this.channels.get(channelId)?.type ??
      this.state.channels[channelId]?.type;
    if (userId === this.meId && (type === "O" || type === "P")) {
      await this.markLost(channelId);
      return;
    }
    await this.ensureChat(channelId);
    await this.publishEvent({
      type: "group.changed",
      chatId: this.ids.chat(channelId),
      changeType: "participant_removed",
      details: { participantId: this.ids.participant(userId) },
    });
  }

  /** Access lost, never `chat.deleted`: the history stays (contract §5). */
  async markLost(channelId: string): Promise<void> {
    const entry = this.state.channels[channelId];
    if (entry?.lostAt) {
      return;
    }
    if (entry) {
      entry.lostAt = this.now();
      await this.saveState();
    }
    await this.publishAccessLost(channelId);
  }

  private async onTeamChanged(frame: WsEventFrame): Promise<void> {
    const parsed = z
      .object({
        team_id: z.string().optional(),
        user_id: z.string().optional(),
        team: z.string().optional(),
      })
      .parse(frame.data);
    const teamId =
      parsed.team_id ??
      (parsed.team ? WsTeamData.parse(frame.data).team.id : "");
    if (
      teamId === "" ||
      (parsed.user_id !== undefined && parsed.user_id !== this.meId)
    ) {
      return;
    }
    if (parsed.team) {
      this.cacheTeam(WsTeamData.parse(frame.data).team);
    }
    await this.ensureWorkspace(teamId, true);
    if (!this.state.teams.includes(teamId)) {
      this.state.teams.push(teamId);
      await this.saveState();
    }
  }

  private async onLeaveTeam(data: z.infer<typeof WsUserIdData>): Promise<void> {
    if (data.user_id !== this.meId || !data.team_id) {
      return;
    }
    this.state.teams = this.state.teams.filter((id) => id !== data.team_id);
    await this.saveState();
    await this.publishWorkspaceRemoved(data.team_id, "access_lost");
  }

  private async onUserUpdated(user: MmUser): Promise<void> {
    const known = this.users.has(user.id);
    this.cacheUser(user);
    if (known) {
      await this.ensureParticipant(user.id, true);
    }
  }

  private async onTyping(
    data: z.infer<typeof WsTypingData>,
    channelId: string,
  ): Promise<void> {
    if (channelId === "") {
      return;
    }
    await this.ensureChat(channelId);
    await this.ensureParticipant(data.user_id);
    if (data.parent_id !== "") {
      await this.ensureThread(data.parent_id, channelId);
    }
    await this.publishEvent({
      type: "typing.started",
      chatId: this.ids.chat(channelId),
      ...(data.parent_id === ""
        ? {}
        : { threadId: this.ids.thread(data.parent_id) }),
      participantId: this.ids.participant(data.user_id),
    });
  }

  private async onStatus(data: z.infer<typeof WsStatusData>): Promise<void> {
    await this.ensureParticipant(data.user_id);
    await this.publishEvent({
      type: "presence.changed",
      participantId: this.ids.participant(data.user_id),
      status: presenceStatus(data.status),
    });
  }
}

function channelPatch(previous: MmChannel, updated: MmChannel, ids: ServerIds) {
  const changes: {
    name?: string;
    topic?: string | null;
    visibility?: "public" | "private";
    platformKind?: string;
    workspaceId?: WorkspaceId;
  } = {};
  if (updated.display_name !== previous.display_name) {
    changes.name = updated.display_name;
  }
  if (updated.header !== previous.header) {
    changes.topic = updated.header === "" ? null : updated.header;
  }
  if (updated.type !== previous.type) {
    changes.visibility = updated.type === "O" ? "public" : "private";
    changes.platformKind = updated.type;
  }
  if (updated.team_id !== previous.team_id) {
    changes.workspaceId = ids.workspace(updated.team_id);
  }
  return changes;
}
