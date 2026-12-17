import type { Chat, Participant } from "@parole/standard";
import { mapChannel, mapUser } from "./mapping.js";
import type { SlackIds } from "./slackIds.js";
import {
  ConversationsInfoResponse,
  ConversationsMembersResponse,
  EmojiListResponse,
  type SlackChannel,
  type SlackMessage,
  UsersInfoResponse,
} from "./slackTypes.js";
import { paginate, type SlackWebClient } from "./webClient.js";

const USER_MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

/**
 * In-memory lookups for one workspace: user names, channel descriptions, custom emoji. A cache of
 * what Slack owns, rebuilt on every boot, never a message store (the adapter rule).
 */
export class Directory {
  private readonly users = new Map<string, Promise<Participant | null>>();
  private readonly channels = new Map<string, SlackChannel>();
  private readonly chats = new Map<string, Chat>();
  private readonly resolvedNames = new Map<string, string>();
  private customEmoji: Record<string, string> = {};

  constructor(
    private readonly client: SlackWebClient,
    private readonly ids: SlackIds,
    readonly teamId: string,
    /** Called once per user the first time this process resolves them. */
    private readonly onUserResolved: (
      participant: Participant,
    ) => Promise<void>,
  ) {}

  async loadEmoji(): Promise<void> {
    const response = await this.client.call(
      "emoji.list",
      {},
      EmojiListResponse,
    );
    this.customEmoji = response.emoji;
  }

  emoji(): Record<string, string> {
    return this.customEmoji;
  }

  /** Resolves (and caches) a user; null when Slack does not know them. */
  user(userId: string): Promise<Participant | null> {
    const cached = this.users.get(userId);
    if (cached) {
      return cached;
    }
    const pending = this.client
      .call("users.info", { user: userId }, UsersInfoResponse)
      .then(async ({ user }) => {
        const participant = mapUser(user);
        this.rememberName(userId, participant);
        await this.onUserResolved(participant);
        return participant;
      })
      .catch(() => {
        // Not cached: a rate limit or a blip must not leave this user nameless until restart.
        this.users.delete(userId);
        return null;
      });
    this.users.set(userId, pending);
    return pending;
  }

  /** Replaces a cached profile after `user_change`; the caller publishes it. */
  rememberUser(participant: Participant, userId: string): void {
    this.rememberName(userId, participant);
    this.users.set(userId, Promise.resolve(participant));
  }

  private rememberName(userId: string, participant: Participant): void {
    if (participant.displayName) {
      this.resolvedNames.set(userId, participant.displayName);
    }
  }

  /** Resolves every user a message mentions or was sent by, so mapping can stay synchronous. */
  async prefetchUsersOf(messages: SlackMessage[]): Promise<void> {
    const ids = new Set<string>();
    for (const message of messages) {
      if (message.user) {
        ids.add(message.user);
      }
      for (const match of (message.text ?? "").matchAll(USER_MENTION)) {
        if (match[1]) {
          ids.add(match[1]);
        }
      }
    }
    await Promise.all([...ids].map((id) => this.user(id)));
  }

  /** The resolved display name, for mention rendering; undefined until prefetched. */
  userName(userId: string): string | undefined {
    return this.resolvedNames.get(userId);
  }

  channelName(slackChannelId: string): string | undefined {
    return this.channels.get(slackChannelId)?.name;
  }

  rawChannel(slackChannelId: string): SlackChannel | undefined {
    return this.channels.get(slackChannelId);
  }

  /** The last description of a channel this process saw, by Parole chat id. */
  knownChat(chatId: string): Chat | undefined {
    return this.chats.get(chatId);
  }

  forgetChannel(slackChannelId: string): void {
    this.channels.delete(slackChannelId);
  }

  /**
   * Builds the `Chat` for a channel: from `conversations.info` unless `raw` is given, plus the
   * member list for a DM or group DM. Returns null when the account cannot see the channel.
   */
  async describe(
    slackChannelId: string,
    raw?: SlackChannel,
  ): Promise<Chat | null> {
    let channel = raw;
    if (!channel) {
      try {
        const info = await this.client.call(
          "conversations.info",
          { channel: slackChannelId, include_num_members: true },
          ConversationsInfoResponse,
        );
        channel = info.channel;
      } catch {
        return null;
      }
    }
    this.channels.set(slackChannelId, channel);
    const memberUserIds =
      channel.is_im || channel.is_mpim
        ? await this.members(slackChannelId, channel)
        : [];
    const chat = mapChannel(channel, {
      ids: this.ids,
      teamId: this.teamId,
      memberUserIds,
    });
    this.chats.set(chat.id, chat);
    return chat;
  }

  private async members(
    slackChannelId: string,
    channel: SlackChannel,
  ): Promise<string[]> {
    try {
      const members: string[] = [];
      for await (const page of paginate(
        this.client,
        "conversations.members",
        { channel: slackChannelId, limit: 1000 },
        ConversationsMembersResponse,
        (p) => p.response_metadata?.next_cursor,
      )) {
        members.push(...page.members);
      }
      return members;
    } catch {
      return channel.user ? [channel.user] : [];
    }
  }
}
