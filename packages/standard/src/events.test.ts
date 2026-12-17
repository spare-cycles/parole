import { describe, expect, it } from "vitest";
import { ChatUpsertedEvent, StandardEvent } from "./events.js";
import { makeChatId, makeMessageId, makeParticipantId } from "./ids.js";
import { Message } from "./message.js";

const chatId = makeChatId("imessage", "42");
const messageId = makeMessageId("imessage", "guid-1");
const participantId = makeParticipantId("imessage", "handle", "+33612345678");
const occurredAt = "2026-07-11T12:00:00.000Z";

describe("StandardEvent discriminated union", () => {
  it("parses message.created", () => {
    const message = Message.parse({
      kind: "regular",
      mentions: [],
      id: messageId,
      chatId,
      senderId: participantId,
      text: "hi",
      attachments: [],
      sentAt: occurredAt,
      platform: "imessage",
    });
    const event = StandardEvent.parse({
      eventId: "e1",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "message.created",
      message,
    });
    expect(event.type).toBe("message.created");
  });

  it("parses message.edited with nullable previousText", () => {
    const event = StandardEvent.parse({
      eventId: "e2",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "message.edited",
      messageId,
      previousText: null,
      newText: "edited text",
      editedAt: occurredAt,
      content: { scope: "text" },
    });
    expect(event.type).toBe("message.edited");
  });

  it("parses message.deleted", () => {
    const event = StandardEvent.parse({
      eventId: "e3",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "message.deleted",
      messageId,
      deletedAt: occurredAt,
    });
    expect(event.type).toBe("message.deleted");
  });

  it("parses reaction.added and reaction.removed", () => {
    const added = StandardEvent.parse({
      eventId: "e4",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "reaction.added",
      messageId,
      participantId,
      reaction: "love",
      reactedAt: occurredAt,
    });
    const removed = StandardEvent.parse({
      eventId: "e5",
      platform: "whatsapp",
      chatId,
      occurredAt,
      type: "reaction.removed",
      messageId,
      participantId,
      reaction: "",
      removedAt: occurredAt,
    });
    expect(added.type).toBe("reaction.added");
    expect(removed.type).toBe("reaction.removed");
  });

  it("parses receipt.read and receipt.delivered", () => {
    const read = StandardEvent.parse({
      eventId: "e6",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "receipt.read",
      messageId,
      participantId,
      readAt: occurredAt,
    });
    const delivered = StandardEvent.parse({
      eventId: "e7",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "receipt.delivered",
      messageId,
      participantId,
      deliveredAt: occurredAt,
    });
    expect(read.type).toBe("receipt.read");
    expect(delivered.type).toBe("receipt.delivered");
  });

  it("parses typing.started and typing.stopped (chatId required)", () => {
    const started = StandardEvent.parse({
      eventId: "e8",
      platform: "whatsapp",
      chatId,
      occurredAt,
      type: "typing.started",
      participantId,
    });
    expect(started.type).toBe("typing.started");
    expect(() =>
      StandardEvent.parse({
        eventId: "e8b",
        platform: "whatsapp",
        occurredAt,
        type: "typing.started",
        participantId,
      }),
    ).toThrow();
  });

  it("parses presence.changed WITHOUT chatId (deliberately optional)", () => {
    const event = StandardEvent.parse({
      eventId: "e9",
      platform: "whatsapp",
      occurredAt,
      type: "presence.changed",
      participantId,
      status: "online",
    });
    expect(event.type).toBe("presence.changed");
  });

  it("parses group.changed with a constrained changeType enum", () => {
    const event = StandardEvent.parse({
      eventId: "e10",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "group.changed",
      changeType: "participant_added",
      details: { addedParticipantId: participantId },
    });
    expect(event.type).toBe("group.changed");
    expect(() =>
      StandardEvent.parse({
        eventId: "e10b",
        platform: "imessage",
        chatId,
        occurredAt,
        type: "group.changed",
        changeType: "bogus_change",
        details: {},
      }),
    ).toThrow();
  });

  it("parses connection.status WITHOUT chatId (deliberately optional)", () => {
    const event = StandardEvent.parse({
      eventId: "e11",
      platform: "whatsapp",
      occurredAt,
      type: "connection.status",
      state: "reconnecting",
    });
    expect(event.type).toBe("connection.status");
  });

  it("rejects an unknown event type", () => {
    expect(() =>
      StandardEvent.parse({
        eventId: "e12",
        platform: "imessage",
        chatId,
        occurredAt,
        type: "bogus.event",
      }),
    ).toThrow();
  });
});

describe("ChatUpsertedEvent", () => {
  // Participant ids are <platform>:<handle|jid>:<native> -- there is no :participant: segment, and
  // ParticipantId's regex would reject one. These go through .parse(), so the format is enforced.
  const valid = {
    eventId: "e1",
    platform: "whatsapp",
    occurredAt: "2026-07-13T00:00:00.000Z",
    type: "chat.upserted",
    chatId: "whatsapp:chat:123@g.us",
    chat: {
      kind: "group",
      id: "whatsapp:chat:123@g.us",
      name: "Team",
      isGroup: true,
      participantIds: ["whatsapp:jid:1@s.whatsapp.net"],
    },
  };

  it("parses a valid chat.upserted event", () => {
    expect(ChatUpsertedEvent.parse(valid)).toEqual(valid);
  });

  it("is a member of the StandardEvent union", () => {
    const parsed = StandardEvent.parse(valid);
    expect(parsed.type).toBe("chat.upserted");
  });

  it("rejects an event whose chat is missing isGroup", () => {
    const { isGroup: _omitted, ...chatWithoutIsGroup } = valid.chat;
    expect(() =>
      ChatUpsertedEvent.parse({ ...valid, chat: chatWithoutIsGroup }),
    ).toThrow();
  });
});
