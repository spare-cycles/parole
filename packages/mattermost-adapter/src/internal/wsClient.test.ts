import { describe, expect, it, vi } from "vitest";
import { createFakeSocketFactory } from "../testing/index.js";
import { MattermostWsClient, type WsClientListener } from "./wsClient.js";

function setup() {
  const { factory, sockets } = createFakeSocketFactory();
  const connected: boolean[] = [];
  const events: string[] = [];
  const listener: WsClientListener = {
    onConnected: (resumed) => connected.push(resumed),
    onDisconnected: () => events.push("down"),
    onEvent: (frame) => events.push(frame.event),
    onUnparsable: () => events.push("unparsable"),
  };
  const client = new MattermostWsClient({
    baseUrl: "https://mm.test",
    token: "tok",
    factory,
    listener,
  });
  return { client, sockets, connected, events };
}

const hello = (connectionId: string, seq: number) =>
  JSON.stringify({
    event: "hello",
    data: { connection_id: connectionId },
    broadcast: {},
    seq,
  });

describe("MattermostWsClient", () => {
  it("connects with the Bearer header and no resume params the first time", () => {
    const { client, sockets } = setup();
    client.start();
    expect(sockets[0]?.url).toBe("wss://mm.test/api/v4/websocket");
    expect(sockets[0]?.headers).toEqual({ Authorization: "Bearer tok" });
    client.stop();
  });

  it("reconnects with connection_id and the next sequence number, and reports a resume", async () => {
    vi.useFakeTimers();
    try {
      const { client, sockets, connected, events } = setup();
      client.start();
      sockets[0]?.receive(hello("conn1", 0));
      sockets[0]?.receive(
        JSON.stringify({ event: "posted", data: {}, broadcast: {}, seq: 1 }),
      );
      sockets[0]?.drop();
      await vi.advanceTimersByTimeAsync(1000);
      expect(sockets[1]?.url).toBe(
        "wss://mm.test/api/v4/websocket?connection_id=conn1&sequence_number=2",
      );
      sockets[1]?.receive(hello("conn1", 0));
      sockets[1]?.receive(hello("conn2", 0));
      expect(connected).toEqual([false, true, false]);
      expect(events).toEqual(["hello", "posted", "down", "hello", "hello"]);
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports unparsable frames and keeps going", () => {
    const { client, sockets, events } = setup();
    client.start();
    sockets[0]?.receive("{nope");
    sockets[0]?.receive(JSON.stringify({ status: "OK", seq_reply: 1 }));
    expect(events).toEqual(["unparsable"]);
    client.stop();
  });

  it("does not reconnect after stop", async () => {
    vi.useFakeTimers();
    try {
      const { client, sockets } = setup();
      client.start();
      client.stop();
      sockets[0]?.drop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sockets).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
