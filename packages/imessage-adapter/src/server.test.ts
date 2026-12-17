import {
  makeChatId,
  makeMessageId,
  makeParticipantId,
  SendFailedError,
} from "@parole/standard";
import { form } from "@parole/standard/testing";
import { describe, expect, it, vi } from "vitest";
// biome-ignore lint/style/noRestrictedImports: server.test.ts exercises the app against the package's own Backend contract.
import type { Backend } from "./internal/backend.js";
import { createApp } from "./server.js";
import { Service } from "./service.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// res.json() types as Promise<unknown>; this asserts the shape every route under test actually
// returns (a JSON object) via a type guard rather than an `as`-cast (banned by no-as-cast.grit).
async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isRecord(body)) {
    throw new Error("expected a JSON object response body");
  }
  return body;
}

function makeFakeBackend(overrides: Partial<Backend> = {}): Backend {
  return {
    send: vi.fn(async (req) => ({
      kind: "regular" as const,
      mentions: [],
      id: makeMessageId("imessage", "1"),
      chatId: req.target.chatId,
      senderId: makeParticipantId("imessage", "handle", "self"),
      text: req.text ?? "",
      attachments: [],
      sentAt: "2026-07-11T12:00:00.000Z",
      platform: "imessage",
    })),
    listChats: vi.fn(async () => [
      {
        kind: "dm" as const,
        id: makeChatId("imessage", "1"),
        isGroup: false as const,
        participantIds: [],
      },
    ]),
    history: vi.fn(async () => ({ messages: [] })),
    search: vi.fn(async () => ({ messages: [] })),
    getAttachment: vi.fn(async () => ({
      data: Buffer.from("x"),
      mimeType: "image/jpeg",
      filename: "a.jpg",
    })),
    // Deliberately NOT the real ImessageBackend answer: every flag is inverted so the
    // /capabilities test below can tell "the route asked the Service" apart from "the route
    // answered from a literal of its own", which a copy of the real answer could not.
    getCapabilities: vi.fn(() => ({
      platform: "imessage" as const,
      operations: {
        send: false,
        listChats: false,
        history: false,
        search: false,
        getAttachment: false,
      },
      events: {
        messageCreated: false,
        messageEdited: false,
        messageDeleted: false,
        reactionAdded: false,
        reactionRemoved: false,
        receiptRead: false,
        receiptDelivered: false,
        typing: true,
        presence: true,
        groupChanged: false,
      },
    })),
    stop: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("server routes", () => {
  it("POST /messages accepts multipart/form-data and returns the sent message", async () => {
    const app = createApp(new Service(makeFakeBackend()));
    // Deliberately no Content-Type header -- the Request derives the multipart boundary from the
    // FormData body itself; setting one by hand would omit/mismatch the boundary parameter.
    const res = await app.request("/messages", {
      method: "POST",
      body: form({ chatId: makeChatId("imessage", "1"), text: "hi" }),
    });
    expect(res.status).toBe(200);
    expect((await jsonBody(res)).text).toBe("hi");
  });

  it("POST /messages with a JSON body (not multipart) yields 400", async () => {
    const app = createApp(new Service(makeFakeBackend()));
    const res = await app.request("/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId: makeChatId("imessage", "1"), text: "hi" }),
    });
    expect(res.status).toBe(400);
    // The platform is now an argument to the shared registerSendRoute rather than a literal in
    // this file (SPC-60), so the one thing that can drift here is which one this server passes.
    expect(await jsonBody(res)).toEqual({
      code: "VALIDATION_ERROR",
      platform: "imessage",
      message: "Request body must be multipart/form-data",
    });
  });

  it("GET /chats returns the chat list", async () => {
    const app = createApp(new Service(makeFakeBackend()));
    const res = await app.request("/chats");
    expect(res.status).toBe(200);
    expect((await jsonBody(res)).chats).toHaveLength(1);
  });

  // Two assertions, both load-bearing (SPC-52). createApp used to take an optional `capabilities`
  // backed by a module-level DEFAULT_CAPABILITIES literal restating ImessageBackend's answer field
  // for field; the spy pins that the route now goes through Service like the other six, and the
  // inverted flags from the fake pin that the ANSWER comes from the backend rather than from a
  // second literal that happens to agree today.
  it("GET /capabilities is served through Service, from the Backend's own answer", async () => {
    const service = new Service(makeFakeBackend());
    const spy = vi.spyOn(service, "getCapabilities");
    const app = createApp(service);
    const res = await app.request("/capabilities");
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    const body = await jsonBody(res);
    expect(body.platform).toBe("imessage");
    expect(body.operations).toMatchObject({ send: false, listChats: false });
    expect(body.events).toMatchObject({ typing: true, presence: true });
  });

  it("GET /chats/{chatId}/history returns Backend.history's nextCursor in the JSON body", async () => {
    const backend = makeFakeBackend({
      history: vi.fn(async () => ({ messages: [], nextCursor: "42" })),
    });
    const app = createApp(new Service(backend));
    const res = await app.request(
      `/chats/${makeChatId("imessage", "1")}/history`,
    );
    expect(res.status).toBe(200);
    expect((await jsonBody(res)).nextCursor).toBe("42");
  });

  it("GET /search returns Backend.search's nextCursor in the JSON body", async () => {
    const backend = makeFakeBackend({
      search: vi.fn(async () => ({ messages: [], nextCursor: "7" })),
    });
    const app = createApp(new Service(backend));
    const res = await app.request("/search?q=hello");
    expect(res.status).toBe(200);
    expect((await jsonBody(res)).nextCursor).toBe("7");
  });

  it("a thrown MessagingError maps to the right HTTP status via httpStatusForError", async () => {
    const backend = makeFakeBackend({
      send: vi.fn(async () => {
        throw new (await import("@parole/standard")).SendFailedError(
          "imessage",
          "osascript failed",
        );
      }),
    });
    const app = createApp(new Service(backend));
    const res = await app.request("/messages", {
      method: "POST",
      body: form({ chatId: makeChatId("imessage", "1"), text: "hi" }),
    });
    expect(res.status).toBe(502);
    expect((await jsonBody(res)).code).toBe("SEND_FAILED");
  });

  // Pins the WIRING -- @parole/standard's httpErrorHandler.test.ts covers the branch logic. Until
  // SPC-45 this app's onError re-threw an unmapped error with no log at all, and nothing downstream
  // logged it either, so the only symptom was an empty-body 500.
  //
  // Deliberately driven through /chats/{chatId}/history rather than /chats: a route with no
  // validators takes hono-base.js:291's single-handler fast path, where onError is structurally
  // invoked exactly once and `toHaveBeenCalledTimes(1)` therefore holds even with the shared
  // handler's dedup guard deleted. This route has a param and a query validator and re-enters
  // onError 4 times (measured, hono 4.12.29), so the assertion has something to bite on.
  it("logs an unmapped error ONCE, then re-throws it (SPC-45)", async () => {
    const boom = new Error("chat.db vanished mid-query");
    const backend = makeFakeBackend({
      history: vi.fn(async () => {
        throw boom;
      }),
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createApp(new Service(backend));
      await expect(
        app.request(`/chats/${makeChatId("imessage", "1")}/history`),
      ).rejects.toThrow("chat.db vanished mid-query");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toContain("imessage-adapter");
      // The route PATTERN, never the concrete path -- a ChatId's native segment is the platform's
      // own identifier (for WhatsApp, a phone-number JID).
      expect(spy.mock.calls[0]?.[0]).toContain("GET /chats/:chatId/history");
      expect(spy.mock.calls[0]?.[1]).toBe(boom);
    } finally {
      spy.mockRestore();
    }
  });

  // The other half of SPC-45's policy: a MessagingError already reaches the caller as a structured
  // body, and status is not a usable proxy for "server fault" in this codebase (the aggregator
  // raises SendFailedError/502 for a merely-unknown attachment id), so mapped errors are answered
  // without a log line. Also keeps the suite's stderr clean.
  it("answers a mapped MessagingError without logging it", async () => {
    const backend = makeFakeBackend({
      send: vi.fn(async () => {
        throw new SendFailedError("imessage", "osascript failed");
      }),
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createApp(new Service(backend));
      const res = await app.request("/messages", {
        method: "POST",
        body: form({ chatId: makeChatId("imessage", "1"), text: "hi" }),
      });
      expect(res.status).toBe(502);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
