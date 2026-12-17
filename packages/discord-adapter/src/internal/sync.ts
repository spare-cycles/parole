import type { APIMessage } from "discord-api-types/v10";
import { ChannelType, PermissionFlagsBits } from "discord-api-types/v10";
import type { CursorTracker } from "./cursorTracker.js";
import {
  type ArchivedThreadsPage,
  DISCORD_HISTORY_PAGE_SIZE,
  type DiscordApi,
  isDiscordForbidden,
  isDiscordNotFound,
} from "./discordApi.js";
import type { EventBridge, Log, ResolvedChannel } from "./eventBridge.js";
import type { GuildDirectory } from "./guildDirectory.js";
import { compareSnowflakes, maxSnowflake, snowflakeToMs } from "./snowflake.js";

const MS_PER_DAY = 86_400_000;

export interface SyncConfig {
  backfillDays: number;
  now: () => number;
}

function isThreadsOnlyParent(type: ChannelType): boolean {
  return type === ChannelType.GuildForum || type === ChannelType.GuildMedia;
}

/**
 * Initial backfill and downtime gap healing (spec §9), run as one background queue so live events
 * are never held up behind a long history walk and REST pacing stays with `@discordjs/rest`.
 *
 * Per channel or thread, in this order: heal the gap after the persisted high-water id, then
 * backfill newest-first down to the 90-day horizon if that has not finished. A gateway RESUME
 * replays missed events itself, so this only runs after a fresh GUILD_CREATE (a new session, or a
 * guild joined). Lossy by construction: deletes made while down are invisible, edits to messages
 * older than the high-water id are invisible, and REST reactions carry counts, not users.
 */
export class Synchronizer {
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly bridge: EventBridge;
  private readonly directory: GuildDirectory;
  private readonly api: DiscordApi;
  private readonly tracker: CursorTracker;
  private readonly config: SyncConfig;
  private readonly log: Log;

  constructor(deps: {
    bridge: EventBridge;
    directory: GuildDirectory;
    api: DiscordApi;
    tracker: CursorTracker;
    config: SyncConfig;
    log: Log;
  }) {
    this.bridge = deps.bridge;
    this.directory = deps.directory;
    this.api = deps.api;
    this.tracker = deps.tracker;
    this.config = deps.config;
    this.log = deps.log;
  }

  /** Resolves when everything queued so far has finished. */
  idle(): Promise<void> {
    return this.queue;
  }

  stop(): Promise<void> {
    this.stopped = true;
    return this.queue;
  }

  private enqueue(label: string, job: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.stopped) {
        return;
      }
      try {
        await job();
      } catch (error) {
        this.log(`discord-adapter: sync ${label} failed`, error);
      }
    });
  }

  syncGuild(guildId: string): void {
    this.enqueue(`guild ${guildId}`, async () => {
      for (const channel of this.directory.channelsOfGuild(guildId)) {
        if (!isThreadsOnlyParent(channel.type)) {
          await this.syncTarget(channel.id);
        }
        for (const thread of this.directory.threadsOfChannel(channel.id)) {
          await this.syncTarget(thread.id);
        }
        await this.scanArchivedThreads(channel.id);
      }
    });
  }

  /** One channel or thread that just became visible or was created. */
  syncOne(channelId: string): void {
    this.enqueue(`channel ${channelId}`, () => this.syncTarget(channelId));
  }

  /** Known DM channels: no GUILD_CREATE names them, the cursor file does. */
  syncKnownDms(): void {
    this.enqueue("dms", async () => {
      for (const channelId of this.tracker.channelIds()) {
        if (this.tracker.get(channelId)?.guildId === null) {
          await this.syncTarget(channelId);
        }
      }
    });
  }

  /** A channel or thread created live has nothing before it: skip the backfill. */
  markNewlyCreated(channelId: string, resolved: ResolvedChannel): void {
    const cursor = this.tracker.ensure(channelId, this.originOf(resolved), 0);
    if (cursor.backfill.state !== "done") {
      void this.tracker.setBackfill(channelId, { state: "done" });
    }
  }

  private originOf(resolved: ResolvedChannel) {
    return resolved.kind === "thread"
      ? { guildId: resolved.guildId, parentId: resolved.parentId }
      : {
          guildId: resolved.kind === "chat" ? resolved.guildId : null,
          parentId: null,
        };
  }

  private horizonMs(): number {
    return this.config.now() - this.config.backfillDays * MS_PER_DAY;
  }

  private canRead(resolved: ResolvedChannel): boolean {
    if (resolved.kind === "dm") {
      return true;
    }
    const permissions = this.directory.botPermissions(
      resolved.kind === "thread" ? resolved.threadId : resolved.channelId,
    );
    const needed =
      PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;
    return permissions === undefined || (permissions & needed) === needed;
  }

  private async syncTarget(channelId: string): Promise<void> {
    const resolved = await this.bridge.resolve(channelId);
    if (!resolved) {
      return;
    }
    if (!this.canRead(resolved)) {
      this.log(
        `discord-adapter: skipping history of ${channelId}: the bot lacks READ_MESSAGE_HISTORY there`,
      );
      return;
    }
    this.tracker.ensure(channelId, this.originOf(resolved), this.horizonMs());
    try {
      await this.heal(channelId, resolved);
      await this.backfill(channelId, resolved);
    } catch (error) {
      if (isDiscordForbidden(error) || isDiscordNotFound(error)) {
        this.tracker.abortHeal(channelId);
        this.log(
          `discord-adapter: history of ${channelId} is no longer readable, skipped`,
        );
        return;
      }
      throw error;
    }
  }

  private async heal(
    channelId: string,
    resolved: ResolvedChannel,
  ): Promise<void> {
    const start = this.tracker.get(channelId)?.high ?? null;
    if (start === null) {
      return;
    }
    this.tracker.beginHeal(channelId);
    let after = start;
    let healedHigh: string | null = start;
    for (;;) {
      const page = await this.api.getMessages(channelId, { after });
      if (page.length === 0) {
        break;
      }
      const ascending = [...page].sort((a, b) => compareSnowflakes(a.id, b.id));
      for (const message of ascending) {
        await this.bridge.publishMessage(message, resolved, {
          historical: true,
        });
        healedHigh = maxSnowflake(healedHigh, message.id);
      }
      after = ascending.at(-1)?.id ?? after;
      if (page.length < DISCORD_HISTORY_PAGE_SIZE) {
        break;
      }
    }
    await this.tracker.endHeal(channelId, healedHigh);
  }

  private async backfill(
    channelId: string,
    resolved: ResolvedChannel,
  ): Promise<void> {
    const state = this.tracker.get(channelId)?.backfill;
    if (!state || state.state === "done") {
      return;
    }
    const { horizonMs } = state;
    let before = state.state === "running" ? state.floor : undefined;
    for (;;) {
      const page: APIMessage[] = await this.api.getMessages(
        channelId,
        before ? { before } : {},
      );
      let reachedHorizon = false;
      for (const message of page) {
        if (snowflakeToMs(message.id) < horizonMs) {
          reachedHorizon = true;
          break;
        }
        await this.bridge.publishMessage(message, resolved, {
          historical: true,
        });
      }
      const oldest = page.at(-1);
      if (
        reachedHorizon ||
        page.length < DISCORD_HISTORY_PAGE_SIZE ||
        !oldest
      ) {
        await this.tracker.setBackfill(channelId, { state: "done" });
        return;
      }
      before = oldest.id;
      await this.tracker.setBackfill(channelId, {
        state: "running",
        horizonMs,
        floor: before,
      });
    }
  }

  /**
   * Archived threads are absent from GUILD_CREATE: they are found by paging the archived listings,
   * newest archive first, down to the previous scan (or the horizon on a first run). Private
   * archived threads are listed only for those the bot joined (least privilege, spec §12.4).
   */
  private async scanArchivedThreads(channelId: string): Promise<void> {
    const channel = this.directory.channel(channelId);
    if (
      !channel ||
      channel.type === ChannelType.GuildVoice ||
      channel.type === ChannelType.GuildStageVoice
    ) {
      return;
    }
    const resolved = await this.bridge.resolve(channelId);
    if (!(resolved && this.canRead(resolved))) {
      return;
    }
    const scanStartedAt = this.config.now();
    const floorMs =
      this.tracker.get(channelId)?.threadsScannedAtMs ?? this.horizonMs();
    const listings = [
      (before?: string) => this.api.getPublicArchivedThreads(channelId, before),
      (before?: string) =>
        this.api.getJoinedPrivateArchivedThreads(channelId, before),
    ];
    for (const list of listings) {
      await this.scanListing(channelId, list, floorMs);
    }
    await this.tracker.setThreadsScanned(channelId, scanStartedAt);
  }

  private async scanListing(
    channelId: string,
    list: (before?: string) => Promise<ArchivedThreadsPage>,
    floorMs: number,
  ): Promise<void> {
    let before: string | undefined;
    for (;;) {
      let page: ArchivedThreadsPage;
      try {
        page = await list(before);
      } catch (error) {
        if (isDiscordForbidden(error) || isDiscordNotFound(error)) {
          return;
        }
        throw error;
      }
      const reachedFloor = await this.syncListedThreads(
        channelId,
        page,
        floorMs,
      );
      if (reachedFloor) {
        return;
      }
      before = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
      if (!page.hasMore || page.threads.length === 0) {
        return;
      }
    }
  }

  /** Returns true once a thread older than the floor was met (the listing is newest first). */
  private async syncListedThreads(
    channelId: string,
    page: ArchivedThreadsPage,
    floorMs: number,
  ): Promise<boolean> {
    const guildId = this.directory.guildOf(channelId) ?? null;
    for (const thread of page.threads) {
      const archivedAt = thread.thread_metadata?.archive_timestamp;
      if (archivedAt && Date.parse(archivedAt) < floorMs) {
        return true;
      }
      this.directory.upsertChannel(guildId, thread);
      await this.bridge.upsertThread(thread.id);
      await this.syncTarget(thread.id);
    }
    return false;
  }
}
