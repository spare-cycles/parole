import { describe, expect, it } from "vitest";
import {
  appleTimeToDate,
  dateToAppleTime,
  ImessageDatabase,
} from "./database.js";
import {
  createFixtureDb,
  insertAttachment,
  insertChat,
  insertChatHandle,
  insertHandle,
  insertMessage,
} from "./testFixtureDb.js";

describe("appleTimeToDate / dateToAppleTime", () => {
  it("round-trips through the Mac absolute time epoch (2001-01-01)", () => {
    const date = new Date("2026-07-11T12:00:00.000Z");
    const appleNs = dateToAppleTime(date);
    expect(appleTimeToDate(appleNs).toISOString()).toBe(date.toISOString());
  });
});

describe("ImessageDatabase.queryChanges", () => {
  it("returns new messages beyond the ROWID cursor", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+33612345678");
    const chatId = insertChat(raw, "+33612345678");
    insertMessage(raw, chatId, { handleId, text: "first", date: 100 });
    const db = new ImessageDatabase(raw);

    const changes = db.queryChanges({
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]?.text).toBe("first");
    expect(changes[0]?.chatId).toBe(chatId);
  });

  it("catches an edited message via the date_edited high-water mark even without a new ROWID", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const messageRowId = insertMessage(raw, chatId, {
      handleId,
      text: "v2",
      date: 100,
      dateEdited: 500,
    });
    const db = new ImessageDatabase(raw);

    // Cursor already past this message's ROWID, but not past its date_edited.
    const changes = db.queryChanges({
      messageRowId,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]?.dateEdited).toBe(500);
  });

  it("reads a message_summary_info BLOB (returned by node:sqlite as a Uint8Array) into a non-null Buffer", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const summary = Buffer.from([1, 2, 3, 4]);
    insertMessage(raw, chatId, {
      handleId,
      date: 100,
      messageSummaryInfo: summary,
    });
    const db = new ImessageDatabase(raw);
    const changes = db.queryChanges({
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    });
    const blob = changes[0]?.messageSummaryInfo;
    expect(Buffer.isBuffer(blob)).toBe(true);
    expect(blob?.equals(summary)).toBe(true);
  });

  it("reads a present-day date (nanoseconds since 2001, overflowing MAX_SAFE_INTEGER) without throwing and round-trips it", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const now = new Date("2026-07-11T12:00:00.000Z");
    const appleNs = dateToAppleTime(now);
    expect(appleNs).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    insertMessage(raw, chatId, { handleId, text: "recent", date: appleNs });
    const db = new ImessageDatabase(raw);
    const changes = db.queryChanges({
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    });
    expect(changes).toHaveLength(1);
    expect(appleTimeToDate(changes[0]!.date).toISOString()).toBe(
      now.toISOString(),
    );
  });

  it("classifies reaction rows via associated_message_type", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      date: 100,
      associatedMessageType: 2000,
      associatedMessageGuid: "msg-guid-1",
    });
    const db = new ImessageDatabase(raw);
    const changes = db.queryChanges({
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    });
    expect(changes[0]?.associatedMessageType).toBe(2000);
  });

  it("reads thread_originator_guid for a reply message row", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      date: 100,
      threadOriginatorGuid: "original-guid",
    });
    const db = new ImessageDatabase(raw);
    const changes = db.queryChanges({
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    });
    expect(changes[0]?.threadOriginatorGuid).toBe("original-guid");
  });

  it("limits the returned rows to the requested chunk size, oldest ROWID first", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, { handleId, text: "first", date: 100 });
    insertMessage(raw, chatId, { handleId, text: "second", date: 200 });
    insertMessage(raw, chatId, { handleId, text: "third", date: 300 });
    const db = new ImessageDatabase(raw);

    const changes = db.queryChanges(
      {
        messageRowId: 0,
        dateEdited: 0,
        dateRetracted: 0,
        dateRead: 0,
        dateDelivered: 0,
      },
      2,
    );
    expect(changes).toHaveLength(2);
    expect(changes.map((row) => row.text)).toEqual(["first", "second"]);
  });

  it("falls back to the default chunk size for a non-positive or non-integer limit", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, { handleId, text: "only", date: 100 });
    const db = new ImessageDatabase(raw);
    const cursors = {
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    };

    expect(db.queryChanges(cursors, 0)).toHaveLength(1);
    expect(db.queryChanges(cursors, -5)).toHaveLength(1);
    expect(db.queryChanges(cursors, 1.5)).toHaveLength(1);
  });
});

describe("ImessageDatabase.queryChats / queryHistory / querySearch", () => {
  it("queryChats returns all chats with participant handles", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1", "My Chat");
    insertMessage(raw, chatId, { handleId, date: 100 });
    const db = new ImessageDatabase(raw);
    const chats = db.queryChats();
    expect(chats).toHaveLength(1);
    expect(chats[0]?.displayName).toBe("My Chat");
  });

  it("getChatByRowId finds a chat by its ROWID, for resolving the native AppleScript chat id at send-time", () => {
    const raw = createFixtureDb();
    const chatId = insertChat(raw, "+1", "My Chat");
    const db = new ImessageDatabase(raw);
    const chat = db.getChatByRowId(chatId);
    expect(chat?.guid).toBe("iMessage;-;+1");
    expect(db.getChatByRowId(9999)).toBeUndefined();
  });

  it('queryCurrentCursors returns the current high-water marks for a fresh "start from now" subscription', () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      date: 100,
      dateEdited: 50,
      dateRead: 30,
    });
    insertMessage(raw, chatId, {
      handleId,
      date: 200,
      dateEdited: 0,
      dateRead: 0,
    });
    const db = new ImessageDatabase(raw);
    const cursors = db.queryCurrentCursors();
    expect(cursors.messageRowId).toBe(2);
    expect(cursors.dateEdited).toBe(50);
    expect(cursors.dateRead).toBe(30);
  });

  it("queryHistory returns messages for one chat ordered oldest-first", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, { handleId, text: "first", date: 100 });
    insertMessage(raw, chatId, { handleId, text: "second", date: 200 });
    const db = new ImessageDatabase(raw);
    const history = db.queryHistory(chatId, { limit: 10 });
    expect(history.map((m) => m.text)).toEqual(["first", "second"]);
  });

  it("queryHistory falls back to the default limit (50) for a non-positive or non-integer limit, instead of passing it straight to SQL", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const messageCountAboveDefaultLimit = 51;
    for (let i = 0; i < messageCountAboveDefaultLimit; i++) {
      insertMessage(raw, chatId, { handleId, text: `m${i}`, date: 100 + i });
    }
    const db = new ImessageDatabase(raw);

    // SQLite treats a negative LIMIT as "no limit" — an unclamped -1 would return all 51 rows
    // here, not the default page size of 50. 0 and a non-integer must fall back the same way.
    expect(db.queryHistory(chatId, { limit: -1 })).toHaveLength(50);
    expect(db.queryHistory(chatId, { limit: 0 })).toHaveLength(50);
    expect(db.queryHistory(chatId, { limit: 1.5 })).toHaveLength(50);
  });

  it("querySearch finds messages by substring", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      text: "find the needle here",
      date: 100,
    });
    insertMessage(raw, chatId, {
      handleId,
      text: "nothing relevant",
      date: 200,
    });
    const db = new ImessageDatabase(raw);
    const results = db.querySearch("needle", { limit: 10 });
    expect(results).toHaveLength(1);
  });

  it("queryHistory's cursor resumes strictly after the given ROWID, oldest-first", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const firstRowId = insertMessage(raw, chatId, {
      handleId,
      text: "first",
      date: 100,
    });
    insertMessage(raw, chatId, { handleId, text: "second", date: 200 });
    insertMessage(raw, chatId, { handleId, text: "third", date: 300 });
    const db = new ImessageDatabase(raw);

    const page = db.queryHistory(chatId, { cursor: String(firstRowId) });
    expect(page.map((m) => m.text)).toEqual(["second", "third"]);
  });

  it("querySearch's cursor resumes strictly before the given ROWID, newest-first", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      text: "match one",
      date: 100,
    });
    insertMessage(raw, chatId, { handleId, text: "match two", date: 200 });
    const lastRowId = insertMessage(raw, chatId, {
      handleId,
      text: "match three",
      date: 300,
    });
    const db = new ImessageDatabase(raw);

    const page = db.querySearch("match", { cursor: String(lastRowId) });
    expect(page.map((m) => m.text)).toEqual(["match two", "match one"]);
  });
});

describe("ImessageDatabase.queryParticipantsForChat / resolveHandleNativeId", () => {
  it("queryParticipantsForChat returns the other party's native id for a 1:1 chat", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+33612345678");
    const chatId = insertChat(raw, "+33612345678");
    insertChatHandle(raw, chatId, handleId);
    const db = new ImessageDatabase(raw);

    expect(db.queryParticipantsForChat(chatId)).toEqual(["+33612345678"]);
  });

  it("queryParticipantsForChat returns every participant for a group chat", () => {
    const raw = createFixtureDb();
    const handleId1 = insertHandle(raw, "+1");
    const handleId2 = insertHandle(raw, "+2");
    const chatId = insertChat(raw, "group-chat");
    insertChatHandle(raw, chatId, handleId1);
    insertChatHandle(raw, chatId, handleId2);
    const db = new ImessageDatabase(raw);

    expect(db.queryParticipantsForChat(chatId)).toEqual(["+1", "+2"]);
  });

  it("queryParticipantsForChat returns an empty array for a chat with no roster rows", () => {
    const raw = createFixtureDb();
    const chatId = insertChat(raw, "+1");
    const db = new ImessageDatabase(raw);

    expect(db.queryParticipantsForChat(chatId)).toEqual([]);
  });

  it("resolveHandleNativeId resolves a handle ROWID to its native id", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+33612345678");
    const db = new ImessageDatabase(raw);

    expect(db.resolveHandleNativeId(handleId)).toBe("+33612345678");
    expect(db.resolveHandleNativeId(9999)).toBeNull();
  });
});

describe("ImessageDatabase.queryAttachmentsForMessage", () => {
  it("returns the attachments joined to a message via message_attachment_join", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const messageRowId = insertMessage(raw, chatId, {
      handleId,
      text: "check this out",
      date: 100,
    });
    insertAttachment(raw, messageRowId, {
      filename: "/private/var/mobile/Attachments/ab/photo.jpg",
      mimeType: "image/jpeg",
      totalBytes: 2048,
    });
    const db = new ImessageDatabase(raw);

    const attachments = db.queryAttachmentsForMessage(messageRowId);
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.filename).toBe(
      "/private/var/mobile/Attachments/ab/photo.jpg",
    );
    expect(attachments[0]?.mimeType).toBe("image/jpeg");
    expect(attachments[0]?.totalBytes).toBe(2048);
  });

  it("returns an empty array for a message with no attachments", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const messageRowId = insertMessage(raw, chatId, { handleId, date: 100 });
    const db = new ImessageDatabase(raw);

    expect(db.queryAttachmentsForMessage(messageRowId)).toEqual([]);
  });

  it("does not return an unrelated message's attachments", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const messageRowId1 = insertMessage(raw, chatId, { handleId, date: 100 });
    const messageRowId2 = insertMessage(raw, chatId, { handleId, date: 200 });
    insertAttachment(raw, messageRowId1);
    const db = new ImessageDatabase(raw);

    expect(db.queryAttachmentsForMessage(messageRowId2)).toEqual([]);
  });
});
