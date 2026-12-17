import { describe, expect, it } from "vitest";
import {
  makeAttachmentId,
  makeChatId,
  makeMessageId,
  makeParticipantId,
} from "./ids.js";
import { Attachment, Chat, Message } from "./message.js";

describe("core entities", () => {
  it("parses a valid Attachment", () => {
    const a = Attachment.parse({
      id: makeAttachmentId("imessage", "tok1"),
      filename: "photo.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 1024,
    });
    expect(a.filename).toBe("photo.jpg");
  });

  it("parses a valid Message with empty text (attachment-only)", () => {
    const m = Message.parse({
      kind: "regular",
      mentions: [],
      id: makeMessageId("imessage", "1"),
      chatId: makeChatId("imessage", "42"),
      senderId: makeParticipantId("imessage", "handle", "+33612345678"),
      text: "",
      attachments: [
        Attachment.parse({
          id: makeAttachmentId("imessage", "tok1"),
          filename: "a.jpg",
          mimeType: "image/jpeg",
        }),
      ],
      sentAt: "2026-07-11T12:00:00.000Z",
      platform: "imessage",
    });
    expect(m.text).toBe("");
    expect(m.attachments).toHaveLength(1);
  });

  it("rejects a Message with a malformed sentAt", () => {
    expect(() =>
      Message.parse({
        kind: "regular",
        mentions: [],
        id: makeMessageId("imessage", "1"),
        chatId: makeChatId("imessage", "42"),
        senderId: makeParticipantId("imessage", "handle", "+1"),
        text: "hi",
        attachments: [],
        sentAt: "not-a-date",
        platform: "imessage",
      }),
    ).toThrow();
  });

  it("parses a valid Chat, and accepts any service/platform string (forward-compatible, not a fixed enum)", () => {
    const c = Chat.parse({
      kind: "group",
      id: makeChatId("discord", "99"),
      isGroup: true,
      participantIds: [makeParticipantId("imessage", "handle", "+1")],
    });
    expect(c.isGroup).toBe(true);
  });
});
