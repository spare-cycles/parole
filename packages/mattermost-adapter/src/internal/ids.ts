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
import { PLATFORM } from "./config.js";

/**
 * Every native segment is `<serverKey>~<mattermostId>` (spec §2). `~` is absent from server keys
 * (`[a-z][a-z0-9-]*`) and from Mattermost ids (`[a-z0-9]{26}`), so the split is unambiguous.
 *
 * Deliberately no workspace in any id except WorkspaceId: a system admin can move a channel to
 * another team and its id stays the same.
 */
const SEPARATOR = "~";

export interface ServerIds {
  workspace(teamId: string): WorkspaceId;
  chat(channelId: string): ChatId;
  thread(rootPostId: string): ThreadId;
  message(postId: string): MessageId;
  participant(userId: string): ParticipantId;
  attachment(fileId: string): AttachmentId;
}

export function idsForServer(serverKey: string): ServerIds {
  const native = (id: string) => `${serverKey}${SEPARATOR}${id}`;
  return {
    workspace: (teamId) => makeWorkspaceId(PLATFORM, native(teamId)),
    chat: (channelId) => makeChatId(PLATFORM, native(channelId)),
    thread: (rootPostId) => makeThreadId(PLATFORM, native(rootPostId)),
    message: (postId) => makeMessageId(PLATFORM, native(postId)),
    participant: (userId) =>
      makeParticipantId(PLATFORM, "user", native(userId)),
    attachment: (fileId) => makeAttachmentId(PLATFORM, native(fileId)),
  };
}

export interface ParsedNativeId {
  serverKey: string;
  id: string;
}

/**
 * Splits `mattermost:<kind>:<serverKey>~<id>` back into its parts, or null when the value is not
 * one of this adapter's ids (another platform, or no server key).
 */
export function parseNativeId(
  parole: string,
  kind: string,
): ParsedNativeId | null {
  const prefix = `${PLATFORM}:${kind}:`;
  if (!parole.startsWith(prefix)) {
    return null;
  }
  const native = parole.slice(prefix.length);
  const at = native.indexOf(SEPARATOR);
  if (at <= 0 || at === native.length - 1) {
    return null;
  }
  return { serverKey: native.slice(0, at), id: native.slice(at + 1) };
}
