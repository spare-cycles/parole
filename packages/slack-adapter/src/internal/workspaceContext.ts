import { randomUUID } from "node:crypto";
import type {
  AmqpPublisher,
  Emoji,
  ErrorSink,
  Message,
  Participant,
  StandardEvent,
} from "@parole/standard";
import type { Directory } from "./directory.js";
import {
  classifyMessage,
  isReply,
  isThreadRoot,
  type MappingContext,
  mapMessage,
  mapReactions,
  mapTeam,
  mapThread,
  senderOf,
} from "./mapping.js";
import { SlackIds as Ids, type SlackIds, tsToIso } from "./slackIds.js";
import {
  ReactionsGetResponse,
  type SlackMessage,
  TeamInfoResponse,
} from "./slackTypes.js";
import type { SlackState } from "./state.js";
import type { SlackWebClient } from "./webClient.js";

export interface WorkspaceContextConfig {
  teamId: string;
  /** The Slack user the token acts as: its own join/leave means access changes. */
  selfUserId: string;
  client: SlackWebClient;
  directory: Directory;
  ids: SlackIds;
  state: SlackState;
  publisher: AmqpPublisher;
  error: ErrorSink;
  now?: () => Date;
}

/**
 * Everything one workspace's live handler and syncer share: the serialised publish path and the
 * process-local announce sets that implement the contract's ordering obligations (contract §5).
 */
export class WorkspaceContext {
  readonly teamId: string;
  readonly selfUserId: string;
  readonly client: SlackWebClient;
  readonly directory: Directory;
  readonly ids: SlackIds;
  readonly state: SlackState;
  readonly error: ErrorSink;
  readonly now: () => Date;
  private readonly publisher: AmqpPublisher;

  // Process-local on purpose, like the other adapters' announced-chats set: a restart re-announces,
  // which the aggregator's upserts absorb.
  private workspaceAnnounced = false;
  private readonly chatsAnnounced = new Set<string>();
  private readonly threadsAnnounced = new Set<string>();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(config: WorkspaceContextConfig) {
    this.teamId = config.teamId;
    this.selfUserId = config.selfUserId;
    this.client = config.client;
    this.directory = config.directory;
    this.ids = config.ids;
    this.state = config.state;
    this.publisher = config.publisher;
    this.error = config.error;
    this.now = config.now ?? (() => new Date());
  }

  private pendingParticipants: Participant[] = [];

  /** A profile resolved from the Web API: published by the next emit, before whatever uses it. */
  queueParticipant(participant: Participant): void {
    this.pendingParticipants.push(participant);
  }

  private async flushParticipants(): Promise<void> {
    if (this.pendingParticipants.length === 0) {
      return;
    }
    const pending = this.pendingParticipants;
    this.pendingParticipants = [];
    await this.ensureWorkspace();
    for (const participant of pending) {
      await this.rawPublish({
        ...this.envelope(),
        type: "participant.upserted",
        participant,
        scope: { kind: "workspace", workspaceId: Ids.workspace(this.teamId) },
      });
    }
  }

  /** Runs `work` after everything queued before it, so events leave in the order they were built. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result.catch(() => undefined);
    return result;
  }

  mappingContext(): MappingContext {
    return {
      ids: this.ids,
      userName: (id) => this.directory.userName(id),
      channelName: (id) => this.directory.channelName(id),
    };
  }

  nowIso(): string {
    return this.now().toISOString();
  }

  /** The common envelope. */
  envelope(occurredAt: string = this.nowIso()) {
    return { eventId: randomUUID(), platform: "slack", occurredAt };
  }

  /** Publishes one event with no ordering preamble; callers inside `exclusive` only. */
  private async rawPublish(event: StandardEvent): Promise<void> {
    await this.publisher.publish(event);
  }

  async ensureWorkspace(): Promise<void> {
    if (this.workspaceAnnounced) {
      return;
    }
    const { team } = await this.client.call("team.info", {}, TeamInfoResponse);
    await this.rawPublish({
      ...this.envelope(),
      type: "workspace.upserted",
      workspace: mapTeam(team),
    });
    this.workspaceAnnounced = true;
  }

  /** Re-announces the workspace after `team_rename` and the like. */
  async publishWorkspace(): Promise<void> {
    this.workspaceAnnounced = false;
    await this.ensureWorkspace();
  }

  /** Publishes `chat.upserted` for a channel not yet announced. Returns false if it cannot be read. */
  async ensureChat(slackChannelId: string): Promise<boolean> {
    const chatId = this.ids.chat(slackChannelId);
    if (this.chatsAnnounced.has(chatId)) {
      return true;
    }
    return this.announceChat(slackChannelId);
  }

  /** Always publishes `chat.upserted` (a refresh). */
  async announceChat(slackChannelId: string): Promise<boolean> {
    const chat = await this.directory.describe(slackChannelId);
    if (!chat) {
      return false;
    }
    await this.ensureWorkspace();
    await this.rawPublish({
      ...this.envelope(),
      type: "chat.upserted",
      chatId: chat.id,
      chat,
    });
    this.chatsAnnounced.add(chat.id);
    return true;
  }

  /** Marks a chat announced after a caller published its `chat.upserted` itself. */
  async publishChat(
    slackChannelId: string,
    raw?: Parameters<Directory["describe"]>[1],
  ): Promise<boolean> {
    const chat = await this.directory.describe(slackChannelId, raw);
    if (!chat) {
      return false;
    }
    await this.ensureWorkspace();
    await this.rawPublish({
      ...this.envelope(),
      type: "chat.upserted",
      chatId: chat.id,
      chat,
    });
    this.chatsAnnounced.add(chat.id);
    return true;
  }

  async ensureThread(
    slackChannelId: string,
    root: SlackMessage,
  ): Promise<void> {
    const threadTs = root.thread_ts ?? root.ts;
    const threadId = this.ids.thread(slackChannelId, threadTs);
    if (this.threadsAnnounced.has(threadId)) {
      return;
    }
    await this.rawPublish({
      ...this.envelope(),
      type: "thread.upserted",
      thread: mapThread(
        slackChannelId,
        { ...root, thread_ts: threadTs },
        this.ids,
      ),
    });
    this.threadsAnnounced.add(threadId);
  }

  /** A thread whose root we only know by its ts (a live reply): the minimal reply_chain. */
  ensureThreadByTs(slackChannelId: string, threadTs: string): Promise<void> {
    return this.ensureThread(slackChannelId, {
      ts: threadTs,
      thread_ts: threadTs,
    });
  }

  /** Always publishes `thread.upserted` (a refreshed count). */
  async refreshThread(
    slackChannelId: string,
    root: SlackMessage,
  ): Promise<void> {
    const threadTs = root.thread_ts ?? root.ts;
    await this.ensureChatOrThrow(slackChannelId);
    await this.rawPublish({
      ...this.envelope(),
      type: "thread.upserted",
      thread: mapThread(
        slackChannelId,
        { ...root, thread_ts: threadTs },
        this.ids,
      ),
    });
    this.threadsAnnounced.add(this.ids.thread(slackChannelId, threadTs));
  }

  async ensureChatOrThrow(slackChannelId: string): Promise<void> {
    if (!(await this.ensureChat(slackChannelId))) {
      throw new Error(`cannot read Slack channel ${slackChannelId}`);
    }
  }

  /** Publishes events whose chat and thread preambles are already satisfied. */
  async emit(...events: StandardEvent[]): Promise<void> {
    await this.flushParticipants();
    for (const event of events) {
      await this.rawPublish(event);
    }
  }

  /** The state event a system post renders (contract §5 rule 3), published just before it. */
  private stateEventsFor(
    slackChannelId: string,
    raw: SlackMessage,
  ): StandardEvent[] {
    if (classifyMessage(raw) !== "system") {
      return [];
    }
    const chatId = this.ids.chat(slackChannelId);
    const occurredAt = tsToIso(raw.ts);
    const actor = senderOf(raw);
    const channelChanged = (
      changes: Extract<StandardEvent, { type: "channel.changed" }>["changes"],
    ): StandardEvent => ({
      ...this.envelope(occurredAt),
      type: "channel.changed",
      chatId,
      changes,
    });
    const groupChanged = (
      changeType: "participant_added" | "participant_left",
    ): StandardEvent => ({
      ...this.envelope(occurredAt),
      type: "group.changed",
      chatId,
      changeType,
      details: { participantId: actor },
    });
    switch (raw.subtype) {
      case "channel_join":
      case "group_join":
        return [groupChanged("participant_added")];
      case "channel_leave":
      case "group_leave":
        return [groupChanged("participant_left")];
      case "channel_topic":
        return [channelChanged({ topic: raw.topic ?? null })];
      case "channel_name":
        return raw.name ? [channelChanged({ name: raw.name })] : [];
      default:
        return [];
    }
  }

  /**
   * Publishes a timeline message after its chat (and thread) are announced. A thread root with
   * replies announces its thread too. `systemStateEvents` go out first (contract §5 rule 3).
   */
  async emitMessage(
    slackChannelId: string,
    raw: SlackMessage,
  ): Promise<Message | null> {
    await this.directory.prefetchUsersOf([raw]);
    await this.flushParticipants();
    const message = mapMessage(slackChannelId, raw, this.mappingContext());
    if (!message) {
      return null;
    }
    await this.ensureChatOrThrow(slackChannelId);
    if (isReply(raw) && raw.thread_ts !== undefined) {
      await this.ensureThreadByTs(slackChannelId, raw.thread_ts);
    } else if (isThreadRoot(raw)) {
      await this.ensureThread(slackChannelId, raw);
    }
    await this.emit(...this.stateEventsFor(slackChannelId, raw));
    await this.emit({
      ...this.envelope(message.sentAt),
      type: "message.created",
      chatId: message.chatId,
      message,
    });
    return message;
  }

  /**
   * `reactions.replaced` from a message's current reactions. When Slack truncated a reactor list the
   * full list is read with `reactions.get`; if that is still partial, nothing is published.
   */
  async emitReactionsReplaced(
    slackChannelId: string,
    raw: SlackMessage,
  ): Promise<void> {
    if (!raw.reactions || raw.reactions.length === 0) {
      return;
    }
    let entries = mapReactions(raw, this.directory.emoji());
    if (entries === null) {
      try {
        const full = await this.client.call(
          "reactions.get",
          { channel: slackChannelId, timestamp: raw.ts, full: true },
          ReactionsGetResponse,
        );
        entries = mapReactions(
          { ...raw, reactions: full.message.reactions },
          this.directory.emoji(),
        );
      } catch (cause) {
        this.error("slack-adapter: reactions.get failed", cause);
      }
    }
    if (entries === null) {
      return;
    }
    await this.emit({
      ...this.envelope(),
      type: "reactions.replaced",
      chatId: this.ids.chat(slackChannelId),
      messageId: this.ids.message(slackChannelId, raw.ts),
      reactions: entries.map(
        (
          entry,
        ): {
          participantId: typeof entry.participantId;
          reaction: string;
          display: Emoji;
        } => ({
          participantId: entry.participantId,
          reaction: entry.reaction,
          display: entry.display,
        }),
      ),
    });
  }

  forgetAnnounced(slackChannelId: string): void {
    this.chatsAnnounced.delete(this.ids.chat(slackChannelId));
  }
}
