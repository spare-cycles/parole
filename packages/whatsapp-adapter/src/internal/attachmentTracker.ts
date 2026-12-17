import type { WAMessage } from "baileys";
import { isRecord } from "./binaryNode.js";
import {
  extractWaAttachmentSource,
  type WaAttachmentSource,
  type WaMediaType,
} from "./mapping.js";
import { cacheWaAttachment } from "./media.js";
import type { WhatsAppConnection } from "./socket.js";
import { timeoutAfter } from "./timeout.js";

// Bounds a media reupload request to the phone (AttachmentTracker.reupload, below). Verified
// against the installed baileys@7.0.0-rc13 package that Baileys' OWN updateMediaMessage has no
// built-in timeout of its own: its internal wait (lib/Socket/messages-send.js's
// waitForMsgMediaUpdate) is called with no `timeoutMs` argument, and lib/Utils/generics.js's
// promiseTimeout() special-cases a falsy `ms` to skip arming a timer entirely
// (`if (!ms) { return new Promise(promise); }`) -- so an unresponsive device would hang this call
// forever without this bound. Unlike eventBridge.ts's GROUP_METADATA_TIMEOUT_MS, this isn't
// guarding emit()'s shared chain (reupload() is called directly by WhatsAppBackend.getAttachment(),
// never through emit()), so a slower bound here doesn't risk head-of-line-blocking anything else
// -- picked to match GROUP_METADATA_TIMEOUT_MS anyway, as a reasonable live-socket-round-trip
// budget.
const MEDIA_REUPLOAD_TIMEOUT_MS = 8_000;

// Just the WhatsApp message-key fields Baileys' updateMediaMessage needs to build a retry request
// (encryptMediaRetryRequest reads key.id/remoteJid/fromMe/participant -- verified against the
// installed baileys@7.0.0-rc13 package's lib/Utils/messages-media.js).
export interface WaAttachmentMessageKey {
  id: string;
  remoteJid: string;
  fromMe: boolean;
  participant: string | undefined;
}

// Everything capture() needs about one media-carrying message. Produced by EventBridge's
// extractMessage() (a pure function) and handed straight back here, so the mutation and the
// filesystem I/O both happen at a call site that names them.
export interface CapturedAttachment {
  nativeMessageId: string;
  source: WaAttachmentSource;
  key: WaAttachmentMessageKey;
}

// Rebuilds just enough of a WAMessage's `message` field for Baileys' updateMediaMessage to act on
// -- verified against the installed baileys@7.0.0-rc13 package's real implementation
// (lib/Socket/messages-send.js's updateMediaMessage): it reads only the matched media
// submessage's `mediaKey`, and writes back `directPath`/`url` on that SAME submessage -- nothing
// else on the message is ever touched. Literal per-branch property names (not a computed
// `{[field]: media}`) so each branch typechecks against WAMessage["message"]'s actual named
// fields directly.
function buildReuploadMessageContent(
  mediaType: WaMediaType,
  media: {
    mediaKey: Uint8Array | undefined;
    directPath: string | undefined;
    url: string | undefined;
    mimetype: string | undefined;
    fileName: string | undefined;
    fileLength: number | undefined;
  },
): NonNullable<WAMessage["message"]> {
  switch (mediaType) {
    case "image":
      return { imageMessage: media };
    case "video":
      return { videoMessage: media };
    case "document":
      return { documentMessage: media };
    case "audio":
      return { audioMessage: media };
  }
}

// Owns the WhatsApp-CDN half of what EventBridge used to do: remembering where each seen
// attachment's bytes live, warming them into mediaDir as the message arrives, and re-requesting a
// fresh directPath/url from the sender's device when the CDN has since expired them. Independent of
// EventBridge's publish chain -- WhatsAppBackend.getAttachment() reaches it purely for
// attachment-CDN purposes, never through emit().
export class AttachmentTracker {
  private readonly connection: WhatsAppConnection;
  private readonly mediaDir: string;

  // Keyed by the WhatsApp message's own native id — the same token an attachment built from that
  // message uses (see mapping.ts's attachmentsFor). Grows for the process lifetime with no
  // eviction, same simplification as this adapter's other in-memory maps.
  private readonly sources = new Map<string, WaAttachmentSource>();
  // Keyed by native message id, alongside sources -- populated at the exact same call site
  // (capture(), below) so the two can never disagree about which native ids they know.
  private readonly messageKeys = new Map<string, WaAttachmentMessageKey>();

  constructor(connection: WhatsAppConnection, mediaDir: string) {
    this.connection = connection;
    this.mediaDir = mediaDir;
  }

  // Records where this attachment's bytes can be fetched from, then eagerly downloads-and-caches
  // them into mediaDir so WhatsAppBackend.getAttachment() serves warm instead of racing a CDN
  // download on first request. The two Map writes happen BEFORE the download so a lookup is never
  // blocked on it, and a failed download must not block message ingestion -- it is swallowed
  // (logged), leaving getAttachment()'s lazy path as the fallback for this attachment.
  async capture(attachment: CapturedAttachment): Promise<void> {
    const { nativeMessageId, source, key } = attachment;
    this.sources.set(nativeMessageId, source);
    this.messageKeys.set(nativeMessageId, key);
    try {
      await cacheWaAttachment(nativeMessageId, source, this.mediaDir);
    } catch (error) {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for the failed eager download above.
      console.error(
        "whatsapp-adapter: eager attachment download failed",
        error,
      );
    }
  }

  // Used by WhatsAppBackend.getAttachment() to resolve an attachmentId back to enough info
  // (mediaKey/directPath/url) to download the real bytes on demand — only populated once a
  // message carrying that attachment has actually been seen via the live/history event stream.
  resolve(nativeMessageId: string): WaAttachmentSource | undefined {
    return this.sources.get(nativeMessageId);
  }

  // Used by WhatsAppBackend.getAttachment() when a download fails because WhatsApp's CDN has
  // expired the media (see media.ts's isExpiredMediaError) -- the one case this adapter
  // previously had no way to recover from (see AGENTS.md's "WhatsApp adapter", "Expired
  // media"). Requests a fresh directPath/url from the sender's device over the LIVE socket
  // (Baileys' updateMediaMessage) and re-caches the refreshed source so a later request for the
  // same attachment doesn't need to reupload again. Bounded by MEDIA_REUPLOAD_TIMEOUT_MS -- see its
  // comment for why that bound is mandatory, not defensive paranoia. Returns undefined if this
  // attachment's message key was never seen (mirrors resolve()'s contract) -- there is nothing to
  // rebuild a retry request from.
  async reupload(
    nativeMessageId: string,
  ): Promise<WaAttachmentSource | undefined> {
    const existing = this.sources.get(nativeMessageId);
    const key = this.messageKeys.get(nativeMessageId);
    if (!existing || !key) {
      return undefined;
    }
    // Carries mimetype/fileName/fileLength through, not just mediaKey/directPath/url --
    // updateMediaMessage() only reads mediaKey and writes directPath/url (see
    // buildReuploadMessageContent's comment), so it never touches these three fields either way.
    // But extractWaAttachmentSource() falls back to a generic mimeType/synthesized
    // fileName/undefined sizeBytes when they're absent from the response -- omitting them here
    // would silently degrade a document reupload's real "contract.pdf"/"application/pdf" to
    // "DOC1.octet-stream"/"application/octet-stream" on every successful reupload, even though
    // nothing about the reupload changed the file's actual name or type.
    const media = {
      mediaKey: existing.mediaKey,
      directPath: existing.directPath,
      url: existing.url,
      mimetype: existing.mimeType,
      fileName: existing.fileName,
      fileLength: existing.sizeBytes,
    };
    try {
      const updated = await Promise.race([
        this.connection.updateMediaMessage({
          key: {
            id: key.id,
            remoteJid: key.remoteJid,
            fromMe: key.fromMe,
            participant: key.participant,
          },
          message: buildReuploadMessageContent(existing.mediaType, media),
        }),
        timeoutAfter(MEDIA_REUPLOAD_TIMEOUT_MS),
      ]);
      // Routed through isRecord() rather than passed directly: the real WAMessage["message"]
      // (Baileys' protobuf-generated IMessage) types every field as `T | null | undefined`, which
      // isn't assignable to WaMessageContent's `T | undefined` fields (e.g. `conversation`) --
      // isRecord() widens to Record<string, unknown> first, the same precedent EventBridge's
      // extractMessage() already uses for the identical extractWaAttachmentSource() call.
      const content = isRecord(updated.message) ? updated.message : undefined;
      const refreshed = extractWaAttachmentSource(content, nativeMessageId);
      if (!refreshed) {
        throw new Error(
          `whatsapp-adapter: media reupload for ${nativeMessageId} returned no recognizable media content`,
        );
      }
      this.sources.set(nativeMessageId, refreshed);
      return refreshed;
    } catch (error) {
      // Loud, not silent -- matches every other bounded operation in this adapter (EventBridge's
      // flush() and describeChat()'s groupMetadata race): a caller
      // (WhatsAppBackend.getAttachment()) still needs to see this rejection to fall back
      // correctly, but it must also be visible in operator-facing logs, not just as a
      // swallowed-by-a-500 HTTP failure.
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a failed media reupload.
      console.error(
        `whatsapp-adapter: media reupload for ${nativeMessageId} failed`,
        error,
      );
      throw error;
    }
  }
}
