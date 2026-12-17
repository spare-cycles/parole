import { makeAttachmentId, makeChatId } from "@parole/standard";
import { form } from "@parole/standard/testing";
import { describe, expect, it, vi } from "vitest";
// biome-ignore lint/style/noRestrictedImports: server.test.ts exercises the app against the package's own Backend implementation.
import { WhatsAppBackend } from "./internal/whatsappBackend.js";
import { createApp } from "./server.js";
import { Service } from "./service.js";
import { createFakeWhatsAppConnection } from "./testing/index.js";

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

describe("server routes", () => {
  it("POST /messages accepts multipart/form-data and returns an optimistic message", async () => {
    const { connection } = createFakeWhatsAppConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const app = createApp(new Service(backend));
    // Deliberately no Content-Type header -- the Request derives the multipart boundary from the
    // FormData body itself; setting one by hand would omit/mismatch the boundary parameter.
    const res = await app.request("/messages", {
      method: "POST",
      body: form({
        chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
        text: "hi",
      }),
    });
    expect(res.status).toBe(200);
    expect((await jsonBody(res)).text).toBe("hi");
  });

  it("POST /messages with a JSON body (not multipart) yields 400", async () => {
    const { connection } = createFakeWhatsAppConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const app = createApp(new Service(backend));
    const res = await app.request("/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
        text: "hi",
      }),
    });
    expect(res.status).toBe(400);
    // The platform is now an argument to the shared registerSendRoute rather than a literal in
    // this file (SPC-60), so the one thing that can drift here is which one this server passes.
    expect(await res.json()).toEqual({
      code: "VALIDATION_ERROR",
      platform: "whatsapp",
      message: "Request body must be multipart/form-data",
    });
  });

  // The caller-visible half of SPC-42, and the thing the ticket is actually about: this exact
  // request used to answer an empty-body 500 (unmapped error -> shared onError -> re-throw ->
  // @hono/node-server's `new Response(null, {status})`), giving a client no way to tell a transient
  // WhatsApp failure from a server bug. imessage-adapter's server.test.ts has always pinned the
  // equivalent 502 for its osascript path.
  it("POST /messages answers 502 SEND_FAILED when the WhatsApp socket rejects", async () => {
    // The send seam logs the raw cause (SPC-56); spied only to keep this suite's stderr clean.
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection } = createFakeWhatsAppConnection();
    connection.sendMessage = vi.fn(async () => {
      throw new Error("WhatsApp connection not started");
    });
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const app = createApp(new Service(backend));

    const res = await app.request("/messages", {
      method: "POST",
      body: form({
        chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
        text: "hi",
      }),
    });

    expect(res.status).toBe(502);
    const body = await jsonBody(res);
    expect(body).toMatchObject({ code: "SEND_FAILED", platform: "whatsapp" });
    // SPC-56: the body carries the authored message only -- never the platform's own error text,
    // which onError would otherwise copy verbatim to the caller.
    expect(JSON.stringify(body)).not.toContain("connection not started");
    errorLog.mockRestore();
  });

  it("GET /chats returns 501 (NOT_SUPPORTED) -- WhatsApp has no queryable history", async () => {
    const { connection } = createFakeWhatsAppConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const app = createApp(new Service(backend));
    const res = await app.request("/chats");
    expect(res.status).toBe(501);
    expect((await jsonBody(res)).code).toBe("NOT_SUPPORTED");
  });

  // The spy is the load-bearing assertion, not the body (SPC-52). server.ts used to answer this
  // route from its own DEFAULT_CAPABILITIES literal, which restated WhatsAppBackend's answer field
  // for field -- so a body-only assertion passes identically against both, and would keep passing
  // if the second literal came back.
  it("GET /capabilities is served through Service, and reflects store-dependent operation flags", async () => {
    const { connection } = createFakeWhatsAppConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const service = new Service(backend);
    const spy = vi.spyOn(service, "getCapabilities");
    const app = createApp(service);
    const res = await app.request("/capabilities");
    expect(spy).toHaveBeenCalledTimes(1);
    const { operations } = await jsonBody(res);
    if (!isRecord(operations)) {
      throw new Error("expected capabilities.operations to be a JSON object");
    }
    expect(operations.listChats).toBe(false);
  });

  // Two things at once. A mapped error -- here the by-design 501 from listChats, which
  // /capabilities advertises as unsupported -- is answered without a log line, while an unmapped
  // exception is logged exactly once. Until SPC-45 neither was, and an empty-body 500 was the only
  // symptom. Pins the wiring; @parole/standard's httpErrorHandler.test.ts covers the branch logic.
  // /attachments/{attachmentId} has a param validator, so it re-enters onError 3 times (measured) --
  // the once-only assertion is therefore load-bearing rather than structurally guaranteed.
  it("logs an unmapped error but not the by-design 501 (SPC-45)", async () => {
    const { connection } = createFakeWhatsAppConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const boom = new Error("baileys socket exploded");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createApp(new Service(backend));

      expect((await app.request("/chats")).status).toBe(501);
      expect(spy).not.toHaveBeenCalled();

      vi.spyOn(backend, "getAttachment").mockRejectedValue(boom);
      await expect(
        app.request(`/attachments/${makeAttachmentId("whatsapp", "abc")}`),
      ).rejects.toThrow("baileys socket exploded");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toContain("whatsapp-adapter");
      expect(spy.mock.calls[0]?.[0]).toContain(
        "GET /attachments/:attachmentId",
      );
      expect(spy.mock.calls[0]?.[1]).toBe(boom);
    } finally {
      spy.mockRestore();
    }
  });
});
