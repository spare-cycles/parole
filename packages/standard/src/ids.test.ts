import { describe, expect, it } from "vitest";
import {
  AttachmentId,
  ChatId,
  MessageId,
  makeAttachmentId,
  makeChatId,
  makeMessageId,
  makeParticipantId,
  ParticipantId,
} from "./ids.js";

describe("normalized ids", () => {
  it("makeChatId produces a platform-prefixed id that parses", () => {
    const id = makeChatId("imessage", "42");
    expect(id).toBe("imessage:chat:42");
    expect(ChatId.parse(id)).toBe(id);
  });

  it("ChatId rejects a malformed string", () => {
    expect(() => ChatId.parse("not-a-chat-id")).toThrow();
    expect(() => ChatId.parse("imessage:msg:42")).toThrow();
  });

  it("makeMessageId and MessageId round-trip", () => {
    const id = makeMessageId("whatsapp", "ABC123");
    expect(id).toBe("whatsapp:msg:ABC123");
    expect(MessageId.parse(id)).toBe(id);
  });

  it("makeParticipantId supports both handle and jid kinds", () => {
    expect(makeParticipantId("imessage", "handle", "+33612345678")).toBe(
      "imessage:handle:+33612345678",
    );
    expect(
      makeParticipantId("whatsapp", "jid", "33612345678@s.whatsapp.net"),
    ).toBe("whatsapp:jid:33612345678@s.whatsapp.net");
  });

  // SPC-54. `handle` and `jid` are iMessage's and WhatsApp's words for their own native-id
  // namespace; freezing them into the shared contract as a closed enum meant a third adapter could
  // not name its own without a release of this package -- the exact coupling message.ts's
  // `platform` comment exists to forbid. What the schema still enforces is the SHAPE.
  it("accepts a kind no adapter here uses, but still rejects a malformed one", () => {
    expect(makeParticipantId("discord", "user", "1234")).toBe(
      "discord:user:1234",
    );
    expect(() => ParticipantId.parse("imessage:Handle:foo")).toThrow();
    expect(() => ParticipantId.parse("imessage:has space:foo")).toThrow();
    expect(() => ParticipantId.parse("imessage::foo")).toThrow();
  });

  it("makeAttachmentId and AttachmentId round-trip", () => {
    const id = makeAttachmentId("imessage", "ab12cd34");
    expect(id).toBe("imessage:att:ab12cd34");
    expect(AttachmentId.parse(id)).toBe(id);
  });
});
