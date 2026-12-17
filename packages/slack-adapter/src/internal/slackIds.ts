import {
  type AttachmentId,
  type ChatId,
  type MessageId,
  makeAttachmentId,
  makeChatId,
  makeMessageId,
  makeParticipantId,
  makeThreadId,
  makeWorkspaceId,
  type ParticipantId,
  type ThreadId,
  type WorkspaceId,
} from "@parole/standard";
import type { SlackState } from "./state.js";

export const PLATFORM = "slack";

// `-` joins a channel id and a ts: neither ever contains it (slack.md §2).
const NATIVE_SEPARATOR = "-";
const NATIVE_ID_PATTERN = /^[a-z][a-z0-9_]*:[a-z]+:(.+)$/;

/**
 * Every Parole id this adapter publishes. Channel ids go through the alias table first, so a
 * channel Slack renamed keeps the chat, message and thread ids Parole first published (contract
 * §3, slack.md §2).
 */
export class SlackIds {
  constructor(private readonly state: SlackState) {}

  /** The channel id Parole publishes for a channel Slack currently calls `slackChannelId`. */
  paroleChannel(slackChannelId: string): string {
    return this.state.paroleChannelId(slackChannelId);
  }

  chat(slackChannelId: string): ChatId {
    return makeChatId(PLATFORM, this.paroleChannel(slackChannelId));
  }

  message(slackChannelId: string, ts: string): MessageId {
    return makeMessageId(
      PLATFORM,
      `${this.paroleChannel(slackChannelId)}${NATIVE_SEPARATOR}${ts}`,
    );
  }

  thread(slackChannelId: string, threadTs: string): ThreadId {
    return makeThreadId(
      PLATFORM,
      `${this.paroleChannel(slackChannelId)}${NATIVE_SEPARATOR}${threadTs}`,
    );
  }

  static workspace(teamId: string): WorkspaceId {
    return makeWorkspaceId(PLATFORM, teamId);
  }

  static user(userId: string): ParticipantId {
    return makeParticipantId(PLATFORM, "user", userId);
  }

  static bot(botId: string): ParticipantId {
    return makeParticipantId(PLATFORM, "bot", botId);
  }

  static attachment(fileId: string): AttachmentId {
    return makeAttachmentId(PLATFORM, fileId);
  }

  /** The Slack channel id to call the API with, for a Parole chat id this adapter published. */
  slackChannelOfChat(chatId: string): string | undefined {
    const native = NATIVE_ID_PATTERN.exec(chatId)?.[1];
    return native === undefined ? undefined : this.state.slackChannelId(native);
  }

  static nativeOf(id: string): string | undefined {
    return NATIVE_ID_PATTERN.exec(id)?.[1];
  }
}

/** Slack's `ts` ("1765900000.000100", seconds) as an ISO datetime; milliseconds are kept. */
export function tsToIso(ts: string): string {
  return new Date(Math.floor(Number(ts) * 1000)).toISOString();
}

/** A Slack `ts` for a JS time, for history bounds. */
export function msToTs(ms: number): string {
  return (ms / 1000).toFixed(6);
}

/** Numeric comparison of two Slack timestamps. */
export function compareTs(a: string, b: string): number {
  return Number(a) - Number(b);
}
