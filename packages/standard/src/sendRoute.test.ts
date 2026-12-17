import { OpenAPIHono } from "@hono/zod-openapi";
import { describe, expect, it, vi } from "vitest";
import { ConnectionError } from "./errors.js";
import { createHttpErrorHandler } from "./httpErrorHandler.js";
import { makeChatId, makeMessageId, makeParticipantId } from "./ids.js";
import type { MessageRegular } from "./message.js";
import { MAX_TOTAL_ATTACHMENT_BYTES } from "./sendMessage.js";
import { registerSendRoute, type SendAdmissionGate } from "./sendRoute.js";
import { form } from "./testing/index.js";

const chatId = makeChatId("imessage", "1");

function sentMessage(text: string): MessageRegular {
  return {
    kind: "regular",
    mentions: [],
    id: makeMessageId("imessage", "1"),
    chatId,
    senderId: makeParticipantId("imessage", "handle", "self"),
    text,
    attachments: [],
    sentAt: "2026-07-18T00:00:00.000Z",
    platform: "imessage",
  };
}

// An OpenAPIHono, not a bare Hono, because that is what all three server.ts files pass and their
// env generics differ -- registerSendRoute being generic in E is the only reason this compiles
// without a cast. A plain `Hono` here would typecheck while the real call sites did not.
function appWith(
  send: (formData: FormData) => Promise<MessageRegular>,
  admit?: SendAdmissionGate,
): OpenAPIHono {
  const app = new OpenAPIHono();
  registerSendRoute(app, { platform: "imessage", send, admit });
  app.onError(createHttpErrorHandler({ name: "test", error: () => undefined }));
  return app;
}

describe("registerSendRoute", () => {
  it("answers 200 with the sent message for a multipart body", async () => {
    const send = vi.fn(async () => sentMessage("hi"));
    const res = await appWith(send).request("/messages", {
      method: "POST",
      body: form({ chatId, text: "hi" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ text: "hi" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("answers 400 with the standard error body when the body is not multipart", async () => {
    const send = vi.fn(async () => sentMessage("hi"));
    const res = await appWith(send).request("/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId, text: "hi" }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: "VALIDATION_ERROR",
      platform: "imessage",
      message: "Request body must be multipart/form-data",
    });
    expect(send).not.toHaveBeenCalled();
  });

  // The bodyLimit branch. It was inlined in all three server.ts files and tested in none of them,
  // so the 413 body shape -- the one error response in this contract that is NOT produced by the
  // shared onError, and therefore drifts silently -- had no guard at all.
  it("answers 413 with the standard error body when Content-Length exceeds the cap", async () => {
    const send = vi.fn(async () => sentMessage("hi"));
    const res = await appWith(send).request("/messages", {
      method: "POST",
      body: form({ chatId, text: "hi" }),
      headers: { "content-length": String(MAX_TOTAL_ATTACHMENT_BYTES + 1) },
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      code: "VALIDATION_ERROR",
      platform: "imessage",
      message: "Request body too large",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("puts the caller's platform in both error bodies", async () => {
    const app = new OpenAPIHono();
    registerSendRoute(app, {
      platform: "whatsapp",
      send: async () => sentMessage("hi"),
    });
    app.onError(
      createHttpErrorHandler({ name: "test", error: () => undefined }),
    );

    const tooLarge = await app.request("/messages", {
      method: "POST",
      body: form({ chatId, text: "hi" }),
      headers: { "content-length": String(MAX_TOTAL_ATTACHMENT_BYTES + 1) },
    });
    const notMultipart = await app.request("/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });

    expect(await tooLarge.json()).toMatchObject({ platform: "whatsapp" });
    expect(await notMultipart.json()).toMatchObject({ platform: "whatsapp" });
  });

  // SPC-58's ordering invariant, now structural rather than by-hand-per-server: the gate must run
  // BEFORE the body is buffered, or it is rationing memory that has already been spent.
  it("runs admit before the body is read, and only then buffers it", async () => {
    const observed: { beforeRun?: boolean; afterRun?: boolean } = {};
    const admit: SendAdmissionGate = async (c, run) => {
      observed.beforeRun = c.req.raw.bodyUsed;
      const result = await run();
      observed.afterRun = c.req.raw.bodyUsed;
      return result;
    };
    const res = await appWith(async () => sentMessage("hi"), admit).request(
      "/messages",
      { method: "POST", body: form({ chatId, text: "hi" }) },
    );

    expect(res.status).toBe(200);
    expect(observed.beforeRun).toBe(false);
    expect(observed.afterRun).toBe(true);
  });

  // A refusing gate must reach the shared onError like any other MessagingError, so the aggregator
  // gets its documented 503 rather than an opaque 500 -- registerSendRoute must not swallow it.
  it("lets a refusing admit answer 503 without ever reaching send", async () => {
    const send = vi.fn(async () => sentMessage("hi"));
    const admit: SendAdmissionGate = () => {
      throw new ConnectionError("imessage", "too many bytes in flight");
    };
    const res = await appWith(send, admit).request("/messages", {
      method: "POST",
      body: form({ chatId, text: "hi" }),
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "CONNECTION_ERROR" });
    expect(send).not.toHaveBeenCalled();
  });
});
