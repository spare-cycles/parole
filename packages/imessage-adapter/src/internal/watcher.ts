import { randomUUID } from "node:crypto";
import {
  type AmqpPublisher,
  type Chat,
  chatIdOf,
  DatabaseUnavailableError,
  type Message,
  makeParticipantId,
  type StandardEvent,
} from "@parole/standard";
import type { CursorStore } from "./cursorStore.js";
import type {
  FiveCursors,
  ImessageDatabase,
  RawMessageRow,
} from "./database.js";
import { type EventMapperLookups, rowsToEvents } from "./eventMapper.js";
import {
  mapChatRow,
  mapRowToMessage as mapRowToMessageDefault,
} from "./mapping.js";

// Recovers the native chat.db ROWID from a ChatId ("imessage:chat:<rowid>"), which is all an event
// other than chat.upserted carries about its chat.
const CHAT_ID_PATTERN = /^imessage:chat:(\d+)$/;

const BACKOFF_BASE = 2;

async function retryWithBackoff<T>(
  fn: () => T,
  maxAttempts: number,
  baseDelayMs: number,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      const isLastAttempt = attempt >= maxAttempts - 1;
      if (!isLastAttempt) {
        // biome-ignore lint/performance/noAwaitInLoops: sequential-by-design — each retry's wait must follow the previous attempt's failure.
        await new Promise((resolve) => {
          setTimeout(resolve, baseDelayMs * BACKOFF_BASE ** attempt);
        });
      }
    }
  }
  throw lastError;
}

const DEFAULT_POLL_INTERVAL_MS = 2000;
const QUERY_RETRY_MAX_ATTEMPTS = 3;
const QUERY_RETRY_BASE_DELAY_MS = 50;

// SPC-14: a genuine first run (no persisted cursor) now backfills chat.db's full history instead
// of tip-seeding. All five cursors at zero means "nothing has been seen yet" -- queryChanges's
// LIMIT-bounded, ROWID-ordered chunking then walks forward from here one poll tick at a time,
// exactly like SPC-28's steady-state catch-up already does.
const ZERO_CURSORS: FiveCursors = {
  messageRowId: 0,
  dateEdited: 0,
  dateRetracted: 0,
  dateRead: 0,
  dateDelivered: 0,
};

// Pure, and that is the point: pollOnce() must be able to hold the NEXT position as a value while
// it waits for the broker, without having already moved the live cursor. Mutating in place (as the
// old advanceCursors method did) is what made it impossible to persist safely.
function nextCursors(rows: RawMessageRow[], from: FiveCursors): FiveCursors {
  let next = from;
  for (const row of rows) {
    next = {
      messageRowId: Math.max(next.messageRowId, row.rowid),
      dateEdited: Math.max(next.dateEdited, row.dateEdited),
      dateRetracted: Math.max(next.dateRetracted, row.dateRetracted),
      dateRead: Math.max(next.dateRead, row.dateRead),
      dateDelivered: Math.max(next.dateDelivered, row.dateDelivered),
    };
  }
  return next;
}

export interface WatcherOptions {
  pollIntervalMs?: number;
  // Bounds each poll's queryChanges() call (SPC-14) -- a genuine first run now backfills from
  // ROWID 0, and an unbounded query there would materialise chat.db's entire message table (and
  // every attachment it references) in one poll tick. Optional only so tests can exercise
  // multi-poll chunking without needing hundreds of fixture rows; production always leaves this
  // undefined and gets database.ts's own DEFAULT_CHANGES_LIMIT.
  queryChangesLimit?: number;
  // Lets a caller (ImessageBackend) hydrate a freshly-created message's real attachments —
  // which requires DB access and AttachmentStore registration that this class has no reference
  // to — instead of always emitting `message.created` events with an empty attachments array.
  mapRowToMessage?: (row: RawMessageRow) => Message;
  // Every emitted event is published to the shared openmsg.events exchange, fire-and-forget.
  // AMQP_URL is required at boot (see server.ts), so this is always present in production --
  // optional only so tests can construct a Watcher without a real broker.
  publisher?: AmqpPublisher;
  // Where the five cursors survive a restart. Optional only so tests can construct a Watcher
  // without touching a filesystem -- STATE_DIR is required at boot (see server.ts), so in
  // production this is always present. When absent, save() is a no-op and the watcher keeps its
  // pre-SPC-28 behaviour of seeding from chat.db's tip on every boot.
  cursorStore?: CursorStore;
}

export class Watcher {
  private cursors: FiveCursors;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private isTicking = false;
  private readonly database: ImessageDatabase;
  private readonly options: WatcherOptions;
  private readonly mapRowToMessage: (row: RawMessageRow) => Message;
  // Bound once: everything eventMapper.ts needs from this class, and nothing else. Keeping it to
  // this shape (rather than handing over `this.database`) is what makes the derivation testable
  // without a chat.db — see EventMapperLookups' own doc comment.
  private readonly eventMapperLookups: EventMapperLookups;
  private readonly publisher: AmqpPublisher | undefined;
  private readonly cursorStore: CursorStore | undefined;
  private inFlightPoll: Promise<void> | null = null;
  // False only across the gap between a genuine first run's in-memory tip-seed and that position
  // actually reaching disk. See the guard in runPoll(): "no new rows" is not the same as "the
  // position is already durable", and conflating them is exactly SPC-28 again.
  private cursorsPersisted: boolean;

  // See the identical comment in whatsapp-adapter's EventBridge: process-local by design, resets on
  // restart, harmless because the aggregator's upsertChat is idempotent and coalesces a nameless
  // re-announce rather than blanking the stored name.
  private readonly announcedChats = new Set<string>();

  constructor(database: ImessageDatabase, options: WatcherOptions = {}) {
    this.database = database;
    this.options = options;
    this.mapRowToMessage = options.mapRowToMessage ?? mapRowToMessageDefault;
    this.eventMapperLookups = {
      queryParticipantsForChat: (chatRowId) =>
        this.database.queryParticipantsForChat(chatRowId),
      resolveHandleNativeId: (handleRowId) =>
        this.database.resolveHandleNativeId(handleRowId),
      mapRowToMessage: (row) => this.mapRowToMessage(row),
    };
    this.publisher = options.publisher;
    this.cursorStore = options.cursorStore;
    // A persisted position wins. Absent (a genuine first run) -> replay everything chat.db has,
    // chunked via queryChangesLimit (SPC-14). Corrupt -> load() throws CorruptCursorFileError and
    // the adapter refuses to boot, which is deliberate: see cursorStore.ts.
    const loaded = this.cursorStore?.load() ?? null;
    this.cursors = loaded ?? ZERO_CURSORS;
    if (loaded === null) {
      // This is indistinguishable, by design, from an ephemeral/wiped STATE_DIR -- a persistent
      // deployment hits this exactly once, ever; a misconfigured one hits it on every restart and
      // silently re-floods AMQP/S3/the aggregator with the adapter's entire history each time.
      // Loud on purpose, so that failure mode is visible in boot logs instead of invisible.
      // biome-ignore lint/suspicious/noConsole: deliberate one-time visibility line, not debug output.
      console.log(
        "imessage-adapter: no persisted cursor found -- backfilling chat.db from ROWID 0",
      );
    }
    // Nothing on disk yet: the backfill seed lives only in memory, so the first poll MUST write it
    // even if it finds no rows. Otherwise a restart before the first message re-seeds all over
    // again, and everything that arrived in between is lost -- which is SPC-28, the bug this class
    // exists to fix.
    this.cursorsPersisted = loaded !== null;
  }

  start(): void {
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  }

  // Async now, and it must be awaited. pollOnce() can be parked on a broker confirm that will never
  // arrive (an unreachable broker), and clearing the interval does nothing about that -- the process
  // would simply never exit. publisher.close() rejects every pending publish, which unwinds the
  // parked poll; runPoll() catches that rejection and returns WITHOUT persisting the cursor, so the
  // unconfirmed rows are re-read from chat.db on the next boot.
  //
  // The Watcher is the publisher's only user in this package, and nothing else closed it before, so
  // it owns the close.
  async stop(): Promise<void> {
    // Synchronous, and FIRST -- before any await. A cleared interval cannot schedule another
    // callback, so no new pollOnce can start behind our back while we unwind the current one.
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    try {
      await this.publisher?.close();
    } catch (error) {
      // A rejecting close() must not abort shutdown: the in-flight poll still has to be awaited
      // below (chat.db is closed right after this method returns), or ImessageBackend.stop() would
      // skip database.close() and leave chat.db open under a possibly-still-running poll.
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink on the shutdown path.
      console.error(
        "imessage-adapter: publisher close failed during shutdown",
        error,
      );
    }
    // Read AFTER close(), deliberately. If the parked poll unwound during that await, this is null
    // -- and null here means "the poll already finished", not "we lost track of it". If it did not
    // unwind, we get the live promise and wait for it. Either way chat.db is never closed under a
    // poll that is still reading it.
    const running = this.inFlightPoll;
    if (running !== null) {
      await running;
    }
  }

  async pollOnce(): Promise<void> {
    if (this.isTicking) {
      return;
    }
    this.isTicking = true;
    // Tracked so stop() can wait for a poll that is mid-flight -- it may be blocked on a broker
    // confirm, and the database must not be closed out from under it.
    const running = this.runPoll();
    this.inFlightPoll = running;
    try {
      await running;
    } finally {
      this.isTicking = false;
      this.inFlightPoll = null;
    }
  }

  // MUST NOT reject. start() fires this as `void this.pollOnce()` from a setInterval, so any escaping
  // rejection is an unhandled rejection and Node kills the process. Every path below either returns
  // or catches.
  private async runPoll(): Promise<void> {
    let events: StandardEvent[];
    let next: FiveCursors;
    try {
      const rows = await retryWithBackoff(
        () =>
          this.database.queryChanges(
            this.cursors,
            this.options.queryChangesLimit,
          ),
        QUERY_RETRY_MAX_ATTEMPTS,
        QUERY_RETRY_BASE_DELAY_MS,
      );
      // Inside the guard, deliberately: rowsToEvents performs further synchronous chat.db reads
      // through eventMapperLookups (attachment hydration, participant lookup, handle resolution),
      // and chat.db is a live file that Messages.app writes concurrently -- a SQLITE_BUSY here is
      // ordinary. Outside the guard, it would reject runPoll(), and start()'s `void this.pollOnce()`
      // would turn that into an unhandled rejection that kills the process.
      events = rowsToEvents(rows, this.cursors, this.eventMapperLookups);
      next = nextCursors(rows, this.cursors);
    } catch (cause) {
      this.publishDatabaseError(cause);
      return; // cursor stays where it was; the rows are re-read on the next poll
    }

    const previous = this.cursors;
    // Built with a plain loop, not events.map(...), so a synchronous throw from emit() (it can
    // throw from ensureChatAnnounced's own chat.db reads -- the same live-file reads the retry
    // guard above protects) never orphans the publish promises already created for earlier events
    // in this poll. A .map() would abort mid-array on that throw, and Promise.all() would never be
    // called -- those already-started publishes would have no rejection handler attached, which is
    // an unhandled rejection once the publisher later closes and rejects them.
    const pending: Promise<void>[] = [];
    try {
      for (const event of events) {
        pending.push(this.emit(event));
      }
    } catch (error) {
      // emit() throws synchronously only from ensureChatAnnounced's chat.db reads. The publishes it
      // already started are real promises; attach a handler so closing the publisher later cannot
      // turn them into an unhandled rejection.
      for (const started of pending) {
        started.catch(() => undefined);
      }
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- an abandoned poll must be visible, not silent.
      console.error(
        "imessage-adapter: poll abandoned before the cursor was persisted; these rows will be re-read on restart",
        error,
      );
      return;
    }

    try {
      // Every event from this poll, broker-confirmed. emit() never awaits before publishing, so
      // publish() call order (and therefore wire order) is still exactly `events` order -- see the
      // warning on emit().
      await Promise.all(pending);
    } catch (error) {
      // The publisher is closing (the only thing publish() ever rejects for). The cursor stays
      // where it was, so these rows are simply re-read from chat.db on the next boot. chat.db IS
      // the durable outbox; that is why no disk-spooled outbox is needed here.
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- an unconfirmed poll must be visible, not silent.
      console.error(
        "imessage-adapter: poll abandoned before the cursor was persisted; these rows will be re-read on restart",
        error,
      );
      return;
    }

    this.cursors = next;
    // nextCursors returns `from` by reference when there were no rows, so `next === previous` is
    // exactly "nothing moved" -- but that alone is not enough to skip the write: on a first run
    // that position has never reached disk, and skipping it would leave the adapter tip-seeding
    // again after a restart (SPC-28). Only skip once the position is BOTH unchanged AND durable.
    if (next === previous && this.cursorsPersisted) {
      return;
    }
    try {
      // Only now is it safe to forget where we were.
      await this.cursorStore?.save(next);
      this.cursorsPersisted = true;
    } catch (error) {
      // A read-only volume, a full disk, a revoked permission. Loud, but NOT fatal: an escaping
      // rejection here would kill the process (see the contract on this method). The in-memory
      // cursor has already moved, so this process makes progress; the FILE still holds the old
      // position, so a restart replays from there. At-least-once, which every aggregator apply path
      // is idempotent against.
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- a cursor that cannot be persisted means downtime is silently lossy again, and that must never be quiet.
      console.error(
        "imessage-adapter: could not persist the poll cursor; downtime from here is NOT durable until this is fixed",
        error,
      );
    }
  }

  // Fire-and-forget, deliberately. Awaiting this would deadlock the poll whenever chat.db and the
  // broker are unhappy at the same time -- and there is no cursor to protect on this path anyway,
  // because we never read any rows.
  private publishDatabaseError(cause: unknown): void {
    const error = new DatabaseUnavailableError(
      "imessage",
      "chat.db unavailable after repeated retries",
      { cause },
    );
    void this.publish({
      eventId: randomUUID(),
      platform: "imessage",
      occurredAt: new Date().toISOString(),
      type: "connection.status",
      state: "error",
      detail: error.message,
    }).catch((publishError: unknown) => {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for the fire-and-forget publish above.
      console.error("imessage-adapter: amqp publish failed", publishError);
    });
  }

  // Single fan-out path: AMQP only. The adapter no longer serves a WS /events stream -- clients
  // connect to the aggregator. AMQP_URL is required at boot (see server.ts).
  //
  // Contract obligation: an adapter MUST publish chat.upserted for a chat before any other event
  // referencing it. Enforced here, in the single fan-out path, so no call site can forget --
  // messages.chat_id (and chat_participants.chat_id) are foreign keys to chats(id) in the
  // aggregator, and a message for an unannounced chat is an FK violation that the queue consumer
  // turns into a bounded retry-then-dead-letter (SPC-16) rather than resolving instantly (SPC-27).
  //
  // Returns the broker-confirm promise now, instead of dropping it: pollOnce() persists its cursor
  // only once every event from that poll has been confirmed, so a crash re-reads the rows from
  // chat.db rather than skipping them (SPC-28).
  //
  // NOT async, deliberately. An `await` anywhere before publish() would let a LATER event's
  // publish() call jump ahead of this one's in the publisher's FIFO outbox -- reordering the wire
  // and letting a message.created overtake the chat.upserted it depends on. ensureChatAnnounced is
  // fully synchronous (node:sqlite is sync), so it can call publish() and hand back the promise
  // without ever yielding. Keep it that way.
  emit(event: StandardEvent): Promise<void> {
    const chatId = chatIdOf(event);
    const announced =
      event.type !== "chat.upserted" && chatId
        ? this.ensureChatAnnounced(chatId)
        : null;
    const published = this.publish(event);
    return announced === null
      ? published
      : Promise.all([announced, published]).then(() => undefined);
  }

  // The LAZY path: fires when an event arrives for a chat we've never announced. Unlike
  // whatsapp-adapter's EventBridge, this is always the RICH path too -- node:sqlite is synchronous
  // and chat.db already holds the chat's name and participants, so there is no nameless
  // intermediate announcement to worry about clobbering later.
  //
  // Returns the chat.upserted's own confirm promise so emit() can await it too. Every path through
  // this method is synchronous up to the publish() call -- see the warning on emit().
  private ensureChatAnnounced(chatId: string): Promise<void> | null {
    if (this.announcedChats.has(chatId)) {
      return null;
    }
    const rowIdText = CHAT_ID_PATTERN.exec(chatId)?.[1];
    if (!rowIdText) {
      return null;
    }
    const row = this.database.getChatByRowId(Number(rowIdText));
    if (!row) {
      return null;
    }
    const participantIds = this.database
      .queryParticipantsForChat(row.rowid)
      .map((nativeId) => makeParticipantId("imessage", "handle", nativeId));
    return this.announceChat(mapChatRow(row, participantIds));
  }

  // The RICH path: always called with a real Chat, name and participants included.
  private announceChat(chat: Chat): Promise<void> {
    this.announcedChats.add(chat.id);
    return this.publish({
      eventId: randomUUID(),
      platform: "imessage",
      chatId: chat.id,
      occurredAt: new Date().toISOString(),
      type: "chat.upserted",
      chat,
    });
  }

  // No .catch() here any more, deliberately: the rejection is the caller's to handle. pollOnce()
  // treats it as "do not persist the cursor", which is the entire durability guarantee. Swallowing
  // it here would persist a cursor past an event the broker never took.
  private publish(event: StandardEvent): Promise<void> {
    return this.publisher?.publish(event) ?? Promise.resolve();
  }
}
