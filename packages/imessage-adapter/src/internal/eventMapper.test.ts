import { makeMessageId, makeParticipantId } from "@parole/standard";
import { describe, expect, it } from "vitest";
import {
  dateToAppleTime,
  type FiveCursors,
  type RawMessageRow,
} from "./database.js";
import { type EventMapperLookups, rowsToEvents } from "./eventMapper.js";
import { mapRowToMessage } from "./mapping.js";

// The whole point of the extraction (SPC-52): every test in this file derives real events with no
// sqlite database, no fixture schema, no publisher and no poll timer -- just a row, a cursor
// position and two lookup functions. The same assertions through `Watcher` need a live chat.db
// fixture with chats/handles/messages inserted in the right order.
function makeLookups(
  overrides: Partial<EventMapperLookups> = {},
): EventMapperLookups {
  return {
    queryParticipantsForChat: () => [],
    resolveHandleNativeId: () => null,
    mapRowToMessage,
    ...overrides,
  };
}

const baseRow: RawMessageRow = {
  rowid: 10,
  guid: "guid-10",
  text: "hello",
  handleId: 1,
  senderHandle: "+33612345678",
  isFromMe: 0,
  date: dateToAppleTime(new Date("2026-07-11T12:00:00.000Z")),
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
  chatId: 42,
};

const ZERO: FiveCursors = {
  messageRowId: 0,
  dateEdited: 0,
  dateRetracted: 0,
  dateRead: 0,
  dateDelivered: 0,
};

describe("rowsToEvents", () => {
  // The dispatch this whole module hangs off: strictly-greater, not >=. A row whose ROWID equals
  // the cursor has already been seen as a new row, so re-deriving message.created for it would
  // republish it on every poll that touched it for any other reason (an edit, a receipt).
  it("routes a row at exactly the cursor's ROWID down the mutation path, not the new-row path", () => {
    const atCursor = { ...baseRow, rowid: 10, dateRetracted: 500 };
    const events = rowsToEvents(
      [atCursor],
      { ...ZERO, messageRowId: 10 },
      makeLookups(),
    );
    expect(events.map((e) => e.type)).toEqual(["message.deleted"]);

    const pastCursor = rowsToEvents(
      [atCursor],
      { ...ZERO, messageRowId: 9 },
      makeLookups(),
    );
    expect(pastCursor.map((e) => e.type)).toEqual(["message.created"]);
  });

  // chat.db writes a tapback's target guid with EITHER a part index ("p:0/<guid>") or the bare-part
  // marker ("bp:<guid>"). watcher.test.ts covers the first; this covers the second, and both must
  // resolve to the plain guid the target message row itself carries -- an unstripped id equals no
  // real MessageId, so the reaction attaches to nothing.
  it("strips a bp:-prefixed associated guid down to the target message's own id", () => {
    const events = rowsToEvents(
      [
        {
          ...baseRow,
          associatedMessageType: 2000,
          associatedMessageGuid: "bp:target-guid",
        },
      ],
      ZERO,
      makeLookups(),
    );
    expect(events).toHaveLength(1);
    const [event] = events;
    if (event?.type !== "reaction.added") {
      throw new Error(`expected reaction.added, got ${event?.type}`);
    }
    expect(event.messageId).toBe(makeMessageId("imessage", "target-guid"));
  });

  // The other arm of buildGroupChangeDetails' handle lookup. watcher.test.ts covers a handle that
  // resolves; this covers one that does not (a chat_handle_join row pointing at a handle since
  // deleted), which must yield empty details rather than a participantId built from nothing.
  it("emits group.changed with empty details when the other handle cannot be resolved", () => {
    const events = rowsToEvents(
      [{ ...baseRow, itemType: 1, groupActionType: 0, otherHandle: 7 }],
      ZERO,
      makeLookups({ resolveHandleNativeId: () => null }),
    );
    expect(events).toHaveLength(1);
    const [event] = events;
    if (event?.type !== "group.changed") {
      throw new Error(`expected group.changed, got ${event?.type}`);
    }
    expect(event.changeType).toBe("participant_added");
    expect(event.details).toEqual({});
  });

  // Input order is wire order. Watcher.runPoll publishes this array in sequence and its FIFO
  // outbox preserves that, which is what keeps a chat.upserted ahead of the message that needs it
  // -- so anything here that reordered or dropped rows would surface as a foreign-key violation in
  // the aggregator, several processes away from the cause. watcher.test.ts only ever polls a single
  // changed row, so nothing else pins this.
  it("derives every row's events in input order, mixing new rows and mutations", () => {
    const newRow = { ...baseRow, rowid: 20, guid: "guid-20" };
    const retractedRow = { ...baseRow, rowid: 5, dateRetracted: 900 };
    const events = rowsToEvents(
      [newRow, retractedRow],
      { ...ZERO, messageRowId: 10 },
      makeLookups({ queryParticipantsForChat: () => ["+33612345678"] }),
    );
    expect(events.map((e) => e.type)).toEqual([
      "message.created",
      "message.deleted",
    ]);
  });

  // A receipt is attributable only when the chat has exactly ONE participant, and chat.db offers
  // nothing better (no per-participant receipt table). Asserted here on the 1:1 path because it is
  // the only one that names a real participant -- the unresolved fallback is already covered
  // through Watcher.
  it("attributes a 1:1 chat's receipt to that chat's single other participant", () => {
    const events = rowsToEvents(
      [{ ...baseRow, isFromMe: 1, dateRead: 900 }],
      // Past this row's own ROWID: a receipt is a MUTATION of a row already seen, so it is only
      // reachable once the message-rowid cursor has moved past it.
      { ...ZERO, messageRowId: baseRow.rowid },
      makeLookups({ queryParticipantsForChat: () => ["+33698765432"] }),
    );
    expect(events).toHaveLength(1);
    const [event] = events;
    if (event?.type !== "receipt.read") {
      throw new Error(`expected receipt.read, got ${event?.type}`);
    }
    expect(event.participantId).toBe(
      makeParticipantId("imessage", "handle", "+33698765432"),
    );
  });

  // The injected mapper is what lets ImessageBackend hydrate a new message's real attachments; a
  // direct `mapRowToMessage` import here would silently drop them from every message.created.
  it("builds message.created through the injected mapRowToMessage, not the module's own", () => {
    const events = rowsToEvents(
      [baseRow],
      ZERO,
      makeLookups({
        mapRowToMessage: (row) => ({
          ...mapRowToMessage(row),
          text: "hydrated by the caller",
        }),
      }),
    );
    expect(events).toHaveLength(1);
    const [event] = events;
    if (event?.type !== "message.created") {
      throw new Error(`expected message.created, got ${event?.type}`);
    }
    expect(event.message.text).toBe("hydrated by the caller");
  });
});
