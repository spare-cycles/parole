import type { DatabaseSync } from "node:sqlite";
import { resolveLimit } from "@parole/standard";

const APPLE_EPOCH_YEAR = 2001;
const NS_PER_MS = 1_000_000;

export const APPLE_EPOCH_MS = Date.UTC(APPLE_EPOCH_YEAR, 0, 1, 0, 0, 0);

export function appleTimeToDate(appleNs: number): Date {
  return new Date(APPLE_EPOCH_MS + Math.floor(appleNs / NS_PER_MS));
}
export function dateToAppleTime(date: Date): number {
  return (date.getTime() - APPLE_EPOCH_MS) * NS_PER_MS;
}

export interface FiveCursors {
  messageRowId: number;
  dateEdited: number;
  dateRetracted: number;
  dateRead: number;
  dateDelivered: number;
}

// Every property below is camelCase (`useNamingConvention`) even though chat.db's real columns are
// snake_case — the SQL below bridges the two with `AS camelCase` aliases, so the snake_case names
// exist only inside SQL string literals (which Biome doesn't lint as TS identifiers), never as one.
export interface RawMessageRow {
  rowid: number;
  guid: string;
  text: string | null;
  handleId: number | null;
  senderHandle: string | null;
  isFromMe: number;
  date: number;
  dateRead: number;
  dateDelivered: number;
  dateEdited: number;
  dateRetracted: number;
  itemType: number;
  groupActionType: number;
  groupTitle: string | null;
  otherHandle: number | null;
  associatedMessageType: number;
  associatedMessageGuid: string | null;
  messageSummaryInfo: Buffer | null;
  chatId: number;
  // Unlike associatedMessageGuid (tapback targets), this is stored as the target message's bare
  // guid with no p:N/ or bp: prefix — confirmed against imessage-exporter's own reply query
  // (`WHERE m.thread_originator_guid = ?1`, compared directly against the target's plain `guid`).
  threadOriginatorGuid: string | null;
}

export interface RawChatRow {
  rowid: number;
  guid: string;
  chatIdentifier: string;
  displayName: string | null;
  isGroup: number;
}

export interface RawAttachmentRow {
  rowid: number;
  filename: string | null;
  mimeType: string | null;
  totalBytes: number | null;
}

const MESSAGE_SELECT = `
  SELECT m.ROWID as rowid, m.guid, m.text, m.handle_id as handleId, h.id as senderHandle, m.is_from_me as isFromMe, m.date,
         m.date_read as dateRead, m.date_delivered as dateDelivered, m.date_edited as dateEdited, m.date_retracted as dateRetracted,
         m.item_type as itemType, m.group_action_type as groupActionType,
         m.group_title as groupTitle, m.other_handle as otherHandle, m.associated_message_type as associatedMessageType,
         m.associated_message_guid as associatedMessageGuid, m.message_summary_info as messageSummaryInfo,
         m.thread_originator_guid as threadOriginatorGuid,
         cmj.chat_id as chatId
  FROM message m
  JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  LEFT JOIN handle h ON h.ROWID = m.handle_id
`;

// `node:sqlite`'s `.all()`/`.get()` return bare, untyped row objects. Reading a named property off
// a plain `object` without a cast is possible via `Object.entries()` (its value slot is typed `any`,
// which is assignable to `unknown` with no cast needed) — these helpers centralize that pattern so
// every query method reads fields through one typed, guarded accessor instead of repeating it.
function readUnknown(row: object, key: string): unknown {
  const entry = Object.entries(row).find(([k]) => k === key);
  return entry ? entry[1] : undefined;
}
function numberField(row: object, key: string, fallback: number): number {
  const value = readUnknown(row, key);
  if (typeof value === "number") return value;
  // With setReadBigInts(true) every integer column arrives as a bigint; each is well within
  // Number.MAX_SAFE_INTEGER on these queries except the Apple-epoch-nanosecond date columns, so
  // Number(value) is lossless for the small ones and the wide read is what the date columns need.
  return typeof value === "bigint" ? Number(value) : fallback;
}
function nullableNumberField(row: object, key: string): number | null {
  const value = readUnknown(row, key);
  if (typeof value === "number") return value;
  return typeof value === "bigint" ? Number(value) : null;
}
function stringField(
  row: object,
  key: string,
  fallback: string | null,
): string | null {
  const value = readUnknown(row, key);
  return typeof value === "string" ? value : fallback;
}
function bufferField(row: object, key: string): Buffer | null {
  const value = readUnknown(row, key);
  if (Buffer.isBuffer(value)) return value;
  // node:sqlite returns BLOB columns as Uint8Array, not Buffer, so accept that too or
  // messageSummaryInfo would always read as null in real usage.
  return value instanceof Uint8Array ? Buffer.from(value) : null;
}

function toRawMessageRow(row: unknown): RawMessageRow | null {
  if (typeof row !== "object" || row === null) return null;
  const rowid = nullableNumberField(row, "rowid");
  const guid = stringField(row, "guid", null);
  if (rowid === null || guid === null) return null;
  return {
    rowid,
    guid,
    text: stringField(row, "text", null),
    handleId: nullableNumberField(row, "handleId"),
    senderHandle: stringField(row, "senderHandle", null),
    isFromMe: numberField(row, "isFromMe", 0),
    date: numberField(row, "date", 0),
    dateRead: numberField(row, "dateRead", 0),
    dateDelivered: numberField(row, "dateDelivered", 0),
    dateEdited: numberField(row, "dateEdited", 0),
    dateRetracted: numberField(row, "dateRetracted", 0),
    itemType: numberField(row, "itemType", 0),
    groupActionType: numberField(row, "groupActionType", 0),
    groupTitle: stringField(row, "groupTitle", null),
    otherHandle: nullableNumberField(row, "otherHandle"),
    associatedMessageType: numberField(row, "associatedMessageType", 0),
    associatedMessageGuid: stringField(row, "associatedMessageGuid", null),
    messageSummaryInfo: bufferField(row, "messageSummaryInfo"),
    threadOriginatorGuid: stringField(row, "threadOriginatorGuid", null),
    chatId: numberField(row, "chatId", 0),
  };
}

const SQLITE_BUSY_TIMEOUT_MS = 5000;
// SPC-14: queryChanges() has no other pacing mechanism of its own — Watcher's poll timer is what
// spaces chunks apart, but the chunk SIZE has to be bounded here, or a genuine first run (which
// seeds from ROWID 0, see watcher.ts) would return chat.db's entire message table in one call.
const DEFAULT_CHANGES_LIMIT = 500;

// Defense in depth for direct callers of this class: imessageBackend.ts resolves its own limit
// first, but this is the layer that actually builds the SQL, and resolveLimit is idempotent -- an
// already-resolved limit passes straight through. See its own docblock in @parole/standard for why
// each rejected input has to fall back rather than reach the query.
const resolveChangesLimit = (limit: number | undefined): number =>
  resolveLimit(limit, DEFAULT_CHANGES_LIMIT);

export class ImessageDatabase {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  }

  queryChanges(cursors: FiveCursors, limit?: number): RawMessageRow[] {
    // The Apple-epoch-nanosecond date columns of present-day messages overflow
    // Number.MAX_SAFE_INTEGER, so read integers as bigint (setReadBigInts is not chainable —
    // it returns undefined — so hold the statement in a local const first).
    //
    // SPC-14: LIMIT is safe to combine with ORDER BY m.ROWID ASC here, even though the WHERE
    // clause is a 5-way OR across independently-advancing cursors, not a single monotonic key.
    // `m.ROWID > cursor.messageRowId` alone unconditionally matches every row in
    // (old messageRowId, new messageRowId] regardless of the other four cursors, so
    // nextCursors()'s advance to MAX(ROWID) over a fetched chunk can never skip a row -- and a
    // row mutated after its own chunk already passed is still caught, out of ROWID order, via
    // whichever of the other four cursors it tripped, on the very next poll. Do not change this
    // ORDER BY, or apply LIMIT differently, without re-deriving that argument: it is the entire
    // correctness basis for chunked backfill, and there is no test that would catch a violation
    // of it under a query shape this comment doesn't already cover.
    const stmt = this.db.prepare(`
      ${MESSAGE_SELECT}
      WHERE m.ROWID > ? OR m.date_edited > ? OR m.date_retracted > ? OR m.date_read > ? OR m.date_delivered > ?
      ORDER BY m.ROWID ASC
      LIMIT ?
    `);
    stmt.setReadBigInts(true);
    const rows = stmt.all(
      cursors.messageRowId,
      cursors.dateEdited,
      cursors.dateRetracted,
      cursors.dateRead,
      cursors.dateDelivered,
      resolveChangesLimit(limit),
    );
    const result: RawMessageRow[] = [];
    for (const row of rows) {
      const mapped = toRawMessageRow(row);
      if (mapped) result.push(mapped);
    }
    return result;
  }

  queryChats(): RawChatRow[] {
    const rows = this.db
      .prepare(
        "SELECT ROWID as rowid, guid, chat_identifier as chatIdentifier, display_name as displayName FROM chat",
      )
      .all();
    const result: RawChatRow[] = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const rowid = nullableNumberField(row, "rowid");
      const guid = stringField(row, "guid", null);
      const chatIdentifier = stringField(row, "chatIdentifier", null);
      if (rowid === null || guid === null || chatIdentifier === null) continue;
      const displayName = stringField(row, "displayName", null);
      result.push({ rowid, guid, chatIdentifier, displayName, isGroup: 0 });
    }
    return result;
  }

  getChatByRowId(rowId: number): RawChatRow | undefined {
    return this.queryChats().find((chat) => chat.rowid === rowId);
  }

  queryHistory(
    chatRowId: number,
    options: { cursor?: string; limit?: number } = {},
  ): RawMessageRow[] {
    const limit = resolveLimit(options.limit);
    // History is oldest-first, so a cursor (the last ROWID the caller already saw) resumes
    // strictly after it.
    const cursorRowId = options.cursor ? Number(options.cursor) : null;
    // Read integers as bigint so present-day date columns don't overflow (see queryChanges).
    const stmt = this.db.prepare(`
      ${MESSAGE_SELECT}
      WHERE cmj.chat_id = ? ${cursorRowId === null ? "" : "AND m.ROWID > ?"}
      ORDER BY m.ROWID ASC
      LIMIT ?
    `);
    stmt.setReadBigInts(true);
    const rows =
      cursorRowId === null
        ? stmt.all(chatRowId, limit)
        : stmt.all(chatRowId, cursorRowId, limit);
    const result: RawMessageRow[] = [];
    for (const row of rows) {
      const mapped = toRawMessageRow(row);
      if (mapped) result.push(mapped);
    }
    return result;
  }

  querySearch(
    text: string,
    options: { cursor?: string; limit?: number } = {},
  ): RawMessageRow[] {
    const limit = resolveLimit(options.limit);
    // Search is newest-first, so a cursor (the last ROWID the caller already saw) resumes
    // strictly before it.
    const cursorRowId = options.cursor ? Number(options.cursor) : null;
    // Read integers as bigint so present-day date columns don't overflow (see queryChanges).
    const stmt = this.db.prepare(`
      ${MESSAGE_SELECT}
      WHERE m.text LIKE ? ${cursorRowId === null ? "" : "AND m.ROWID < ?"}
      ORDER BY m.ROWID DESC
      LIMIT ?
    `);
    stmt.setReadBigInts(true);
    const rows =
      cursorRowId === null
        ? stmt.all(`%${text}%`, limit)
        : stmt.all(`%${text}%`, cursorRowId, limit);
    const result: RawMessageRow[] = [];
    for (const row of rows) {
      const mapped = toRawMessageRow(row);
      if (mapped) result.push(mapped);
    }
    return result;
  }

  queryCurrentCursors(): FiveCursors {
    // Read integers as bigint so present-day MAX(date_*) values don't overflow (see queryChanges).
    const stmt = this.db.prepare(`
      SELECT
        COALESCE(MAX(ROWID), 0) as maxRowId,
        COALESCE(MAX(date_edited), 0) as maxDateEdited,
        COALESCE(MAX(date_retracted), 0) as maxDateRetracted,
        COALESCE(MAX(date_read), 0) as maxDateRead,
        COALESCE(MAX(date_delivered), 0) as maxDateDelivered
      FROM message
    `);
    stmt.setReadBigInts(true);
    const row = stmt.get();
    if (typeof row !== "object" || row === null) {
      return {
        messageRowId: 0,
        dateEdited: 0,
        dateRetracted: 0,
        dateRead: 0,
        dateDelivered: 0,
      };
    }
    return {
      messageRowId: numberField(row, "maxRowId", 0),
      dateEdited: numberField(row, "maxDateEdited", 0),
      dateRetracted: numberField(row, "maxDateRetracted", 0),
      dateRead: numberField(row, "maxDateRead", 0),
      dateDelivered: numberField(row, "maxDateDelivered", 0),
    };
  }

  // Participant roster for a chat, via chat_handle_join — same join shape as
  // chat_message_join's chat_id, just against handle instead of message. Apple's own account
  // isn't itself a `handle` row, so this naturally excludes "self" and returns only the other
  // party/parties: exactly one native id for a 1:1 chat, N for a group.
  queryParticipantsForChat(chatRowId: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT h.id as nativeId
         FROM chat_handle_join chj
         JOIN handle h ON h.ROWID = chj.handle_id
         WHERE chj.chat_id = ?`,
      )
      .all(chatRowId);
    const result: string[] = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const nativeId = stringField(row, "nativeId", null);
      if (nativeId !== null) result.push(nativeId);
    }
    return result;
  }

  // Resolves a single handle ROWID (e.g. RawMessageRow.otherHandle) to its native id — used for
  // group.changed events, where the affected participant is a different handle than the row's own
  // sender (handle_id).
  resolveHandleNativeId(handleRowId: number): string | null {
    const row = this.db
      .prepare("SELECT id FROM handle WHERE ROWID = ?")
      .get(handleRowId);
    if (typeof row !== "object" || row === null) return null;
    return stringField(row, "id", null);
  }

  queryAttachmentsForMessage(messageRowId: number): RawAttachmentRow[] {
    const rows = this.db
      .prepare(
        `SELECT a.ROWID as rowid, a.filename, a.mime_type as mimeType, a.total_bytes as totalBytes
         FROM attachment a
         JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
         WHERE maj.message_id = ?`,
      )
      .all(messageRowId);
    const result: RawAttachmentRow[] = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const rowid = nullableNumberField(row, "rowid");
      if (rowid === null) continue;
      result.push({
        rowid,
        filename: stringField(row, "filename", null),
        mimeType: stringField(row, "mimeType", null),
        totalBytes: nullableNumberField(row, "totalBytes"),
      });
    }
    return result;
  }

  close(): void {
    this.db.close();
  }
}
