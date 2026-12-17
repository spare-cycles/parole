import { z } from "@hono/zod-openapi";
import { ValidationError } from "./errors.js";

// What a platform slug looks like, in one place instead of four (SPC-54). Every branded id below
// is `<platform>:<kind>:<native id>`, and each used to spell this fragment out again.
const PLATFORM = "[a-z][a-z0-9_]*";
// Likewise for a ParticipantId's KIND segment. Deliberately the same open shape as the platform
// slug rather than `(handle|jid)`: that closed enum hardcoded iMessage's and WhatsApp's native-id
// vocabulary into the shared contract, five lines above message.ts's own rule that "a future
// adapter must not require a packages/standard change just to report its own platform name". A
// Discord adapter naming its kind `user` should not need a release of this package.
const PARTICIPANT_KIND = "[a-z][a-z0-9_]*";
// The kind segments the other branded ids own. A ParticipantId must not use one, or
// `slack:thread:X` would parse as both a ThreadId and a ParticipantId.
const RESERVED_KINDS = ["chat", "msg", "att", "ws", "thread"];

export const ChatId = z
  .string()
  .regex(new RegExp(`^${PLATFORM}:chat:.+$`))
  .brand<"ChatId">();
export type ChatId = z.infer<typeof ChatId>;

export const MessageId = z
  .string()
  .regex(new RegExp(`^${PLATFORM}:msg:.+$`))
  .brand<"MessageId">();
export type MessageId = z.infer<typeof MessageId>;

export const ParticipantId = z
  .string()
  .regex(
    new RegExp(
      `^${PLATFORM}:(?!(?:${RESERVED_KINDS.join("|")}):)${PARTICIPANT_KIND}:.+$`,
    ),
  )
  .brand<"ParticipantId">();
export type ParticipantId = z.infer<typeof ParticipantId>;

export const AttachmentId = z
  .string()
  .regex(new RegExp(`^${PLATFORM}:att:.+$`))
  .brand<"AttachmentId">();
export type AttachmentId = z.infer<typeof AttachmentId>;

/** A Slack team, Discord guild or Mattermost team. Never embedded in another id. */
export const WorkspaceId = z
  .string()
  .regex(new RegExp(`^${PLATFORM}:ws:.+$`))
  .brand<"WorkspaceId">();
export type WorkspaceId = z.infer<typeof WorkspaceId>;

/** Opaque: a consumer never derives it from a message id, even where the native ids coincide. */
export const ThreadId = z
  .string()
  .regex(new RegExp(`^${PLATFORM}:thread:.+$`))
  .brand<"ThreadId">();
export type ThreadId = z.infer<typeof ThreadId>;

export function makeChatId(platform: string, nativeId: string): ChatId {
  return ChatId.parse(`${platform}:chat:${nativeId}`);
}
export function makeMessageId(platform: string, nativeId: string): MessageId {
  return MessageId.parse(`${platform}:msg:${nativeId}`);
}
/**
 * `kind` is a plain string, NOT `"handle" | "jid"` (SPC-54).
 *
 * Those two are iMessage's and WhatsApp's words for their own native-id namespace, and freezing
 * them into the shared contract meant a third adapter could not name its own without editing this
 * package -- the exact coupling message.ts's `platform` comment exists to forbid. The regex above
 * still constrains the shape, so a malformed kind is rejected; what it no longer does is enumerate
 * which platforms are allowed to exist.
 */
export function makeParticipantId(
  platform: string,
  kind: string,
  nativeId: string,
): ParticipantId {
  return ParticipantId.parse(`${platform}:${kind}:${nativeId}`);
}
export function makeWorkspaceId(
  platform: string,
  nativeId: string,
): WorkspaceId {
  return WorkspaceId.parse(`${platform}:ws:${nativeId}`);
}
export function makeThreadId(platform: string, nativeId: string): ThreadId {
  return ThreadId.parse(`${platform}:thread:${nativeId}`);
}
export function makeAttachmentId(
  platform: string,
  opaqueToken: string,
): AttachmentId {
  return AttachmentId.parse(`${platform}:att:${opaqueToken}`);
}

// Parse-or-400 helpers for the Service layer (SPC-56). Each Service is documented as its process's
// request-validation boundary, but only send() actually validated anything -- history(), search()
// and getAttachment() took bare strings and handed them to the backend, leaving the branded schemas
// above unused there despite already gating the corresponding OpenAPI route params.
//
// Over HTTP the routes validate first, so these are defense in depth rather than a hole being
// plugged: they matter for any non-HTTP caller, and they mean a malformed id fails the same way in
// every service instead of however that platform's backend happens to react (a ValidationError
// here, a NotSupportedError there, a raw regex miss somewhere else).
//
// The offending value is echoed back deliberately: it is the caller's own input, so this discloses
// nothing they did not just send. (Contrast with the LOG side, where a ChatId's native segment is a
// phone number and must never be written -- see createHttpErrorHandler.)
export function requireChatId(value: string, platform: string): ChatId {
  const parsed = ChatId.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(platform, `Invalid chatId: ${value}`);
  }
  return parsed.data;
}

export function requireThreadId(value: string, platform: string): ThreadId {
  const parsed = ThreadId.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(platform, `Invalid threadId: ${value}`);
  }
  return parsed.data;
}

export function requireWorkspaceId(
  value: string,
  platform: string,
): WorkspaceId {
  const parsed = WorkspaceId.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(platform, `Invalid workspaceId: ${value}`);
  }
  return parsed.data;
}

export function requireAttachmentId(
  value: string,
  platform: string,
): AttachmentId {
  const parsed = AttachmentId.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(platform, `Invalid attachmentId: ${value}`);
  }
  return parsed.data;
}
