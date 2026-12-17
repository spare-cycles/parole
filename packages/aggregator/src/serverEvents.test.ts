import { serve } from "@hono/node-server";
import type { StandardEvent } from "@parole/standard";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
// biome-ignore lint/style/noRestrictedImports: server.test.ts's sibling -- it exercises createApp against the package's own real Backend, which is the entire point of this file.
import { AggregatorBackend } from "./internal/aggregatorBackend.js";
import { createApp } from "./server.js";
import { Service } from "./service.js";

// SPC-43. serverShutdown.test.ts boots a real HTTP+WS stack but registers its own trivial
// `upgradeWebSocket(() => ({}))` handler, so createApp's ACTUAL /events handler -- its cursors
// refusal, its 1008 close, and the service.subscribe -> ws.send wiring -- was never executed by
// anything. This file boots the real app instead, over real sockets, and drives the real
// AggregatorBackend through it.
//
// The events used here are `typing.started`: applyStandardEvent deliberately persists nothing for
// the live-only types (upsert.ts's bare `return` arm), so the real backend can run against a db
// that is never touched. Everything about the delivery path is real.

const WS_CLOSE_POLICY_VIOLATION = 1008;

interface Booted {
  port: number;
  backend: AggregatorBackend;
  wss: WebSocketServer;
  close: () => Promise<void>;
}

const booted: Booted[] = [];

async function bootAggregator(): Promise<Booted> {
  const backend = new AggregatorBackend({
    db: {} as never, // never reached: see the file header
    s3: {} as never,
    routes: [],
  });
  const app = createApp(new Service(backend));
  const wss = new WebSocketServer({ noServer: true });

  let announcePort: (port: number) => void = () => undefined;
  const listening = new Promise<number>((resolve) => {
    announcePort = resolve;
  });
  // port 0 = an ephemeral port the OS picks, so parallel test files never collide.
  const server = serve(
    { fetch: app.fetch, port: 0, websocket: { server: wss } },
    (info) => {
      announcePort(info.port);
    },
  );

  const instance: Booted = {
    port: await listening,
    backend,
    wss,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
  booted.push(instance);
  return instance;
}

afterEach(async () => {
  await Promise.all(booted.splice(0).map((instance) => instance.close()));
});

function connect(port: number, query = ""): Promise<WebSocket> {
  const client = new WebSocket(`ws://127.0.0.1:${port}/events${query}`);
  return new Promise((resolve, reject) => {
    client.once("open", () => {
      resolve(client);
    });
    client.once("error", reject);
  });
}

function nextMessage(client: WebSocket): Promise<unknown> {
  return new Promise((resolve) => {
    client.once("message", (data) => {
      resolve(JSON.parse(String(data)));
    });
  });
}

function nextClose(client: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    client.once("close", (code) => {
      resolve(code);
    });
  });
}

// The server's own view of a disconnect is what /events keys its unsubscribe off, and it lands
// strictly after the client's. Polling `wss.clients` is how a test waits for THAT, rather than for
// the client's close event, which proves nothing about the subscriber set.
async function waitForClientCount(
  wss: WebSocketServer,
  expected: number,
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (wss.clients.size === expected) return;
    // biome-ignore lint/performance/noAwaitInLoops: polling a server-side transition is sequential by definition.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(
    `expected ${expected} ws clients, still ${wss.clients.size} after 1s`,
  );
}

function typingEvent(eventId: string): StandardEvent {
  return {
    eventId,
    platform: "whatsapp",
    occurredAt: "2026-07-12T00:00:00.000Z",
    type: "typing.started",
    chatId: "whatsapp:chat:1@s.whatsapp.net",
    participantId: "whatsapp:jid:1@s.whatsapp.net",
  } as never;
}

describe("aggregator /events, against real sockets (SPC-43)", () => {
  it("delivers an ingested event to a connected client as JSON", async () => {
    const { port, backend } = await bootAggregator();
    const client = await connect(port);
    const received = nextMessage(client);

    const event = typingEvent("e1");
    await backend.ingestEvent({} as never, event);

    expect(await received).toEqual(event);
  });

  // SPC-55. /events is live-only, so a `cursors` param is refused rather than accepted-and-ignored.
  // Both shapes are refused identically -- well-formed JSON is exactly the case that used to be
  // accepted, which is the one that silently lost a resuming client every event between its cursor
  // and now. The 1008 (rather than a throw inside the handler) is what stops the client sitting
  // connected-but-unsubscribed, waiting forever for events that will never come.
  it.each([
    ["malformed JSON", "?cursors=not-json"],
    [
      "well-formed JSON",
      `?cursors=${encodeURIComponent('{"whatsapp":"123"}')}`,
    ],
    ["empty", "?cursors="],
  ])("closes with 1008 when a cursors query param is present (%s)", async (_label, query) => {
    const { port } = await bootAggregator();
    const client = await connect(port, query);

    expect(await nextClose(client)).toBe(WS_CLOSE_POLICY_VIOLATION);
  });

  // ...and having closed, it must NOT have subscribed. Otherwise every rejected connection would
  // leak a listener that outlives its socket, since onClose's unsubscribe was never armed.
  it("does not subscribe a client it rejected for supplying cursors", async () => {
    const { port, backend, wss } = await bootAggregator();
    const rejected = await connect(port, "?cursors=%7Bnope");
    await nextClose(rejected);
    await waitForClientCount(wss, 0);

    const healthy = await connect(port);
    const received = nextMessage(healthy);
    await backend.ingestEvent({} as never, typingEvent("e1"));

    // The rejected socket is gone; if it had left a live subscriber behind, ws.send on a closed
    // socket is a silent no-op in ws 8.21.0 -- so the only honest assertion is that the healthy
    // client still gets exactly what it should.
    expect(await received).toEqual(typingEvent("e1"));
  });

  // An unrelated query param is not a resume attempt, so it must NOT be swept up by the refusal:
  // the gate keys on `cursors` specifically, not on "the client sent a query string".
  it("still accepts a connection carrying some other query param", async () => {
    const { port, backend } = await bootAggregator();
    const client = await connect(port, "?client=smoke-test");
    const received = nextMessage(client);

    await backend.ingestEvent({} as never, typingEvent("e1"));

    expect(await received).toEqual(typingEvent("e1"));
  });

  // onClose -> unsubscribe(), for that client only. A disconnect must not cost the others their
  // stream -- which is the failure a shared/global unsubscribe would produce, and one that no unit
  // test of watch() alone can see, because it only appears once the socket lifecycle is real.
  it("unsubscribes a departing client without disturbing the ones still connected", async () => {
    const { port, backend, wss } = await bootAggregator();
    const leaving = await connect(port);
    const staying = await connect(port);
    const leavingMessages: unknown[] = [];
    leaving.on("message", (data) => leavingMessages.push(String(data)));

    leaving.close();
    await waitForClientCount(wss, 1);

    const received = nextMessage(staying);
    await backend.ingestEvent({} as never, typingEvent("e1"));

    expect(await received).toEqual(typingEvent("e1"));
    expect(leavingMessages).toEqual([]);
  });
});
