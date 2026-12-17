import type { Participant, StandardEvent } from "@parole/standard";
import { z } from "zod";
import {
  classifyMessage,
  isThreadRoot,
  lostAccess,
  mapRegular,
  mapUser,
  reactionDisplay,
} from "./mapping.js";
import { SlackIds, tsToIso } from "./slackIds.js";
import {
  EventsApiPayload,
  SlackChannel,
  SlackMessage,
  SlackUser,
} from "./slackTypes.js";
import type { WorkspaceContext } from "./workspaceContext.js";

// Slack redelivers an unacknowledged envelope; a bounded set of recent event ids drops the repeats.
const DEDUP_CAPACITY = 2_000;

const MessageEvent = z.looseObject({
  type: z.literal("message"),
  channel: z.string(),
  subtype: z.string().optional(),
  message: SlackMessage.optional(),
  previous_message: SlackMessage.optional(),
  deleted_ts: z.string().optional(),
});
const ReactionEvent = z.object({
  user: z.string(),
  reaction: z.string(),
  item: z.object({
    type: z.string(),
    channel: z.string().optional(),
    ts: z.string().optional(),
  }),
  event_ts: z.string(),
});
const ChannelRef = z.object({ channel: z.union([z.string(), SlackChannel]) });
const ChannelIdChanged = z.object({
  old_channel_id: z.string(),
  new_channel_id: z.string(),
});
const MemberEvent = z.object({ user: z.string(), channel: z.string() });
const UserEvent = z.object({ user: SlackUser });
const RenameEvent = z.object({
  channel: z.object({ id: z.string(), name: z.string() }),
});

export interface LiveHandlerOptions {
  /** Called for `app_uninstalled` and `tokens_revoked`: the workspace is gone. */
  onRevoked: () => Promise<void>;
  /** Re-reads a channel from its cursor, after access came back. */
  onChannelRegained: (slackChannelId: string) => Promise<void>;
}

/** Maps one Socket Mode `events_api` payload to published events (slack.md §4). */
export class LiveHandler {
  private readonly seen: string[] = [];
  private readonly seenSet = new Set<string>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly ctx: WorkspaceContext,
    private readonly options: LiveHandlerOptions,
  ) {}

  /** Resolves once every resulting event reached the broker; rejection leaves the envelope unacked. */
  handle(rawPayload: unknown): Promise<void> {
    const parsed = EventsApiPayload.safeParse(rawPayload);
    if (!parsed.success) {
      this.ctx.error(
        "slack-adapter: unparseable events_api payload",
        parsed.error,
      );
      return Promise.resolve();
    }
    const { event_id: eventId, event } = parsed.data;
    if (this.seenSet.has(eventId)) {
      return Promise.resolve();
    }
    // Slack redelivers an envelope not acknowledged within 3 s: while the first delivery is still
    // being handled, the redelivery waits for it instead of publishing everything a second time.
    const running = this.inFlight.get(eventId);
    if (running) {
      return running;
    }
    const work = this.ctx
      .exclusive(async () => {
        await this.prefetchUsers(event);
        await this.dispatch(event);
        this.remember(eventId);
      })
      .finally(() => {
        this.inFlight.delete(eventId);
      });
    this.inFlight.set(eventId, work);
    return work;
  }

  // Profile lookups are slow Web API calls; doing them here keeps mapping synchronous. They only
  // queue participant.upserted events, which the next emit flushes ahead of what uses them.
  private async prefetchUsers(event: { type: string }): Promise<void> {
    const loose = z
      .looseObject({
        user: z.string().optional(),
        text: z.string().optional(),
        message: SlackMessage.optional(),
      })
      .safeParse(event);
    if (!loose.success) {
      return;
    }
    const messages: SlackMessage[] = [];
    if (loose.data.message) {
      messages.push(loose.data.message);
    }
    if (event.type === "message") {
      const raw = SlackMessage.safeParse(event);
      if (raw.success) {
        messages.push(raw.data);
      }
    }
    await this.ctx.directory.prefetchUsersOf(messages);
    if (event.type.startsWith("reaction_") && loose.data.user) {
      await this.ctx.directory.user(loose.data.user);
    }
  }

  private remember(eventId: string): void {
    this.seen.push(eventId);
    this.seenSet.add(eventId);
    if (this.seen.length > DEDUP_CAPACITY) {
      const oldest = this.seen.shift();
      if (oldest !== undefined) {
        this.seenSet.delete(oldest);
      }
    }
  }

  private async dispatch(event: { type: string }): Promise<void> {
    switch (event.type) {
      case "message":
        return this.onMessage(event);
      case "reaction_added":
      case "reaction_removed":
        return this.onReaction(event, event.type === "reaction_added");
      case "channel_created":
        return this.onChannelCreated(event);
      case "channel_rename":
      case "group_rename":
        return this.onRename(event);
      case "channel_archive":
      case "group_archive":
      case "channel_unarchive":
      case "group_unarchive":
        return this.onArchive(event, !event.type.endsWith("unarchive"));
      case "channel_deleted":
      case "group_deleted":
        return this.onDeleted(event);
      case "channel_left":
      case "group_left":
        return this.onLeft(event);
      case "member_joined_channel":
      case "member_left_channel":
        return this.onMember(event, event.type === "member_joined_channel");
      case "channel_shared":
      case "channel_unshared":
        return this.onShared(event);
      case "channel_id_changed":
        return this.onIdChanged(event);
      case "team_rename":
      case "team_domain_change":
        return this.ctx.publishWorkspace();
      case "user_change":
      case "team_join":
        return this.onUser(event);
      case "app_uninstalled":
      case "tokens_revoked":
        return this.onRevoked();
      default:
        return;
    }
  }

  private async onMessage(event: unknown): Promise<void> {
    const parsed = MessageEvent.safeParse(event);
    if (!parsed.success) {
      this.ctx.error("slack-adapter: unparseable message event", parsed.error);
      return;
    }
    const { channel, subtype } = parsed.data;
    if (subtype === "message_changed") {
      return this.onChanged(
        channel,
        parsed.data.message,
        parsed.data.previous_message,
      );
    }
    if (subtype === "message_deleted") {
      return this.onMessageDeleted(channel, parsed.data.deleted_ts);
    }
    if (subtype === "message_replied") {
      return;
    }
    const raw = SlackMessage.safeParse(parsed.data);
    if (!raw.success) {
      this.ctx.error("slack-adapter: unparseable message", raw.error);
      return;
    }
    await this.publishNew(channel, raw.data);
  }

  private async publishNew(
    slackChannelId: string,
    raw: SlackMessage,
  ): Promise<void> {
    await this.ctx.emitMessage(slackChannelId, raw);
  }

  private channelChanged(
    chatId: ReturnType<SlackIds["chat"]>,
    changes: Extract<StandardEvent, { type: "channel.changed" }>["changes"],
    occurredAt: string = this.ctx.nowIso(),
  ): StandardEvent {
    return {
      ...this.ctx.envelope(occurredAt),
      type: "channel.changed",
      chatId,
      changes,
    };
  }

  private async onChanged(
    slackChannelId: string,
    next: SlackMessage | undefined,
    previous: SlackMessage | undefined,
  ): Promise<void> {
    if (!next) {
      return;
    }
    if (next.subtype === "tombstone") {
      // A root with replies was deleted: Slack keeps the replies and shows a tombstone.
      await this.ctx.ensureChatOrThrow(slackChannelId);
      await this.ctx.emit({
        ...this.ctx.envelope(),
        type: "message.deleted",
        chatId: this.ctx.ids.chat(slackChannelId),
        messageId: this.ctx.ids.message(slackChannelId, next.ts),
        deletedAt: this.ctx.nowIso(),
      });
      return;
    }
    if (classifyMessage(next) !== "regular") {
      return;
    }
    if (isThreadRoot(next) && previous?.reply_count !== next.reply_count) {
      await this.ctx.refreshThread(slackChannelId, next);
    }
    const sameFiles =
      (previous?.files ?? []).map((f) => f.id).join() ===
      (next.files ?? []).map((f) => f.id).join();
    if (previous && previous.text === next.text && sameFiles) {
      return;
    }
    await this.ctx.directory.prefetchUsersOf([next]);
    const message = mapRegular(slackChannelId, next, this.ctx.mappingContext());
    await this.ctx.ensureChatOrThrow(slackChannelId);
    await this.ctx.emit({
      ...this.ctx.envelope(),
      type: "message.edited",
      chatId: message.chatId,
      messageId: message.id,
      ...(previous?.text !== undefined ? { previousText: previous.text } : {}),
      newText: message.text,
      editedAt: message.editedAt ?? this.ctx.nowIso(),
      content: { scope: "message", message },
    });
  }

  private async onMessageDeleted(
    slackChannelId: string,
    deletedTs: string | undefined,
  ): Promise<void> {
    if (!deletedTs) {
      return;
    }
    await this.ctx.ensureChatOrThrow(slackChannelId);
    await this.ctx.emit({
      ...this.ctx.envelope(),
      type: "message.deleted",
      chatId: this.ctx.ids.chat(slackChannelId),
      messageId: this.ctx.ids.message(slackChannelId, deletedTs),
      deletedAt: this.ctx.nowIso(),
    });
  }

  private async onReaction(event: unknown, added: boolean): Promise<void> {
    const parsed = ReactionEvent.safeParse(event);
    if (
      !parsed.success ||
      parsed.data.item.type !== "message" ||
      !parsed.data.item.channel ||
      !parsed.data.item.ts
    ) {
      return;
    }
    const { user, reaction, item, event_ts: eventTs } = parsed.data;
    const channel = item.channel;
    const ts = item.ts;
    if (channel === undefined || ts === undefined) {
      return;
    }
    await this.ctx.ensureChatOrThrow(channel);
    const base = {
      ...this.ctx.envelope(tsToIso(eventTs)),
      chatId: this.ctx.ids.chat(channel),
      messageId: this.ctx.ids.message(channel, ts),
      participantId: SlackIds.user(user),
      reaction,
      display: reactionDisplay(reaction, this.ctx.directory.emoji()),
    };
    await this.ctx.emit(
      added
        ? { ...base, type: "reaction.added", reactedAt: tsToIso(eventTs) }
        : { ...base, type: "reaction.removed", removedAt: tsToIso(eventTs) },
    );
  }

  private async onChannelCreated(event: unknown): Promise<void> {
    const parsed = ChannelRef.safeParse(event);
    if (!parsed.success) {
      return;
    }
    const channel = parsed.data.channel;
    const id = typeof channel === "string" ? channel : channel.id;
    await this.ctx.publishChat(id);
  }

  private async onRename(event: unknown): Promise<void> {
    const parsed = RenameEvent.safeParse(event);
    if (!parsed.success) {
      return;
    }
    const { id, name } = parsed.data.channel;
    await this.ctx.ensureChatOrThrow(id);
    await this.ctx.emit(this.channelChanged(this.ctx.ids.chat(id), { name }));
  }

  private async onArchive(event: unknown, archived: boolean): Promise<void> {
    const id = channelIdOf(event);
    if (!id) {
      return;
    }
    await this.ctx.ensureChatOrThrow(id);
    await this.ctx.emit(
      this.channelChanged(this.ctx.ids.chat(id), { archived }),
    );
  }

  private async onDeleted(event: unknown): Promise<void> {
    const id = channelIdOf(event);
    if (!id) {
      return;
    }
    await this.ctx.ensureChatOrThrow(id).catch(() => undefined);
    await this.ctx.emit({
      ...this.ctx.envelope(),
      type: "chat.deleted",
      chatId: this.ctx.ids.chat(id),
      deletedAt: this.ctx.nowIso(),
    });
    this.ctx.forgetAnnounced(id);
  }

  /** The token's own account left or was removed: access lost, never a deletion (contract §5). */
  private async onLeft(event: unknown): Promise<void> {
    const id = channelIdOf(event);
    if (id) {
      await this.markLost(id);
    }
  }

  private async markLost(slackChannelId: string): Promise<void> {
    const since = this.ctx.nowIso();
    const paroleId = this.ctx.ids.paroleChannel(slackChannelId);
    await this.ctx.ensureChat(slackChannelId).catch(() => false);
    await this.ctx.emit(
      this.channelChanged(this.ctx.ids.chat(slackChannelId), {
        access: lostAccess(since),
      }),
    );
    const progress = this.ctx.state.progress(this.ctx.teamId, paroleId);
    await this.ctx.state.setProgress(this.ctx.teamId, paroleId, {
      ...progress,
      lostSince: since,
    });
  }

  private async onMember(event: unknown, joined: boolean): Promise<void> {
    const parsed = MemberEvent.safeParse(event);
    if (!parsed.success || parsed.data.user !== this.ctx.selfUserId) {
      // Another member's join or leave also arrives as a channel_join/leave message, which is
      // where the group.changed comes from.
      return;
    }
    const { channel } = parsed.data;
    if (!joined) {
      await this.markLost(channel);
      return;
    }
    const paroleId = this.ctx.ids.paroleChannel(channel);
    const progress = this.ctx.state.progress(this.ctx.teamId, paroleId);
    await this.ctx.publishChat(channel);
    if (progress.lostSince !== undefined) {
      const { lostSince: _gone, ...rest } = progress;
      await this.ctx.state.setProgress(this.ctx.teamId, paroleId, rest);
    }
    // Not awaited: the re-read publishes through the same queue this handler is still holding.
    void Promise.resolve()
      .then(() => this.options.onChannelRegained(channel))
      .catch((cause) =>
        this.ctx.error("slack-adapter: re-read after rejoin failed", cause),
      );
  }

  private async onShared(event: unknown): Promise<void> {
    const id = channelIdOf(event);
    if (id) {
      await this.ctx.announceChat(id);
    }
  }

  private async onIdChanged(event: unknown): Promise<void> {
    const parsed = ChannelIdChanged.safeParse(event);
    if (!parsed.success) {
      return;
    }
    // Before the envelope is acknowledged: this is the only moment the old id is known.
    await this.ctx.state.recordAlias(
      parsed.data.new_channel_id,
      parsed.data.old_channel_id,
    );
    this.ctx.directory.forgetChannel(parsed.data.old_channel_id);
  }

  private async onUser(event: unknown): Promise<void> {
    const parsed = UserEvent.safeParse(event);
    if (!parsed.success) {
      return;
    }
    const participant: Participant = mapUser(parsed.data.user);
    this.ctx.directory.rememberUser(participant, parsed.data.user.id);
    await this.ctx.ensureWorkspace();
    await this.ctx.emit({
      ...this.ctx.envelope(),
      type: "participant.upserted",
      participant,
      scope: {
        kind: "workspace",
        workspaceId: SlackIds.workspace(this.ctx.teamId),
      },
    });
  }

  private async onRevoked(): Promise<void> {
    await this.ctx.ensureWorkspace().catch(() => undefined);
    await this.ctx.emit({
      ...this.ctx.envelope(),
      type: "workspace.removed",
      workspaceId: SlackIds.workspace(this.ctx.teamId),
      reason: "access_lost",
    });
    await this.options.onRevoked();
  }
}

function channelIdOf(event: unknown): string | undefined {
  const parsed = ChannelRef.safeParse(event);
  if (!parsed.success) {
    return undefined;
  }
  const { channel } = parsed.data;
  return typeof channel === "string" ? channel : channel.id;
}
