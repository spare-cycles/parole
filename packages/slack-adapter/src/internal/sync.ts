import {
  activeAccess,
  classifyMessage,
  isReply,
  isThreadRoot,
  lostAccess,
  mapRegular,
} from "./mapping.js";
import { compareTs, msToTs, tsToIso } from "./slackIds.js";
import {
  ConversationsHistoryResponse,
  ConversationsListResponse,
  type SlackChannel,
  type SlackMessage,
} from "./slackTypes.js";
import { paginate } from "./webClient.js";
import type { WorkspaceContext } from "./workspaceContext.js";

const HISTORY_PAGE_SIZE = 1000;
const DAY_MS = 86_400_000;

export interface SyncConfig {
  /** First-run history depth (contract decision 2). */
  backfillDays: number;
  /** How far before the cursor gap healing re-reads for replies and edits (slack.md §6). */
  replyWindowDays: number;
}

class SyncStoppedError extends Error {}

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  backfillDays: 90,
  replyWindowDays: 7,
};

/**
 * First-run backfill and gap healing, per channel, from the Web API (slack.md §6). The only state
 * is one cursor per channel in STATE_DIR; confirm-then-persist, as the iMessage cursors do.
 */
export class Syncer {
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(
    private readonly ctx: WorkspaceContext,
    private readonly config: SyncConfig = DEFAULT_SYNC_CONFIG,
  ) {}

  /** Resolves when the pass running now, if any, has finished; starts nothing. */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** Ends the current pass at its next message and refuses new ones (shutdown). */
  stop(): void {
    this.stopped = true;
  }

  private checkNotStopped(): void {
    if (this.stopped) {
      throw new SyncStoppedError();
    }
  }

  /** Runs a full pass; a call during a pass schedules exactly one more after it. */
  syncAll(): Promise<void> {
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    const run = (async () => {
      do {
        this.again = false;
        try {
          await this.pass();
        } catch (cause) {
          if (!(cause instanceof SyncStoppedError)) {
            this.ctx.error("slack-adapter: sync pass failed", cause);
          }
        }
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async pass(): Promise<void> {
    await this.ctx.exclusive(() => this.ctx.ensureWorkspace());
    await this.ctx.directory.loadEmoji().catch((cause) => {
      this.ctx.error("slack-adapter: emoji.list failed", cause);
    });
    const visible = await this.listVisibleChannels();
    const visibleParoleIds = new Set<string>();
    for (const channel of visible) {
      visibleParoleIds.add(this.ctx.ids.paroleChannel(channel.id));
    }
    await this.healVanished(visible, visibleParoleIds);
    for (const channel of visible) {
      try {
        await this.syncChannel(channel);
      } catch (cause) {
        if (cause instanceof SyncStoppedError) {
          throw cause;
        }
        this.ctx.error(`slack-adapter: sync of ${channel.id} failed`, cause);
      }
    }
  }

  async listVisibleChannels(): Promise<SlackChannel[]> {
    const channels: SlackChannel[] = [];
    for await (const page of paginate(
      this.ctx.client,
      "conversations.list",
      {
        types: "public_channel,private_channel,mpim,im",
        exclude_archived: false,
        limit: HISTORY_PAGE_SIZE,
      },
      ConversationsListResponse,
      (p) => p.response_metadata?.next_cursor,
    )) {
      channels.push(...page.channels);
    }
    // A public channel the account never joined is readable but not part of its inbox.
    return channels.filter((channel) => channel.is_member !== false);
  }

  /** Channels we synced before that are no longer listed: lost, or renamed by Slack while down. */
  private async healVanished(
    visible: SlackChannel[],
    visibleParoleIds: Set<string>,
  ): Promise<void> {
    const { teamId, state, ids } = this.ctx;
    const unknown = visible.filter(
      (channel) =>
        state.progress(teamId, ids.paroleChannel(channel.id)).cursor ===
        undefined,
    );
    for (const paroleId of state.knownChannels(teamId)) {
      if (visibleParoleIds.has(paroleId)) {
        continue;
      }
      const progress = state.progress(teamId, paroleId);
      const successor = unknown.find(
        (candidate) =>
          progress.created !== undefined &&
          candidate.created === progress.created &&
          candidate.creator === progress.creator,
      );
      if (successor) {
        await state.recordAlias(successor.id, state.slackChannelId(paroleId));
        continue;
      }
      if (progress.lostSince !== undefined) {
        continue;
      }
      const since = this.ctx.nowIso();
      await this.ctx.exclusive(async () => {
        const slackId = state.slackChannelId(paroleId);
        await this.ctx.ensureChat(slackId).catch(() => false);
        await this.ctx.emit({
          ...this.ctx.envelope(),
          type: "channel.changed",
          chatId: ids.chat(slackId),
          changes: { access: lostAccess(since) },
        });
      });
      await state.setProgress(teamId, paroleId, {
        ...progress,
        lostSince: since,
      });
    }
  }

  async syncChannel(channel: SlackChannel): Promise<void> {
    const { teamId, state, ids } = this.ctx;
    const paroleId = ids.paroleChannel(channel.id);
    let progress = state.progress(teamId, paroleId);
    const regained = progress.lostSince !== undefined;
    await this.ctx.exclusive(async () => {
      // Always re-announce: a rename or topic change during downtime arrives here, nowhere else.
      const published = await this.ctx.publishChat(channel.id, channel);
      if (!published) {
        throw new Error(`cannot describe channel ${channel.id}`);
      }
      if (regained) {
        const chat = this.ctx.directory.knownChat(ids.chat(channel.id));
        if (chat?.kind === "channel") {
          await this.ctx.emit({
            ...this.ctx.envelope(),
            type: "channel.changed",
            chatId: chat.id,
            changes: { access: activeAccess() },
          });
        }
      }
    });
    if (progress.created === undefined && channel.created !== undefined) {
      progress = {
        ...progress,
        created: channel.created,
        creator: channel.creator,
      };
      await state.setProgress(teamId, paroleId, progress);
    }
    if (regained) {
      const { lostSince: _lost, ...rest } = progress;
      progress = rest;
      await state.setProgress(teamId, paroleId, progress);
    }
    if (progress.cursor === undefined) {
      await this.backfill(channel.id, paroleId);
    } else {
      await this.heal(channel.id, paroleId, progress.cursor);
    }
    // Replayed topic and name posts each published a channel.changed, oldest last during a
    // backfill: announcing the channel again restores what Slack says now.
    await this.ctx.exclusive(() => this.ctx.publishChat(channel.id, channel));
  }

  /** Newest first, down to the horizon, resumable at a page boundary. */
  private async backfill(
    slackChannelId: string,
    paroleId: string,
  ): Promise<void> {
    const { teamId, state } = this.ctx;
    const horizon = msToTs(
      this.ctx.now().getTime() - this.config.backfillDays * DAY_MS,
    );
    const existing = state.progress(teamId, paroleId);
    let newest = existing.backfill?.newest;
    let latest = existing.backfill?.resumeBefore;
    for (;;) {
      const page = await this.ctx.client.call(
        "conversations.history",
        {
          channel: slackChannelId,
          oldest: horizon,
          latest,
          inclusive: false,
          limit: HISTORY_PAGE_SIZE,
        },
        ConversationsHistoryResponse,
      );
      const messages = [...page.messages].sort((a, b) => compareTs(b.ts, a.ts));
      const first = messages[0];
      const last = messages[messages.length - 1];
      if (first && (newest === undefined || compareTs(first.ts, newest) > 0)) {
        newest = first.ts;
      }
      for (const message of messages) {
        await this.publishHistoryMessage(slackChannelId, message, undefined);
      }
      if (!page.has_more || !last) {
        break;
      }
      latest = last.ts;
      await state.setProgress(teamId, paroleId, {
        ...state.progress(teamId, paroleId),
        backfill: { newest: newest ?? last.ts, resumeBefore: latest },
      });
    }
    const { backfill: _done, ...rest } = state.progress(teamId, paroleId);
    await state.setProgress(teamId, paroleId, {
      ...rest,
      // An empty channel still gets a cursor, or every boot would backfill it again.
      cursor: newest ?? horizon,
    });
  }

  private async heal(
    slackChannelId: string,
    paroleId: string,
    cursor: string,
  ): Promise<void> {
    const { teamId, state } = this.ctx;
    const windowStart = msToTs(
      Number(cursor) * 1000 - this.config.replyWindowDays * DAY_MS,
    );
    const messages: SlackMessage[] = [];
    for await (const page of paginate(
      this.ctx.client,
      "conversations.history",
      {
        channel: slackChannelId,
        oldest: windowStart,
        limit: HISTORY_PAGE_SIZE,
      },
      ConversationsHistoryResponse,
      (p) => (p.has_more ? p.response_metadata?.next_cursor : undefined),
    )) {
      messages.push(...page.messages);
    }
    messages.sort((a, b) => compareTs(a.ts, b.ts));
    let newest = cursor;
    for (const message of messages) {
      const newestReply = await this.publishHistoryMessage(
        slackChannelId,
        message,
        cursor,
      );
      // Replies count too: a cursor left behind them would fetch the same replies on every
      // reconnect. History is complete up to now, so moving past them skips no top-level message.
      for (const ts of [message.ts, newestReply]) {
        if (ts !== undefined && compareTs(ts, newest) > 0) {
          newest = ts;
        }
      }
    }
    if (compareTs(newest, cursor) !== 0) {
      await state.setProgress(teamId, paroleId, {
        ...state.progress(teamId, paroleId),
        cursor: newest,
      });
    }
  }

  /**
   * One message read from history. With a `cursor` (gap healing) a message at or before it was
   * published already: only its edit, new replies and current reactions are news.
   */
  private async publishHistoryMessage(
    slackChannelId: string,
    message: SlackMessage,
    cursor: string | undefined,
  ): Promise<string | undefined> {
    this.checkNotStopped();
    const isNew = cursor === undefined || compareTs(message.ts, cursor) > 0;
    await this.ctx.directory.prefetchUsersOf([message]);
    const kind = classifyMessage(message);
    if (kind === "regular" || kind === "system") {
      if (isNew) {
        await this.ctx.exclusive(async () => {
          await this.ctx.emitMessage(slackChannelId, message);
          await this.ctx.emitReactionsReplaced(slackChannelId, message);
        });
      } else {
        await this.publishWindowMessage(slackChannelId, message, cursor);
      }
    }
    return isThreadRoot(message)
      ? this.publishReplies(slackChannelId, message, cursor)
      : undefined;
  }

  /** A message older than the cursor, re-read for the reply window: edits and reactions only. */
  private async publishWindowMessage(
    slackChannelId: string,
    message: SlackMessage,
    cursor: string | undefined,
  ): Promise<void> {
    if (cursor === undefined) {
      return;
    }
    await this.ctx.exclusive(async () => {
      if (
        classifyMessage(message) === "regular" &&
        message.edited &&
        compareTs(message.edited.ts, cursor) > 0
      ) {
        const next = mapRegular(
          slackChannelId,
          message,
          this.ctx.mappingContext(),
        );
        await this.ctx.ensureChatOrThrow(slackChannelId);
        await this.ctx.emit({
          ...this.ctx.envelope(),
          type: "message.edited",
          chatId: next.chatId,
          messageId: next.id,
          newText: next.text,
          editedAt: tsToIso(message.edited.ts),
          content: { scope: "message", message: next },
        });
      }
      await this.ctx.emitReactionsReplaced(slackChannelId, message);
    });
  }

  private async publishReplies(
    slackChannelId: string,
    root: SlackMessage,
    cursor: string | undefined,
  ): Promise<string | undefined> {
    // Gap healing only needs replies since the cursor, and only for roots that have some.
    await this.ctx.exclusive(() =>
      this.ctx.refreshThread(slackChannelId, root),
    );
    if (
      cursor !== undefined &&
      (root.latest_reply === undefined ||
        compareTs(root.latest_reply, cursor) <= 0)
    ) {
      return;
    }
    const replies: SlackMessage[] = [];
    for await (const page of paginate(
      this.ctx.client,
      "conversations.replies",
      {
        channel: slackChannelId,
        ts: root.ts,
        oldest: cursor,
        limit: HISTORY_PAGE_SIZE,
      },
      ConversationsHistoryResponse,
      (p) => (p.has_more ? p.response_metadata?.next_cursor : undefined),
    )) {
      replies.push(...page.messages);
    }
    let newest: string | undefined;
    for (const reply of replies) {
      if (reply.ts === root.ts || !isReply(reply)) {
        continue;
      }
      if (newest === undefined || compareTs(reply.ts, newest) > 0) {
        newest = reply.ts;
      }
      await this.ctx.directory.prefetchUsersOf([reply]);
      await this.ctx.exclusive(async () => {
        await this.ctx.emitMessage(slackChannelId, reply);
        await this.ctx.emitReactionsReplaced(slackChannelId, reply);
      });
    }
    return newest;
  }
}
