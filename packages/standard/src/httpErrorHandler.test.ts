import { OpenAPIHono } from "@hono/zod-openapi";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";
import {
  ConnectionError,
  NotSupportedError,
  SendFailedError,
  ValidationError,
} from "./errors.js";
import { createHttpErrorHandler } from "./httpErrorHandler.js";
import { makeAttachmentId } from "./ids.js";
import { getAttachmentRoute } from "./operations.js";

// `sink: "default"` is the only way to reach the consoleErrorSink fallback; every other case injects
// a spy, both to assert on it and to keep the suite's stderr clean.
function appThrowing(
  error: unknown,
  sink: ((message: string, cause?: unknown) => void) | "default",
): Hono {
  const app = new Hono();
  app.get("/boom", () => {
    throw error;
  });
  app.onError(
    createHttpErrorHandler({
      name: "test-service",
      error: sink === "default" ? undefined : sink,
    }),
  );
  return app;
}

// Hono re-raises the handler's throw in one of TWO shapes, depending on whether the route handler
// was sync or async: a synchronous route lets it escape app.request() synchronously (hono-base.js's
// `catch (err) { return this.#handleError(err, c) }`), while an async one produces a rejected
// promise (`.catch((err) => this.#handleError(err, c))`). Both are real -- @hono/node-server 2.0.8
// handles each separately (a try/catch around fetchCallback, and `res.catch(handleFetchError)`) and
// answers an empty-body 5xx either way. This wrapper normalises both to a rejection so the test
// asserts on the behaviour rather than on which shape it happened to take.
async function request(app: Hono, path = "/boom"): Promise<Response> {
  return await app.request(path);
}

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (typeof body !== "object" || body === null) {
    throw new Error("expected a JSON object response body");
  }
  return body as Record<string, unknown>;
}

describe("createHttpErrorHandler", () => {
  it("maps a MessagingError to its HTTP status and the standard error body", async () => {
    const app = appThrowing(
      new SendFailedError("whatsapp", "socket closed"),
      vi.fn(),
    );
    const res = await request(app);
    expect(res.status).toBe(502);
    expect(await jsonBody(res)).toEqual({
      code: "SEND_FAILED",
      platform: "whatsapp",
      message: "socket closed",
    });
  });

  // The bug SPC-45 exists for: before this handler, an unmapped exception left ZERO trace --
  // @hono/node-server's fallback answers `new Response(null, {status})` and logs nothing, and
  // installing any onError at all suppresses Hono core's own default console.error(err).
  it("logs an unmapped error before re-throwing it", async () => {
    const sink = vi.fn();
    const boom = new Error("kaboom");
    const app = appThrowing(boom, sink);

    await expect(request(app)).rejects.toThrow("kaboom");

    expect(sink).toHaveBeenCalledTimes(1);
    const [message, cause] = sink.mock.calls[0] ?? [];
    expect(message).toContain("test-service");
    expect(message).toContain("GET /boom");
    expect(cause).toBe(boom);
  });

  // A residual gap this handler cannot close, pinned so nobody mistakes it for one that is covered:
  // Hono's own #handleError does `if (err instanceof Error) return this.errorHandler(err, c); throw
  // err` (hono-base.js:271) -- a non-Error throw NEVER reaches onError at all, so it still reaches
  // @hono/node-server as an unlogged empty-body 500. Closing it would take a wrapping middleware.
  it("never even sees a non-Error throw -- Hono re-raises those without consulting onError", async () => {
    const sink = vi.fn();
    const app = appThrowing("just a string", sink);

    await expect(request(app)).rejects.toBeTruthy();

    expect(sink).not.toHaveBeenCalled();
  });

  // Status is not a usable proxy for "server fault" in this codebase, in either direction -- the
  // aggregator raises SendFailedError (502) for a merely-unknown attachment id, and turns a
  // downstream adapter's 400/501 into ValidationError/NotSupportedError of its own. So mapped errors
  // do not log at all: they already reach the caller as a structured body, which is the contract.
  // See createHttpErrorHandler's docblock. This also denies an unauthenticated caller a stderr-spam
  // lever on the aggregator (loop GET /attachments/<random> -> one 502 log line each).
  it.each([
    ["502 SEND_FAILED", new SendFailedError("aggregate", "no route"), 502],
    ["503 CONNECTION_ERROR", new ConnectionError("whatsapp", "down"), 503],
    ["400 VALIDATION_ERROR", new ValidationError("imessage", "bad id"), 400],
    ["501 NOT_SUPPORTED", new NotSupportedError("whatsapp", "reads"), 501],
    [
      "500 server-fault VALIDATION_ERROR",
      new ValidationError("imessage", "bad row", { serverFault: true }),
      500,
    ],
  ])("answers %s without logging it", async (_label, error, status) => {
    const sink = vi.fn();
    const app = appThrowing(error, sink);
    const res = await request(app);
    expect(res.status).toBe(status);
    expect(sink).not.toHaveBeenCalled();
  });

  // Installing an onError replaces Hono's stock handler wholesale, and that handler has TWO branches
  // -- `if ("getResponse" in err)` before its console.error. Forwarding only the second turns any
  // middleware's deliberate HTTPException into an empty-body 500 plus a spurious "unhandled error"
  // line. Reachable the moment hono's own bodyLimit is used without a custom onError, or
  // basic-auth/bearer-auth/jwt is added.
  it("answers an HTTPException with its own response, and does not log it", async () => {
    const sink = vi.fn();
    const app = appThrowing(
      new HTTPException(429, { message: "slow down" }),
      sink,
    );
    const res = await request(app);
    expect(res.status).toBe(429);
    expect(await res.text()).toBe("slow down");
    expect(sink).not.toHaveBeenCalled();
  });

  // Hono's compose() catches at EVERY middleware frame as the throw unwinds, and each frame calls
  // onError again (compose.js: `catch (err) { res = await onError(err, context) }`). Measured
  // against hono 4.12.29 + @hono/zod-openapi: this real route re-enters 3 times, and 5 with two
  // extra app.use() frames. Without the guard, one exception writes one line per layer.
  it("logs ONCE per request even though compose re-enters onError at every layer", async () => {
    const sink = vi.fn();
    const app = new OpenAPIHono();
    app.openapi(getAttachmentRoute, () => {
      throw new Error("kaboom");
    });
    app.onError(createHttpErrorHandler({ name: "test-service", error: sink }));

    await expect(
      app.request(`/attachments/${makeAttachmentId("whatsapp", "abc")}`),
    ).rejects.toThrow("kaboom");

    expect(sink).toHaveBeenCalledTimes(1);
  });

  // Half of why the guard is keyed on the (Context, error) PAIR. Keyed on the error alone, a handler
  // rejecting with one memoised Error (a cached failure, a shared sentinel) would log only on the
  // first request it ever failed.
  it("logs again on the next request even when the SAME Error object is re-thrown", async () => {
    const sink = vi.fn();
    const boom = new Error("kaboom");
    const app = appThrowing(boom, sink);

    await expect(request(app)).rejects.toThrow("kaboom");
    await expect(request(app)).rejects.toThrow("kaboom");

    expect(sink).toHaveBeenCalledTimes(2);
  });

  // The other half. Keyed on the Context alone, a second DISTINCT error on the same request goes
  // unlogged -- and it is the second one that decides what the client actually receives, so the log
  // would name an error that never reached the client and stay silent about the one that did. The
  // wrapping middleware here is the shape any error-translating or tracing middleware would take.
  it("logs a SECOND, different error on the same request", async () => {
    const sink = vi.fn();
    const inner = new Error("handler blew up");
    const outer = new Error("middleware re-wrapped it");
    const app = new Hono();
    app.use("*", async (_c, next) => {
      try {
        await next();
      } catch {
        throw outer;
      }
    });
    app.get("/boom", () => {
      throw inner;
    });
    app.onError(createHttpErrorHandler({ name: "test-service", error: sink }));

    await expect(request(app)).rejects.toThrow("middleware re-wrapped it");

    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink.mock.calls.map((call) => call[1])).toEqual([inner, outer]);
  });

  // A logger that throws must not become the request's outcome: without the guard's try/catch the
  // sink's own failure unwinds INSTEAD of the real exception, discarding it entirely AND logging
  // nothing -- strictly worse than the pre-SPC-45 silence this replaced.
  it("survives a sink that throws, and still re-throws the original error", async () => {
    const boom = new Error("kaboom");
    const app = appThrowing(boom, () => {
      throw new Error("stderr is a closed pipe");
    });

    await expect(request(app)).rejects.toThrow("kaboom");
  });

  it("falls back to consoleErrorSink when no sink is injected", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = appThrowing(new Error("kaboom"), "default");
      await expect(request(app)).rejects.toThrow("kaboom");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  // Privacy, not formatting. c.req.path embeds branded ids whose native segment is the platform's
  // own identifier -- for WhatsApp, the counterparty's phone-number JID. Nothing reached the log
  // from this code path before SPC-45, so logging the concrete path would newly ship phone numbers
  // to stderr, one line per failure.
  it("logs the route PATTERN, never the concrete path or its ids", async () => {
    const sink = vi.fn();
    const app = new OpenAPIHono();
    app.openapi(getAttachmentRoute, () => {
      throw new Error("kaboom");
    });
    app.onError(createHttpErrorHandler({ name: "test-service", error: sink }));

    await expect(
      app.request(
        `/attachments/${makeAttachmentId("whatsapp", "33612345678@s.whatsapp.net")}`,
      ),
    ).rejects.toThrow("kaboom");

    const message = String(sink.mock.calls[0]?.[0]);
    expect(message).toContain("GET /attachments/:attachmentId");
    expect(message).not.toContain("33612345678");
  });
});
