import type { Chat, Message, StandardEvent } from "@parole/standard";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPool, PoolCtor } = vi.hoisted(() => {
  const mockPool = {
    query: vi.fn(async (_query: unknown, _params?: unknown[]) => ({
      rows: [] as unknown[],
    })),
  };
  return { mockPool, PoolCtor: vi.fn(() => mockPool) };
});
// drizzle-orm's node-postgres driver does `import pg from "pg"` then `new pg.Pool(...)` -- the
// mock factory needs a `default` key too, or that default-import binding falls through to the
// real `pg` package. See vitest.config.ts's server.deps.inline comment for the other half of why
// this interception works at all (drizzle-orm itself must also be inlined).
vi.mock("pg", () => ({ Pool: PoolCtor, default: { Pool: PoolCtor } }));

const { applyStandardEvent, upsertChat, upsertMessage } = await import(
  "./upsert.js"
);
const { createDb } = await import("../db.js");

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks() resets recorded CALLS but deliberately not IMPLEMENTATIONS, so a
  // givenMessageExists() from an earlier test would otherwise leak into every test after it (and
  // silently un-fail the "unknown message is dropped" cases, which depend on the default). Restore
  // the baseline "the messages table is empty" behaviour explicitly.
  mockPool.query.mockImplementation(async () => ({ rows: [] as unknown[] }));
});

function fakeDb() {
  return createDb("postgres://localhost/test");
}

function fakeS3() {
  return {
    upload: vi.fn(async () => undefined),
    fetch: vi.fn(async () => null),
    delete: vi.fn(async () => undefined),
  };
}

function queryText(call: unknown): string {
  return (call as { text: string }).text;
}

// upsert.ts's messageExists() runs a `select "id" from "messages" ... limit 1` before inserting a
// reaction or a receipt, because both tables carry an FK to messages(id) and an event naming a
// message we never ingested is unattachable (SPC-27 -- see upsert.ts's own comment). The default
// mockPool.query returns `{ rows: [] }`, i.e. "no such message", so every reaction/receipt test
// that expects the INSERT to actually happen must first say the message exists.
//
// Drizzle's node-postgres driver issues .select() with rowMode: "array" (undocumented; confirmed
// empirically -- see AGENTS.md), so the row has to be a POSITIONAL array, not a keyed object.
function givenMessageExists(): void {
  mockPool.query.mockImplementation(async (query: unknown) =>
    queryText(query).includes('from "messages"')
      ? { rows: [["imessage:msg:g1"]] }
      : { rows: [] },
  );
}

describe("upsertChat", () => {
  it("upserts on id, writing the kind and coalescing every optional column", async () => {
    const db = fakeDb();
    const chat: Chat = {
      kind: "group",
      id: "whatsapp:chat:1@s.whatsapp.net" as never,
      name: "Family",
      isGroup: true,
      participantIds: [],
    };
    await upsertChat(db, chat);
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('insert into "chats"'),
      }),
      expect.arrayContaining([chat.id, chat.name, true, "group"]),
    );
    expect(queryText(mockPool.query.mock.calls[0]?.[0])).toContain(
      'on conflict ("id") do update',
    );
  });
});

describe("upsertMessage", () => {
  it("upserts the message row and fetches+uploads any attachment not yet in S3", async () => {
    const db = fakeDb();
    const s3 = fakeS3();
    const fetchAttachmentBytes = vi.fn(async () => ({
      data: Buffer.from("bytes"),
      mimeType: "image/jpeg",
      filename: "IMG1.jpeg",
    }));
    const message: Message = {
      kind: "regular",
      mentions: [],
      id: "whatsapp:msg:IMG1" as never,
      chatId: "whatsapp:chat:1@s.whatsapp.net" as never,
      senderId: "whatsapp:jid:1@s.whatsapp.net" as never,
      text: "",
      attachments: [
        {
          id: "whatsapp:att:IMG1" as never,
          filename: "IMG1.jpeg",
          mimeType: "image/jpeg",
          sizeBytes: 5,
        },
      ],
      sentAt: "2026-07-12T00:00:00.000Z",
      platform: "whatsapp",
    };
    await upsertMessage({ db, s3, fetchAttachmentBytes }, message);
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "messages"'),
      ),
    ).toBe(true);
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "attachments"'),
      ),
    ).toBe(true);
    expect(fetchAttachmentBytes).toHaveBeenCalledWith(
      "whatsapp",
      message.attachments[0]?.id,
    );
    expect(s3.upload).toHaveBeenCalledWith(
      message.attachments[0]?.id,
      Buffer.from("bytes"),
      "image/jpeg",
    );
  });
});

describe("upsertMessage attachment failures", () => {
  it("persists the message and the attachment row when fetching bytes fails", async () => {
    const db = fakeDb();
    const s3 = fakeS3();
    const deps = {
      db,
      s3,
      fetchAttachmentBytes: vi.fn(async () => {
        throw new Error("adapter returned 404 (media expired)");
      }),
    };

    // Must NOT throw -- a throw here nacks the event and, with prefetch(1) and no dead-lettering,
    // blocks the entire queue forever.
    await expect(
      upsertMessage(deps, {
        kind: "regular",
        mentions: [],
        id: "whatsapp:msg:1" as never,
        chatId: "whatsapp:chat:1@s.whatsapp.net" as never,
        senderId: "whatsapp:jid:1@s.whatsapp.net" as never,
        text: "hi",
        attachments: [
          {
            id: "whatsapp:att:1" as never,
            filename: "old.jpg",
            mimeType: "image/jpeg",
          },
        ],
        sentAt: "2020-01-01T00:00:00.000Z",
        platform: "whatsapp",
      }),
    ).resolves.toBeUndefined();

    const statements = mockPool.query.mock.calls.map((call) =>
      queryText(call[0]),
    );
    expect(statements.some((t) => t.includes('insert into "messages"'))).toBe(
      true,
    );
    expect(
      statements.some((t) => t.includes('insert into "attachments"')),
    ).toBe(true);
    // No bytes were fetched, so nothing should have been uploaded or marked as uploaded.
    expect(s3.upload).not.toHaveBeenCalled();
    expect(statements.some((t) => t.includes('update "attachments"'))).toBe(
      false,
    );
  });
});

// upsert.ts's skip check runs `select "s3_key" from "attachments" ... limit 1` before touching an
// attachment. rowMode: "array" again (see givenMessageExists above), so the row is a one-element
// positional array holding whatever s3_key currently is.
function givenStoredAttachment(s3Key: string | null): void {
  mockPool.query.mockImplementation(async (query: unknown) => {
    const text = queryText(query);
    return text.startsWith("select") && text.includes('"attachments"')
      ? { rows: [[s3Key]] }
      : { rows: [] };
  });
}

function attachedMessage(): Message {
  return {
    kind: "regular",
    mentions: [],
    id: "whatsapp:msg:IMG1" as never,
    chatId: "whatsapp:chat:1@s.whatsapp.net" as never,
    senderId: "whatsapp:jid:1@s.whatsapp.net" as never,
    text: "",
    attachments: [
      {
        id: "whatsapp:att:IMG1" as never,
        filename: "IMG1.jpeg",
        mimeType: "image/jpeg",
        sizeBytes: 5,
      },
    ],
    sentAt: "2026-07-12T00:00:00.000Z",
    platform: "whatsapp",
  };
}

describe("upsertMessage skips an attachment already in S3 (SPC-24)", () => {
  it("does not re-fetch or re-upload an attachment whose s3_key is already set", async () => {
    const db = fakeDb();
    const s3 = fakeS3();
    const fetchAttachmentBytes = vi.fn(async () => ({
      data: Buffer.from("bytes"),
      mimeType: "image/jpeg",
      filename: "IMG1.jpeg",
    }));
    givenStoredAttachment("whatsapp:att:IMG1");

    await upsertMessage({ db, s3, fetchAttachmentBytes }, attachedMessage());

    // The whole point: a redelivery of an event whose attachment already made it to S3 costs a
    // primary-key lookup, not another adapter round trip and another upload.
    expect(fetchAttachmentBytes).not.toHaveBeenCalled();
    expect(s3.upload).not.toHaveBeenCalled();
    const statements = mockPool.query.mock.calls.map((call) =>
      queryText(call[0]),
    );
    // The metadata insert is skipped too -- a row with a non-null s3_key already has it.
    expect(
      statements.some((t) => t.includes('insert into "attachments"')),
    ).toBe(false);
    expect(statements.some((t) => t.includes('update "attachments"'))).toBe(
      false,
    );
    // ...and the message itself is still upserted, since the skip is per attachment.
    expect(statements.some((t) => t.includes('insert into "messages"'))).toBe(
      true,
    );
  });

  it("still fetches and uploads when the row exists with a NULL s3_key", async () => {
    const db = fakeDb();
    const s3 = fakeS3();
    const fetchAttachmentBytes = vi.fn(async () => ({
      data: Buffer.from("bytes"),
      mimeType: "image/jpeg",
      filename: "IMG1.jpeg",
    }));
    // The row-exists case is NOT the skip case: a NULL s3_key is exactly the "metadata known,
    // bytes not stored" state a redelivery is supposed to repair. Guarding on the row's existence
    // rather than on its s3_key would strand it forever.
    givenStoredAttachment(null);

    await upsertMessage({ db, s3, fetchAttachmentBytes }, attachedMessage());

    expect(fetchAttachmentBytes).toHaveBeenCalledWith(
      "whatsapp",
      "whatsapp:att:IMG1",
    );
    expect(s3.upload).toHaveBeenCalledWith(
      "whatsapp:att:IMG1",
      Buffer.from("bytes"),
      "image/jpeg",
    );
  });
});

describe("upsertMessage ensures the chat exists first (SPC-27)", () => {
  it("resolves for an unannounced chat and issues an insert into chats before insert into messages", async () => {
    const db = fakeDb();
    const s3 = fakeS3();
    const message: Message = {
      kind: "regular",
      mentions: [],
      id: "whatsapp:msg:orphan1" as never,
      chatId: "whatsapp:chat:orphan1@s.whatsapp.net" as never,
      senderId: "whatsapp:jid:1@s.whatsapp.net" as never,
      text: "hi",
      attachments: [],
      sentAt: "2026-07-13T00:00:00.000Z",
      platform: "whatsapp",
    };
    await expect(
      upsertMessage({ db, s3, fetchAttachmentBytes: vi.fn() }, message),
    ).resolves.toBeUndefined();

    const statements = mockPool.query.mock.calls.map((call) =>
      queryText(call[0]),
    );
    const chatsIndex = statements.findIndex((t) =>
      t.includes('insert into "chats"'),
    );
    const messagesIndex = statements.findIndex((t) =>
      t.includes('insert into "messages"'),
    );
    expect(chatsIndex).toBeGreaterThanOrEqual(0);
    expect(messagesIndex).toBeGreaterThan(chatsIndex);
    // The placeholder must never clobber a real announcement's name/isGroup via a bare insert --
    // it has to be a no-op on conflict, same shape as ensureParticipant.
    expect(statements[chatsIndex]).toContain("on conflict");
    expect(statements[chatsIndex]).toContain("do nothing");
  });
});

describe("applyGroupChanged ensures the chat exists first (SPC-27)", () => {
  it("group.changed participant_added issues an insert into chats before insert into chat_participants, even for an unannounced chat", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e-orphan-group",
      platform: "whatsapp",
      occurredAt: "2026-07-13T00:00:00.000Z",
      type: "group.changed",
      chatId: "whatsapp:chat:orphan2@g.us" as never,
      changeType: "participant_added",
      details: {
        participantJid: "9@s.whatsapp.net",
        authorJid: "admin@s.whatsapp.net",
      },
    };
    await expect(
      applyStandardEvent(
        { db, s3: fakeS3(), fetchAttachmentBytes: vi.fn() },
        event,
      ),
    ).resolves.toBeUndefined();

    const statements = mockPool.query.mock.calls.map((call) =>
      queryText(call[0]),
    );
    const chatsIndex = statements.findIndex((t) =>
      t.includes('insert into "chats"'),
    );
    const chatParticipantsIndex = statements.findIndex((t) =>
      t.includes('insert into "chat_participants"'),
    );
    expect(chatsIndex).toBeGreaterThanOrEqual(0);
    expect(chatParticipantsIndex).toBeGreaterThan(chatsIndex);
  });
});

describe("applyStandardEvent", () => {
  it("message.created delegates to upsertMessage", async () => {
    const db = fakeDb();
    const s3 = fakeS3();
    const message: Message = {
      kind: "regular",
      mentions: [],
      id: "imessage:msg:g1" as never,
      chatId: "imessage:chat:1" as never,
      senderId: "imessage:handle:+1" as never,
      text: "hi",
      attachments: [],
      sentAt: "2026-07-12T00:00:00.000Z",
      platform: "imessage",
    };
    const event: StandardEvent = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "message.created",
      chatId: message.chatId,
      message,
    };
    await applyStandardEvent({ db, s3, fetchAttachmentBytes: vi.fn() }, event);
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "messages"'),
      ),
    ).toBe(true);
  });

  it("typing.started is a no-op (not persisted)", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e2",
      platform: "whatsapp",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "typing.started",
      chatId: "whatsapp:chat:1@s.whatsapp.net" as never,
      participantId: "whatsapp:jid:1@s.whatsapp.net" as never,
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    expect(mockPool.query).not.toHaveBeenCalled();
  });

  it("reaction.added upserts a reactions row", async () => {
    givenMessageExists();
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e3",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "reaction.added",
      chatId: "imessage:chat:1" as never,
      messageId: "imessage:msg:g1" as never,
      participantId: "imessage:handle:+1" as never,
      reaction: "love",
      reactedAt: "2026-07-12T00:00:00.000Z",
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "reactions"'),
      ),
    ).toBe(true);
    // Both of reactions' FKs must be satisfied, not just the message one: the reactor may be
    // someone we have never seen (an iMessage group receipt resolves to the literal
    // `imessage:handle:unknown`; a WhatsApp DM announces participantIds: []).
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "participants"'),
      ),
    ).toBe(true);
  });

  // SPC-27 + SPC-16. These assert the THROW (not a drop): the queue consumer's bounded retry
  // (queueConsumer.ts) gives a briefly out-of-order reaction/receipt a window to attach once its
  // message arrives, and a genuinely unattachable one is eventually dead-lettered, never silently
  // lost. Cannot assert the thing that actually matters end-to-end -- that a real Postgres does not
  // raise 23503 on a genuine race, and that the dead-letter path really fires after 5 attempts --
  // because a mocked pool has no FK constraints to violate and this file never touches the queue
  // consumer; postgres.manual.test.ts and queueConsumer.test.ts are where those are pinned.
  it("reaction.added for an unknown message throws, so the queue consumer's bounded retry (SPC-16) can attach it once the message arrives", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e3b",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "reaction.added",
      chatId: "imessage:chat:1" as never,
      messageId: "imessage:msg:ghost" as never,
      participantId: "imessage:handle:+1" as never,
      reaction: "love",
      reactedAt: "2026-07-12T00:00:00.000Z",
    };
    await expect(
      applyStandardEvent(
        { db, s3: fakeS3(), fetchAttachmentBytes: vi.fn() },
        event,
      ),
    ).rejects.toThrow(
      "reaction.added references unknown message imessage:msg:ghost",
    );
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "reactions"'),
      ),
    ).toBe(false);
  });

  it("receipt.delivered upserts a receipts row, ensuring the participant exists", async () => {
    givenMessageExists();
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e3c",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "receipt.delivered",
      chatId: "imessage:chat:1" as never,
      messageId: "imessage:msg:g1" as never,
      // The literal participant iMessage resolves EVERY group receipt to (watcher.ts) -- a row
      // nothing else ever inserts, which made the first receipt on any iMessage group a permanent
      // queue stall until ensureParticipant was added here.
      participantId: "imessage:handle:unknown" as never,
      deliveredAt: "2026-07-12T00:00:00.000Z",
    };
    await applyStandardEvent(
      { db, s3: fakeS3(), fetchAttachmentBytes: vi.fn() },
      event,
    );
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "participants"'),
      ),
    ).toBe(true);
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "receipts"'),
      ),
    ).toBe(true);
  });

  it("receipt.delivered for an unknown message throws, so the queue consumer's bounded retry (SPC-16) can attach it once the message arrives", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e3d",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "receipt.delivered",
      chatId: "imessage:chat:1" as never,
      messageId: "imessage:msg:ghost" as never,
      participantId: "imessage:handle:unknown" as never,
      deliveredAt: "2026-07-12T00:00:00.000Z",
    };
    await expect(
      applyStandardEvent(
        { db, s3: fakeS3(), fetchAttachmentBytes: vi.fn() },
        event,
      ),
    ).rejects.toThrow(
      "receipt.delivered references unknown message imessage:msg:ghost",
    );
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "receipts"'),
      ),
    ).toBe(false);
  });

  it("reaction.removed deletes the reactions row", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e4",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "reaction.removed",
      chatId: "imessage:chat:1" as never,
      messageId: "imessage:msg:g1" as never,
      participantId: "imessage:handle:+1" as never,
      reaction: "love",
      removedAt: "2026-07-12T00:00:00.000Z",
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('delete from "reactions"'),
      ),
    ).toBe(true);
  });

  it("group.changed name_changed on whatsapp reads details.subject (classifyGroupUpdate's own shape — eventBridge.ts's handleGroupsUpdate sets details: update, the raw groups.update payload)", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e5",
      platform: "whatsapp",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "group.changed",
      chatId: "whatsapp:chat:1@g.us" as never,
      changeType: "name_changed",
      details: { subject: "New Name" },
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('update "chats" set "name"'),
      }),
      ["New Name", event.chatId],
    );
  });

  it("group.changed name_changed on imessage reads details.groupTitle, NOT details.subject (watcher.ts's buildGroupChangeDetails: { groupTitle: row.groupTitle })", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e6",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "group.changed",
      chatId: "imessage:chat:1" as never,
      changeType: "name_changed",
      details: { groupTitle: "New Name" },
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('update "chats" set "name"'),
      }),
      ["New Name", event.chatId],
    );
  });

  it("group.changed participant_added on whatsapp wraps details.participantJid (a bare native jid) via makeParticipantId before storing", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e7",
      platform: "whatsapp",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "group.changed",
      chatId: "whatsapp:chat:1@g.us" as never,
      changeType: "participant_added",
      details: {
        participantJid: "9@s.whatsapp.net",
        authorJid: "admin@s.whatsapp.net",
      },
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    expect(
      mockPool.query.mock.calls.some(
        (c) =>
          queryText(c[0]).includes('insert into "chat_participants"') &&
          (c[1] as unknown[])[1] === "whatsapp:jid:9@s.whatsapp.net",
      ),
    ).toBe(true);
  });

  it("group.changed participant_added on imessage reads details.participantId, already a fully-branded ParticipantId (watcher.ts's buildGroupChangeDetails), no wrapping needed", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e8",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "group.changed",
      chatId: "imessage:chat:1" as never,
      changeType: "participant_added",
      details: { participantId: "imessage:handle:+1" },
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    expect(
      mockPool.query.mock.calls.some(
        (c) =>
          queryText(c[0]).includes('insert into "chat_participants"') &&
          (c[1] as unknown[])[1] === "imessage:handle:+1",
      ),
    ).toBe(true);
  });

  it("group.changed participant_left on imessage only issues the ensureChat placeholder query, no chat_participants query — watcher.ts's PARTICIPANT_DETAIL_CHANGE_TYPES excludes participant_left, so details is always {} and there is no participant id to act on", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e9",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "group.changed",
      chatId: "imessage:chat:1" as never,
      changeType: "participant_left",
      details: {},
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    // applyGroupChanged unconditionally ensures the chat placeholder first (SPC-27) -- that's the
    // one query below. There is still no participant id to act on, so no chat_participants query
    // follows.
    expect(mockPool.query).toHaveBeenCalledTimes(1);
    expect(queryText(mockPool.query.mock.calls[0]?.[0])).toContain(
      'insert into "chats"',
    );
  });

  it("group.changed participant_left on whatsapp DOES carry details.participantJid (handleGroupParticipantsUpdate builds the same details shape for add/remove/left) and removes the row", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e10",
      platform: "whatsapp",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "group.changed",
      chatId: "whatsapp:chat:1@g.us" as never,
      changeType: "participant_left",
      details: {
        participantJid: "9@s.whatsapp.net",
        authorJid: "9@s.whatsapp.net",
      },
    };
    await applyStandardEvent(
      {
        db,
        s3: fakeS3(),
        fetchAttachmentBytes: vi.fn(),
      },
      event,
    );
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('delete from "chat_participants"'),
      }),
      [event.chatId, "whatsapp:jid:9@s.whatsapp.net"],
    );
  });
});

describe("applyStandardEvent chat.upserted", () => {
  it("routes chat.upserted to an upsert of the chats table", async () => {
    const db = fakeDb();
    await applyStandardEvent(
      { db, s3: fakeS3(), fetchAttachmentBytes: vi.fn() },
      {
        eventId: "e1",
        platform: "whatsapp",
        occurredAt: "2026-07-13T00:00:00.000Z",
        type: "chat.upserted",
        chatId: "whatsapp:chat:1@g.us" as never,
        chat: {
          kind: "group",
          id: "whatsapp:chat:1@g.us" as never,
          name: "Team",
          isGroup: true,
          participantIds: [],
        },
      },
    );
    const statements = mockPool.query.mock.calls.map((call) =>
      queryText(call[0]),
    );
    expect(
      statements.some((text) => text.includes('insert into "chats"')),
    ).toBe(true);
  });

  it("coalesces name on conflict so a nameless re-announce cannot blank a stored name", async () => {
    const db = fakeDb();
    await upsertChat(db, {
      kind: "dm",
      id: "whatsapp:chat:1@g.us" as never,
      isGroup: false,
      participantIds: [],
    });
    const statements = mockPool.query.mock.calls.map((call) =>
      queryText(call[0]),
    );
    const upsert = statements.find((text) =>
      text.includes('insert into "chats"'),
    );
    expect(upsert).toContain("coalesce");
  });
});
