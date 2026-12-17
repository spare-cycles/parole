import { randomUUID } from "node:crypto";
import {
  type AmqpPublisher,
  type Chat,
  type ConnectionState,
  chatIdOf,
  consoleErrorSink,
  type Message,
  makeChatId,
  makeMessageId,
  makeParticipantId,
  type StandardEvent,
} from "@parole/standard";
import {
  AttachmentTracker,
  type CapturedAttachment,
} from "./attachmentTracker.js";
import { isRecord } from "./binaryNode.js";
import {
  classifyGroupUpdate,
  classifyParticipantAction,
  classifyPresence,
  classifyReactionText,
  extractMessageText,
  extractWaAttachmentSource,
  mapWaChatToChat,
  mapWaMessageToMessage,
  type WaAttachmentSource,
} from "./mapping.js";
import { wireOfflineQueueMonitor } from "./offlineQueueMonitor.js";
import type { WhatsAppConnection } from "./socket.js";
import { timeoutAfter } from "./timeout.js";

// Recovers the native WhatsApp jid from a ChatId ("whatsapp:chat:<jid>"), which is all an event
// other than chat.upserted carries about its chat.
const CHAT_ID_PATTERN = /^whatsapp:chat:(.+)$/;

// Bounds how long a groupMetadata() round-trip may hold up emit()'s shared serializing chain (see
// its comment on `chain` below). announcedChats is process-local and never re-populated except by
// a live round-trip, so after every restart the FIRST event for EACH group triggers its own
// groupMetadata() call, all serialized on that one chain -- and Baileys' defaultQueryTimeoutMs is
// 60000, so one unresponsive group would otherwise head-of-line-block publishing for every other
// chat (messages, receipts, reactions, connection status, all of it) for a full minute.
const GROUP_METADATA_TIMEOUT_MS = 8_000;

// Bounds how long WhatsAppBackend.stop() waits for anything still in flight -- a still-downloading
// attachment (upstream of `chain` entirely; see pendingUpserts), a groupMetadata() round-trip, or
// anything already on `chain` -- to reach publish() before the publisher itself closes. A flat
// bound, same style as GROUP_METADATA_TIMEOUT_MS: if the work doesn't settle in time, whatever's
// still upstream of publish() is logged and lost, not silently dropped. See flush() below.
export const CHAIN_FLUSH_TIMEOUT_MS = 1_000;

function toMessageTimestamp(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  // Baileys' protobuf layer decodes int64 fields like messageTimestamp as `Long` instances (from
  // the `long` package) rather than plain numbers once they exceed 32 bits. `Long` has no
  // valueOf() but does override toString() to the exact decimal value, so Number(value) — which
  // falls back to toString() when valueOf() doesn't yield a primitive — converts it correctly.
  if (isRecord(value)) {
    const numeric = Number(value);
    return Number.isNaN(numeric) ? undefined : numeric;
  }
}

export class EventBridge {
  private readonly connection: WhatsAppConnection;
  // The WhatsApp-CDN concern, extracted (SPC-53): where each seen attachment's bytes live, the
  // eager warm-up into mediaDir, and the expired-media reupload. Entirely independent of `chain`
  // below -- WhatsAppBackend.getAttachment() reaches it through the two delegating methods on this
  // class, never through emit().
  private readonly attachments: AttachmentTracker;
  private readonly publisher: AmqpPublisher | undefined;

  // Chat ids already announced this process. Process-local by design: it resets on restart, so a
  // chat is re-announced after a reboot. That is harmless -- upsertChat() is an idempotent upsert,
  // and the aggregator coalesces a nameless re-announce rather than blanking the stored name.
  // Correctness needs *at least* one announcement before first reference, never *exactly* one.
  private readonly announcedChats = new Set<string>();

  // Serializes every emit. Announcing a chat can now await a groupMetadata() round-trip, and
  // without this chain a *later* event for an already-announced chat would call publish() while an
  // earlier one was still awaiting -- putting it into the publisher's FIFO outbox FIRST and
  // reordering the stream. The chain makes emit() call order == publish() call order == wire order.
  private chain: Promise<void> = Promise.resolve();

  // Tracks every in-flight handleUpsert() call. Each one awaits an eager attachment download
  // BEFORE it ever calls emit() -- so a message whose attachment is still downloading at shutdown
  // has not yet touched `chain` at all, and is invisible to a flush() that only awaits `chain`.
  // flush() awaits this Set first, then the (possibly newly-extended) chain -- see drainPending().
  private readonly pendingUpserts = new Set<Promise<void>>();

  constructor(
    connection: WhatsAppConnection,
    publisher?: AmqpPublisher,
    mediaDir = ".",
  ) {
    this.connection = connection;
    this.publisher = publisher;
    this.attachments = new AttachmentTracker(connection, mediaDir);
    this.wire();
  }

  // Both delegate to AttachmentTracker (SPC-53). Kept on this class so WhatsAppBackend, which holds
  // an EventBridge and nothing else, is unaffected by the extraction.
  resolveAttachmentSource(
    nativeMessageId: string,
  ): WaAttachmentSource | undefined {
    return this.attachments.resolve(nativeMessageId);
  }

  reuploadAttachmentSource(
    nativeMessageId: string,
  ): Promise<WaAttachmentSource | undefined> {
    return this.attachments.reupload(nativeMessageId);
  }

  // Called from WhatsAppBackend.stop(), after the socket is closed and before the publisher is.
  // Lets anything already in flight -- a still-downloading attachment (see pendingUpserts; this
  // happens BEFORE emit(), so it is not "on the chain" the way a groupMetadata() round-trip is), a
  // groupMetadata() round-trip, or the "disconnected" connection.status event connection.stop()
  // itself just enqueued -- reach publish() (and so the publisher's outbox) before the publisher
  // starts winding down. Bounded: see CHAIN_FLUSH_TIMEOUT_MS.
  async flush(): Promise<void> {
    await Promise.race([
      this.drainPending(),
      timeoutAfter(CHAIN_FLUSH_TIMEOUT_MS),
    ]).catch((error: unknown) => {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink on the shutdown path.
      console.error(
        "whatsapp-adapter: chain flush timed out, some in-flight events may be lost",
        error,
      );
    });
  }

  // pendingUpserts settling can enqueue MORE work onto `chain` (each one ends in emit()), so wait
  // for them FIRST, then for whatever they left on the chain -- reading `this.chain` only AFTER
  // pendingUpserts have drained, never before, or a link added during that wait would be missed.
  //
  // The loop is the same argument one level up (SPC-34). `Promise.all(set)` SNAPSHOTS the Set, so an
  // upsert that starts after the snapshot is taken is not waited on by that call. In production that
  // cannot happen today -- WhatsAppBackend.stop() closes the socket before calling flush(), so no new
  // messages.upsert can arrive mid-drain -- but that invariant lives in a different file with nothing
  // tying the two together, and a future caller that flushes without closing first would silently
  // reopen the loss window SPC-31 closed. Re-reading the Set until it stays empty makes flush()
  // correct on its own terms. Termination is not at risk from the drain itself: trackUpsert attaches
  // its removing `.finally()` BEFORE this Promise.all attaches its own handler, so every settled
  // entry is already gone by the time the await resumes. Runaway inflow is bounded by flush()'s
  // CHAIN_FLUSH_TIMEOUT_MS race.
  private async drainPending(): Promise<void> {
    do {
      // biome-ignore lint/performance/noAwaitInLoops: sequential by design -- each pass must observe the Set as it stands AFTER the previous one settled.
      await Promise.all(this.pendingUpserts);
    } while (this.pendingUpserts.size > 0);
    await this.chain;
  }

  // Single fan-out path: AMQP only. The adapter no longer serves a WS /events stream -- clients
  // connect to the aggregator, which is durable and replayable; an adapter-level socket was a
  // strictly inferior second delivery path. AMQP_URL is required at boot (see server.ts), so
  // `publisher` is always present in production.
  //
  // Contract obligation: an adapter MUST publish chat.upserted for a chat before any other event
  // referencing it. Enforced here, in the single fan-out path, so no call site can forget --
  // messages.chat_id (and chat_participants.chat_id) are foreign keys to chats(id) in the
  // aggregator, and a message for an unannounced chat is an FK violation that the queue consumer
  // turns into a bounded retry-then-dead-letter (SPC-16) rather than resolving instantly (SPC-27).
  emit(event: StandardEvent): void {
    this.chain = this.chain
      .then(async () => {
        const chatId = chatIdOf(event);
        if (event.type !== "chat.upserted" && chatId) {
          await this.ensureChatAnnounced(chatId);
        }
        this.publish(event);
      })
      .catch((error: unknown) => {
        // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- a rejected link must not poison the chain for every subsequent event.
        console.error("whatsapp-adapter: emit failed", error);
      });
  }

  // Wraps a handleUpsert() call so flush() can wait for it. The wrapped promise MUST always resolve:
  // drainPending() passes the whole Set straight to Promise.all(), and one rejection there would
  // skip the `await this.chain` that follows it, silently dropping whatever was still queued on the
  // chain at shutdown.
  //
  // Takes a MESSAGE, not an onError callback (SPC-34). It used to take the callback, and every call
  // site happened to pass a plain console.error -- which cannot throw, which is the only reason the
  // guarantee above held. Nothing stopped a future call site from passing a handler that could
  // throw and reopening that hole with no compiler complaint; a string cannot.
  private trackUpsert(
    payload: unknown,
    historical: boolean,
    errorMessage: string,
  ): void {
    const pending = this.handleUpsert(payload, historical).catch(
      (error: unknown) => {
        consoleErrorSink(errorMessage, error);
      },
    );
    this.pendingUpserts.add(pending);
    void pending.finally(() => this.pendingUpserts.delete(pending));
  }

  // The LAZY path: fires when an event arrives for a chat we've never announced. This is the only
  // path allowed to consult announcedChats and skip.
  //
  // Async because a group chat needs a groupMetadata() round-trip to learn its participants --
  // mapWaChatToChat alone always returns participantIds: [] (mapping.ts), and NOTHING else ever
  // populates them: messaging-history.set's chat payload carries no participant list, and
  // group-participants.update only reports FUTURE membership changes. Without this call, every
  // pre-existing WhatsApp group would sit in Postgres with zero participants, permanently.
  private async ensureChatAnnounced(chatId: string): Promise<void> {
    if (this.announcedChats.has(chatId)) {
      return;
    }
    const jid = CHAT_ID_PATTERN.exec(chatId)?.[1];
    if (!jid) {
      return;
    }
    // Claim it synchronously, BEFORE the await. This is defence-in-depth, not a property the test
    // suite pins: emit()'s serializing chain is the only caller of ensureChatAnnounced today, so in
    // practice this method never runs twice concurrently for the same chat regardless of where
    // add() sits -- moving it to after the await still leaves all 22 tests passing. The ordering
    // only matters for a future caller that reaches ensureChatAnnounced from outside the chain;
    // claiming pre-await costs nothing and guards against that case, deliberately without a
    // dedicated regression test, since no such caller exists today to write one against.
    this.announcedChats.add(chatId);
    // No name on this path for a 1:1 chat -- it arrives later via messaging-history.set or a
    // group.changed name_changed. The aggregator coalesces, so a nameless announce never clobbers.
    this.announceChat(await this.describeChat(jid));
  }

  private async describeChat(jid: string): Promise<Chat> {
    try {
      const chat = mapWaChatToChat({ id: jid });
      if (chat.kind !== "group") {
        return chat;
      }
      // Raced against a timeout: this call runs inside emit()'s shared chain (see
      // GROUP_METADATA_TIMEOUT_MS above), so a hung round-trip must not be allowed to block every
      // other chat's publishing indefinitely. A timeout rejection falls into the catch below, same
      // as any other groupMetadata() failure.
      const metadata = await Promise.race([
        this.connection.groupMetadata(jid),
        timeoutAfter(GROUP_METADATA_TIMEOUT_MS),
      ]);
      return {
        ...chat,
        name: metadata.subject || undefined,
        participantIds: metadata.participants.map((participant) =>
          makeParticipantId("whatsapp", "jid", participant.id),
        ),
      };
    } catch (error) {
      // Non-fatal, deliberately: a chat we cannot describe (groupMetadata() failing, timing out, or
      // -- unreachable today, since jid round-trips through an already-validated ChatId --
      // mapWaChatToChat itself throwing) is still worth announcing: the chat row must exist or every
      // message in it FK-violates. mapWaChatToChat is called fresh here rather than reusing the
      // try's binding (which is out of scope) -- it's a pure, side-effect-free string mapping, so
      // recomputing it costs nothing and covers both failure sources with one catch.
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a failed chat describe.
      console.error(
        `whatsapp-adapter: describeChat failed for ${jid}, announcing without participants`,
        error,
      );
      return mapWaChatToChat({ id: jid });
    }
  }

  // The RICH path: called with a real Chat (from messaging-history.set, which carries names).
  //
  // It deliberately does NOT skip on announcedChats membership, and that is load-bearing. Nothing
  // orders messages.upsert against messaging-history.set, so a live message can announce a chat
  // NAMELESS first; if this path then skipped because the id was already in the Set, the named
  // announcement would be dropped -- and WhatsApp's history sync is pairing-only and never re-runs,
  // so that chat's name would never reach Postgres again. Ever. Re-publishing is cheap and safe:
  // upsertChat is an idempotent, coalescing upsert.
  private announceChat(chat: Chat): void {
    this.announcedChats.add(chat.id);
    this.publish({
      eventId: randomUUID(),
      platform: "whatsapp",
      chatId: chat.id,
      occurredAt: new Date().toISOString(),
      type: "chat.upserted",
      chat,
    });
  }

  private publish(event: StandardEvent): void {
    void this.publisher?.publish(event).catch((error: unknown) => {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for the fire-and-forget publish above.
      console.error("whatsapp-adapter: amqp publish failed", error);
    });
  }

  private wire(): void {
    this.connection.onEvent("messages.upsert", (payload) => {
      // `append` is Baileys' tag for a message replayed from WhatsApp's server-side offline queue
      // (Socket/messages-recv.js:1432); `notify` means live. Passing that through as `historical`
      // is what stops a message queued during a two-hour outage from claiming to have just
      // happened -- handleUpsert already does the right thing with the flag, it was simply never
      // given a true one from this path.
      const historical = isRecord(payload) && payload.type === "append";
      // Fire-and-forget from the emitter's point of view (with a logged catch): handleUpsert is
      // async -- each message's eager attachment download is awaited before that message is
      // broadcast -- but the emitter expects a void-returning handler and never awaits it. Per-message
      // ordering is enforced inside handleUpsert's own loop, not by the emitter. trackUpsert() records
      // the promise so flush() can still wait for it during shutdown.
      this.trackUpsert(
        payload,
        historical,
        "whatsapp-adapter: messages.upsert handler failed",
      );
    });
    this.connection.onEvent("messages.update", (payload) => {
      this.handleMessagesUpdate(payload);
    });
    this.connection.onEvent("messages.reaction", (payload) => {
      this.handleReaction(payload);
    });
    this.connection.onEvent("message-receipt.update", (payload) => {
      this.handleReceipt(payload);
    });
    this.connection.onEvent("presence.update", (payload) => {
      this.handlePresence(payload);
    });
    this.connection.onEvent("groups.update", (payload) => {
      this.handleGroupsUpdate(payload);
    });
    this.connection.onEvent("group-participants.update", (payload) => {
      this.handleGroupParticipantsUpdate(payload);
    });
    this.connection.onEvent("connection.update", (payload) => {
      this.handleConnectionUpdate(payload);
    });
    this.connection.onEvent("messaging-history.set", (payload) => {
      this.handleHistorySet(payload);
    });
    wireOfflineQueueMonitor(this.connection);
  }

  // PURE, and named to say so (SPC-53). It used to be `toMessage`, which read like the many pure
  // `mapWaXToY` functions this file imports while also writing two instance Maps and doing real
  // filesystem I/O behind a `Promise<Message>` return type. It now only reads `raw`: the attachment
  // it finds is handed back to the caller, which decides -- visibly -- to capture it.
  private extractMessage(
    raw: Record<string, unknown>,
    remoteJid: string,
  ): { message: Message; attachment: CapturedAttachment | undefined } {
    const key = raw.key;
    const messageTimestamp = toMessageTimestamp(raw.messageTimestamp);
    const participant =
      isRecord(key) && typeof key.participant === "string"
        ? key.participant
        : undefined;
    const nativeMessageId =
      isRecord(key) && typeof key.id === "string" ? key.id : "";
    const fromMe = isRecord(key) && key.fromMe === true;
    const content = isRecord(raw.message) ? raw.message : undefined;
    const source = extractWaAttachmentSource(content, nativeMessageId);
    return {
      message: mapWaMessageToMessage(
        {
          key: {
            id: nativeMessageId,
            fromMe,
            participant,
          },
          message: content,
          messageTimestamp,
        },
        remoteJid,
      ),
      attachment: source
        ? {
            nativeMessageId,
            source,
            key: { id: nativeMessageId, remoteJid, fromMe, participant },
          }
        : undefined,
    };
  }

  private async handleUpsert(
    payload: unknown,
    historical: boolean,
  ): Promise<void> {
    if (!(isRecord(payload) && Array.isArray(payload.messages))) {
      return;
    }
    // Sequential by design: broadcasts must preserve arrival order, and Promise.all() would let
    // per-message attachment downloads race and reorder them relative to how WhatsApp sent them.
    for (const raw of payload.messages) {
      if (
        !(isRecord(raw) && isRecord(raw.key)) ||
        typeof raw.key.id !== "string" ||
        typeof raw.key.remoteJid !== "string"
      ) {
        continue;
      }
      const { message, attachment } = this.extractMessage(
        raw,
        raw.key.remoteJid,
      );
      if (attachment) {
        // Awaited BEFORE emit(), deliberately: the eager download must resolve before the message
        // is broadcast, so WhatsAppBackend.getAttachment() serves warm from mediaDir rather than
        // racing a CDN download on first request. Made visible at this call site rather than
        // hidden inside extractMessage() (SPC-53).
        // biome-ignore lint/performance/noAwaitInLoops: intentionally sequential, see comment above the loop
        await this.attachments.capture(attachment);
      }
      this.emit({
        eventId: randomUUID(),
        platform: "whatsapp",
        chatId: message.chatId,
        // A historical message must not claim to have just happened: occurredAt is when the thing
        // happened, and for a replayed message that is its sentAt, not now.
        occurredAt: historical ? message.sentAt : new Date().toISOString(),
        type: "message.created",
        message,
      });
    }
  }

  // Best-effort — unverified against a live Baileys account (see this task's header note). Baileys
  // signals delete-for-everyone by nulling `update.message`; an edit arrives wrapped in
  // `update.message.editedMessage.message`, carrying the new content. Baileys gives us no prior
  // text for an edit, so previousText is always null here — an honestly-unknown value, not a bug.
  private handleMessagesUpdate(payload: unknown): void {
    if (!Array.isArray(payload)) {
      return;
    }
    for (const entry of payload) {
      if (
        !(isRecord(entry) && isRecord(entry.key)) ||
        typeof entry.key.id !== "string" ||
        typeof entry.key.remoteJid !== "string" ||
        !isRecord(entry.update)
      ) {
        continue;
      }
      const chatId = makeChatId("whatsapp", entry.key.remoteJid);
      const messageId = makeMessageId("whatsapp", entry.key.id);
      const { update } = entry;

      if (update.message === null) {
        const nowIso = new Date().toISOString();
        this.emit({
          eventId: randomUUID(),
          platform: "whatsapp",
          chatId,
          occurredAt: nowIso,
          type: "message.deleted",
          messageId,
          deletedAt: nowIso,
        });
        continue;
      }

      if (isRecord(update.message) && isRecord(update.message.editedMessage)) {
        const editedContent = update.message.editedMessage.message;
        const nowIso = new Date().toISOString();
        this.emit({
          eventId: randomUUID(),
          platform: "whatsapp",
          chatId,
          occurredAt: nowIso,
          type: "message.edited",
          messageId,
          previousText: null,
          newText: extractMessageText(
            isRecord(editedContent) ? editedContent : undefined,
          ),
          editedAt: nowIso,
          content: { scope: "text" },
        });
      }
    }
  }

  private handleReaction(payload: unknown): void {
    if (!(isRecord(payload) && Array.isArray(payload.reactions))) {
      return;
    }
    for (const entry of payload.reactions) {
      if (
        !(isRecord(entry) && isRecord(entry.key)) ||
        typeof entry.key.id !== "string" ||
        typeof entry.key.remoteJid !== "string" ||
        !isRecord(entry.reaction) ||
        typeof entry.reaction.text !== "string"
      ) {
        continue;
      }
      const reactorJid =
        isRecord(entry.reaction.key) &&
        typeof entry.reaction.key.participant === "string"
          ? entry.reaction.key.participant
          : entry.key.remoteJid;
      const classified = classifyReactionText(entry.reaction.text);
      const nowIso = new Date().toISOString();
      const chatId = makeChatId("whatsapp", entry.key.remoteJid);
      const messageId = makeMessageId("whatsapp", entry.key.id);
      const participantId = makeParticipantId("whatsapp", "jid", reactorJid);
      this.emit(
        classified.kind === "add"
          ? {
              eventId: randomUUID(),
              platform: "whatsapp",
              chatId,
              occurredAt: nowIso,
              type: "reaction.added",
              messageId,
              participantId,
              reaction: classified.reaction,
              reactedAt: nowIso,
            }
          : {
              eventId: randomUUID(),
              platform: "whatsapp",
              chatId,
              occurredAt: nowIso,
              type: "reaction.removed",
              messageId,
              participantId,
              reaction: classified.reaction,
              removedAt: nowIso,
            },
      );
    }
  }

  private handleReceipt(payload: unknown): void {
    if (!Array.isArray(payload)) {
      return;
    }
    for (const entry of payload) {
      if (
        !(isRecord(entry) && isRecord(entry.key)) ||
        typeof entry.key.id !== "string" ||
        typeof entry.key.remoteJid !== "string" ||
        !isRecord(entry.receipt) ||
        typeof entry.receipt.userJid !== "string"
      ) {
        continue;
      }
      const nowIso = new Date().toISOString();
      const chatId = makeChatId("whatsapp", entry.key.remoteJid);
      const messageId = makeMessageId("whatsapp", entry.key.id);
      const participantId = makeParticipantId(
        "whatsapp",
        "jid",
        entry.receipt.userJid,
      );
      if (typeof entry.receipt.readTimestamp === "number") {
        this.emit({
          eventId: randomUUID(),
          platform: "whatsapp",
          chatId,
          occurredAt: nowIso,
          type: "receipt.read",
          messageId,
          participantId,
          readAt: nowIso,
        });
      } else if (typeof entry.receipt.receiptTimestamp === "number") {
        this.emit({
          eventId: randomUUID(),
          platform: "whatsapp",
          chatId,
          occurredAt: nowIso,
          type: "receipt.delivered",
          messageId,
          participantId,
          deliveredAt: nowIso,
        });
      }
    }
  }

  private handlePresence(payload: unknown): void {
    if (
      !isRecord(payload) ||
      typeof payload.id !== "string" ||
      !isRecord(payload.presences)
    ) {
      return;
    }
    const chatId = makeChatId("whatsapp", payload.id);
    const nowIso = new Date().toISOString();
    for (const [jid, presenceInfo] of Object.entries(payload.presences)) {
      if (
        !isRecord(presenceInfo) ||
        typeof presenceInfo.lastKnownPresence !== "string"
      ) {
        continue;
      }
      const classified = classifyPresence(presenceInfo.lastKnownPresence);
      if (!classified) {
        continue;
      }
      const participantId = makeParticipantId("whatsapp", "jid", jid);
      if (classified.kind === "typing") {
        this.emit({
          eventId: randomUUID(),
          platform: "whatsapp",
          chatId,
          occurredAt: nowIso,
          type:
            classified.state === "started"
              ? "typing.started"
              : "typing.stopped",
          participantId,
        });
      } else {
        this.emit({
          eventId: randomUUID(),
          platform: "whatsapp",
          occurredAt: nowIso,
          type: "presence.changed",
          participantId,
          status: classified.status,
        });
      }
    }
  }

  private handleGroupsUpdate(payload: unknown): void {
    if (!Array.isArray(payload)) {
      return;
    }
    for (const update of payload) {
      if (!isRecord(update) || typeof update.id !== "string") {
        continue;
      }
      const changeType = classifyGroupUpdate(update);
      if (!changeType) {
        continue;
      }
      this.emit({
        eventId: randomUUID(),
        platform: "whatsapp",
        chatId: makeChatId("whatsapp", update.id),
        occurredAt: new Date().toISOString(),
        type: "group.changed",
        changeType,
        details: update,
      });
    }
  }

  private handleGroupParticipantsUpdate(payload: unknown): void {
    if (
      !isRecord(payload) ||
      typeof payload.id !== "string" ||
      typeof payload.author !== "string" ||
      typeof payload.action !== "string" ||
      !Array.isArray(payload.participants)
    ) {
      return;
    }
    const chatId = makeChatId("whatsapp", payload.id);
    const nowIso = new Date().toISOString();
    for (const participant of payload.participants) {
      const participantJid = isRecord(participant)
        ? participant.id
        : participant;
      if (typeof participantJid !== "string") {
        continue;
      }
      const changeType = classifyParticipantAction(
        payload.action,
        payload.author,
        participantJid,
      );
      if (!changeType) {
        continue;
      }
      this.emit({
        eventId: randomUUID(),
        platform: "whatsapp",
        chatId,
        occurredAt: nowIso,
        type: "group.changed",
        changeType,
        details: { participantJid, authorJid: payload.author },
      });
    }
  }

  private handleConnectionUpdate(payload: unknown): void {
    if (!isRecord(payload)) {
      return;
    }
    const nowIso = new Date().toISOString();
    let state: ConnectionState;
    let detail: string | undefined;
    if (payload.authRequired === true) {
      state = "authRequired";
    } else if (payload.error === true) {
      state = "error";
      detail = typeof payload.detail === "string" ? payload.detail : undefined;
    } else if (payload.disconnected === true) {
      state = "disconnected";
    } else if (payload.connection === "open") {
      state = "connected";
    } else if (payload.connection === "close") {
      state = "reconnecting";
    } else {
      state = "connecting";
    }
    this.emit({
      eventId: randomUUID(),
      platform: "whatsapp",
      occurredAt: nowIso,
      type: "connection.status",
      state,
      detail,
    });
  }

  private handleHistorySet(payload: unknown): void {
    if (!isRecord(payload)) {
      return;
    }
    // Chats FIRST: a message for an unannounced chat is an FK violation in the aggregator.
    if (Array.isArray(payload.chats)) {
      this.handleHistoryChats(payload.chats);
    }
    if (Array.isArray(payload.messages)) {
      // Fire-and-forget from the caller's point of view (with a logged catch) so a slow/failed
      // eager attachment download in the replay can never block or crash history ingestion.
      // trackUpsert() records the promise so flush() can still wait for it during shutdown.
      this.trackUpsert(
        { messages: payload.messages },
        true,
        "whatsapp-adapter: history replay failed",
      );
    }
  }

  // The only source of a chat's NAME: Baileys' synced Chat objects carry one, and no other event
  // this adapter forwards does. Routed through announceChat (the rich path), which never skips on
  // announcedChats membership -- see the comment there.
  private handleHistoryChats(rawChats: unknown[]): void {
    for (const raw of rawChats) {
      if (!isRecord(raw) || typeof raw.id !== "string") {
        continue;
      }
      this.announceChat(
        mapWaChatToChat({
          id: raw.id,
          name: typeof raw.name === "string" ? raw.name : undefined,
        }),
      );
    }
  }
}
