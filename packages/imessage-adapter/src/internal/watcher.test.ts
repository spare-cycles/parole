import { chatIdOf, type StandardEvent } from "@parole/standard";
import { buildBinary } from "plist";
import { describe, expect, it, vi } from "vitest";
import {
  dateToAppleTime,
  type FiveCursors,
  ImessageDatabase,
} from "./database.js";
import {
  createFixtureDb,
  insertChat,
  insertChatHandle,
  insertHandle,
  insertMessage,
} from "./testFixtureDb.js";
import { Watcher } from "./watcher.js";

function typedStreamStringBuffer(text: string): Buffer {
  const header = Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from("streamtyped", "ascii"),
    Buffer.from([0x81, 0xe8, 0x03]),
  ]);
  const textBytes = Buffer.from(text, "utf-8");
  return Buffer.concat([
    header,
    Buffer.from("NSMutableString", "ascii"),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]),
    Buffer.from([textBytes.length]),
    textBytes,
  ]);
}

// Watcher's only fan-out path is now AMQP -- there is no subscribe()/broadcast() anymore, just
// emit() -> publisher.publish(). Every test that needs to observe emitted events constructs the
// watcher with one of these fakes and reads back its `published` array.
function makeFakePublisher(): {
  publisher: {
    publish: (event: StandardEvent) => Promise<void>;
    close: () => Promise<void>;
  };
  published: StandardEvent[];
} {
  const published: StandardEvent[] = [];
  const publisher = {
    publish: async (event: StandardEvent) => {
      published.push(event);
    },
    close: async () => {},
  };
  return { publisher, published };
}

describe("Watcher", () => {
  it("publishes poll-tick events to AMQP with no subscribers attached", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const database = new ImessageDatabase(raw);
    const published: StandardEvent[] = [];
    const watcher = new Watcher(database, {
      publisher: {
        publish: async (event: StandardEvent) => {
          published.push(event);
        },
        close: async () => {},
      },
    });
    insertMessage(raw, chatId, {
      handleId,
      text: "hello",
      date: dateToAppleTime(new Date()),
    });
    await watcher.pollOnce();
    expect(published.some((e) => e.type === "message.created")).toBe(true);
    await watcher.stop();
  });

  it("emits message.created for a brand-new message row", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const db = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();
    const watcher = new Watcher(db, { publisher });

    insertMessage(raw, chatId, {
      handleId,
      text: "hello",
      date: dateToAppleTime(new Date()),
    });
    await watcher.pollOnce();

    // A fresh Watcher instance has never announced this chat, so the first event referencing it
    // (this message.created) is preceded by a chat.upserted announcement.
    expect(published.map((e) => e.type)).toEqual([
      "chat.upserted",
      "message.created",
    ]);
  });

  it("emits reaction.added referencing the target message id, not the reaction row's own guid", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      guid: "target-guid",
      text: "original",
      date: 100,
    });
    const db = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();
    const watcher = new Watcher(db, { publisher });
    await watcher.pollOnce(); // consume the first insert as message.created

    const { publisher: publisher2, published } = makeFakePublisher();
    const watcher2 = new Watcher(db, {
      publisher: publisher2,
      // Seed past "original" (inserted above, before this instance exists) the same way
      // tip-seeding used to do automatically pre-SPC-14 -- this test's subject is reaction
      // linking, not backfill, so watcher2 must start already caught up.
      cursorStore: {
        load: () => db.queryCurrentCursors(),
        save: async () => {},
      },
    });
    insertMessage(raw, chatId, {
      handleId,
      associatedMessageType: 2000,
      associatedMessageGuid: "target-guid",
      date: 200,
    });
    await watcher2.pollOnce();

    // watcher2 is a fresh instance (its own announcedChats), so it announces the chat before the
    // reaction it references, even though watcher's earlier poll already announced it once.
    expect(published).toHaveLength(2);
    const event = published.find((e) => e.type === "reaction.added") as {
      type: string;
      messageId: string;
    };
    expect(event.type).toBe("reaction.added");
    expect(event.messageId).toBe("imessage:msg:target-guid");
  });

  it("strips chat.db's part-index prefix from a reaction's target guid so it matches the target message's real MessageId", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      guid: "target-guid",
      text: "original",
      date: 100,
    });
    const db = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();
    const watcher = new Watcher(db, { publisher });
    await watcher.pollOnce(); // consume the first insert as message.created

    const { publisher: publisher2, published } = makeFakePublisher();
    const watcher2 = new Watcher(db, {
      publisher: publisher2,
      // Seed past "original" (inserted above, before this instance exists) the same way
      // tip-seeding used to do automatically pre-SPC-14 -- this test's subject is reaction
      // linking, not backfill, so watcher2 must start already caught up.
      cursorStore: {
        load: () => db.queryCurrentCursors(),
        save: async () => {},
      },
    });
    insertMessage(raw, chatId, {
      handleId,
      associatedMessageType: 2000,
      // real chat.db prefixes a tapback's target with a part index, e.g. "p:0/<guid>"
      associatedMessageGuid: "p:0/target-guid",
      date: 200,
    });
    await watcher2.pollOnce();

    expect(published).toHaveLength(2);
    const event = published.find((e) => e.type === "reaction.added") as {
      type: string;
      messageId: string;
    };
    expect(event.messageId).toBe("imessage:msg:target-guid");
  });

  it("emits one message.edited event per historical edit step plus the current text, oldest first, with correct previousText pairing", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const messageRowId = insertMessage(raw, chatId, {
      handleId,
      guid: "edited-guid",
      text: "v3 final",
      date: 100,
    });
    const db = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();
    const watcher = new Watcher(db, {
      publisher,
      // Seed past this row explicitly (SPC-14 changed the no-cursorStore default from
      // tip-seeding to backfill-from-zero) -- this test's subject is edit-history
      // reconstruction, not backfill, so the row must already be "seen" before the edit lands.
      cursorStore: {
        load: () => db.queryCurrentCursors(),
        save: async () => {},
      },
    });
    // The row is already seeded past (see cursorStore above), so this first poll finds nothing
    // new -- a defensive no-op, not an assertion point.
    await watcher.pollOnce();

    const editHistoryBlob = Buffer.from(
      buildBinary({
        ec: {
          "0": [
            { d: 1000, t: typedStreamStringBuffer("v1") },
            { d: 2000, t: typedStreamStringBuffer("v2") },
          ],
        },
      }),
    );
    // date_edited must be AFTER the last history entry's decoded time (d * 1e9 ns) for the
    // current text ("v3 final") to correctly sort as the most recent version.
    const dateEditedAfterHistory = 3_000_000_000_000;
    raw
      .prepare(
        "UPDATE message SET date_edited = ?, message_summary_info = ? WHERE ROWID = ?",
      )
      .run(dateEditedAfterHistory, editHistoryBlob, messageRowId);

    await watcher.pollOnce();

    // The first no-op poll never emitted anything, so this poll's edit events are the first ever
    // to reference this chat for this watcher instance -- preceded by a chat.upserted.
    expect(published).toHaveLength(4);
    expect(published[0]?.type).toBe("chat.upserted");
    const editEvents = published.filter((e) => e.type === "message.edited") as {
      previousText: string | null;
      newText: string;
    }[];
    expect(editEvents).toHaveLength(3);
    expect(editEvents[0]?.previousText).toBeNull();
    expect(editEvents[0]?.newText).toBe("v1");
    expect(editEvents[1]?.previousText).toBe("v1");
    expect(editEvents[1]?.newText).toBe("v2");
    expect(editEvents[2]?.previousText).toBe("v2");
    expect(editEvents[2]?.newText).toBe("v3 final");
  });

  it("emits receipt.read/receipt.delivered only for messages the local user sent, attributed to the chat's other participant", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertChatHandle(raw, chatId, handleId);
    const db = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();
    const watcher = new Watcher(db, { publisher });
    const sentMessageRowId = insertMessage(raw, chatId, {
      isFromMe: 1,
      text: "sent by me",
      date: 100,
    });
    // An incoming message whose date_read the local user later bumps by reading it themselves —
    // must NOT produce a receipt event (see the guard this test exercises).
    insertMessage(raw, chatId, { handleId, text: "received", date: 150 });
    await watcher.pollOnce(); // consume both inserts as message.created

    const { publisher: publisher2, published } = makeFakePublisher();
    const watcher2 = new Watcher(db, {
      publisher: publisher2,
      // Seed past both pre-existing messages the same way tip-seeding used to do automatically
      // pre-SPC-14 -- this test's subject is receipt-vs-new-row classification, not backfill, so
      // watcher2 must treat the date_read/date_delivered bumps below as MUTATIONS, not new rows.
      cursorStore: {
        load: () => db.queryCurrentCursors(),
        save: async () => {},
      },
    });
    raw
      .prepare(
        "UPDATE message SET date_read = 500, date_delivered = 400 WHERE ROWID = ?",
      )
      .run(sentMessageRowId);
    raw
      .prepare("UPDATE message SET date_read = 600 WHERE ROWID != ?")
      .run(sentMessageRowId);
    await watcher2.pollOnce();

    const receiptEvents = published.filter((e) =>
      ["receipt.read", "receipt.delivered"].includes(e.type),
    );
    expect(receiptEvents).toHaveLength(2);
    for (const event of receiptEvents) {
      expect((event as { participantId: string }).participantId).toBe(
        "imessage:handle:+1",
      );
    }
  });

  it("falls back to an unresolved participantId for a group chat's receipt (no per-participant tracking in chat.db)", async () => {
    const raw = createFixtureDb();
    const handleId1 = insertHandle(raw, "+1");
    const handleId2 = insertHandle(raw, "+2");
    const chatId = insertChat(raw, "group-chat");
    insertChatHandle(raw, chatId, handleId1);
    insertChatHandle(raw, chatId, handleId2);
    const db = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();
    const watcher = new Watcher(db, { publisher });
    const sentMessageRowId = insertMessage(raw, chatId, {
      isFromMe: 1,
      text: "sent to the group",
      date: 100,
    });
    await watcher.pollOnce();

    const { publisher: publisher2, published } = makeFakePublisher();
    const watcher2 = new Watcher(db, {
      publisher: publisher2,
      // Seed past the pre-existing message the same way tip-seeding used to do automatically
      // pre-SPC-14 -- see the receipt test above for why (this test's subject is the
      // unresolved-participant fallback, not backfill).
      cursorStore: {
        load: () => db.queryCurrentCursors(),
        save: async () => {},
      },
    });
    raw
      .prepare("UPDATE message SET date_read = 500 WHERE ROWID = ?")
      .run(sentMessageRowId);
    await watcher2.pollOnce();

    const readEvent = published.find((e) => e.type === "receipt.read");
    expect((readEvent as { participantId: string }).participantId).toBe(
      "imessage:handle:unknown",
    );
  });

  it("emits group.changed for a corrected item_type/group_action_type combination, with a resolved participantId", async () => {
    const raw = createFixtureDb();
    const addedHandleId = insertHandle(raw, "+2");
    const chatId = insertChat(raw, "group-chat");
    const db = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();
    const watcher = new Watcher(db, { publisher });

    insertMessage(raw, chatId, {
      itemType: 1,
      groupActionType: 0,
      otherHandle: addedHandleId,
      date: 100,
    });
    await watcher.pollOnce();

    expect(published).toHaveLength(2);
    expect(published[0]?.type).toBe("chat.upserted");
    const event = published.find((e) => e.type === "group.changed") as {
      type: string;
      changeType: string;
      details: { participantId?: string };
    };
    expect(event.type).toBe("group.changed");
    expect(event.changeType).toBe("participant_added");
    expect(event.details.participantId).toBe("imessage:handle:+2");
  });

  it("emits chat.upserted before the first event referencing a chat, once per chat", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const database = new ImessageDatabase(raw);
    const published: StandardEvent[] = [];
    const watcher = new Watcher(database, {
      publisher: {
        publish: async (event: StandardEvent) => {
          published.push(event);
        },
        close: async () => {},
      },
    });
    insertMessage(raw, chatId, {
      handleId,
      text: "hello",
      date: dateToAppleTime(new Date()),
    });
    await watcher.pollOnce();
    insertMessage(raw, chatId, {
      handleId,
      text: "hello again",
      date: dateToAppleTime(new Date()),
    });
    await watcher.pollOnce();
    await watcher.stop();

    const firstReferencing = published.findIndex(
      (e) => e.type !== "chat.upserted" && chatIdOf(e),
    );
    const firstAnnounce = published.findIndex(
      (e) => e.type === "chat.upserted",
    );
    expect(firstAnnounce).toBeGreaterThanOrEqual(0);
    expect(firstAnnounce).toBeLessThan(firstReferencing);

    const announcesPerChat = published.filter(
      (e) => e.type === "chat.upserted",
    );
    const uniqueChatIds = new Set(announcesPerChat.map((e) => e.chatId));
    expect(announcesPerChat).toHaveLength(uniqueChatIds.size);
  });

  it("broadcasts connection.status:error after repeated DatabaseUnavailableError-classified failures", async () => {
    const raw = createFixtureDb();
    const db = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();
    const watcher = new Watcher(db, { pollIntervalMs: 1_000_000, publisher });
    const brokenQuery = vi.spyOn(db, "queryChanges").mockImplementation(() => {
      throw new Error("database is locked");
    });

    await watcher.pollOnce();

    const statusEvents = published.filter(
      (e) => e.type === "connection.status",
    );
    expect(statusEvents.length).toBeGreaterThan(0);
    expect((statusEvents[0] as { state: string }).state).toBe("error");
    brokenQuery.mockRestore();
  });
});

// The five cursors, all at zero — i.e. "replay everything chat.db has". Used by the tests below to
// stand in for a persisted position from before an outage.
const ZERO_CURSORS: FiveCursors = {
  messageRowId: 0,
  dateEdited: 0,
  dateRetracted: 0,
  dateRead: 0,
  dateDelivered: 0,
};

describe("Watcher: cursor durability (SPC-28)", () => {
  it("seeds from the persisted cursor when one exists, not from chat.db's tip", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    // This message predates the watcher's construction. With a tip-seed it is invisible forever;
    // with a persisted cursor of 0 it must be replayed. This IS the SPC-28 bug, as a test.
    insertMessage(raw, chatId, {
      handleId,
      text: "sent while the adapter was down",
      date: dateToAppleTime(new Date()),
    });
    const database = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();

    const watcher = new Watcher(database, {
      publisher,
      cursorStore: { load: () => ZERO_CURSORS, save: async () => {} },
    });
    await watcher.pollOnce();

    const texts = published
      .filter((event) => event.type === "message.created")
      .map((event) => event.message.text);
    expect(texts).toContain("sent while the adapter was down");
  });

  it("backfills chat.db's full history when no cursor has been persisted yet (genuine first run, SPC-14)", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      text: "before first boot",
      date: dateToAppleTime(new Date()),
    });
    const database = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();

    const watcher = new Watcher(database, {
      publisher,
      cursorStore: { load: () => null, save: async () => {} },
    });
    await watcher.pollOnce();

    const texts = published
      .filter((event) => event.type === "message.created")
      .map((event) => event.message.text);
    expect(texts).toContain("before first boot");
    logSpy.mockRestore();
  });

  it("persists the zero-seed on an idle first-run poll (empty chat.db), so a restart does not re-log/re-seed", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const raw = createFixtureDb();
    const database = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();

    let stored = null as FiveCursors | null;
    const watcher = new Watcher(database, {
      publisher,
      cursorStore: {
        load: () => stored,
        save: async (cursors) => {
          stored = cursors;
        },
      },
    });

    // A first run against a genuinely empty chat.db: no rows, so nothing to publish. The
    // zero-seed still has to reach disk, or the next boot re-logs the first-run notice and
    // re-attempts a (still-empty) backfill instead of recognizing it already caught up.
    await watcher.pollOnce();

    expect(stored).not.toBeNull();
    expect(stored).toEqual({
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    });
    logSpy.mockRestore();
  });

  it("does not lose messages that arrive while an idle, freshly-booted adapter is down", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      text: "already here at first boot",
      date: dateToAppleTime(new Date()),
    });
    const database = new ImessageDatabase(raw);

    // One store, shared across both "boots" — this is the real STATE_DIR.
    let stored: FiveCursors | null = null;
    const store = {
      load: () => stored,
      save: async (cursors: FiveCursors) => {
        stored = cursors;
      },
    };

    // Boot 1: first run, idle, then "restart".
    const first = makeFakePublisher();
    const boot1 = new Watcher(database, {
      publisher: first.publisher,
      cursorStore: store,
    });
    await boot1.pollOnce();

    // The adapter is down. A message arrives.
    insertMessage(raw, chatId, {
      handleId,
      text: "arrived while the adapter was down",
      date: dateToAppleTime(new Date()),
    });

    // Boot 2: it must resume from the persisted position, not from chat.db's new tip.
    const second = makeFakePublisher();
    const boot2 = new Watcher(database, {
      publisher: second.publisher,
      cursorStore: store,
    });
    await boot2.pollOnce();

    const texts = second.published
      .filter((event) => event.type === "message.created")
      .map((event) => event.message.text);
    expect(texts).toContain("arrived while the adapter was down");
  });

  it("persists the cursor only AFTER every publish has been confirmed", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const database = new ImessageDatabase(raw);

    // A hand-held confirm: publish() stays pending until we choose to release it.
    const releases: (() => void)[] = [];
    const saved: FiveCursors[] = [];
    const watcher = new Watcher(database, {
      publisher: {
        publish: () =>
          new Promise<void>((resolve) => {
            releases.push(resolve);
          }),
        close: async () => {},
      },
      cursorStore: {
        load: () => ZERO_CURSORS,
        save: async (cursors) => {
          saved.push(cursors);
        },
      },
    });

    insertMessage(raw, chatId, {
      handleId,
      text: "unconfirmed",
      date: dateToAppleTime(new Date()),
    });
    const polling = watcher.pollOnce();
    await vi.waitFor(() => {
      expect(releases.length).toBeGreaterThan(0);
    });

    // The broker has not confirmed anything yet. Nothing may be on disk.
    expect(saved).toEqual([]);

    for (const release of releases) release();
    await polling;

    // Now, and only now.
    expect(saved).toHaveLength(1);
    expect(saved[0]?.messageRowId).toBeGreaterThan(0);
  });

  it("does NOT persist the cursor when a publish rejects", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const database = new ImessageDatabase(raw);

    const saved: FiveCursors[] = [];
    const watcher = new Watcher(database, {
      publisher: {
        publish: async () => {
          throw new Error("amqp publisher: publisher is closing");
        },
        close: async () => {},
      },
      cursorStore: {
        load: () => ZERO_CURSORS,
        save: async (cursors) => {
          saved.push(cursors);
        },
      },
    });

    insertMessage(raw, chatId, {
      handleId,
      text: "never confirmed",
      date: dateToAppleTime(new Date()),
    });
    // pollOnce must swallow the rejection (it is a shutdown, not a crash) and leave the cursor
    // untouched, so the row is re-read on the next boot.
    await expect(watcher.pollOnce()).resolves.toBeUndefined();
    expect(saved).toEqual([]);
  });

  // pollOnce() is fired from setInterval as `void this.pollOnce()` (watcher.ts:126). If it can
  // reject, that is an UNHANDLED REJECTION and Node kills the process. save() is the one new I/O
  // call in the hot path -- a read-only volume, a full disk, a revoked permission all reject it --
  // so it must never be allowed to escape.
  it("survives a failing cursorStore.save() instead of crashing the process", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const database = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();

    const watcher = new Watcher(database, {
      publisher,
      cursorStore: {
        load: () => ZERO_CURSORS,
        save: async () => {
          throw new Error("EROFS: read-only file system");
        },
      },
    });

    insertMessage(raw, chatId, {
      handleId,
      text: "cursor cannot be persisted",
      date: dateToAppleTime(new Date()),
    });

    await expect(watcher.pollOnce()).resolves.toBeUndefined();
  });

  // rowsToEvents does further synchronous chat.db reads (attachments, participants, handles) on a
  // live file Messages.app is concurrently writing. If one throws, pollOnce() must NOT reject --
  // start() fires it as `void this.pollOnce()` from a setInterval, so a rejection here is an
  // unhandled rejection and Node kills the adapter.
  it("survives a throw from inside rowsToEvents instead of crashing the process", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const database = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();

    const watcher = new Watcher(database, {
      publisher,
      mapRowToMessage: () => {
        throw new Error("SQLITE_BUSY: database is locked");
      },
      cursorStore: { load: () => ZERO_CURSORS, save: async () => {} },
    });

    insertMessage(raw, chatId, {
      handleId,
      text: "unreadable",
      date: dateToAppleTime(new Date()),
    });

    await expect(watcher.pollOnce()).resolves.toBeUndefined();
  });

  it("publishes chat.upserted before the message that references it", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertChatHandle(raw, chatId, handleId);
    const database = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();

    const watcher = new Watcher(database, {
      publisher,
      cursorStore: { load: () => ZERO_CURSORS, save: async () => {} },
    });
    insertMessage(raw, chatId, {
      handleId,
      text: "one",
      date: dateToAppleTime(new Date()),
    });
    insertMessage(raw, chatId, {
      handleId,
      text: "two",
      date: dateToAppleTime(new Date()),
    });
    await watcher.pollOnce();

    const firstUpserted = published.findIndex(
      (e) => e.type === "chat.upserted",
    );
    const firstMessage = published.findIndex(
      (e) => e.type === "message.created",
    );
    expect(firstUpserted).toBeGreaterThanOrEqual(0);
    expect(firstUpserted).toBeLessThan(firstMessage);
  });

  // makeFakePublisher()'s publish() confirms synchronously (on the spot), which hides a bug where
  // emit() awaits before calling publish(): the reordering only shows up once confirms take real
  // time to land, as they do against a real broker. This publisher instead records publish() CALL
  // order synchronously (== wire order) but defers each confirm until released by hand, so an
  // await-before-publish regression in emit() actually reorders `order`, exactly as it would
  // reorder the wire in production.
  //
  // The invariant under test is publish() call order == `events` order -- not just "chat.upserted
  // precedes everything" (the existing test above), but specifically that a message.created is
  // never overtaken by a reaction.added that targets it. If it were, the aggregator's
  // reactions.message_id -> messages(id) FK would violate, and the delivery would nack-and-requeue
  // forever at prefetch(1) with no dead-letter exchange -- a permanent queue stall. ensureChat()
  // backstops a missing *chat*; nothing backstops a missing *message*.
  it("keeps publish() call order identical to events order for a message followed by a tapback on it", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertChatHandle(raw, chatId, handleId);
    const database = new ImessageDatabase(raw);

    const order: StandardEvent["type"][] = [];
    const releases: (() => void)[] = [];
    const watcher = new Watcher(database, {
      publisher: {
        publish: (event: StandardEvent) => {
          order.push(event.type);
          return new Promise<void>((resolve) => {
            releases.push(resolve);
          });
        },
        close: async () => {},
      },
      cursorStore: { load: () => ZERO_CURSORS, save: async () => {} },
    });

    insertMessage(raw, chatId, {
      handleId,
      guid: "target-guid",
      text: "original",
      date: dateToAppleTime(new Date()),
    });
    insertMessage(raw, chatId, {
      handleId,
      associatedMessageType: 2000,
      associatedMessageGuid: "target-guid",
      date: dateToAppleTime(new Date()),
    });

    const polling = watcher.pollOnce();
    // Three publish() calls are expected: chat.upserted, the message, the reaction. Wait for all
    // three to have been CALLED (not confirmed) before releasing any of them, so the assertion below
    // reflects call order, not an artifact of releasing them one at a time.
    await vi.waitFor(() => {
      expect(releases.length).toBeGreaterThanOrEqual(3);
    });
    for (const release of releases) release();
    await polling;

    expect(order).toEqual([
      "chat.upserted",
      "message.created",
      "reaction.added",
    ]);
  });
});

describe("Watcher: chunked backfill (SPC-14)", () => {
  it("walks chat.db in LIMIT-bounded chunks across multiple polls, replaying full history exactly once and converging to chat.db's tip", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    for (const text of ["m1", "m2", "m3", "m4", "m5"]) {
      insertMessage(raw, chatId, {
        handleId,
        text,
        date: dateToAppleTime(new Date()),
      });
    }
    const database = new ImessageDatabase(raw);

    let stored: FiveCursors | null = null;
    const store = {
      load: () => stored,
      save: async (cursors: FiveCursors) => {
        stored = cursors;
      },
    };
    const allTexts: string[] = [];

    // Chunk size 2 over 5 rows: three polls (2 + 2 + 1) are needed to fully catch up.
    for (let i = 0; i < 3; i++) {
      const { publisher, published } = makeFakePublisher();
      const watcher = new Watcher(database, {
        publisher,
        cursorStore: store,
        queryChangesLimit: 2,
      });
      await watcher.pollOnce();
      allTexts.push(
        ...published
          .filter((event) => event.type === "message.created")
          .map((event) => event.message.text),
      );
    }

    expect(allTexts).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(stored).toEqual(database.queryCurrentCursors());
    logSpy.mockRestore();
  });

  it("still catches a message retracted after its own chunk already passed, without skipping the next chunk", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const m1RowId = insertMessage(raw, chatId, {
      handleId,
      text: "m1",
      date: dateToAppleTime(new Date()),
    });
    insertMessage(raw, chatId, {
      handleId,
      text: "m2",
      date: dateToAppleTime(new Date()),
    });
    const database = new ImessageDatabase(raw);

    let stored: FiveCursors | null = null;
    const store = {
      load: () => stored,
      save: async (cursors: FiveCursors) => {
        stored = cursors;
      },
    };

    // Poll 1 (limit 1): only m1 is caught up on, as a new row.
    const first = makeFakePublisher();
    await new Watcher(database, {
      publisher: first.publisher,
      cursorStore: store,
      queryChangesLimit: 1,
    }).pollOnce();
    expect(
      first.published
        .filter((e) => e.type === "message.created")
        .map((e) => e.message.text),
    ).toEqual(["m1"]);

    // m1 is retracted (unsent) AFTER its own chunk already advanced past it.
    raw
      .prepare("UPDATE message SET date_retracted = ? WHERE ROWID = ?")
      .run(dateToAppleTime(new Date()), m1RowId);

    // Poll 2 (limit 1): m1 is picked up again via the dateRetracted cursor, out of ROWID order —
    // NOT m2, which has a higher ROWID and would win a naive ROWID-only ordering.
    const second = makeFakePublisher();
    await new Watcher(database, {
      publisher: second.publisher,
      cursorStore: store,
      queryChangesLimit: 1,
    }).pollOnce();
    expect(
      second.published
        .filter((e) => e.type === "message.deleted")
        .map((e) => e.messageId),
    ).toHaveLength(1);
    expect(
      second.published.filter((e) => e.type === "message.created"),
    ).toHaveLength(0);

    // Poll 3 (limit 1): m2 is NOT skipped — it is still reachable via the ROWID cursor.
    const third = makeFakePublisher();
    await new Watcher(database, {
      publisher: third.publisher,
      cursorStore: store,
      queryChangesLimit: 1,
    }).pollOnce();
    expect(
      third.published
        .filter((e) => e.type === "message.created")
        .map((e) => e.message.text),
    ).toEqual(["m2"]);
    logSpy.mockRestore();
  });

  it("logs a loud, one-time notice when backfilling from a genuine first run", () => {
    const raw = createFixtureDb();
    const database = new ImessageDatabase(raw);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    new Watcher(database, {
      cursorStore: { load: () => null, save: async () => {} },
    });

    expect(logSpy).toHaveBeenCalledWith(
      "imessage-adapter: no persisted cursor found -- backfilling chat.db from ROWID 0",
    );
    logSpy.mockRestore();
  });

  it("does NOT log the first-run notice when a cursor has already been persisted", () => {
    const raw = createFixtureDb();
    const database = new ImessageDatabase(raw);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    new Watcher(database, {
      cursorStore: { load: () => ZERO_CURSORS, save: async () => {} },
    });

    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });
});

describe("Watcher: shutdown (SPC-28)", () => {
  it("stop() closes the publisher", async () => {
    const raw = createFixtureDb();
    const database = new ImessageDatabase(raw);
    let closed = false;
    const watcher = new Watcher(database, {
      publisher: {
        publish: async () => {},
        close: async () => {
          closed = true;
        },
      },
    });
    await watcher.stop();
    expect(closed).toBe(true);
  });

  it("stop() unwinds a poll that is blocked on a confirm that never arrives", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const database = new ImessageDatabase(raw);

    // A publisher whose confirms never land until close() rejects them -- i.e. an unreachable
    // broker. Without stop() closing it, the poll below would hang forever and so would stop().
    const pending: ((error: Error) => void)[] = [];
    const saved: FiveCursors[] = [];
    const watcher = new Watcher(database, {
      publisher: {
        publish: () =>
          new Promise<void>((_resolve, reject) => {
            pending.push(reject);
          }),
        close: async () => {
          for (const reject of pending) {
            reject(new Error("amqp publisher: closed with unflushed events"));
          }
        },
      },
      cursorStore: {
        load: () => ZERO_CURSORS,
        save: async (cursors) => {
          saved.push(cursors);
        },
      },
    });

    insertMessage(raw, chatId, {
      handleId,
      text: "stuck in the outbox",
      date: dateToAppleTime(new Date()),
    });
    const polling = watcher.pollOnce();
    await vi.waitFor(() => {
      expect(pending.length).toBeGreaterThan(0);
    });

    // The whole point: this resolves. If stop() did not close the publisher, it would not.
    await watcher.stop();
    await polling;

    // And the event was never confirmed, so its position must NOT be on disk.
    expect(saved).toEqual([]);
  });
});

// SPC-34 items 1-3. Every invariant below was already correct in watcher.ts and defended by
// nothing: reverting each one on its own left the whole suite green. They are the class of async
// bug that regresses silently under a well-meaning refactor, so each test here is written to fail
// against the shape it replaced, not merely to exercise the happy path.
describe("Watcher: unguarded shutdown/async edges (SPC-34)", () => {
  // Item 1. runPoll() builds its `pending` array with an explicit `for` loop, NOT events.map(...),
  // so a synchronous throw from emit() -- reachable through ensureChatAnnounced's live chat.db
  // reads -- still leaves a .catch() attached to the publishes it already started. Under .map()
  // the throw aborts the array mid-build, `pending` is never assigned, and those already-created
  // promises are orphaned: publisher.close() later rejects them, which is an unhandled rejection,
  // and Node's default is to kill the process on one.
  it("attaches a rejection handler to publishes already started when emit() throws mid-poll", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const firstChat = insertChat(raw, "+1");
    const secondChat = insertChat(raw, "+2");
    const database = new ImessageDatabase(raw);

    // Only ensureChatAnnounced() calls this, once per not-yet-announced chat -- so the second
    // chat's announcement is what blows up, after the first chat's publishes are already in flight.
    const realGetChatByRowId = database.getChatByRowId.bind(database);
    let announcements = 0;
    vi.spyOn(database, "getChatByRowId").mockImplementation((rowId: number) => {
      announcements += 1;
      if (announcements > 1) {
        throw new Error("chat.db read failed mid-poll");
      }
      return realGetChatByRowId(rowId);
    });

    const closeRejection = new Error(
      "amqp publisher: closed with unflushed events",
    );
    const rejectors: ((error: Error) => void)[] = [];
    const watcher = new Watcher(database, {
      publisher: {
        publish: () =>
          new Promise<void>((_resolve, reject) => {
            rejectors.push(reject);
          }),
        close: async () => {
          for (const reject of rejectors) reject(closeRejection);
        },
      },
    });

    insertMessage(raw, firstChat, {
      handleId,
      text: "first",
      date: dateToAppleTime(new Date()),
    });
    insertMessage(raw, secondChat, {
      handleId,
      text: "second",
      date: dateToAppleTime(new Date()),
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await watcher.pollOnce();

      // The poll gave up before the cursor moved, loudly -- and the first chat's publishes really
      // did get started before the throw, so there is something to orphan.
      expect(errorSpy).toHaveBeenCalledWith(
        "imessage-adapter: poll abandoned before the cursor was persisted; these rows will be re-read on restart",
        expect.any(Error),
      );
      expect(rejectors.length).toBeGreaterThan(0);

      await watcher.stop();
      // Node reports an unhandled rejection after the microtask queue drains, not synchronously.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toContain(closeRejection);
    } finally {
      errorSpy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  // Item 2. A rejecting publisher.close() must not abort stop(): the in-flight poll still has to be
  // awaited, because ImessageBackend.stop() closes chat.db the moment this method returns and the
  // poll is still reading from it.
  it("stop() survives a rejecting publisher.close() and still awaits the in-flight poll", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const database = new ImessageDatabase(raw);

    const rejectors: ((error: Error) => void)[] = [];
    const saved: FiveCursors[] = [];
    const watcher = new Watcher(database, {
      publisher: {
        publish: () =>
          new Promise<void>((_resolve, reject) => {
            rejectors.push(reject);
          }),
        // Rejects AFTER unblocking the outbox, which is the realistic shape: close() rejected the
        // pending confirms and then failed on the channel teardown itself.
        close: async () => {
          for (const reject of rejectors) {
            reject(new Error("amqp publisher: closed with unflushed events"));
          }
          throw new Error("channel close failed");
        },
      },
      cursorStore: {
        load: () => ZERO_CURSORS,
        save: async (cursors) => {
          saved.push(cursors);
        },
      },
    });

    insertMessage(raw, chatId, {
      handleId,
      text: "stuck in the outbox",
      date: dateToAppleTime(new Date()),
    });
    const polling = watcher.pollOnce();
    await vi.waitFor(() => {
      expect(rejectors.length).toBeGreaterThan(0);
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(watcher.stop()).resolves.toBeUndefined();

      // Awaited, not abandoned: the poll has fully unwound by the time stop() returns, so chat.db
      // is safe to close.
      await expect(
        Promise.race([polling, Promise.resolve("still running")]),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        "imessage-adapter: publisher close failed during shutdown",
        expect.any(Error),
      );
      expect(saved).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  // Item 3. clearInterval() is synchronous and FIRST in stop(), before any await. Moved below the
  // awaits, the interval keeps firing for the whole of the publisher-close window and schedules
  // fresh polls behind the teardown -- against a chat.db that is about to be closed.
  it("stop() clears the poll interval before it awaits anything", async () => {
    vi.useFakeTimers();
    try {
      const raw = createFixtureDb();
      const handleId = insertHandle(raw, "+1");
      const chatId = insertChat(raw, "+1");
      const database = new ImessageDatabase(raw);
      const queryChanges = vi.spyOn(database, "queryChanges");

      let releaseClose: (() => void) | undefined;
      const watcher = new Watcher(database, {
        pollIntervalMs: 10,
        publisher: {
          publish: async () => {},
          close: () =>
            new Promise<void>((resolve) => {
              releaseClose = resolve;
            }),
        },
      });

      insertMessage(raw, chatId, {
        handleId,
        text: "hello",
        date: dateToAppleTime(new Date()),
      });
      watcher.start();

      // stop() parks on publisher.close() for the whole of this window. Nothing may poll during it.
      const stopping = watcher.stop();
      await vi.advanceTimersByTimeAsync(200); // 20 interval periods
      expect(queryChanges).not.toHaveBeenCalled();

      releaseClose?.();
      await stopping;
    } finally {
      vi.useRealTimers();
    }
  });
});
