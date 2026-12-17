import {
  ConnectionError,
  SendFailedError,
  ValidationError,
} from "@parole/standard";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AggregatorBackendConfig } from "./aggregatorBackend.js";

const { mockPool, PoolCtor } = vi.hoisted(() => {
  const mockPool = {
    query: vi.fn(async (_query: unknown, _params?: unknown[]) => ({
      rows: [] as unknown[],
    })),
  };
  return { mockPool, PoolCtor: vi.fn(() => mockPool) };
});
// drizzle-orm's node-postgres driver does `import pg from "pg"` then `new pg.Pool(...)` -- the
// mock factory needs a `default` key too, or that default-import binding falls through to the
// real `pg` package. See vitest.config.ts's server.deps.inline comment for the other half of why
// this interception works at all (drizzle-orm itself must also be inlined).
vi.mock("pg", () => ({ Pool: PoolCtor, default: { Pool: PoolCtor } }));

// ingestEvent()'s persistence step. Mocked so the SPC-43 tests below are about the
// subscribe/broadcast contract alone -- what applyStandardEvent itself writes has its own suite in
// ingestion/upsert.test.ts, and re-asserting it here would just couple these tests to the schema.
const { applyStandardEvent } = vi.hoisted(() => ({
  applyStandardEvent: vi.fn(async () => undefined),
}));
vi.mock("./ingestion/upsert.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ingestion/upsert.js")>();
  return { ...actual, applyStandardEvent };
});

// ingestEvent takes applyStandardEvent's deps and passes them straight through, so with that
// mocked there is nothing here for the tests to satisfy beyond the type.
const upsertDeps = () => ({}) as never;

const { AggregatorBackend } = await import("./aggregatorBackend.js");
const { createDb } = await import("./db.js");

beforeEach(() => {
  vi.clearAllMocks();
});

function makeDeps(overrides: Partial<AggregatorBackendConfig> = {}) {
  const db = createDb("postgres://localhost/test");
  const s3 = {
    upload: vi.fn(async () => undefined),
    fetch: vi.fn(async () => null),
    delete: vi.fn(async () => undefined),
  };
  const routes = [
    { platform: "imessage", baseUrl: "http://imessage.local" },
    { platform: "whatsapp", baseUrl: "http://whatsapp.local" },
  ];
  return { db, s3, routes, ...overrides };
}

// Drizzle's node-postgres driver queries with rowMode: "array" (confirmed empirically -- not
// documented anywhere, and .toSQL() alone never reveals it since it doesn't execute anything), so
// a mocked pool response's rows must be positional arrays, not keyed objects. The read paths that
// used to be mocked here (listChats, history, search) run against a real Postgres in
// channelsThreads.pglite.test.ts instead: their SQL is now a keyset comparison and a join, which
// a positional mock cannot meaningfully check.
function attachmentWithS3RowArray(row: {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number | null;
  s3Key: string | null;
  messageId: string;
}) {
  return [
    row.id,
    row.filename,
    row.mimeType,
    row.sizeBytes,
    row.s3Key,
    row.messageId,
  ];
}

describe("AggregatorBackend.send", () => {
  it("proxies to the adapter resolved from the chatId's platform prefix, validating the response", async () => {
    const { db, s3, routes } = makeDeps();
    const sentMessage = {
      kind: "regular",
      mentions: [],
      id: "whatsapp:msg:1",
      chatId: "whatsapp:chat:1@s.whatsapp.net",
      senderId: "whatsapp:jid:self",
      text: "hi",
      attachments: [],
      sentAt: "2026-07-12T00:00:00.000Z",
      platform: "whatsapp",
    };
    // Typed with the real two-arg fetch() call shape (url, init) so that `fetchMock.mock.calls[0]`
    // below is typed as a two-element tuple instead of `[]` -- a bare `vi.fn(async () => ...)`
    // infers a zero-param signature from its own (unused) body, which then makes indexing into
    // the recorded call args a type error.
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify(sentMessage), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });
    const result = await backend.send({
      target: { in: "chat", chatId: "whatsapp:chat:1@s.whatsapp.net" },
      text: "hi",
      attachments: [],
    } as never);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://whatsapp.local/messages",
      expect.objectContaining({ method: "POST" }),
    );
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.body).toBeInstanceOf(FormData);
    const body = init?.body;
    if (!(body instanceof FormData)) {
      throw new Error("expected FormData body");
    }
    expect(body.get("chatId")).toBe("whatsapp:chat:1@s.whatsapp.net");
    expect(body.get("text")).toBe("hi");
    expect(body.getAll("attachments")).toHaveLength(0);
    expect(result).toEqual(sentMessage);
    vi.unstubAllGlobals();
  });

  it("rebuilds the multipart body with the attachment included", async () => {
    const { db, s3, routes } = makeDeps();
    const sentMessage = {
      kind: "regular",
      mentions: [],
      id: "whatsapp:msg:1",
      chatId: "whatsapp:chat:1@s.whatsapp.net",
      senderId: "whatsapp:jid:self",
      text: "hi",
      attachments: [],
      sentAt: "2026-07-12T00:00:00.000Z",
      platform: "whatsapp",
    };
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify(sentMessage), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });
    await backend.send({
      target: { in: "chat", chatId: "whatsapp:chat:1@s.whatsapp.net" },
      text: "hi",
      attachments: [
        {
          filename: "photo.jpg",
          mimeType: "image/jpeg",
          data: Buffer.from("bytes"),
        },
      ],
    } as never);
    const init = fetchMock.mock.calls[0]?.[1];
    const body = init?.body;
    if (!(body instanceof FormData)) {
      throw new Error("expected FormData body");
    }
    expect(body.getAll("attachments")).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it("throws when the adapter's response doesn't validate as a Message", async () => {
    const { db, s3, routes } = makeDeps();
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "whatsapp:msg:1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });
    await expect(
      backend.send({
        target: { in: "chat", chatId: "whatsapp:chat:1@s.whatsapp.net" },
        text: "hi",
        attachments: [],
      } as never),
    ).rejects.toThrow();
    vi.unstubAllGlobals();
  });

  it("throws SendFailedError when no route matches the chatId's platform", async () => {
    const { db, s3, routes } = makeDeps();
    const backend = new AggregatorBackend({ db, s3, routes });
    await expect(
      backend.send({
        target: { in: "chat", chatId: "discord:chat:1" },
        text: "hi",
        attachments: [],
      } as never),
    ).rejects.toBeInstanceOf(SendFailedError);
  });

  it("throws ConnectionError when the owning adapter is unreachable (fetch rejects)", async () => {
    const { db, s3, routes } = makeDeps();
    const fetchMock = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });
    await expect(
      backend.send({
        target: { in: "chat", chatId: "whatsapp:chat:1@s.whatsapp.net" },
        text: "hi",
        attachments: [],
      } as never),
    ).rejects.toBeInstanceOf(ConnectionError);
    vi.unstubAllGlobals();
  });

  it("surfaces the adapter's own 400 as a ValidationError carrying its message, instead of flattening it to a 502", async () => {
    const { db, s3, routes } = makeDeps();
    const errorBody = {
      code: "VALIDATION_ERROR",
      platform: "imessage",
      message: "Unknown chatId: imessage:chat:bogus",
    };
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify(errorBody), { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });
    const error = await backend
      .send({
        target: { in: "chat", chatId: "whatsapp:chat:1@s.whatsapp.net" },
        text: "hi",
        attachments: [],
      } as never)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toHaveProperty(
      "message",
      "Unknown chatId: imessage:chat:bogus",
    );
    vi.unstubAllGlobals();
  });

  it("throws SendFailedError when the adapter returns a 500", async () => {
    const { db, s3, routes } = makeDeps();
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ message: "boom" }), { status: 500 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });
    await expect(
      backend.send({
        target: { in: "chat", chatId: "whatsapp:chat:1@s.whatsapp.net" },
        text: "hi",
        attachments: [],
      } as never),
    ).rejects.toBeInstanceOf(SendFailedError);
    vi.unstubAllGlobals();
  });
});

describe("AggregatorBackend.getAttachment", () => {
  it("falls back to the origin adapter when s3Key is still null", async () => {
    const { db, s3, routes } = makeDeps();
    mockPool.query.mockResolvedValueOnce({
      rows: [
        attachmentWithS3RowArray({
          id: "whatsapp:att:IMG1",
          filename: "IMG1.jpeg",
          mimeType: "image/jpeg",
          sizeBytes: 5,
          s3Key: null,
          messageId: "whatsapp:msg:IMG1",
        }),
      ],
    });
    const fetchMock = vi.fn(
      async () =>
        new Response(Buffer.from("bytes"), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });
    const result = await backend.getAttachment("whatsapp:att:IMG1");
    expect(result.data).toEqual(Buffer.from("bytes"));
    vi.unstubAllGlobals();
  });
});

// SPC-43. watch()/ingestEvent() are the aggregator's entire reason for exposing /events -- the
// mechanism that turns a persisted StandardEvent into something a live WebSocket client sees -- and
// neither was called by any test: server.test.ts replaces the whole backend with `watch: vi.fn()`.
// applyStandardEvent is mocked here so these tests are about the subscribe/broadcast contract; the
// persistence it performs has its own suite in ingestion/upsert.test.ts.
describe("AggregatorBackend.watch / ingestEvent (SPC-43)", () => {
  const anEvent = (eventId: string, overrides: Record<string, unknown> = {}) =>
    ({
      eventId,
      platform: "whatsapp",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "message.created",
      chatId: "whatsapp:chat:1@s.whatsapp.net",
      message: {},
      ...overrides,
    }) as never;

  it("delivers an ingested event to a subscriber", async () => {
    const backend = new AggregatorBackend(makeDeps() as never);
    const received: unknown[] = [];
    backend.watch((event) => received.push(event));

    const event = anEvent("e1");
    await backend.ingestEvent(upsertDeps(), event);

    expect(received).toEqual([event]);
  });

  // The ordering is the contract, not an implementation detail: a client that receives an event and
  // immediately re-reads /chats or /history over REST must not be able to beat the write that
  // event describes. Broadcasting first would make that race real and intermittent.
  it("persists BEFORE it broadcasts", async () => {
    const backend = new AggregatorBackend(makeDeps() as never);
    const order: string[] = [];
    applyStandardEvent.mockImplementationOnce(async () => {
      order.push("persist");
    });
    backend.watch(() => order.push("broadcast"));

    await backend.ingestEvent(upsertDeps(), anEvent("e1"));

    expect(order).toEqual(["persist", "broadcast"]);
  });

  it("fans one event out to every subscriber", async () => {
    const backend = new AggregatorBackend(makeDeps() as never);
    const first = vi.fn();
    const second = vi.fn();
    backend.watch(first);
    backend.watch(second);

    await backend.ingestEvent(upsertDeps(), anEvent("e1"));

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  // watch() returns an unsubscribe for JUST that listener -- server.ts calls it from the socket's
  // own onClose, so a client disconnecting must not cost every other client its stream.
  it("unsubscribes only the listener whose handle was called", async () => {
    const backend = new AggregatorBackend(makeDeps() as never);
    const leaving = vi.fn();
    const staying = vi.fn();
    const unsubscribe = backend.watch(leaving);
    backend.watch(staying);

    unsubscribe();
    await backend.ingestEvent(upsertDeps(), anEvent("e1"));

    expect(leaving).not.toHaveBeenCalled();
    expect(staying).toHaveBeenCalledTimes(1);
  });

  // typing/presence/connection.status are live-only: applyStandardEvent deliberately persists
  // nothing for them (upsert.ts's `return` arm). They must still reach subscribers -- rebroadcast is
  // unconditional on purpose, and gating it on "was anything written" would silently delete this
  // entire class of event from the stream.
  it("rebroadcasts a live-only event type that persists nothing", async () => {
    const backend = new AggregatorBackend(makeDeps() as never);
    const subscriber = vi.fn();
    backend.watch(subscriber);

    const typing = anEvent("e1", {
      type: "typing.started",
      participantId: "whatsapp:jid:1@s.whatsapp.net",
      message: undefined,
    });
    await backend.ingestEvent(upsertDeps(), typing);

    expect(subscriber).toHaveBeenCalledWith(typing);
  });

  // A failed write must not be reported to clients as if it had happened: the rejection propagates
  // to queueConsumer, which nacks the delivery onto the retry queue (SPC-16). Broadcasting anyway
  // would announce an event the database never took.
  it("does not broadcast when persistence fails", async () => {
    const backend = new AggregatorBackend(makeDeps() as never);
    const subscriber = vi.fn();
    backend.watch(subscriber);
    applyStandardEvent.mockRejectedValueOnce(new Error("FK violation"));

    await expect(
      backend.ingestEvent(upsertDeps(), anEvent("e1")),
    ).rejects.toThrow("FK violation");
    expect(subscriber).not.toHaveBeenCalled();
  });
});

// SPC-49. getAttachment has four outcomes and only one was covered -- including both of its throw
// conditions, and the S3 hit, which is the ONLY path that does not touch the network at all.
describe("AggregatorBackend.getAttachment branches (SPC-49)", () => {
  const attachmentRow = (s3Key: string | null) =>
    attachmentWithS3RowArray({
      id: "whatsapp:att:IMG1",
      filename: "IMG1.jpeg",
      mimeType: "image/jpeg",
      sizeBytes: 5,
      s3Key,
      messageId: "whatsapp:msg:IMG1",
    });

  it("throws when no row matches the attachmentId", async () => {
    const { db, s3, routes } = makeDeps();
    mockPool.query.mockResolvedValueOnce({ rows: [] });
    const backend = new AggregatorBackend({ db, s3, routes });
    await expect(
      backend.getAttachment("whatsapp:att:nope"),
    ).rejects.toBeInstanceOf(SendFailedError);
  });

  it("serves from S3 when s3Key is set, without touching the origin adapter", async () => {
    const { db, s3, routes } = makeDeps();
    s3.fetch = vi.fn(async () => ({
      data: Buffer.from("s3-bytes"),
      mimeType: "image/jpeg",
    }));
    mockPool.query.mockResolvedValueOnce({ rows: [attachmentRow("key/1")] });
    // Stubbed to prove a negative: if the S3 branch ever falls through, this records the call
    // rather than silently making a real request.
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });

    const result = await backend.getAttachment("whatsapp:att:IMG1");

    expect(result.data).toEqual(Buffer.from("s3-bytes"));
    expect(result.filename).toBe("IMG1.jpeg");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  // s3Key set but the object missing: the code deliberately falls THROUGH to the adapter rather
  // than trusting the row. A stale/incomplete upload must not become a hard failure while the
  // origin still has the bytes.
  it("falls back to the adapter when s3Key is set but the object is gone", async () => {
    const { db, s3, routes } = makeDeps();
    s3.fetch = vi.fn(async () => null);
    mockPool.query.mockResolvedValueOnce({ rows: [attachmentRow("key/1")] });
    const fetchMock = vi.fn(
      async () =>
        new Response(Buffer.from("origin-bytes"), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const backend = new AggregatorBackend({ db, s3, routes });

    const result = await backend.getAttachment("whatsapp:att:IMG1");

    expect(result.data).toEqual(Buffer.from("origin-bytes"));
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("throws when the owning message's platform has no configured route", async () => {
    const { db, s3 } = makeDeps();
    mockPool.query.mockResolvedValueOnce({ rows: [attachmentRow(null)] });
    // whatsapp deliberately absent: the row's messageId is whatsapp:msg:IMG1.
    const backend = new AggregatorBackend({
      db,
      s3,
      routes: [{ platform: "imessage", baseUrl: "http://imessage.local" }],
    });
    await expect(
      backend.getAttachment("whatsapp:att:IMG1"),
    ).rejects.toBeInstanceOf(SendFailedError);
  });

  it("throws when the origin adapter answers non-200", async () => {
    const { db, s3, routes } = makeDeps();
    mockPool.query.mockResolvedValueOnce({ rows: [attachmentRow(null)] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const backend = new AggregatorBackend({ db, s3, routes });
    await expect(
      backend.getAttachment("whatsapp:att:IMG1"),
    ).rejects.toBeInstanceOf(SendFailedError);
    vi.unstubAllGlobals();
  });
});

// SPC-49. getCapabilities fans out with Promise.all and NO per-route try/catch, so one unreachable
// adapter fails the whole call. These tests pin that as it stands today rather than quietly fixing
// it: serverSubprocess.manual.test.ts already documents the behaviour and works around it by
// probing GET /chats instead of GET /capabilities for readiness. Making it per-adapter-tolerant is
// a real design decision (a partial union silently under-reports what the fleet can do), so it
// should land as a visible change against a test that says what the old behaviour was.
describe("AggregatorBackend.getCapabilities (SPC-49)", () => {
  const caps = (platform: string, overrides: Record<string, boolean> = {}) => ({
    platform,
    operations: {
      send: true,
      listChats: false,
      history: false,
      search: false,
      getAttachment: true,
      ...overrides,
    },
    events: {
      messageCreated: true,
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
  });

  it("unions the operations reported by every adapter", async () => {
    const { db, s3, routes } = makeDeps();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(
          url.includes("imessage")
            ? caps("imessage", { listChats: true, history: true })
            : caps("whatsapp"),
        ),
      ),
    );
    const backend = new AggregatorBackend({ db, s3, routes });

    const union = await backend.getCapabilities();

    expect(union.platform).toBe("aggregate");
    // listChats is true because iMessage has it, even though WhatsApp does not -- the union is
    // "what the fleet can do", not "what every member can do".
    expect(union.operations.listChats).toBe(true);
    expect(union.operations.search).toBe(false);
    vi.unstubAllGlobals();
  });

  it("rejects the WHOLE call when a single adapter is unreachable (today's behaviour)", async () => {
    const { db, s3, routes } = makeDeps();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("whatsapp")) throw new Error("ECONNREFUSED");
        return Response.json(caps("imessage"));
      }),
    );
    const backend = new AggregatorBackend({ db, s3, routes });

    await expect(backend.getCapabilities()).rejects.toThrow("ECONNREFUSED");
    vi.unstubAllGlobals();
  });

  it("rejects when an adapter answers non-200", async () => {
    const { db, s3, routes } = makeDeps();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 500 })),
    );
    const backend = new AggregatorBackend({ db, s3, routes });

    await expect(backend.getCapabilities()).rejects.toThrow("returned 500");
    vi.unstubAllGlobals();
  });

  // Validate-don't-trust: this crosses a process boundary, and Response.json() is typed unknown.
  // A malformed adapter response must fail here rather than propagate a half-built capabilities
  // object to whoever reads GET /capabilities.
  it("rejects an adapter response that does not match the schema", async () => {
    const { db, s3, routes } = makeDeps();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ platform: "imessage" })),
    );
    const backend = new AggregatorBackend({ db, s3, routes });

    await expect(backend.getCapabilities()).rejects.toThrow();
    vi.unstubAllGlobals();
  });
});
