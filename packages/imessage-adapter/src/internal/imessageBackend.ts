import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import {
  type AdapterCapabilities,
  type AmqpPublisher,
  type Attachment,
  type AttachmentId,
  type AttachmentPayload,
  AttachmentUnavailableError,
  AuthenticationError,
  buildOptimisticSentMessage,
  type Chat,
  type HistoryOptions,
  type HistoryPage,
  type Message,
  type MessageRegular,
  makeParticipantId,
  resolveLimit,
  type SendMessageRequest,
  ValidationError,
} from "@parole/standard";
import { AttachmentStore } from "./attachments.js";
import type { Backend } from "./backend.js";
import type { CursorStore } from "./cursorStore.js";
import { ImessageDatabase, type RawMessageRow } from "./database.js";
import { mapAttachmentRow, mapChatRow, mapRowToMessage } from "./mapping.js";
import {
  materializeOutboundAttachments,
  OUTBOUND_RETENTION_MS,
  sweepOutboundTempDirs,
} from "./outboundAttachments.js";
import { type SenderDeps, sendViaAppleScript } from "./sender.js";
import { Watcher } from "./watcher.js";

const CHAT_ID_PATTERN = /:chat:(\d+)$/;

// Node's fs errors carry `code` on an Error instance; a plain `instanceof Error` check cannot see
// it, and an `as`-cast is banned in production code (see AGENTS.md), so this narrows by hand.
function fsErrorCode(error: unknown): unknown {
  if (!(error instanceof Error) || !("code" in error)) {
    return undefined;
  }
  return error.code;
}
const DEFAULT_ATTACHMENT_MIME_TYPE = "application/octet-stream";
export interface ImessageBackendConfig {
  db: DatabaseSync;
  attachmentsSandboxRoot: string;
  pollIntervalMs?: number;
  senderDeps?: SenderDeps;
  publisher?: AmqpPublisher;
  // Where the watcher's five cursors survive a restart (SPC-28). Built from STATE_DIR in
  // server.ts. Optional only so tests can construct a backend without a filesystem.
  cursorStore?: CursorStore;
}

export class ImessageBackend implements Backend {
  private readonly database: ImessageDatabase;
  private readonly attachments: AttachmentStore;
  private readonly watcher: Watcher;
  private readonly senderDeps: SenderDeps | undefined;
  // AttachmentStore only tracks opaque id -> sandboxed path (its security boundary); the real
  // mimeType/filename that getAttachment() must return come from chat.db and are cached here at
  // the point of registration, keyed by the same AttachmentId.
  private readonly attachmentMeta = new Map<
    string,
    { mimeType: string; filename: string }
  >();
  // Deferred outbound-attachment cleanups still waiting to fire (SPC-59). Tracked so stop() can
  // CANCEL them -- deliberately not so it can run them early, which would be the very race the
  // deferral exists to avoid.
  private readonly pendingCleanups = new Set<ReturnType<typeof setTimeout>>();

  constructor(config: ImessageBackendConfig) {
    this.database = new ImessageDatabase(config.db);
    this.attachments = new AttachmentStore(config.attachmentsSandboxRoot);
    this.watcher = new Watcher(this.database, {
      pollIntervalMs: config.pollIntervalMs,
      mapRowToMessage: (row) => this.toMessage(row),
      publisher: config.publisher,
      cursorStore: config.cursorStore,
    });
    this.watcher.start();
    this.senderDeps = config.senderDeps;
    // Collects what a crash, a redeploy, or a stop()-cancelled timer left behind. This is what
    // makes it safe for stop() to abandon a pending cleanup rather than run it early (SPC-59).
    // sweepOutboundTempDirs never rejects, so there is nothing here to handle.
    void sweepOutboundTempDirs();
  }

  private scheduleOutboundCleanup(cleanup: () => Promise<void>): void {
    const timer = setTimeout(() => {
      this.pendingCleanups.delete(timer);
      void cleanup();
    }, OUTBOUND_RETENTION_MS);
    // A temp file must never be the reason a process stays alive: an otherwise-idle adapter has to
    // still be able to exit, and the boot sweep is what makes an un-run cleanup harmless.
    timer.unref();
    this.pendingCleanups.add(timer);
  }

  private toMessage(row: RawMessageRow): Message {
    return mapRowToMessage(row, this.hydrateAttachments(row.rowid));
  }

  // Callers ask for `limit` rows, but the database queries below are given `limit + 1` so this
  // can tell "exactly `limit` rows exist" apart from "more rows exist beyond this page" without a
  // separate COUNT query — the extra row (if present) is trimmed and never mapped to a Message.
  private toHistoryPage(rows: RawMessageRow[], limit: number): HistoryPage {
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = page[page.length - 1];
    return {
      messages: page.map((row) => this.toMessage(row)),
      nextCursor: hasMore && lastRow ? String(lastRow.rowid) : undefined,
    };
  }

  private hydrateAttachments(messageRowId: number): Attachment[] {
    const rows = this.database.queryAttachmentsForMessage(messageRowId);
    const attachments: Attachment[] = [];
    for (const row of rows) {
      if (!row.filename) continue; // no on-disk path to register
      let id: AttachmentId;
      try {
        id = this.attachments.register(String(row.rowid), row.filename);
      } catch {
        continue; // path escapes the configured sandbox root — skip rather than fail the whole message
      }
      const attachment = mapAttachmentRow(row, id);
      this.attachmentMeta.set(id, {
        mimeType: attachment.mimeType,
        filename: attachment.filename,
      });
      attachments.push(attachment);
    }
    return attachments;
  }

  async send(request: SendMessageRequest): Promise<MessageRegular> {
    const chatRowId = this.parseChatRowId(request.target.chatId);
    const chat = this.database.getChatByRowId(chatRowId);
    if (!chat) {
      throw new ValidationError(
        "imessage",
        `Unknown chatId: ${request.target.chatId}`,
      );
    }

    const { paths, cleanup } = await materializeOutboundAttachments(
      request.attachments,
    );
    try {
      await sendViaAppleScript(
        chat.guid,
        request.text ?? "",
        paths,
        this.senderDeps,
      );
    } catch (error) {
      // The send itself failed, so Messages never took the file and nothing can still be reading
      // it: delete now rather than leaving it for the sweep. (Also the only path that reaches here
      // with zero attachments, where cleanup is a no-op anyway.)
      await cleanup();
      throw error;
    }
    // Deferred, NOT immediate -- see OUTBOUND_RETENTION_MS. Deleting the instant osascript returns
    // is only safe if Messages has already taken its own copy by then, which is exactly what
    // SPC-59 could not establish without a real outbound send.
    if (paths.length > 0) {
      this.scheduleOutboundCleanup(cleanup);
    }

    // Optimistic response — send() cannot synchronously return the true persisted Message:
    // osascript gives no ROWID/guid back, and the real row only appears in chat.db (and thus the
    // event stream) some time after this call returns. The canonical row — with chat.db's real
    // guid — arrives shortly after via the AMQP message.created event (see Watcher.emit); a
    // consumer that needs the authoritative id must read it off that event, not off this response.
    // The literal itself lives in @parole/standard (SPC-51): WhatsApp's send() built the identical
    // seven fields, differing only in the two strings passed here.
    return buildOptimisticSentMessage({
      platform: "imessage",
      participantKind: "handle",
      request,
    });
  }

  async listChats(): Promise<Chat[]> {
    return this.database.queryChats().map((row) =>
      mapChatRow(
        row,
        this.database
          .queryParticipantsForChat(row.rowid)
          .map((nativeId) => makeParticipantId("imessage", "handle", nativeId)),
      ),
    );
  }

  async history(
    chatId: string,
    options?: HistoryOptions,
  ): Promise<HistoryPage> {
    const chatRowId = this.parseChatRowId(chatId);
    const limit = resolveLimit(options?.limit);
    const rows = this.database.queryHistory(chatRowId, {
      cursor: options?.cursor,
      limit: limit + 1,
    });
    return this.toHistoryPage(rows, limit);
  }

  async search(query: string, options?: HistoryOptions): Promise<HistoryPage> {
    const limit = resolveLimit(options?.limit);
    const rows = this.database.querySearch(query, {
      cursor: options?.cursor,
      limit: limit + 1,
    });
    return this.toHistoryPage(rows, limit);
  }

  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    const path = this.attachments.resolve(attachmentId);
    if (!path) {
      throw new ValidationError(
        "imessage",
        `Unknown or invalid attachmentId: ${attachmentId}`,
      );
    }
    let data: Buffer;
    try {
      data = await readFile(path);
    } catch (cause) {
      // ENOENT here is not corruption and not a bug: iOS/macOS evicts old attachment blobs as
      // ordinary space reclamation while leaving chat.db's row -- and its path reference --
      // intact. Typed as its own error (SPC-57) so a caller can tell "these bytes are gone
      // forever" from "something went wrong, try again": the aggregator persists the row with a
      // NULL s3_key either way, but retrying an ENOENT is pure waste, and an empty-body 500 said
      // nothing about which case this was.
      //
      // Only ENOENT. A permissions failure, an I/O error or a full-disk-access revocation are all
      // things that CAN come back, and calling them "unavailable" would tell an operator to stop
      // looking at exactly the wrong moment.
      const code = fsErrorCode(cause);
      if (code === "ENOENT") {
        throw new AttachmentUnavailableError(
          "imessage",
          `Attachment bytes are no longer on this machine: ${attachmentId}`,
          { cause },
        );
      }
      // ...and the commonest of those recoverable failures is the one this adapter is uniquely
      // exposed to: macOS revoking Full Disk Access takes away ~/Library/Messages wholesale, so
      // every attachment read starts answering EPERM/EACCES at once (SPC-55). Unwrapped it reached
      // the shared onError as an unmapped error -- an empty-body 500, indistinguishable from a
      // server bug -- when it is in fact a 503: the operator re-grants access and the same request
      // succeeds. The message is authored, never derived (SPC-56): `cause` carries the sandbox
      // path, which must not reach an unauthenticated caller.
      if (code === "EACCES" || code === "EPERM") {
        throw new AuthenticationError(
          "imessage",
          `Cannot read attachment bytes -- Full Disk Access may have been revoked: ${attachmentId}`,
          { cause },
        );
      }
      throw cause;
    }
    const meta = this.attachmentMeta.get(attachmentId);
    return {
      data,
      mimeType: meta?.mimeType ?? DEFAULT_ATTACHMENT_MIME_TYPE,
      filename: meta?.filename ?? path.split("/").pop() ?? "attachment",
    };
  }

  // Order is load-bearing: watcher.stop() closes the publisher, which unwinds any poll parked on a
  // broker confirm, and then WAITS for that poll to finish. Closing chat.db first (as this used to,
  // by not awaiting at all) would pull the database out from under a poll that is still reading it.
  async stop(): Promise<void> {
    // Cancelled, never run. Firing a pending cleanup here would delete a file Messages may still
    // be copying -- the exact race the deferral exists to avoid -- and shutdown is precisely when
    // a send is most likely to be recent. The next boot's sweep collects whatever is left.
    for (const timer of this.pendingCleanups) {
      clearTimeout(timer);
    }
    this.pendingCleanups.clear();
    await this.watcher.stop();
    this.database.close();
  }

  getCapabilities(): AdapterCapabilities {
    return {
      platform: "imessage",
      operations: {
        send: true,
        listChats: true,
        history: true,
        search: true,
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
        typing: false,
        presence: false,
        groupChanged: true,
      },
    };
  }

  private parseChatRowId(chatId: string): number {
    const match = CHAT_ID_PATTERN.exec(chatId);
    if (!match) {
      throw new ValidationError(
        "imessage",
        `Cannot resolve native chat id from: ${chatId}`,
      );
    }
    return Number(match[1]);
  }
}
