import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE message (
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT NOT NULL,
  text TEXT,
  handle_id INTEGER,
  is_from_me INTEGER NOT NULL DEFAULT 0,
  date INTEGER NOT NULL,
  date_read INTEGER NOT NULL DEFAULT 0,
  date_delivered INTEGER NOT NULL DEFAULT 0,
  date_edited INTEGER NOT NULL DEFAULT 0,
  date_retracted INTEGER NOT NULL DEFAULT 0,
  item_type INTEGER NOT NULL DEFAULT 0,
  group_action_type INTEGER NOT NULL DEFAULT 0,
  group_title TEXT,
  other_handle INTEGER,
  associated_message_type INTEGER NOT NULL DEFAULT 0,
  associated_message_guid TEXT,
  message_summary_info BLOB,
  thread_originator_guid TEXT
);
CREATE TABLE handle (
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  service TEXT NOT NULL DEFAULT 'iMessage'
);
CREATE TABLE chat (
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT NOT NULL,
  chat_identifier TEXT NOT NULL,
  display_name TEXT,
  service_name TEXT NOT NULL DEFAULT 'iMessage'
);
CREATE TABLE chat_message_join (
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  message_date INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE chat_handle_join (
  chat_id INTEGER NOT NULL,
  handle_id INTEGER NOT NULL
);
CREATE TABLE attachment (
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT NOT NULL,
  filename TEXT,
  mime_type TEXT,
  total_bytes INTEGER,
  transfer_name TEXT
);
CREATE TABLE message_attachment_join (
  message_id INTEGER NOT NULL,
  attachment_id INTEGER NOT NULL
);
`;

export function createFixtureDb(path: string = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return db;
}

export function insertHandle(db: DatabaseSync, id: string): number {
  db.prepare("INSERT INTO handle (id) VALUES (?)").run(id);
  return Number(db.prepare("SELECT last_insert_rowid() as id").get()!.id);
}

export function insertChat(
  db: DatabaseSync,
  chatIdentifier: string,
  displayName: string | null = null,
): number {
  db.prepare(
    "INSERT INTO chat (guid, chat_identifier, display_name) VALUES (?, ?, ?)",
  ).run(`iMessage;-;${chatIdentifier}`, chatIdentifier, displayName);
  return Number(db.prepare("SELECT last_insert_rowid() as id").get()!.id);
}

export function insertChatHandle(
  db: DatabaseSync,
  chatRowId: number,
  handleRowId: number,
): void {
  db.prepare(
    "INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)",
  ).run(chatRowId, handleRowId);
}

export function insertMessage(
  db: DatabaseSync,
  chatRowId: number,
  fields: Partial<{
    guid: string;
    text: string | null;
    handleId: number | null;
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
    threadOriginatorGuid: string | null;
  }> = {},
): number {
  const f = {
    guid: `guid-${Math.random()}`,
    text: null,
    handleId: null,
    isFromMe: 0,
    date: 0,
    dateRead: 0,
    dateDelivered: 0,
    dateEdited: 0,
    dateRetracted: 0,
    itemType: 0,
    groupActionType: 0,
    groupTitle: null,
    otherHandle: null,
    associatedMessageType: 0,
    associatedMessageGuid: null,
    messageSummaryInfo: null,
    threadOriginatorGuid: null,
    ...fields,
  };
  db.prepare(`INSERT INTO message
    (guid, text, handle_id, is_from_me, date, date_read, date_delivered, date_edited, date_retracted,
     item_type, group_action_type, group_title, other_handle, associated_message_type, associated_message_guid, message_summary_info, thread_originator_guid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    f.guid,
    f.text,
    f.handleId,
    f.isFromMe,
    f.date,
    f.dateRead,
    f.dateDelivered,
    f.dateEdited,
    f.dateRetracted,
    f.itemType,
    f.groupActionType,
    f.groupTitle,
    f.otherHandle,
    f.associatedMessageType,
    f.associatedMessageGuid,
    f.messageSummaryInfo,
    f.threadOriginatorGuid,
  );
  const messageRowId = Number(
    db.prepare("SELECT last_insert_rowid() as id").get()!.id,
  );
  db.prepare(
    "INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)",
  ).run(chatRowId, messageRowId, f.date);
  return messageRowId;
}

export function insertAttachment(
  db: DatabaseSync,
  messageRowId: number,
  fields: Partial<{
    filename: string | null;
    mimeType: string | null;
    totalBytes: number | null;
  }> = {},
): number {
  const f = {
    filename: "/private/var/mobile/Attachments/ab/cd/photo.jpg",
    mimeType: "image/jpeg",
    totalBytes: 1024,
    ...fields,
  };
  db.prepare(
    "INSERT INTO attachment (guid, filename, mime_type, total_bytes) VALUES (?, ?, ?, ?)",
  ).run(`att-guid-${Math.random()}`, f.filename, f.mimeType, f.totalBytes);
  const attachmentRowId = Number(
    db.prepare("SELECT last_insert_rowid() as id").get()!.id,
  );
  db.prepare(
    "INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)",
  ).run(messageRowId, attachmentRowId);
  return attachmentRowId;
}
