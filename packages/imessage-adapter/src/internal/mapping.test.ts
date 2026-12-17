import {
  makeAttachmentId,
  makeMessageId,
  makeParticipantId,
} from "@parole/standard";
import { describe, expect, it } from "vitest";
import type {
  RawAttachmentRow,
  RawChatRow,
  RawMessageRow,
} from "./database.js";
import { dateToAppleTime } from "./database.js";
import {
  classifyGroupAction,
  classifyReaction,
  mapAttachmentRow,
  mapChatRow,
  mapRowToMessage,
} from "./mapping.js";

const baseRow: RawMessageRow = {
  rowid: 1,
  guid: "guid-1",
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

describe("mapRowToMessage", () => {
  it("maps a plain message row to a standard Message", () => {
    const message = mapRowToMessage(baseRow);
    expect(message.text).toBe("hello");
    expect(message.senderId).toBe(
      makeParticipantId("imessage", "handle", "+33612345678"),
    );
    expect(message.sentAt).toBe("2026-07-11T12:00:00.000Z");
    expect(message.platform).toBe("imessage");
  });

  it("maps a from-me message using a sentinel self handle", () => {
    const message = mapRowToMessage({
      ...baseRow,
      isFromMe: 1,
      senderHandle: null,
      handleId: null,
    });
    expect(message.senderId).toBe(
      makeParticipantId("imessage", "handle", "self"),
    );
  });

  it("maps null text to empty string", () => {
    const message = mapRowToMessage({ ...baseRow, text: null });
    expect(message.text).toBe("");
  });

  it("defaults attachments to an empty array when none are passed", () => {
    const message = mapRowToMessage(baseRow);
    expect(message.attachments).toEqual([]);
  });

  it("maps threadOriginatorGuid to replyToId, as a bare guid (no p:N/ or bp: prefix)", () => {
    const message = mapRowToMessage({
      ...baseRow,
      threadOriginatorGuid: "original-guid",
    });
    expect("replyToId" in message ? message.replyToId : undefined).toBe(
      makeMessageId("imessage", "original-guid"),
    );
  });

  it("leaves replyToId undefined for a non-reply message", () => {
    const message = mapRowToMessage(baseRow);
    expect(
      "replyToId" in message ? message.replyToId : undefined,
    ).toBeUndefined();
  });

  it("carries through explicitly passed attachments", () => {
    const attachment = mapAttachmentRow(
      {
        rowid: 1,
        filename: "photo.jpg",
        mimeType: "image/jpeg",
        totalBytes: 10,
      },
      makeAttachmentId("imessage", "tok1"),
    );
    const message = mapRowToMessage(baseRow, [attachment]);
    expect(message.attachments).toEqual([attachment]);
  });
});

describe("mapChatRow", () => {
  it("maps a chat row with its participant ids", () => {
    const raw: RawChatRow = {
      rowid: 42,
      guid: "iMessage;-;+33612345678",
      chatIdentifier: "+33612345678",
      displayName: "Alice",
      isGroup: 0,
    };
    const chat = mapChatRow(raw, [
      makeParticipantId("imessage", "handle", "+33612345678"),
    ]);
    expect(chat.name).toBe("Alice");
    expect(chat.isGroup).toBe(false);
    expect(chat.participantIds).toHaveLength(1);
  });
});

describe("mapChatRow isGroup", () => {
  const row: RawChatRow = {
    rowid: 1,
    guid: "g1",
    chatIdentifier: "+15550001111",
    displayName: null,
    isGroup: 0,
  };
  const alice = makeParticipantId("imessage", "handle", "+15550001111");
  const bob = makeParticipantId("imessage", "handle", "+15550002222");

  it("is false for a chat with a single participant", () => {
    expect(mapChatRow(row, [alice]).isGroup).toBe(false);
  });

  it("is true for a chat with more than one participant", () => {
    expect(mapChatRow(row, [alice, bob]).isGroup).toBe(true);
  });
});

describe("mapAttachmentRow", () => {
  it("maps an attachment row", () => {
    const raw: RawAttachmentRow = {
      rowid: 7,
      filename: "/path/to/photo.jpg",
      mimeType: "image/jpeg",
      totalBytes: 2048,
    };
    const attachment = mapAttachmentRow(
      raw,
      makeAttachmentId("imessage", "tok1"),
    );
    expect(attachment.filename).toBe("photo.jpg");
    expect(attachment.sizeBytes).toBe(2048);
  });
});

describe("classifyReaction", () => {
  it("classifies standard tapback adds (2000-2005)", () => {
    expect(classifyReaction(2000)).toEqual({ kind: "add", reaction: "love" });
    expect(classifyReaction(2003)).toEqual({ kind: "add", reaction: "laugh" });
  });
  it("classifies standard tapback removes (3000-3005), offset by 1000", () => {
    expect(classifyReaction(3000)).toEqual({
      kind: "remove",
      reaction: "love",
    });
  });
  it("classifies custom emoji add/remove (2006/3006)", () => {
    expect(classifyReaction(2006)).toEqual({ kind: "add", reaction: "emoji" });
    expect(classifyReaction(3006)).toEqual({
      kind: "remove",
      reaction: "emoji",
    });
  });
  it("returns null for a non-reaction row", () => {
    expect(classifyReaction(0)).toBeNull();
  });
});

describe("classifyGroupAction", () => {
  const base = {
    itemType: 0,
    groupActionType: 0,
    handleId: null,
    otherHandle: null,
    groupTitle: null,
  };

  it("classifies participant added/removed", () => {
    expect(
      classifyGroupAction({
        ...base,
        itemType: 1,
        groupActionType: 0,
        otherHandle: 5,
      }),
    ).toBe("participant_added");
    expect(
      classifyGroupAction({
        ...base,
        itemType: 1,
        groupActionType: 1,
        otherHandle: 5,
      }),
    ).toBe("participant_removed");
  });

  it("classifies a phone-number change: item_type=1/group_action_type=0, but handle_id equals other_handle", () => {
    expect(
      classifyGroupAction({
        ...base,
        itemType: 1,
        groupActionType: 0,
        handleId: 5,
        otherHandle: 5,
      }),
    ).toBe("phone_number_changed");
  });

  it("classifies name change (requires a non-null group_title)", () => {
    expect(
      classifyGroupAction({ ...base, itemType: 2, groupTitle: "New Name" }),
    ).toBe("name_changed");
    expect(classifyGroupAction({ ...base, itemType: 2 })).toBeNull();
  });

  it("classifies participant left / icon / background changes via item_type=3's group_action_type", () => {
    expect(
      classifyGroupAction({ ...base, itemType: 3, groupActionType: 0 }),
    ).toBe("participant_left");
    expect(
      classifyGroupAction({ ...base, itemType: 3, groupActionType: 1 }),
    ).toBe("icon_changed");
    expect(
      classifyGroupAction({ ...base, itemType: 3, groupActionType: 2 }),
    ).toBe("icon_removed");
    expect(
      classifyGroupAction({ ...base, itemType: 3, groupActionType: 4 }),
    ).toBe("background_changed");
    expect(
      classifyGroupAction({ ...base, itemType: 3, groupActionType: 6 }),
    ).toBe("background_removed");
    expect(
      classifyGroupAction({ ...base, itemType: 3, groupActionType: 99 }),
    ).toBeNull();
  });

  // The five recognised item_type=3 codes are 0/1/2/4/6 — 3 and 5 are GAPS, not a contiguous run,
  // and they are what a lookup table built from a range (or an off-by-one shift of the literals)
  // would silently start classifying. A far-out-of-range 99 cannot catch that; these two can.
  it("leaves the unassigned item_type=3 gaps (3 and 5) unclassified", () => {
    expect(
      classifyGroupAction({ ...base, itemType: 3, groupActionType: 3 }),
    ).toBeNull();
    expect(
      classifyGroupAction({ ...base, itemType: 3, groupActionType: 5 }),
    ).toBeNull();
  });

  it("returns null for a non-group-action row", () => {
    expect(classifyGroupAction(base)).toBeNull();
  });
});
