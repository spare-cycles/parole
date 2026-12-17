import {
  type AdapterCapabilities,
  makeAttachmentId,
  makeChatId,
  makeMessageId,
  makeParticipantId,
  makeThreadId,
  ValidationError,
} from "@parole/standard";
import { form } from "@parole/standard/testing";
import { describe, expect, it, vi } from "vitest";
// biome-ignore lint/style/noRestrictedImports: service.test.ts exercises Service against the package's own Backend contract.
import type { Backend } from "./internal/backend.js";
import { Service } from "./service.js";

// SPC-49. Both adapters had a service.test.ts; the aggregator had none, so the request-validation
// boundary AGENTS.md names -- in the one service that fans out to other processes -- was covered
// nowhere in the package.

// Every flag false: an "answers the shape, claims nothing" baseline, so a test that cares about a
// capability has to turn it on itself rather than inherit it.
function makeCapabilities(
  overrides: Partial<AdapterCapabilities["operations"]> = {},
): AdapterCapabilities {
  return {
    platform: "aggregate",
    operations: {
      send: false,
      listChats: false,
      history: false,
      search: false,
      getAttachment: false,
      ...overrides,
    },
    events: {
      messageCreated: false,
      messageEdited: false,
      messageDeleted: false,
      reactionAdded: false,
      reactionRemoved: false,
      receiptRead: false,
      receiptDelivered: false,
      typing: false,
      presence: false,
      groupChanged: false,
    },
  };
}

function makeFakeBackend(overrides: Partial<Backend> = {}): Backend {
  return {
    getCapabilities: vi.fn(async () => makeCapabilities()),
    send: vi.fn(async (req) => ({
      kind: "regular" as const,
      mentions: [],
      id: makeMessageId("whatsapp", "1"),
      chatId: req.target.chatId,
      senderId: makeParticipantId("whatsapp", "jid", "self"),
      text: req.text ?? "",
      attachments: [],
      sentAt: "2026-07-12T00:00:00.000Z",
      platform: "whatsapp",
    })),
    listWorkspaces: vi.fn(async () => []),
    listChats: vi.fn(async () => []),
    listThreads: vi.fn(async () => ({ threads: [] })),
    getThread: vi.fn(async () => {
      throw new Error("not used");
    }),
    threadHistory: vi.fn(async () => ({ messages: [] })),
    createThread: vi.fn(async () => {
      throw new Error("not used");
    }),
    history: vi.fn(async () => ({ messages: [] })),
    search: vi.fn(async () => ({ messages: [] })),
    getAttachment: vi.fn(async () => ({
      data: Buffer.from("x"),
      mimeType: "image/jpeg",
      filename: "a.jpg",
    })),
    watch: vi.fn(() => () => undefined),
    stop: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("Service", () => {
  it("send parses the FormData and delegates the parsed request to Backend.send", async () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);

    const message = await service.send(
      form({ chatId: makeChatId("whatsapp", "1@s.whatsapp.net"), text: "hi" }),
    );

    expect(message.text).toBe("hi");
    const sent = vi.mocked(backend.send).mock.calls[0]?.[0];
    expect(sent?.target).toEqual({
      in: "chat",
      chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
    });
    expect(sent?.attachments).toEqual([]);
  });

  it("send rejects a FormData with no chatId with ValidationError", async () => {
    const service = new Service(makeFakeBackend());
    await expect(service.send(form({ text: "hi" }))).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  // The aggregator's chatId is what routes the send to an adapter, so a malformed one is a
  // 400 here rather than an unroutable 502 later.
  it("send rejects a chatId that is not a branded ChatId", async () => {
    const service = new Service(makeFakeBackend());
    await expect(
      service.send(form({ chatId: "not-a-chat-id", text: "hi" })),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("send builds a thread target from threadId and alsoInChannel", async () => {
    const backend = makeFakeBackend();
    const chatId = makeChatId("slack", "C1");
    const threadId = makeThreadId("slack", "C1-1.0");
    const fd = form({ chatId, text: "hi" });
    fd.set("threadId", threadId);
    fd.set("alsoInChannel", "true");
    await new Service(backend).send(fd);
    expect(vi.mocked(backend.send).mock.calls[0]?.[0].target).toEqual({
      in: "thread",
      chatId,
      threadId,
      alsoInChannel: true,
    });
  });

  it("thread reads reject a malformed id before it reaches the backend", async () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);
    await expect(service.getThread("nope")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(service.threadHistory("nope")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(service.listThreads("nope")).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(backend.getThread).not.toHaveBeenCalled();
  });

  it("history/getAttachment reject a malformed id before it reaches the backend (SPC-56)", async () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);

    await expect(service.history("nope")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(service.getAttachment("nope")).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(backend.history).not.toHaveBeenCalled();
    expect(backend.getAttachment).not.toHaveBeenCalled();
  });

  it("delegates well-formed reads straight through", async () => {
    const backend = makeFakeBackend();
    const service = new Service(backend);
    const chatId = makeChatId("whatsapp", "1@s.whatsapp.net");
    const attachmentId = makeAttachmentId("whatsapp", "IMG1");

    await service.listChats();
    await service.history(chatId, { limit: 10 });
    await service.search("hello");
    await service.getAttachment(attachmentId);

    expect(backend.listChats).toHaveBeenCalledOnce();
    expect(backend.history).toHaveBeenCalledWith(chatId, { limit: 10 });
    expect(backend.search).toHaveBeenCalledWith("hello", undefined);
    expect(backend.getAttachment).toHaveBeenCalledWith(attachmentId);
  });

  // SPC-50. getCapabilities has no caller input and therefore nothing to validate, so the only
  // thing worth pinning is that it reaches the backend at all -- it exists so /capabilities stops
  // being the one route that reached past this class into the concrete AggregatorBackend.
  it("getCapabilities delegates straight to the backend", async () => {
    const capabilities = makeCapabilities({ send: true, listChats: true });
    const backend = makeFakeBackend({
      getCapabilities: vi.fn(async () => capabilities),
    });

    await expect(new Service(backend).getCapabilities()).resolves.toEqual(
      capabilities,
    );
    expect(backend.getCapabilities).toHaveBeenCalledOnce();
  });

  // subscribe() is the aggregator's own addition to the Service shape -- the WS /events route's
  // only entry point into the backend.
  // ...and it hands over the listener and NOTHING else (SPC-55): watch() is live-only, so there is
  // no resume cursor to forward. Asserting the exact argument list, not just the listener, is what
  // would catch a second parameter being reintroduced here and dropped on the floor downstream.
  it("subscribe hands only the listener to Backend.watch and returns its unsubscribe", () => {
    const unsubscribe = vi.fn();
    const backend = makeFakeBackend({ watch: vi.fn(() => unsubscribe) });
    const service = new Service(backend);
    const listener = vi.fn();

    const handle = service.subscribe(listener);
    handle();

    expect(backend.watch).toHaveBeenCalledWith(listener);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
