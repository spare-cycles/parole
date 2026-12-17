import {
  type Attachment,
  type Chat,
  type Message,
  makeAttachmentId,
  makeChatId,
  makeMessageId,
  makeParticipantId,
} from "@parole/standard";
import type { GroupChangeType } from "./eventBridge.types.js";

const SELF_JID_SENTINEL = "self";
const MS_PER_SECOND = 1000;

// The four media message shapes below only carry the fields this adapter actually uses — verified
// against the real, installed `baileys@7.0.0-rc13` package's WAProto type declarations
// (WAProto/index.d.ts: IImageMessage/IVideoMessage/IDocumentMessage/IAudioMessage). Only
// documentMessage carries a fileName; image/video/audio don't, hence extractWaAttachmentSource's
// synthesized-filename fallback below.
// Baileys' IContextInfo (verified against the installed baileys@7.0.0-rc13 package's
// WAProto/index.d.ts) carries `stanzaId`, the replied-to message's own native id — present on
// extendedTextMessage and every media message type, never on a plain `conversation` string.
export interface WaContextInfo {
  stanzaId?: string;
}

export interface WaMediaContent {
  mimetype?: string;
  // Really `number | Long` at runtime (Baileys' protobuf layer decodes int64 fields exceeding 32
  // bits as `Long` instances — same reason eventBridge.ts's toMessageTimestamp exists for
  // messageTimestamp) — `toSafeNumber` below applies the identical conversion.
  fileLength?: unknown;
  fileName?: string;
  mediaKey?: Uint8Array;
  directPath?: string;
  url?: string;
  contextInfo?: WaContextInfo;
}

function toSafeNumber(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "object" && value !== null) {
    const numeric = Number(value);
    return Number.isNaN(numeric) ? undefined : numeric;
  }
  return undefined;
}

export interface WaMessageContent {
  conversation?: string;
  extendedTextMessage?: { text?: string; contextInfo?: WaContextInfo };
  imageMessage?: WaMediaContent;
  videoMessage?: WaMediaContent;
  documentMessage?: WaMediaContent;
  audioMessage?: WaMediaContent;
  [key: string]: unknown;
}

export interface WaMessageLike {
  key: { id: string; fromMe?: boolean; participant?: string };
  message?: WaMessageContent | null;
  messageTimestamp?: number;
}

export function extractMessageText(
  content: WaMessageContent | null | undefined,
): string {
  if (!content) return "";
  if (typeof content.conversation === "string") return content.conversation;
  if (
    content.extendedTextMessage &&
    typeof content.extendedTextMessage.text === "string"
  ) {
    return content.extendedTextMessage.text;
  }
  return "";
}

// The type downloadContentFromMessage (baileys) needs to fetch+decrypt the media; a subset of
// Baileys' own MediaType.
export type WaMediaType = "image" | "video" | "document" | "audio";

export interface WaAttachmentSource {
  mediaType: WaMediaType;
  mimeType: string;
  fileName: string;
  sizeBytes: number | undefined;
  mediaKey: Uint8Array | undefined;
  directPath: string | undefined;
  url: string | undefined;
}

const DEFAULT_MIME_TYPE_BY_MEDIA_TYPE: Record<WaMediaType, string> = {
  image: "image/jpeg",
  video: "video/mp4",
  document: "application/octet-stream",
  audio: "audio/ogg",
};

const FALLBACK_EXTENSION = "bin";

function extensionForMimeType(mimeType: string): string {
  const subtype = mimeType.split("/")[1]?.split(";")[0]?.trim();
  return subtype && subtype.length > 0 ? subtype : FALLBACK_EXTENSION;
}

// A WhatsApp message carries at most one of these four media types, so the first match wins —
// there is no case where more than one is populated on the same message.
export function extractWaAttachmentSource(
  content: WaMessageContent | null | undefined,
  nativeMessageId: string,
): WaAttachmentSource | null {
  if (!content) return null;
  const candidates: Array<[WaMediaType, WaMediaContent | undefined]> = [
    ["image", content.imageMessage],
    ["video", content.videoMessage],
    ["document", content.documentMessage],
    ["audio", content.audioMessage],
  ];
  for (const [mediaType, media] of candidates) {
    if (!media) continue;
    const mimeType =
      media.mimetype ?? DEFAULT_MIME_TYPE_BY_MEDIA_TYPE[mediaType];
    const fileName =
      media.fileName ?? `${nativeMessageId}.${extensionForMimeType(mimeType)}`;
    return {
      mediaType,
      mimeType,
      fileName,
      sizeBytes: toSafeNumber(media.fileLength),
      mediaKey: media.mediaKey,
      directPath: media.directPath,
      url: media.url,
    };
  }
  return null;
}

function attachmentsFor(
  content: WaMessageContent | null | undefined,
  nativeMessageId: string,
): Attachment[] {
  const source = extractWaAttachmentSource(content, nativeMessageId);
  if (!source) return [];
  return [
    {
      // The attachment token IS the native message id — a WA message has at most one attachment,
      // so this is already a stable, unique identifier without needing to encode the (possibly
      // synthesized) filename into it.
      id: makeAttachmentId("whatsapp", nativeMessageId),
      filename: source.fileName,
      mimeType: source.mimeType,
      sizeBytes: source.sizeBytes,
    },
  ];
}

// A message carries at most one of these five content shapes, so the first stanzaId found wins.
function extractReplyStanzaId(
  content: WaMessageContent | null | undefined,
): string | undefined {
  if (!content) return undefined;
  const candidates: Array<WaContextInfo | undefined> = [
    content.extendedTextMessage?.contextInfo,
    content.imageMessage?.contextInfo,
    content.videoMessage?.contextInfo,
    content.documentMessage?.contextInfo,
    content.audioMessage?.contextInfo,
  ];
  for (const contextInfo of candidates) {
    if (contextInfo?.stanzaId) return contextInfo.stanzaId;
  }
  return undefined;
}

export function mapWaMessageToMessage(
  waMessage: WaMessageLike,
  chatJid: string,
): Message {
  const senderJid = waMessage.key.fromMe
    ? SELF_JID_SENTINEL
    : (waMessage.key.participant ?? chatJid);
  const timestampSeconds =
    waMessage.messageTimestamp ?? Math.floor(Date.now() / MS_PER_SECOND);
  const replyStanzaId = extractReplyStanzaId(waMessage.message);
  return {
    kind: "regular",
    mentions: [],
    id: makeMessageId("whatsapp", waMessage.key.id),
    chatId: makeChatId("whatsapp", chatJid),
    senderId: makeParticipantId("whatsapp", "jid", senderJid),
    text: extractMessageText(waMessage.message),
    attachments: attachmentsFor(waMessage.message, waMessage.key.id),
    replyToId: replyStanzaId
      ? makeMessageId("whatsapp", replyStanzaId)
      : undefined,
    sentAt: new Date(timestampSeconds * MS_PER_SECOND).toISOString(),
    platform: "whatsapp",
  };
}

export interface ReactionClassification {
  kind: "add" | "remove";
  reaction: string;
}

export function classifyReactionText(
  reactionText: string,
): ReactionClassification {
  return reactionText.length === 0
    ? { kind: "remove", reaction: "" }
    : { kind: "add", reaction: reactionText };
}

export type PresenceClassification =
  | { kind: "typing"; state: "started" | "stopped" }
  | { kind: "presence"; status: "online" | "offline" };

export function classifyPresence(
  lastKnownPresence: string,
): PresenceClassification | null {
  if (lastKnownPresence === "composing" || lastKnownPresence === "recording") {
    return { kind: "typing", state: "started" };
  }
  if (lastKnownPresence === "paused") {
    return { kind: "typing", state: "stopped" };
  }
  if (lastKnownPresence === "available") {
    return { kind: "presence", status: "online" };
  }
  if (lastKnownPresence === "unavailable") {
    return { kind: "presence", status: "offline" };
  }
  return null;
}

// Verified against the real, installed `baileys@7.0.0-rc13` package's GroupMetadata type
// (lib/Types/GroupMetadata.d.ts): a groups.update payload is a `Partial<GroupMetadata>`, whose
// only fields are text metadata (subject, desc + their owner/time fields) and boolean settings
// (announce, restrict, memberAddMode, ...) — there is no icon/avatar field at all (profile
// pictures are a separate API, not part of group-metadata updates), so icon_changed/icon_removed/
// background_changed/background_removed have no corresponding Baileys signal to map from; this is
// a genuine platform gap, not an unmapped case. `desc` (description) changes ARE observable here,
// but GroupChangeType (packages/standard/src/events.ts) has no "description_changed" member —
// extending that shared wire-contract enum is a standard-level decision, out of scope for this
// adapter to make unilaterally.
export function classifyGroupUpdate(
  update: Record<string, unknown>,
): GroupChangeType | null {
  if (typeof update.subject === "string") return "name_changed";
  return null;
}

// Baileys' `action` on a group-participants.update carries no explicit "left vs kicked"
// distinction — a self-initiated leave and an admin-initiated kick are both reported as
// "remove". Comparing the event's author against each affected participant is the same signal
// Baileys' own consumers use to tell them apart: a participant removing themselves is the author.
export function classifyParticipantAction(
  action: string,
  authorJid: string,
  participantJid: string,
): GroupChangeType | null {
  if (action === "add") return "participant_added";
  if (action === "remove") {
    return authorJid === participantJid
      ? "participant_left"
      : "participant_removed";
  }
  return null; // promote/demote/modify aren't modeled as a changeType
}

const GROUP_JID_SUFFIX = "@g.us";

export interface WaChatLike {
  id: string;
  name?: string;
}

// Baileys' synced Chat objects carry no participant roster (that lives on GroupMetadata, a
// separate sync), so participantIds is intentionally left empty here — the same simplification
// this package's listChats() already makes elsewhere.
export function mapWaChatToChat(chat: WaChatLike): Chat {
  const id = makeChatId("whatsapp", chat.id);
  return chat.id.endsWith(GROUP_JID_SUFFIX)
    ? { kind: "group", isGroup: true, id, name: chat.name, participantIds: [] }
    : { kind: "dm", isGroup: false, id, name: chat.name, participantIds: [] };
}
