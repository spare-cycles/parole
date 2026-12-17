import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createSocketModeClient, type SocketLike } from "./socketMode.js";

class FakeSocket extends EventEmitter implements SocketLike {
  sent: string[] = [];
  closed = false;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.emit("close");
  }
  frame(value: unknown): void {
    this.emit("message", { toString: () => JSON.stringify(value) });
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(onEventsApi: (payload: unknown) => Promise<void>) {
  const sockets: FakeSocket[] = [];
  const states: string[] = [];
  const errors: string[] = [];
  const client = createSocketModeClient({
    openUrl: async () => `wss://fake/${sockets.length}`,
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.frame({ type: "hello" }));
      return socket;
    },
    onEventsApi,
    onState: (s) => states.push(s),
    error: (m) => errors.push(m),
  });
  return { client, sockets, states, errors };
}

describe("createSocketModeClient", () => {
  it("acknowledges an envelope only after the handler resolved", async () => {
    let release: () => void = () => undefined;
    const { client, sockets } = setup(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await client.start();
    sockets[0]?.frame({
      type: "events_api",
      envelope_id: "e1",
      payload: { x: 1 },
    });
    await flush();
    expect(sockets[0]?.sent).toEqual([]);
    release();
    await flush();
    expect(sockets[0]?.sent).toEqual([JSON.stringify({ envelope_id: "e1" })]);
    await client.stop();
  });

  it("does not acknowledge when the handler rejects", async () => {
    const { client, sockets, errors } = setup(async () => {
      throw new Error("broker down");
    });
    await client.start();
    sockets[0]?.frame({ type: "events_api", envelope_id: "e2", payload: {} });
    await flush();
    expect(sockets[0]?.sent).toEqual([]);
    expect(errors).toContain("slack-adapter: event not acknowledged");
    await client.stop();
  });

  it("opens the replacement before closing the old socket on a disconnect envelope", async () => {
    const { client, sockets } = setup(async () => undefined);
    await client.start();
    sockets[0]?.frame({ type: "disconnect", reason: "refresh_requested" });
    await flush();
    await flush();
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.closed).toBe(true);
    expect(sockets[1]?.closed).toBe(false);
    await client.stop();
    expect(sockets[1]?.closed).toBe(true);
  });
});
