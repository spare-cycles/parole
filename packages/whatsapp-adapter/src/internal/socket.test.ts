import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WAMessage } from "baileys";
import { describe, expect, it, vi } from "vitest";
import {
  createBaileysSocketFactory,
  createWhatsAppConnection,
  type RawWhatsAppSocket,
  type SocketFactory,
} from "./socket.js";

function makeFakeRawSocket(): {
  socket: RawWhatsAppSocket;
  emit: (event: string, payload: unknown) => void;
  emitNode: (event: string, node: unknown) => void;
  sendMessage: ReturnType<typeof vi.fn>;
  updateMediaMessage: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
} {
  const handlers = new Map<string, ((payload: unknown) => void)[]>();
  const nodeHandlers = new Map<string, ((node: unknown) => void)[]>();
  const sendMessage = vi.fn(async () => ({}));
  const updateMediaMessage = vi.fn(async (message: WAMessage) => message);
  const end = vi.fn(async () => {});
  const socket: RawWhatsAppSocket = {
    ev: {
      on: (event: string, handler: (payload: unknown) => void) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    },
    ws: {
      on: (event: string, handler: (node: unknown) => void) => {
        const list = nodeHandlers.get(event) ?? [];
        list.push(handler);
        nodeHandlers.set(event, list);
      },
    },
    sendMessage,
    groupMetadata: async (_jid: string) => ({
      subject: undefined,
      participants: [],
    }),
    updateMediaMessage,
    end,
  };
  return {
    socket,
    emit: (event, payload) => {
      for (const h of handlers.get(event) ?? []) {
        h(payload);
      }
    },
    emitNode: (event, node) => {
      for (const h of nodeHandlers.get(event) ?? []) {
        h(node);
      }
    },
    sendMessage,
    updateMediaMessage,
    end,
  };
}

describe("createWhatsAppConnection: event forwarding", () => {
  it("forwards messages.upsert events from the underlying raw socket", async () => {
    const fake = makeFakeRawSocket();
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);
    await connection.start();

    const received: unknown[] = [];
    connection.onEvent("messages.upsert", (payload) => received.push(payload));
    fake.emit("messages.upsert", {
      messages: [{ key: { id: "msg1" } }],
      type: "notify",
    });

    expect(received).toHaveLength(1);
  });

  it("sendMessage delegates to the current raw socket", async () => {
    const fake = makeFakeRawSocket();
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);
    await connection.start();
    await connection.sendMessage("123@s.whatsapp.net", { text: "hi" });
    expect(fake.sendMessage).toHaveBeenCalledWith("123@s.whatsapp.net", {
      text: "hi",
    });
  });
});

describe("createWhatsAppConnection: reconnection", () => {
  it("reconnects (calls the factory again) on a non-loggedOut disconnect, after a backoff delay", async () => {
    vi.useFakeTimers();
    try {
      const fake1 = makeFakeRawSocket();
      const fake2 = makeFakeRawSocket();
      const factory = vi
        .fn()
        .mockResolvedValueOnce(fake1.socket)
        .mockResolvedValueOnce(fake2.socket);
      const connection = createWhatsAppConnection(
        factory as unknown as SocketFactory,
      );
      await connection.start();

      const statusEvents: unknown[] = [];
      connection.onEvent("connection.update", (payload) =>
        statusEvents.push(payload),
      );
      fake1.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 428 } } },
      }); // connectionClosed-ish, not loggedOut

      // Not yet — the reconnect is backing off, not firing immediately.
      expect(factory).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);

      expect(factory).toHaveBeenCalledTimes(2);
      await connection.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not spawn a second reconnect attempt when another close event arrives during the backoff window", async () => {
    vi.useFakeTimers();
    try {
      const fake1 = makeFakeRawSocket();
      const fake2 = makeFakeRawSocket();
      const factory = vi
        .fn()
        .mockResolvedValueOnce(fake1.socket)
        .mockResolvedValueOnce(fake2.socket);
      const connection = createWhatsAppConnection(
        factory as unknown as SocketFactory,
      );
      await connection.start();

      const closePayload = {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 428 } } },
      };
      fake1.emit("connection.update", closePayload);
      fake1.emit("connection.update", closePayload); // duplicate, still within the backoff window

      await vi.advanceTimersByTimeAsync(1000);
      expect(factory).toHaveBeenCalledTimes(2); // exactly one reconnect, not two

      await connection.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps backing off (with a growing delay) across consecutive failed reconnect attempts, until one succeeds", async () => {
    vi.useFakeTimers();
    try {
      const fake1 = makeFakeRawSocket();
      const fake3 = makeFakeRawSocket();
      const factory = vi
        .fn()
        .mockResolvedValueOnce(fake1.socket) // initial connect
        .mockRejectedValueOnce(new Error("still down")) // 1st reconnect attempt: fails
        .mockRejectedValueOnce(new Error("still down")) // 2nd reconnect attempt: fails
        .mockResolvedValueOnce(fake3.socket); // 3rd reconnect attempt: succeeds
      const connection = createWhatsAppConnection(
        factory as unknown as SocketFactory,
      );
      await connection.start();

      fake1.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 428 } } },
      });

      await vi.advanceTimersByTimeAsync(1000); // 1st backoff (1000ms) -> fails
      expect(factory).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1999); // 2nd backoff is 2000ms: not quite there yet
      expect(factory).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1); // ...and now it fires
      expect(factory).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(4000); // 3rd backoff (4000ms) -> succeeds
      expect(factory).toHaveBeenCalledTimes(4);

      await connection.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop() during a pending backoff window cancels the scheduled reconnect", async () => {
    vi.useFakeTimers();
    try {
      const fake1 = makeFakeRawSocket();
      const factory = vi.fn().mockResolvedValueOnce(fake1.socket);
      const connection = createWhatsAppConnection(
        factory as unknown as SocketFactory,
      );
      await connection.start();

      fake1.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 428 } } },
      });
      await connection.stop(); // stopped mid-backoff, before the 1000ms delay elapses

      await vi.advanceTimersByTimeAsync(60_000); // well past any backoff delay
      expect(factory).toHaveBeenCalledTimes(1); // no reconnect ever fired
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createWhatsAppConnection: teardown", () => {
  it("stop() calls end() on the underlying raw socket to actually close the connection", async () => {
    const fake = makeFakeRawSocket();
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);
    await connection.start();

    await connection.stop();

    expect(fake.end).toHaveBeenCalledOnce();
  });

  it("a start() whose factory resolves after stop() has already completed does not leave a live, unclosed socket adopted", async () => {
    const fake = makeFakeRawSocket();
    let resolveFactory!: (socket: RawWhatsAppSocket) => void;
    const factory: SocketFactory = vi.fn(
      () =>
        new Promise<RawWhatsAppSocket>((resolve) => {
          resolveFactory = resolve;
        }),
    );
    const connection = createWhatsAppConnection(factory);
    const startPromise = connection.start(); // factory pending — currentSocket still null

    await connection.stop(); // stop() sees no currentSocket yet, so it has nothing to end()
    expect(fake.end).not.toHaveBeenCalled();

    resolveFactory(fake.socket); // the stale connect attempt finally resolves
    await startPromise;

    // The now-stopped connection must not have adopted the late socket — it should have been
    // closed immediately instead of leaking, and sendMessage() must still reject.
    expect(fake.end).toHaveBeenCalledOnce();
    await expect(
      connection.sendMessage("1@s.whatsapp.net", {}),
    ).rejects.toThrow();
  });

  it("stop() does not throw even if the underlying socket's end() rejects", async () => {
    const fake = makeFakeRawSocket();
    fake.end.mockRejectedValueOnce(new Error("already closed"));
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);
    await connection.start();

    await expect(connection.stop()).resolves.toBeUndefined();
  });
});

describe("createWhatsAppConnection: auth required", () => {
  it("does NOT reconnect on a loggedOut disconnect, and reports authRequired", async () => {
    const { DisconnectReason } = await import("baileys");
    const fake1 = makeFakeRawSocket();
    const factory = vi.fn().mockResolvedValueOnce(fake1.socket);
    const connection = createWhatsAppConnection(
      factory as unknown as SocketFactory,
    );
    await connection.start();

    const statusEvents: Array<{ connection?: string; authRequired?: boolean }> =
      [];
    connection.onEvent("connection.update", (payload) =>
      statusEvents.push(
        payload as { connection?: string; authRequired?: boolean },
      ),
    );
    fake1.emit("connection.update", {
      connection: "close",
      lastDisconnect: {
        error: { output: { statusCode: DisconnectReason.loggedOut } },
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(factory).toHaveBeenCalledTimes(1); // no reconnect attempt
    expect(statusEvents.some((e) => e.authRequired)).toBe(true);
    await connection.stop();
  });
});

describe("createWhatsAppConnection: lifecycle", () => {
  it("start() resolves (does not throw/reject) even when the socket factory itself fails, and dispatches an error connection.update instead", async () => {
    const factory: SocketFactory = vi.fn(() =>
      Promise.reject(new Error("ECONNREFUSED")),
    );
    const connection = createWhatsAppConnection(factory);
    const updates: unknown[] = [];
    connection.onEvent("connection.update", (payload) => updates.push(payload));

    await expect(connection.start()).resolves.toBeUndefined();
    expect(updates).toHaveLength(1);
    expect((updates[0] as { error?: boolean; detail?: string }).error).toBe(
      true,
    );
    expect(
      (updates[0] as { error?: boolean; detail?: string }).detail,
    ).toContain("ECONNREFUSED");
  });

  it("stop() dispatches a disconnected connection.update", async () => {
    const fake = makeFakeRawSocket();
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);
    await connection.start();
    const updates: unknown[] = [];
    connection.onEvent("connection.update", (payload) => updates.push(payload));

    await connection.stop();

    expect(updates).toHaveLength(1);
    expect((updates[0] as { disconnected?: boolean }).disconnected).toBe(true);
  });
});

describe("createWhatsAppConnection: raw protocol nodes", () => {
  it("forwards a raw node to an onNode listener", async () => {
    const fake = makeFakeRawSocket();
    const connection = createWhatsAppConnection(async () => fake.socket);
    const seen: unknown[] = [];
    connection.onNode("CB:ib,,offline_preview", (node) => {
      seen.push(node);
    });
    await connection.start();

    fake.emitNode("CB:ib,,offline_preview", { tag: "ib", content: [] });

    expect(seen).toHaveLength(1);
    await connection.stop();
  });

  it("re-registers node listeners on the socket a reconnect produces", async () => {
    vi.useFakeTimers();
    try {
      const first = makeFakeRawSocket();
      const second = makeFakeRawSocket();
      const sockets = [first.socket, second.socket];
      let handed = 0;
      const factory: SocketFactory = async () => {
        const socket = sockets[handed];
        handed += 1;
        if (!socket) throw new Error("factory called more times than expected");
        return socket;
      };
      const connection = createWhatsAppConnection(factory);
      const seen: unknown[] = [];
      connection.onNode("CB:ib,,offline_preview", (node) => {
        seen.push(node);
      });
      await connection.start();

      // Kill the first socket. 428 is not loggedOut (401), so the connection reconnects.
      first.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 428 } } },
      });
      await vi.advanceTimersByTimeAsync(1000);

      // The SECOND socket's nodes must reach the same listener. If node listeners were registered
      // once against the connection instead of per socket, this would see nothing — and the
      // truncation detector would go permanently deaf after the first reconnect.
      second.emitNode("CB:ib,,offline_preview", { tag: "ib", content: [] });

      expect(seen).toHaveLength(1);
      await connection.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createBaileysSocketFactory socket config overrides", () => {
  it("passes waWebSocketUrl through to makeWASocket when provided", async () => {
    const authDir = mkdtempSync(join(tmpdir(), "whatsapp-auth-override-"));
    try {
      const factory = createBaileysSocketFactory(authDir, {
        waWebSocketUrl: "ws://127.0.0.1:1",
      });
      // makeWASocket itself is the real Baileys function; we only assert the factory doesn't
      // throw and returns a socket-shaped object with waWebSocketUrl accepted -- a full
      // connection assertion belongs to the subprocess manual test (Task 3), not this unit test.
      const socket = await factory();
      expect(socket).toBeDefined();
      await socket.end(undefined);
    } finally {
      rmSync(authDir, { recursive: true, force: true });
    }
  });
});

describe("createWhatsAppConnection: media reupload", () => {
  it("updateMediaMessage delegates to the current raw socket", async () => {
    const fake = makeFakeRawSocket();
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);
    await connection.start();

    const message: WAMessage = {
      key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
      message: { imageMessage: { mediaKey: new Uint8Array([1]) } },
    };
    await connection.updateMediaMessage(message);

    expect(fake.updateMediaMessage).toHaveBeenCalledWith(message);
  });

  it("updateMediaMessage rejects when the connection hasn't been started", async () => {
    const fake = makeFakeRawSocket();
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);

    const message: WAMessage = {
      key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
      message: {},
    };
    await expect(connection.updateMediaMessage(message)).rejects.toThrow(
      "WhatsApp connection not started",
    );
  });
});
