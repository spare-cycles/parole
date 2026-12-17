import {
  makeAttachmentId,
  makeChatId,
  makeMessageId,
  makeParticipantId,
  makeThreadId,
  makeWorkspaceId,
  NotFoundError,
  NotSupportedError,
  SendFailedError,
} from "@parole/standard";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./server.js";
import { Service } from "./service.js";

// One backend shape for every route test: each `it` overrides only the method it exercises, so a
// test never silently depends on a stub it did not set.
function makeBackend(overrides: Record<string, unknown> = {}) {
  return {
    getCapabilities: vi.fn(),
    send: vi.fn(),
    listWorkspaces: vi.fn(),
    listChats: vi.fn(),
    listThreads: vi.fn(),
    getThread: vi.fn(),
    threadHistory: vi.fn(),
    createThread: vi.fn(),
    history: vi.fn(),
    search: vi.fn(),
    getAttachment: vi.fn(),
    watch: vi.fn(),
    stop: vi.fn(),
    ...overrides,
  };
}

describe("createApp: channels and threads routes", () => {
  const chatId = makeChatId("slack", "C1");
  const threadId = makeThreadId("slack", "C1-1.0");

  it("GET /workspaces and GET /chats?workspaceId&kind pass through", async () => {
    const workspaceId = makeWorkspaceId("slack", "T1");
    const backend = makeBackend({
      listWorkspaces: vi.fn(async () => [
        { id: workspaceId, platform: "slack", name: "acme" },
      ]),
      listChats: vi.fn(async () => []),
    });
    const app = createApp(new Service(backend as never));
    expect(await (await app.request("/workspaces")).json()).toEqual({
      workspaces: [{ id: workspaceId, platform: "slack", name: "acme" }],
    });
    await app.request(`/chats?workspaceId=${workspaceId}&kind=channel`);
    expect(backend.listChats).toHaveBeenCalledWith({
      workspaceId,
      kind: "channel",
    });
  });

  it("GET /threads/{id} answers 404 for a thread the aggregator does not serve", async () => {
    const backend = makeBackend({
      getThread: vi.fn(async () => {
        throw new NotFoundError("aggregate", "Unknown thread");
      }),
    });
    const app = createApp(new Service(backend as never));
    const res = await app.request(`/threads/${encodeURIComponent(threadId)}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "NOT_FOUND" });
  });

  it("GET /chats/{id}/threads and /threads/{id}/history parse their query", async () => {
    const backend = makeBackend({
      listThreads: vi.fn(async () => ({ threads: [] })),
      threadHistory: vi.fn(async () => ({ messages: [] })),
    });
    const app = createApp(new Service(backend as never));
    await app.request(`/chats/${chatId}/threads?archived=false&limit=5`);
    expect(backend.listThreads).toHaveBeenCalledWith(chatId, {
      cursor: undefined,
      limit: 5,
      archived: false,
    });
    await app.request(
      `/threads/${encodeURIComponent(threadId)}/history?cursor=c`,
    );
    expect(backend.threadHistory).toHaveBeenCalledWith(threadId, {
      cursor: "c",
      limit: undefined,
    });
  });

  it("POST /chats/{id}/threads parses the multipart form into a CreateThreadRequest", async () => {
    const created = {
      thread: {
        kind: "reply_chain",
        id: threadId,
        chatId,
        rootMessageId: makeMessageId("slack", "C1-1.0"),
      },
      message: null,
    };
    const backend = makeBackend({ createThread: vi.fn(async () => created) });
    const app = createApp(new Service(backend as never));
    const body = new FormData();
    body.set("from", "message");
    body.set("messageId", makeMessageId("slack", "C1-1.0"));
    body.set("text", "first reply");
    const res = await app.request(`/chats/${chatId}/threads`, {
      method: "POST",
      body,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(created);
    expect(backend.createThread).toHaveBeenCalledWith({
      chatId,
      request: {
        from: "message",
        messageId: makeMessageId("slack", "C1-1.0"),
        text: "first reply",
        title: undefined,
      },
      attachments: [],
    });
  });

  it("POST /chats/{id}/threads refuses messageId with from=new as a 400", async () => {
    const backend = makeBackend();
    const app = createApp(new Service(backend as never));
    const body = new FormData();
    body.set("from", "new");
    body.set("messageId", makeMessageId("slack", "C1-1.0"));
    const res = await app.request(`/chats/${chatId}/threads`, {
      method: "POST",
      body,
    });
    expect(res.status).toBe(400);
    expect(backend.createThread).not.toHaveBeenCalled();
  });
});

describe("createApp", () => {
  it("GET /chats returns 200 with an empty list when the backend has none", async () => {
    const backend = makeBackend({ listChats: vi.fn(async () => []) });
    const app = createApp(new Service(backend as never));
    const res = await app.request("/chats");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ chats: [] });
  });

  // SPC-50. /capabilities is the route that used to reach past Service into the concrete
  // AggregatorBackend, because Backend never declared getCapabilities. Asserting on the SERVICE
  // spy, not the backend one, is the whole point: a body-only assertion passes either way, since
  // the pass-through returns exactly what the backend gave it.
  it("GET /capabilities is served through the Service, not straight off the backend", async () => {
    const capabilities = {
      platform: "aggregate",
      operations: { send: true },
      events: {},
    };
    const backend = makeBackend({
      getCapabilities: vi.fn(async () => capabilities),
    });
    const service = new Service(backend as never);
    const spy = vi.spyOn(service, "getCapabilities");

    const res = await createApp(service).request("/capabilities");

    expect(await res.json()).toEqual(capabilities);
    expect(spy).toHaveBeenCalledOnce();
  });

  // Pins the wiring; @parole/standard's httpErrorHandler.test.ts covers the branch logic. This
  // service is the one where an unmapped exception is most likely: getCapabilities() fans out to both
  // adapters over HTTP and Zod-parses each response, and send() proxies live to the owning adapter --
  // none of which throws a MessagingError. Until SPC-45 all of it surfaced as an empty-body 500 with
  // nothing in the logs.
  //
  // Driven through /search rather than /capabilities on purpose: a route with no validators takes
  // hono-base.js:291's single-handler fast path, where onError is structurally invoked exactly once
  // and `toHaveBeenCalledTimes(1)` holds even with the shared handler's dedup guard deleted.
  it("logs an unmapped error ONCE, then re-throws it (SPC-45)", async () => {
    const boom = new Error("adapter /capabilities returned garbage");
    const backend = makeBackend({
      search: vi.fn(async () => {
        throw boom;
      }),
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createApp(new Service(backend as never));
      await expect(app.request("/search?q=hello")).rejects.toThrow(
        "adapter /capabilities returned garbage",
      );
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toContain("aggregator");
      // The route pattern, and no query string: /search's `q` is user message content.
      expect(spy.mock.calls[0]?.[0]).toContain("GET /search");
      expect(spy.mock.calls[0]?.[0]).not.toContain("hello");
      expect(spy.mock.calls[0]?.[1]).toBe(boom);
    } finally {
      spy.mockRestore();
    }
  });
  // SPC-49. createApp registers six routes plus the WS upgrade; server.test.ts exercised two.
  // history/search/getAttachment/POST-messages and the MessagingError->status mapping all ran in no
  // test here, unlike both adapters' equivalent files.
  it("GET /chats/{chatId}/history passes the backend's nextCursor through", async () => {
    const backend = makeBackend({
      history: vi.fn(async () => ({ messages: [], nextCursor: "42" })),
    });
    const app = createApp(new Service(backend as never));
    const res = await app.request(
      `/chats/${makeChatId("whatsapp", "1@s.whatsapp.net")}/history?limit=10`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [], nextCursor: "42" });
    expect(backend.history).toHaveBeenCalledWith(
      makeChatId("whatsapp", "1@s.whatsapp.net"),
      {
        cursor: undefined,
        limit: 10,
        scope: undefined,
        includeDeleted: false,
      },
    );
  });

  it("GET /search passes the backend's nextCursor through", async () => {
    const backend = makeBackend({
      search: vi.fn(async () => ({ messages: [], nextCursor: "7" })),
    });
    const app = createApp(new Service(backend as never));
    const res = await app.request("/search?q=hello");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [], nextCursor: "7" });
  });

  it("GET /attachments/{id} answers the bytes with the backend's mimeType as Content-Type", async () => {
    const backend = makeBackend({
      getAttachment: vi.fn(async () => ({
        data: Buffer.from("bytes"),
        mimeType: "image/jpeg",
        filename: "a.jpg",
      })),
    });
    const app = createApp(new Service(backend as never));
    const res = await app.request(
      `/attachments/${makeAttachmentId("whatsapp", "IMG1")}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from("bytes"));
  });

  it("POST /messages accepts multipart/form-data and returns the proxied message", async () => {
    const chatId = makeChatId("whatsapp", "1@s.whatsapp.net");
    const backend = makeBackend({
      send: vi.fn(async () => ({
        id: makeMessageId("whatsapp", "1"),
        chatId,
        senderId: makeParticipantId("whatsapp", "jid", "self"),
        text: "hi",
        attachments: [],
        sentAt: "2026-07-12T00:00:00.000Z",
        platform: "whatsapp",
      })),
    });
    const app = createApp(new Service(backend as never));
    const body = new FormData();
    body.set("chatId", chatId);
    body.set("text", "hi");

    // No Content-Type header by hand -- the Request derives the multipart boundary from the
    // FormData itself, and setting one would omit or mismatch that boundary parameter.
    const res = await app.request("/messages", { method: "POST", body });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ text: "hi" });
  });

  it("POST /messages with a JSON body (not multipart) yields 400", async () => {
    const backend = makeBackend();
    const app = createApp(new Service(backend as never));
    const res = await app.request("/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId: "whatsapp:chat:1", text: "hi" }),
    });
    expect(res.status).toBe(400);
    // The platform is now an argument to the shared registerSendRoute rather than a literal in
    // this file (SPC-60), so the one thing that can drift here is which one this server passes.
    expect(await res.json()).toEqual({
      code: "VALIDATION_ERROR",
      platform: "aggregate",
      message: "Request body must be multipart/form-data",
    });
  });

  // The MessagingError -> HTTP mapping, through the shared handler installed by createApp.
  // SendFailedError is the aggregator's own signal that it could not reach or route to an adapter.
  it("maps a thrown MessagingError to its status and the standard error body", async () => {
    const backend = makeBackend({
      getAttachment: vi.fn(async () => {
        throw new SendFailedError("aggregate", "no route");
      }),
    });
    const app = createApp(new Service(backend as never));
    const res = await app.request(
      `/attachments/${makeAttachmentId("whatsapp", "IMG1")}`,
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      code: "SEND_FAILED",
      platform: "aggregate",
      message: "no route",
    });
  });

  it("maps NotSupportedError to 501", async () => {
    const backend = makeBackend({
      search: vi.fn(async () => {
        throw new NotSupportedError("aggregate", "nope");
      }),
    });
    const app = createApp(new Service(backend as never));
    const res = await app.request("/search?q=hi");
    expect(res.status).toBe(501);
  });
  // SPC-58. Pins the WIRING -- sendBudget.test.ts covers the gate's own behaviour. The route's
  // whole point is that admission happens BEFORE c.req.formData() buffers the body, so a refused
  // request must answer 503 without the backend ever being reached.
  it("answers 503 rather than buffering when the send budget is exhausted", async () => {
    const chatId = makeChatId("whatsapp", "1@s.whatsapp.net");
    let releaseFirst: () => void = () => undefined;
    const firstInFlight = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const backend = makeBackend({
      send: vi.fn(async () => {
        await firstInFlight;
        return {
          id: makeMessageId("whatsapp", "1"),
          chatId,
          senderId: makeParticipantId("whatsapp", "jid", "self"),
          text: "",
          attachments: [],
          sentAt: "2026-07-12T00:00:00.000Z",
          platform: "whatsapp",
        };
      }),
    });
    const app = createApp(new Service(backend as never));

    const oversized = () => {
      const body = new FormData();
      body.set("chatId", chatId);
      body.append(
        "attachments",
        new File([new Uint8Array(1024)], "big.bin", {
          type: "application/octet-stream",
        }),
      );
      // Declared, not actual: Content-Length is the only size signal available before the body is
      // read, and it is what the gate charges against. 100 MB is the largest value bodyLimit will
      // admit, and two of them do not fit under the 128 MB ceiling -- so the second waits, then is
      // refused.
      return app.request("/messages", {
        method: "POST",
        body,
        headers: { "content-length": String(100 * 1024 * 1024) },
      });
    };

    const first = oversized();
    await Promise.resolve();
    const second = await oversized();

    expect(second.status).toBe(503);
    expect(await second.json()).toMatchObject({ code: "CONNECTION_ERROR" });
    // The refused request never reached the backend -- exactly one send is in flight.
    expect(backend.send).toHaveBeenCalledOnce();

    releaseFirst();
    expect((await first).status).toBe(200);
  });
});

describe("createApp: CORS", () => {
  const origin = "http://localhost:5173";
  const backend = () => makeBackend({ listChats: vi.fn(async () => []) });

  it("allows a listed origin on reads and answers its preflight", async () => {
    const app = createApp(new Service(backend() as never), {
      allowedOrigins: [origin],
    });
    const res = await app.request("/chats", { headers: { origin } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);

    const preflight = await app.request("/chats", {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "GET" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
  });

  it("grants no other origin, and none at all by default", async () => {
    const listed = createApp(new Service(backend() as never), {
      allowedOrigins: [origin],
    });
    const other = await listed.request("/chats", {
      headers: { origin: "https://evil.example" },
    });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();

    const byDefault = createApp(new Service(backend() as never));
    const res = await byDefault.request("/chats", { headers: { origin } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
