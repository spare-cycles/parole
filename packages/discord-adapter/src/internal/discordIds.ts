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
  ValidationError,
  type WorkspaceId,
} from "@parole/standard";

export const PLATFORM = "discord";

// Spec §2 "Ids". A thread started from a message shares that message's snowflake: the kind segment
// (`thread` vs `msg`) is what keeps them apart, so no id here is ever derived from another kind.
export const workspaceIdOf = (guildId: string): WorkspaceId =>
  makeWorkspaceId(PLATFORM, guildId);
export const chatIdOf = (channelId: string): ChatId =>
  makeChatId(PLATFORM, channelId);
export const threadIdOf = (threadChannelId: string): ThreadId =>
  makeThreadId(PLATFORM, threadChannelId);
export const messageIdOf = (messageId: string): MessageId =>
  makeMessageId(PLATFORM, messageId);
export const userIdOf = (userId: string): ParticipantId =>
  makeParticipantId(PLATFORM, "user", userId);
export const webhookIdOf = (webhookId: string): ParticipantId =>
  makeParticipantId(PLATFORM, "webhook", webhookId);

/**
 * `discord:att:<channel_id>/<message_id>/<attachment_id>`. The channel is the Discord channel the
 * message lives in (the thread's own channel for a thread message), because refreshing an expired
 * signed CDN URL means re-fetching that message (spec §7).
 */
export function attachmentIdOf(
  channelId: string,
  messageId: string,
  attachmentId: string,
): AttachmentId {
  return makeAttachmentId(
    PLATFORM,
    `${channelId}/${messageId}/${attachmentId}`,
  );
}

export interface AttachmentLocator {
  channelId: string;
  messageId: string;
  attachmentId: string;
}

const ATTACHMENT_TOKEN = /^discord:att:(\d+)\/(\d+)\/(\d+)$/;

export function parseAttachmentId(id: AttachmentId): AttachmentLocator {
  const match = ATTACHMENT_TOKEN.exec(id);
  if (!match) {
    throw new ValidationError(
      PLATFORM,
      `Invalid attachmentId: ${id} (expected discord:att:<channel>/<message>/<attachment>)`,
    );
  }
  return {
    channelId: match[1]!,
    messageId: match[2]!,
    attachmentId: match[3]!,
  };
}
