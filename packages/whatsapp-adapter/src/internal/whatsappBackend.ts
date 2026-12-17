import { resolve } from "node:path";
import {
  type AdapterCapabilities,
  type AmqpPublisher,
  type AttachmentPayload,
  buildOptimisticSentMessage,
  type Chat,
  consoleErrorSink,
  type HistoryOptions,
  type HistoryPage,
  type Message,
  type MessageRegular,
  NotSupportedError,
  SendFailedError,
  type SendMessageRequest,
  ValidationError,
} from "@parole/standard";
import type { AnyMessageContent } from "baileys";
import type { Backend } from "./backend.js";
import { EventBridge } from "./eventBridge.js";
import type { WaAttachmentSource } from "./mapping.js";
import {
  cachedAttachmentPath,
  cacheWaAttachment,
  isExpiredMediaError,
} from "./media.js";
import type { WhatsAppConnection } from "./socket.js";

const CHAT_ID_PATTERN = /^[a-z][a-z0-9_]*:chat:(.+)$/;
const ATTACHMENT_ID_PATTERN = /^[a-z][a-z0-9_]*:att:(.+)$/;

// Only these mime types render inline as a WhatsApp "image" message -- everything else
// (other image/* subtypes like image/heic or image/svg+xml, and every non-image type) must go
// through the document branch instead, or WhatsApp mis-renders it. Equivalent to the pre-change
// extension allowlist ({.jpg,.jpeg,.png,.gif,.webp}), but keyed off the real mimeType.
const INLINE_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

export interface WhatsAppBackendConfig {
  connection: WhatsAppConnection;
  mediaDir: string;
  publisher?: AmqpPublisher;
}

// WhatsApp keeps sending only the FIRST attachment -- parity with today's behavior, not a bug
// (see the whatsapp-adapter Architecture note). Image vs document is decided by the real
// mimeType the caller uploaded, not a filename-extension guess.
function buildSendContent(request: SendMessageRequest): AnyMessageContent {
  const [first] = request.attachments;
  if (first) {
    if (INLINE_IMAGE_MIME_TYPES.has(first.mimeType)) {
      return { image: first.data, caption: request.text };
    }
    return {
      document: first.data,
      fileName: first.filename,
      mimetype: first.mimeType,
      caption: request.text,
    };
  }
  return { text: request.text ?? "" };
}

// One teardown step of stop(), run so that its failure is logged and then stepped over rather than
// aborting the rest of the sequence. Deliberately generic over the step's return type so the
// `publisher?.close()` call site -- which yields `undefined`, not a promise, when no publisher is
// configured -- needs no special case.
async function settleShutdownStep(
  step: string,
  run: () => Promise<unknown> | undefined,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    consoleErrorSink(`whatsapp-adapter: ${step} failed during shutdown`, error);
  }
}

export class WhatsAppBackend implements Backend {
  private readonly bridge: EventBridge;
  private readonly mediaDir: string;
  private readonly config: WhatsAppBackendConfig;

  constructor(config: WhatsAppBackendConfig) {
    this.config = config;
    this.mediaDir = resolve(config.mediaDir);
    this.bridge = new EventBridge(
      config.connection,
      config.publisher,
      this.mediaDir,
    );
  }

  private parseJid(chatId: string): string {
    const match = CHAT_ID_PATTERN.exec(chatId);
    if (!match?.[1]) {
      throw new ValidationError(
        "whatsapp",
        `Cannot resolve native jid from: ${chatId}`,
      );
    }
    return match[1];
  }

  // The wrap mirrors imessage-adapter's sendViaAppleScript exactly (SPC-42): both platforms' send
  // seams reject with a raw, non-MessagingError value, and without this one the WhatsApp side
  // reached the shared onError as an unmapped error -- an empty-body 500 with no code/platform/
  // message, indistinguishable from a server bug, where iMessage answered a well-formed 502
  // SEND_FAILED for the same conceptual failure. It is not a hypothetical: socket.ts's
  // sendMessage() throws a bare `Error("WhatsApp connection not started")` for the whole of every
  // reconnect backoff, which this adapter's own design treats as expected.
  //
  // parseJid stays OUTSIDE the try deliberately -- a malformed chatId is the caller's fault and
  // must keep answering 400 VALIDATION_ERROR, not be relabelled a 502 platform failure.
  async send(request: SendMessageRequest): Promise<MessageRegular> {
    const jid = this.parseJid(request.target.chatId);
    try {
      await this.config.connection.sendMessage(jid, buildSendContent(request));
    } catch (cause) {
      // Authored message, raw detail in `cause` and in the log -- SPC-56, and a narrowing of what
      // SPC-42 originally shipped here. That version embedded errorMessage(cause) in the
      // client-facing text, which server.ts copies verbatim into the response body. Harmless for
      // socket.ts's own "WhatsApp connection not started", but the same expression also carries a
      // @hapi/boom rejection's text, and a Boom wraps whatever WhatsApp's servers replied -- not
      // this adapter's to publish to an unauthenticated caller.
      consoleErrorSink("whatsapp-adapter: send failed", cause);
      throw new SendFailedError("whatsapp", "WhatsApp send failed", { cause });
    }
    // Optimistic placeholder, not the persisted row — Baileys' send is fire-and-forget and the
    // canonical Message arrives later on the AMQP message.created event. Shared with iMessage's
    // send() (SPC-51), which built the identical seven fields.
    return buildOptimisticSentMessage({
      platform: "whatsapp",
      participantKind: "jid",
      request,
    });
  }

  async listChats(): Promise<Chat[]> {
    throw new NotSupportedError(
      "whatsapp",
      "listChats is not supported: WhatsApp has no queryable history. Read chats from the aggregator.",
    );
  }

  async history(
    _chatId: string,
    _options?: HistoryOptions,
  ): Promise<HistoryPage> {
    throw new NotSupportedError(
      "whatsapp",
      "history is not supported: WhatsApp has no queryable history. Read history from the aggregator.",
    );
  }

  async search(
    _query: string,
    _options?: HistoryOptions,
  ): Promise<HistoryPage> {
    throw new NotSupportedError(
      "whatsapp",
      "search is not supported: WhatsApp has no queryable history. Search via the aggregator.",
    );
  }

  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    const match = ATTACHMENT_ID_PATTERN.exec(attachmentId);
    if (!match?.[1]) {
      throw new ValidationError(
        "whatsapp",
        `Invalid attachmentId: ${attachmentId}`,
      );
    }
    const nativeMessageId = decodeURIComponent(match[1]);
    const source = this.bridge.resolveAttachmentSource(nativeMessageId);
    if (!source) {
      throw new ValidationError(
        "whatsapp",
        `Unknown attachment, or its message hasn't been seen yet: ${attachmentId}`,
      );
    }
    // The cached file's path is keyed by the native message id (encodeURIComponent'd — never a "../"
    // traversal vector), the same convention EventBridge's eager download writes through, so both
    // paths always agree on where the bytes live.
    const cachedPath = cachedAttachmentPath(this.mediaDir, nativeMessageId);
    const { readFile } = await import("node:fs/promises");
    const cached = await readFile(cachedPath).catch(() => null);
    if (cached) {
      return {
        data: cached,
        mimeType: source.mimeType,
        filename: source.fileName,
      };
    }
    return this.downloadAttachment(nativeMessageId, source);
  }

  // Split out of getAttachment() so the reupload retry (SPC-18) below can call back into the same
  // download-and-cache logic with a refreshed source, without duplicating it.
  private async downloadAttachment(
    nativeMessageId: string,
    source: WaAttachmentSource,
  ): Promise<AttachmentPayload> {
    try {
      const data = await cacheWaAttachment(
        nativeMessageId,
        source,
        this.mediaDir,
      );
      return { data, mimeType: source.mimeType, filename: source.fileName };
    } catch (error) {
      // Only WhatsApp's CDN having expired this media is worth a reupload attempt -- any other
      // failure (a network blip, a malformed response) propagates unchanged, same as before this
      // ticket. See media.ts's isExpiredMediaError for exactly which failures qualify, and why.
      if (!isExpiredMediaError(error)) {
        throw error;
      }
      const refreshed =
        await this.bridge.reuploadAttachmentSource(nativeMessageId);
      if (!refreshed) {
        // No message key on file to rebuild a retry request from (shouldn't happen in practice --
        // resolveAttachmentSource() already found a source above, and EventBridge always
        // populates both caches together -- but there is nothing more this call can do about it).
        // Surface the original download failure, not a confusing new one.
        throw error;
      }
      try {
        const data = await cacheWaAttachment(
          nativeMessageId,
          refreshed,
          this.mediaDir,
        );
        return {
          data,
          mimeType: refreshed.mimeType,
          filename: refreshed.fileName,
        };
      } catch (retryError) {
        // Kept after SPC-45, on narrower grounds than it was written on. The original claim here --
        // that server.ts logs a thrown MessagingError and nothing else -- was wrong in both halves:
        // the old onError logged NOTHING in either branch, so this was the only trace of the
        // failure. The shared handler now logs every unmapped error, which covers the "invisible"
        // part; this line survives because that one is generic (method + path) and this one names
        // the attachment and says the reupload retry, specifically, is what failed after
        // succeeding -- the difference between "GET /attachments/... blew up" and a diagnosis.
        // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a failed post-reupload retry.
        console.error(
          `whatsapp-adapter: getAttachment() retry after reupload still failed for ${nativeMessageId}`,
          retryError,
        );
        throw retryError;
      }
    }
  }

  // Socket first, chain second, publisher third. Closing the socket stops NEW events arriving;
  // flushing the bridge's chain lets anything already mid-flight -- including the "disconnected"
  // connection.status event connection.stop() itself just enqueued -- reach the publisher's outbox
  // before the publisher starts closing. See EventBridge.flush() (SPC-31) for the bound.
  //
  // publisher.close() itself now flushes an already-live session's outbox for a bounded window
  // before rejecting whatever's left (amqpPublisher.ts, SPC-31) -- so the loss window this method
  // leaves open is genuinely just "the flush bounds ran out", not "anything not already flushed at
  // the instant stop() was called".
  // Every step is guarded INDEPENDENTLY (SPC-34), not just the last one. socket.ts's dispatch()
  // invokes listeners unguarded, so a synchronously-throwing `connection.update` listener rejects
  // connection.stop() -- and an unguarded first step would then skip flush() AND close() entirely,
  // losing exactly the in-flight events those two exist to save. Same reasoning as the publisher
  // guard below, which was the only one that had it; the sequence is only as robust as its weakest
  // link.
  async stop(): Promise<void> {
    // Mirrors Watcher.stop(): a failed teardown step must not reject the whole shutdown -- an
    // escaping rejection here would skip process.exit(0) and leave the process lingering until the
    // forced-exit timer fires with a failure code, on an otherwise clean shutdown.
    await settleShutdownStep("socket close", () =>
      this.config.connection.stop(),
    );
    await settleShutdownStep("event flush", () => this.bridge.flush());
    await settleShutdownStep(
      "publisher close",
      // The outbox is already rejected by close() before it can throw, so nothing is lost here.
      () => this.config.publisher?.close(),
    );
  }

  getCapabilities(): AdapterCapabilities {
    return {
      platform: "whatsapp",
      operations: {
        send: true,
        listChats: false,
        history: false,
        search: false,
        getAttachment: true,
      },
      events: {
        messageCreated: true,
        messageEdited: true,
        messageDeleted: true,
        reactionAdded: true,
        reactionRemoved: true,
        receiptRead: true,
        receiptDelivered: true,
        typing: true,
        presence: true,
        groupChanged: true,
      },
    };
  }
}
