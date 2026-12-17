import { describe, expect, it } from "vitest";
import {
  classifyGroupUpdate,
  classifyParticipantAction,
  classifyPresence,
  classifyReactionText,
  extractMessageText,
  extractWaAttachmentSource,
  mapWaChatToChat,
  mapWaMessageToMessage,
} from "./mapping.js";

describe("extractMessageText", () => {
  it("extracts a plain conversation message", () => {
    expect(extractMessageText({ conversation: "hello" })).toBe("hello");
  });
  it("extracts an extended text message", () => {
    expect(
      extractMessageText({ extendedTextMessage: { text: "quoted reply" } }),
    ).toBe("quoted reply");
  });
  it("returns empty string for an unrecognized content shape", () => {
    expect(extractMessageText({ imageMessage: {} })).toBe("");
    expect(extractMessageText(null)).toBe("");
  });
});

describe("mapWaMessageToMessage", () => {
  it("maps an incoming message", () => {
    const message = mapWaMessageToMessage(
      {
        key: { id: "ABC123", fromMe: false, participant: undefined },
        message: { conversation: "hi there" },
        messageTimestamp: 1_752_235_200,
      },
      "33612345678@s.whatsapp.net",
    );
    expect(message.text).toBe("hi there");
    expect(message.senderId).toBe("whatsapp:jid:33612345678@s.whatsapp.net");
    expect(message.chatId).toBe("whatsapp:chat:33612345678@s.whatsapp.net");
  });

  it("maps an outgoing (fromMe) message to a self sender", () => {
    const message = mapWaMessageToMessage(
      {
        key: { id: "X", fromMe: true },
        message: { conversation: "sent by me" },
      },
      "1@s.whatsapp.net",
    );
    expect(message.senderId).toBe("whatsapp:jid:self");
  });

  it("maps a message with no media content to an empty attachments array", () => {
    const message = mapWaMessageToMessage(
      { key: { id: "no-media" }, message: { conversation: "hi" } },
      "1@s.whatsapp.net",
    );
    expect(message.attachments).toEqual([]);
  });

  it("maps an image message to one attachment, with a synthesized filename (images carry no fileName)", () => {
    const message = mapWaMessageToMessage(
      {
        key: { id: "IMG1" },
        message: { imageMessage: { mimetype: "image/jpeg", fileLength: 2048 } },
      },
      "1@s.whatsapp.net",
    );
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0]?.id).toBe("whatsapp:att:IMG1");
    expect(message.attachments[0]?.filename).toBe("IMG1.jpeg");
    expect(message.attachments[0]?.mimeType).toBe("image/jpeg");
    expect(message.attachments[0]?.sizeBytes).toBe(2048);
  });

  it("maps a document message to one attachment, using its real fileName", () => {
    const message = mapWaMessageToMessage(
      {
        key: { id: "DOC1" },
        message: {
          documentMessage: {
            mimetype: "application/pdf",
            fileName: "invoice.pdf",
            fileLength: 4096,
          },
        },
      },
      "1@s.whatsapp.net",
    );
    expect(message.attachments[0]?.filename).toBe("invoice.pdf");
    expect(message.attachments[0]?.mimeType).toBe("application/pdf");
  });

  it("maps a quoted extendedTextMessage reply to replyToId, via contextInfo.stanzaId", () => {
    const message = mapWaMessageToMessage(
      {
        key: { id: "REPLY1" },
        message: {
          extendedTextMessage: {
            text: "sure, sounds good",
            contextInfo: { stanzaId: "ORIGINAL1" },
          },
        },
      },
      "1@s.whatsapp.net",
    );
    expect("replyToId" in message ? message.replyToId : undefined).toBe(
      "whatsapp:msg:ORIGINAL1",
    );
  });

  it("maps a reply to a media message (contextInfo lives on the media type, not extendedTextMessage)", () => {
    const message = mapWaMessageToMessage(
      {
        key: { id: "REPLY2" },
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            contextInfo: { stanzaId: "ORIGINAL2" },
          },
        },
      },
      "1@s.whatsapp.net",
    );
    expect("replyToId" in message ? message.replyToId : undefined).toBe(
      "whatsapp:msg:ORIGINAL2",
    );
  });

  it("leaves replyToId undefined for a non-reply message", () => {
    const message = mapWaMessageToMessage(
      { key: { id: "PLAIN1" }, message: { conversation: "hi" } },
      "1@s.whatsapp.net",
    );
    expect(
      "replyToId" in message ? message.replyToId : undefined,
    ).toBeUndefined();
  });
});

describe("extractWaAttachmentSource", () => {
  it("returns null for content with no media", () => {
    expect(extractWaAttachmentSource({ conversation: "hi" }, "m1")).toBeNull();
    expect(extractWaAttachmentSource(null, "m1")).toBeNull();
  });

  it("falls back to a default mime type and extension when the media carries neither", () => {
    const source = extractWaAttachmentSource({ audioMessage: {} }, "m1");
    expect(source?.mediaType).toBe("audio");
    expect(source?.mimeType).toBe("audio/ogg");
    expect(source?.fileName).toBe("m1.ogg");
  });

  it("converts a Long-shaped fileLength (protobuf int64 overflow) via its toString() override", () => {
    const longLike = { toString: () => "5000000000" }; // > 32-bit range
    const source = extractWaAttachmentSource(
      { videoMessage: { mimetype: "video/mp4", fileLength: longLike } },
      "m1",
    );
    expect(source?.sizeBytes).toBe(5_000_000_000);
  });

  it("carries mediaKey/directPath/url through for later download", () => {
    const mediaKey = new Uint8Array([1, 2, 3]);
    const source = extractWaAttachmentSource(
      {
        imageMessage: {
          mimetype: "image/png",
          mediaKey,
          directPath: "/v/t/1",
          url: "https://example.invalid/1",
        },
      },
      "m1",
    );
    expect(source?.mediaKey).toBe(mediaKey);
    expect(source?.directPath).toBe("/v/t/1");
    expect(source?.url).toBe("https://example.invalid/1");
  });
});

describe("classifyReactionText", () => {
  it("non-empty text is an add", () => {
    expect(classifyReactionText("👍")).toEqual({ kind: "add", reaction: "👍" });
  });
  it("empty text is a remove", () => {
    expect(classifyReactionText("")).toEqual({ kind: "remove", reaction: "" });
  });
});

describe("classifyPresence", () => {
  it("maps composing/recording to typing started", () => {
    expect(classifyPresence("composing")).toEqual({
      kind: "typing",
      state: "started",
    });
    expect(classifyPresence("recording")).toEqual({
      kind: "typing",
      state: "started",
    });
  });
  it("maps paused to typing stopped", () => {
    expect(classifyPresence("paused")).toEqual({
      kind: "typing",
      state: "stopped",
    });
  });
  it("maps available/unavailable to presence online/offline", () => {
    expect(classifyPresence("available")).toEqual({
      kind: "presence",
      status: "online",
    });
    expect(classifyPresence("unavailable")).toEqual({
      kind: "presence",
      status: "offline",
    });
  });
});

describe("classifyGroupUpdate", () => {
  it("maps a subject/name change", () => {
    expect(classifyGroupUpdate({ subject: "New Group Name" })).toBe(
      "name_changed",
    );
  });
  it("returns null for an unrecognized update shape", () => {
    expect(classifyGroupUpdate({})).toBeNull();
  });
});

describe("classifyParticipantAction", () => {
  it('maps "add" to participant_added', () => {
    expect(
      classifyParticipantAction(
        "add",
        "admin@s.whatsapp.net",
        "9@s.whatsapp.net",
      ),
    ).toBe("participant_added");
  });
  it('maps "remove" by an admin (different jid) to participant_removed', () => {
    expect(
      classifyParticipantAction(
        "remove",
        "admin@s.whatsapp.net",
        "9@s.whatsapp.net",
      ),
    ).toBe("participant_removed");
  });
  it('maps "remove" where the author removed themself to participant_left', () => {
    expect(
      classifyParticipantAction(
        "remove",
        "9@s.whatsapp.net",
        "9@s.whatsapp.net",
      ),
    ).toBe("participant_left");
  });
  it("returns null for promote/demote/modify", () => {
    expect(classifyParticipantAction("promote", "a@x", "b@x")).toBeNull();
    expect(classifyParticipantAction("demote", "a@x", "b@x")).toBeNull();
    expect(classifyParticipantAction("modify", "a@x", "b@x")).toBeNull();
  });
});

describe("mapWaChatToChat", () => {
  it("maps a group jid (@g.us) to isGroup: true", () => {
    const chat = mapWaChatToChat({ id: "123-456@g.us", name: "Family" });
    expect(chat.isGroup).toBe(true);
    expect(chat.name).toBe("Family");
    expect(chat.id).toBe("whatsapp:chat:123-456@g.us");
  });
  it("maps an individual jid to isGroup: false with empty participantIds", () => {
    const chat = mapWaChatToChat({ id: "1@s.whatsapp.net" });
    expect(chat.isGroup).toBe(false);
    expect(chat.participantIds).toEqual([]);
  });
});
