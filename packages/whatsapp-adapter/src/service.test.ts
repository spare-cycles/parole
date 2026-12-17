import {
  makeChatId,
  makeMessageId,
  makeParticipantId,
  ValidationError,
} from "@parole/standard";
import { form } from "@parole/standard/testing";
import { describe, expect, it, vi } from "vitest";
// biome-ignore lint/style/noRestrictedImports: this test exercises service.ts, this package's own designated entry point into its own internal/ directory, per the rule's own message.
import type { Backend } from "./internal/backend.js";
import { Service } from "./service.js";

// A single stable instance, deliberately: getCapabilities' test asserts REFERENCE identity, which
// is what tells "Service forwarded the backend's answer" apart from "Service built an equal one".
const FAKE_CAPABILITIES = {
  platform: "whatsapp" as const,
  operations: {
    send: true,
    listChats: false,
    history: false,
    search: false,
    getAttachment: true,
  },
  events: {
    messageCreated: true,
    messageEdited: true,
    messageDeleted: true,
    reactionAdded: true,
    reactionRemoved: true,
    receiptRead: true,
    receiptDelivered: true,
    typing: true,
    presence: true,
    groupChanged: true,
  },
};

function makeFakeBackend(overrides: Partial<Backend> = {}): Backend {
  return {
    send: vi.fn(async (req) => ({
      kind: "regular" as const,
      mentions: [],
      id: makeMessageId("whatsapp", "1"),
      chatId: req.target.chatId,
      senderId: makeParticipantId("whatsapp", "jid", "self@s.whatsapp.net"),
      text: req.text ?? "",
      attachments: [],
      sentAt: "2026-07-11T12:00:00.000Z",
      platform: "whatsapp",
    })),
    listChats: vi.fn(async () => []),
    history: vi.fn(async () => ({ messages: [] })),
    search: vi.fn(async () => ({ messages: [] })),
    getAttachment: vi.fn(async () => ({
      data: Buffer.from("x"),
      mimeType: "image/jpeg",
      filename: "a.jpg",
    })),
    getCapabilities: vi.fn(() => FAKE_CAPABILITIES),
    stop: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("Service", () => {
  it("send parses the FormData via parseSendMessageFormData and delegates to Backend.send with the parsed request", async () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);
    const message = await service.send(
      form({
        chatId: makeChatId("whatsapp", "33612345678@s.whatsapp.net"),
        text: "hi",
      }),
    );
    expect(message.text).toBe("hi");
    expect(backend.send).toHaveBeenCalledOnce();
    const sent = vi.mocked(backend.send).mock.calls[0]?.[0];
    expect(sent?.target.chatId).toBe(
      makeChatId("whatsapp", "33612345678@s.whatsapp.net"),
    );
    expect(sent?.text).toBe("hi");
    expect(sent?.attachments).toEqual([]);
  });

  it("send rejects a FormData with no chatId with ValidationError", async () => {
    const service = new Service(makeFakeBackend());
    await expect(service.send(form({ text: "hi" }))).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("listChats/history/search/getAttachment delegate directly", async () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);
    await service.listChats();
    await service.history("whatsapp:chat:1@s.whatsapp.net", { limit: 10 });
    await service.search("hello");
    await service.getAttachment("whatsapp:att:tok1");
    expect(backend.listChats).toHaveBeenCalledOnce();
    expect(backend.history).toHaveBeenCalledWith(
      "whatsapp:chat:1@s.whatsapp.net",
      { limit: 10 },
    );
    expect(backend.search).toHaveBeenCalledWith("hello", undefined);
    expect(backend.getAttachment).toHaveBeenCalledWith("whatsapp:att:tok1");
  });
  // SPC-56. Service is documented as this process's request-validation boundary, but only send()
  // ever validated anything -- history()/getAttachment() took bare strings straight to the backend,
  // leaving ChatId/AttachmentId unused here despite already gating the OpenAPI route params.
  //
  // Over HTTP the routes catch these first, so this is defense in depth for any non-HTTP caller
  // (and for a route schema that later drifts), plus a guarantee that a malformed id fails the same
  // way in every service rather than however that platform's backend happens to react.
  it("history rejects a malformed chatId before it reaches the backend (SPC-56)", async () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);
    await expect(service.history("not-a-chat-id")).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(backend.history).not.toHaveBeenCalled();
  });

  it("getAttachment rejects a malformed attachmentId before it reaches the backend (SPC-56)", async () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);
    await expect(
      service.getAttachment("whatsapp:chat:42"),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(backend.getAttachment).not.toHaveBeenCalled();
  });

  // SPC-52. Nothing to validate here -- the point is that the answer is FORWARDED rather than
  // restated. server.ts carried its own DEFAULT_CAPABILITIES literal until this method existed,
  // which is the second source of truth this pins the absence of.
  it("getCapabilities forwards the backend's own answer rather than restating it", () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);
    expect(service.getCapabilities()).toBe(backend.getCapabilities());
    expect(backend.getCapabilities).toHaveBeenCalled();
  });
});
