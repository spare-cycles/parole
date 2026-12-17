import process from "node:process";
import {
  CLOSE_FLUSH_TIMEOUT_MS,
  chatIdOf,
  MIN_TEARDOWN_HEADROOM_MS,
  type StandardEvent,
} from "@parole/standard";
import type { WAMessage } from "baileys";
import { describe, expect, it, vi } from "vitest";
import { CHAIN_FLUSH_TIMEOUT_MS, EventBridge } from "./eventBridge.js";
import type { WhatsAppConnection } from "./socket.js";

// EventBridge now eagerly downloads-and-caches an attachment (via cacheWaAttachment) as its
// message arrives, before broadcasting. Mock that so tests never touch a real WhatsApp CDN; the
// real download+write-through is exercised against a temp mediaDir in whatsappBackend.test.ts. See
// AGENTS.md: mocking an internal module needs vi.hoisted() so the fn survives the mock-factory hoist.
const { mockedCacheWaAttachment } = vi.hoisted(() => ({
  mockedCacheWaAttachment: vi.fn(async () => Buffer.from("bytes")),
}));
vi.mock("./media.js", () => ({ cacheWaAttachment: mockedCacheWaAttachment }));

type GroupMetadataFn = WhatsAppConnection["groupMetadata"];
type UpdateMediaMessageFn = WhatsAppConnection["updateMediaMessage"];

// The default groupMetadata resolves with no subject and no participants -- the shape a chat that
// isn't a group (or one WhatsApp won't describe) effectively has. Tests that care about the group
// roster, or about what happens while the round-trip is still in flight, pass their own. Same for
// updateMediaMessage -- the default just echoes the message back unchanged.
function makeFakeConnection(
  groupMetadata?: GroupMetadataFn,
  updateMediaMessage?: UpdateMediaMessageFn,
): {
  connection: WhatsAppConnection;
  emit: (event: string, payload: unknown) => void;
  emitNode: (event: string, node: unknown) => void;
} {
  const handlers = new Map<string, ((payload: unknown) => void)[]>();
  const nodeHandlers = new Map<string, ((node: unknown) => void)[]>();
  const connection: WhatsAppConnection = {
    onEvent: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler as (payload: unknown) => void);
      handlers.set(event, list);
    },
    onNode: (event, handler) => {
      const list = nodeHandlers.get(event) ?? [];
      list.push(handler);
      nodeHandlers.set(event, list);
    },
    sendMessage: vi.fn(async () => {}),
    groupMetadata:
      groupMetadata ??
      vi.fn(async () => ({ subject: undefined, participants: [] })),
    updateMediaMessage: updateMediaMessage ?? vi.fn(async (message) => message),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  return {
    connection,
    emit: (event, payload) => {
      for (const h of handlers.get(event) ?? []) h(payload);
    },
    emitNode: (event, node) => {
      for (const h of nodeHandlers.get(event) ?? []) h(node);
    },
  };
}

// EventBridge's only fan-out path is now AMQP -- there is no subscribe()/broadcast() anymore, just
// emit() -> publisher.publish(). Every test that needs to observe emitted events constructs the
// bridge with one of these fakes and reads back its `published` array.
function makeFakePublisher(): {
  publisher: {
    publish: (event: StandardEvent) => Promise<void>;
    close: () => Promise<void>;
  };
  published: StandardEvent[];
} {
  const published: StandardEvent[] = [];
  const publisher = {
    publish: async (event: StandardEvent) => {
      published.push(event);
    },
    close: async () => {},
  };
  return { publisher, published };
}

// Lets a test settle everything emit() has queued. emit() now runs every event through an internal
// promise chain (so publish() call order == emit() call order even when a chat announcement has to
// await a groupMetadata() round-trip), which means NO event publishes synchronously anymore -- not
// even a reaction or a receipt. Anything asserting on `published` must await first.
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// Under vi.useFakeTimers(), setImmediate (flush()'s mechanism above) is faked too, so it cannot be
// used to drain the microtask hops left after a fake timer fires. This drains them directly instead
// -- sequential by design, each hop must actually elapse before the next assertion can trust the
// chain has fully settled, so Promise.all() (which would only wait for one tick) is the wrong tool.
async function flushMicrotasks(hops = 10): Promise<void> {
  // biome-ignore lint/performance/noAwaitInLoops: intentionally sequential, see comment above.
  for (let i = 0; i < hops; i += 1) await Promise.resolve();
}

describe("EventBridge", () => {
  it("emits message.created to the configured publisher for messages.upsert", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher, "/tmp/wa-media");

    emit("messages.upsert", {
      messages: [
        {
          key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
          message: { conversation: "hi" },
          messageTimestamp: 1000,
        },
      ],
      type: "notify",
    });

    // handleUpsert is async (it awaits each message's eager attachment cache before emitting),
    // so the publish lands on a later microtask, not synchronously within emit().
    await vi.waitFor(() => expect(published).toHaveLength(2));
    expect(published.map((e) => e.type)).toEqual([
      "chat.upserted",
      "message.created",
    ]);
  });

  it("registers an attachment source when a message carries media, resolvable by the attachment's native message id", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    const bridge = new EventBridge(connection, publisher);

    emit("messages.upsert", {
      messages: [
        {
          key: { id: "IMG1", remoteJid: "1@s.whatsapp.net", fromMe: false },
          message: {
            imageMessage: {
              mimetype: "image/jpeg",
              mediaKey: new Uint8Array([9]),
              directPath: "/v/t/x",
            },
          },
        },
      ],
      type: "notify",
    });

    await vi.waitFor(() => expect(published).toHaveLength(2));
    const created = published.find((e) => e.type === "message.created") as {
      type: string;
      message: { attachments: { id: string }[] };
    };
    expect(created.message.attachments).toHaveLength(1);
    const source = bridge.resolveAttachmentSource("IMG1");
    expect(source?.mediaType).toBe("image");
    expect(source?.directPath).toBe("/v/t/x");
  });

  it("awaits attachment download and cache before emitting a media message", async () => {
    const downloadOrder: string[] = [];
    mockedCacheWaAttachment.mockClear();
    mockedCacheWaAttachment.mockImplementation(async () => {
      downloadOrder.push("download");
      return Buffer.from("bytes");
    });

    const { connection, emit } = makeFakeConnection();
    const published: StandardEvent[] = [];
    const publisher = {
      publish: async (event: StandardEvent) => {
        downloadOrder.push(event.type);
        published.push(event);
      },
      close: async () => {},
    };
    new EventBridge(connection, publisher);

    emit("messages.upsert", {
      messages: [
        {
          key: { id: "IMG1", fromMe: false, remoteJid: "1@s.whatsapp.net" },
          message: {
            imageMessage: {
              mimetype: "image/jpeg",
              mediaKey: new Uint8Array([1]),
              directPath: "/x",
              url: "https://x.invalid",
            },
          },
          messageTimestamp: 1,
        },
      ],
      type: "notify",
    });
    await vi.waitFor(() => expect(published).toHaveLength(2));

    // The download-and-cache resolves before the message is emitted, never after it.
    expect(downloadOrder).toEqual([
      "download",
      "chat.upserted",
      "message.created",
    ]);
    expect(mockedCacheWaAttachment).toHaveBeenCalledOnce();

    mockedCacheWaAttachment.mockReset();
    mockedCacheWaAttachment.mockImplementation(async () =>
      Buffer.from("bytes"),
    );
  });

  it("resolveAttachmentSource returns undefined for a message never seen", () => {
    const { connection } = makeFakeConnection();
    const bridge = new EventBridge(connection);
    expect(bridge.resolveAttachmentSource("never-seen")).toBeUndefined();
  });

  it("reuploadAttachmentSource() requests a fresh directPath/url over the live socket, re-caches it, and preserves the real mimeType/fileName/sizeBytes instead of degrading them to generic defaults", async () => {
    // Echoes back whatever documentMessage fields it actually received (like the real Baileys
    // updateMediaMessage, which mutates the SAME object it's given), overwriting only
    // directPath/url -- this is what makes the mimeType/fileName/sizeBytes assertions below prove
    // a real round trip, not a canned response that happens to match.
    const updateMediaMessage = vi.fn(async (message: WAMessage) => {
      const content = message.message as
        | { documentMessage?: Record<string, unknown> }
        | undefined;
      return {
        ...message,
        message: {
          documentMessage: {
            ...content?.documentMessage,
            directPath: "/fresh/path",
            url: "https://fresh.invalid",
          },
        },
      };
    });
    const { connection, emit } = makeFakeConnection(
      undefined,
      updateMediaMessage,
    );
    const { publisher, published } = makeFakePublisher();
    const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

    emit("messages.upsert", {
      messages: [
        {
          key: { id: "DOC1", remoteJid: "1@s.whatsapp.net", fromMe: false },
          message: {
            documentMessage: {
              mimetype: "application/pdf",
              fileName: "contract.pdf",
              fileLength: 123_456,
              mediaKey: new Uint8Array([1]),
              directPath: "/stale/path",
            },
          },
        },
      ],
      type: "notify",
    });
    await vi.waitFor(() => expect(published).toHaveLength(2));

    const refreshed = await bridge.reuploadAttachmentSource("DOC1");

    expect(refreshed?.directPath).toBe("/fresh/path");
    expect(refreshed?.url).toBe("https://fresh.invalid");
    // Not degraded to the generic "application/octet-stream" / synthesized "DOC1.bin" defaults
    // extractWaAttachmentSource() falls back to when these fields are absent from the response.
    expect(refreshed?.mimeType).toBe("application/pdf");
    expect(refreshed?.fileName).toBe("contract.pdf");
    expect(refreshed?.sizeBytes).toBe(123_456);
    expect(bridge.resolveAttachmentSource("DOC1")?.directPath).toBe(
      "/fresh/path",
    );
    // Also pins buildReuploadMessageContent's branch selection: a document must be sent back as
    // `documentMessage`, not any of the other three media-type keys.
    expect(updateMediaMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        key: {
          id: "DOC1",
          remoteJid: "1@s.whatsapp.net",
          fromMe: false,
          participant: undefined,
        },
        message: {
          documentMessage: expect.objectContaining({
            mediaKey: new Uint8Array([1]),
            directPath: "/stale/path",
            url: undefined,
            mimetype: "application/pdf",
            fileName: "contract.pdf",
            fileLength: 123_456,
          }),
        },
      }),
    );
  });

  it("reuploadAttachmentSource() returns undefined for a message never seen", async () => {
    const { connection } = makeFakeConnection();
    const bridge = new EventBridge(connection);
    await expect(
      bridge.reuploadAttachmentSource("never-seen"),
    ).resolves.toBeUndefined();
  });

  it("reuploadAttachmentSource() times out and rejects when the device never responds -- Baileys' own updateMediaMessage has no built-in timeout", async () => {
    vi.useFakeTimers();
    // Declared out here, restored in the finally below (SPC-34). Restoring as the last statement
    // INSIDE the try -- which every spy in this file used to do -- means a failing expect() above it
    // leaves console.error replaced by a no-op for every test that runs after it in this file.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const updateMediaMessage = vi.fn(() => new Promise<WAMessage>(() => {}));
      const { connection, emit } = makeFakeConnection(
        undefined,
        updateMediaMessage,
      );
      const { publisher } = makeFakePublisher();
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "IMG1", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: {
              imageMessage: {
                mimetype: "image/jpeg",
                mediaKey: new Uint8Array([1]),
                directPath: "/stale",
              },
            },
          },
        ],
        type: "notify",
      });
      await flushMicrotasks();

      const reuploading = bridge.reuploadAttachmentSource("IMG1");
      const rejection = expect(reuploading).rejects.toThrow(/timed out/);
      // Advance well past the bridge's own bound (8s) so the timeout side of the race wins
      // instead of updateMediaMessage() (which never settles on its own).
      await vi.advanceTimersByTimeAsync(15_000);
      await rejection;

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("media reupload for IMG1 failed"),
        expect.anything(),
      );
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("handles a rejecting publisher.publish without propagating, still delivering the event", async () => {
    const { connection, emit } = makeFakeConnection();
    const rejection = new Error("amqp publish failed");
    const published: StandardEvent[] = [];
    const publisher = {
      publish: vi.fn(async (event: StandardEvent) => {
        published.push(event);
        throw rejection;
      }),
      close: vi.fn(async () => {}),
    };
    // Fail the test if the rejection escapes as an unhandledRejection.
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    // Both teardowns live in the finally (SPC-34): a failing expect() below must not leave
    // console.error stubbed out, nor this listener attached, for the rest of the file.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      new EventBridge(connection, publisher);

      // Emitting must not throw synchronously out of the handler.
      expect(() => {
        emit("messages.upsert", {
          messages: [
            {
              key: { id: "m3", remoteJid: "1@s.whatsapp.net", fromMe: false },
              message: { conversation: "hi" },
            },
          ],
          type: "notify",
        });
      }).not.toThrow();

      // Both events still reach the publisher (and are captured), independent of their later
      // rejections -- and a rejected chat.upserted must not stop the message that follows it.
      await vi.waitFor(() => expect(published).toHaveLength(2));
      expect(published.map((e) => e.type)).toEqual([
        "chat.upserted",
        "message.created",
      ]);

      // Let the rejected publish promises settle: the bridge must have caught and logged each, and
      // neither must ever surface as an unhandledRejection.
      await flush();
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("broadcasts reaction.added / reaction.removed from messages.reaction", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    emit("messages.reaction", {
      reactions: [
        {
          key: { id: "m1", remoteJid: "1@s.whatsapp.net" },
          reaction: { text: "👍", key: { participant: "9@s.whatsapp.net" } },
        },
      ],
    });
    emit("messages.reaction", {
      reactions: [
        {
          key: { id: "m1", remoteJid: "1@s.whatsapp.net" },
          reaction: { text: "", key: { participant: "9@s.whatsapp.net" } },
        },
      ],
    });

    await vi.waitFor(() => expect(published).toHaveLength(3));
    expect(published.map((e) => e.type)).toEqual([
      "chat.upserted",
      "reaction.added",
      "reaction.removed",
    ]);
  });

  it("broadcasts receipt.read / receipt.delivered from message-receipt.update", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    emit("message-receipt.update", [
      {
        key: { id: "m1", remoteJid: "1@s.whatsapp.net" },
        receipt: { userJid: "9@s.whatsapp.net", readTimestamp: 123 },
      },
    ]);
    emit("message-receipt.update", [
      {
        key: { id: "m1", remoteJid: "1@s.whatsapp.net" },
        receipt: { userJid: "9@s.whatsapp.net", receiptTimestamp: 123 },
      },
    ]);

    await vi.waitFor(() => expect(published).toHaveLength(3));
    expect(published.map((e) => e.type)).toEqual([
      "chat.upserted",
      "receipt.read",
      "receipt.delivered",
    ]);
  });

  it("broadcasts typing.started/stopped and presence.changed from presence.update", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    emit("presence.update", {
      id: "1@s.whatsapp.net",
      presences: { "9@s.whatsapp.net": { lastKnownPresence: "composing" } },
    });
    emit("presence.update", {
      id: "1@s.whatsapp.net",
      presences: { "9@s.whatsapp.net": { lastKnownPresence: "available" } },
    });

    await vi.waitFor(() => expect(published).toHaveLength(3));
    // typing.* is chat-scoped so it triggers the announcement; presence.changed carries no chatId
    // (it is participant-level, not chat-level) so it needs none.
    expect(published.map((e) => e.type)).toEqual([
      "chat.upserted",
      "typing.started",
      "presence.changed",
    ]);
  });

  it("broadcasts connection.status from connection.update, mapping authRequired/error/disconnected correctly", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    emit("connection.update", { connection: "connecting" });
    emit("connection.update", { connection: "close", authRequired: true });
    emit("connection.update", {
      connection: "close",
      error: true,
      detail: "ECONNREFUSED",
    });
    emit("connection.update", { connection: "close", disconnected: true });

    // connection.status carries no chatId, so no chat is announced ahead of it.
    await vi.waitFor(() => expect(published).toHaveLength(4));
    const events = published as Array<{
      type: string;
      state: string;
      detail?: string;
    }>;
    expect(events.map((e) => e.state)).toEqual([
      "connecting",
      "authRequired",
      "error",
      "disconnected",
    ]);
    expect(events[2]?.detail).toBe("ECONNREFUSED");
  });

  it("broadcasts message.deleted when messages.update nulls the message", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    emit("messages.update", [
      {
        key: { id: "m1", remoteJid: "1@s.whatsapp.net" },
        update: { message: null },
      },
    ]);

    await vi.waitFor(() => expect(published).toHaveLength(2));
    const events = published as Array<{ type: string; messageId?: string }>;
    expect(events[0]?.type).toBe("chat.upserted");
    expect(events[1]?.type).toBe("message.deleted");
    expect(events[1]?.messageId).toBe("whatsapp:msg:m1");
  });

  it("broadcasts message.edited when messages.update carries an editedMessage wrapper", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    emit("messages.update", [
      {
        key: { id: "m1", remoteJid: "1@s.whatsapp.net" },
        update: {
          message: {
            editedMessage: {
              message: { conversation: "corrected text" },
            },
          },
        },
      },
    ]);

    await vi.waitFor(() => expect(published).toHaveLength(2));
    const events = published as Array<{
      type: string;
      newText?: string;
      previousText?: unknown;
    }>;
    expect(events[1]?.type).toBe("message.edited");
    expect(events[1]?.newText).toBe("corrected text");
    expect(events[1]?.previousText).toBeNull();
  });

  it("ignores a messages.update entry that is neither a delete nor a recognized edit wrapper", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    emit("messages.update", [
      {
        key: { id: "m1", remoteJid: "1@s.whatsapp.net" },
        update: { status: 3 },
      },
    ]);

    // Not even a chat.upserted: emit() is never reached, so nothing announces the chat either.
    await flush();
    expect(published).toHaveLength(0);
  });

  it("broadcasts group.changed participant_added/participant_removed/participant_left from group-participants.update", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    emit("group-participants.update", {
      id: "123-456@g.us",
      author: "admin@s.whatsapp.net",
      action: "add",
      participants: [{ id: "9@s.whatsapp.net" }],
    });
    emit("group-participants.update", {
      id: "123-456@g.us",
      author: "admin@s.whatsapp.net",
      action: "remove",
      participants: [{ id: "9@s.whatsapp.net" }],
    });
    emit("group-participants.update", {
      id: "123-456@g.us",
      author: "9@s.whatsapp.net",
      action: "remove",
      participants: [{ id: "9@s.whatsapp.net" }],
    });

    await vi.waitFor(() => expect(published).toHaveLength(4));
    expect(published[0]?.type).toBe("chat.upserted");
    const events = published.filter(
      (e) => e.type === "group.changed",
    ) as Array<{
      type: string;
      changeType?: string;
    }>;
    expect(events.map((e) => e.changeType)).toEqual([
      "participant_added",
      "participant_removed",
      "participant_left",
    ]);
  });

  it("mapWaMessageToMessage-backed toMessage() correctly converts a Long-shaped messageTimestamp instead of falling back to Date.now()", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    // A minimal Long-like object: no valueOf(), but toString() yields the decimal value —
    // this is exactly how the `long` package's instances behave.
    const longLikeTimestamp = {
      toString: () => "1700000000",
    };

    emit("messages.upsert", {
      messages: [
        {
          key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
          message: { conversation: "hi" },
          messageTimestamp: longLikeTimestamp,
        },
      ],
      type: "notify",
    });

    await vi.waitFor(() => expect(published).toHaveLength(2));
    const created = published.find((e) => e.type === "message.created") as {
      message: { sentAt: string };
    };
    expect(created.message.sentAt).toBe(
      new Date(1_700_000_000 * 1000).toISOString(),
    );
  });
});

describe("chat announcement", () => {
  it("emits chat.upserted before the first message.created in a chat, once per chat", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher, "/tmp/wa-media");

    const raw = (id: string) => ({
      key: { id, remoteJid: "1@s.whatsapp.net", fromMe: false },
      message: { conversation: "hi" },
      messageTimestamp: 1_700_000_000,
    });
    emit("messages.upsert", { messages: [raw("m1")] });
    emit("messages.upsert", { messages: [raw("m2")] });

    await vi.waitFor(() => expect(published).toHaveLength(3));
    const types = published.map((e) => e.type);
    expect(types).toEqual([
      "chat.upserted",
      "message.created",
      "message.created",
    ]);
    const [first] = published;
    expect(first?.type === "chat.upserted" && first.chat.isGroup).toBe(false);
  });

  it("derives isGroup from the @g.us suffix", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher, "/tmp/wa-media");

    emit("messages.upsert", {
      messages: [
        {
          key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
          message: { conversation: "hi" },
          messageTimestamp: 1_700_000_000,
        },
      ],
    });

    await vi.waitFor(() => expect(published).toHaveLength(2));
    const [first] = published;
    expect(first?.type === "chat.upserted" && first.chat.isGroup).toBe(true);
  });

  it("announces a group with the roster groupMetadata() reports", async () => {
    const groupMetadata = vi.fn(async () => ({
      subject: "Team",
      participants: [{ id: "1@s.whatsapp.net" }, { id: "2@s.whatsapp.net" }],
    }));
    const { connection, emit } = makeFakeConnection(groupMetadata);
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher, "/tmp/wa-media");

    emit("messages.upsert", {
      messages: [
        {
          key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
          message: { conversation: "hi" },
          messageTimestamp: 1_700_000_000,
        },
      ],
    });

    await vi.waitFor(() => expect(published).toHaveLength(2));
    expect(groupMetadata).toHaveBeenCalledWith("123@g.us");
    const [first] = published;
    // mapWaChatToChat alone always returns participantIds: [] -- only the groupMetadata()
    // round-trip can populate them, and nothing else ever will for a pre-existing group.
    expect(first?.type === "chat.upserted" && first.chat).toMatchObject({
      id: "whatsapp:chat:123@g.us",
      name: "Team",
      isGroup: true,
      participantIds: [
        "whatsapp:jid:1@s.whatsapp.net",
        "whatsapp:jid:2@s.whatsapp.net",
      ],
    });
  });

  it("still announces a group when groupMetadata() fails, without participants", async () => {
    const groupMetadata = vi.fn(async () => {
      throw new Error("not a participant");
    });
    const { connection, emit } = makeFakeConnection(groupMetadata);
    const { publisher, published } = makeFakePublisher();
    // Restored in the finally (SPC-34), not after the last expect().
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
            message: { conversation: "hi" },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });

      // A group we cannot describe is still worth announcing -- the chat row must exist or every
      // message in it FK-violates in the aggregator.
      await vi.waitFor(() => expect(published).toHaveLength(2));
      expect(published.map((e) => e.type)).toEqual([
        "chat.upserted",
        "message.created",
      ]);
      const [first] = published;
      expect(
        first?.type === "chat.upserted" && first.chat.participantIds,
      ).toEqual([]);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("keeps publish order equal to emit order while a chat announcement awaits groupMetadata()", async () => {
    // The ordering trap this guards: the SECOND message's chat is already claimed in the
    // announced-set (claimed synchronously, before the await), so its ensureChatAnnounced returns
    // straight away -- while the FIRST message is still parked on this groupMetadata() round-trip.
    // Without emit()'s serializing chain, message 2 would call publish() first and jump ahead of
    // both the announcement and message 1 in the publisher's FIFO outbox.
    let releaseMetadata = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseMetadata = resolve;
    });
    const groupMetadata = vi.fn(async () => {
      await gate;
      return { subject: "Team", participants: [{ id: "1@s.whatsapp.net" }] };
    });
    const { connection, emit } = makeFakeConnection(groupMetadata);
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher, "/tmp/wa-media");

    const raw = (id: string) => ({
      key: { id, remoteJid: "123@g.us", fromMe: false },
      message: { conversation: id },
      messageTimestamp: 1_700_000_000,
    });
    emit("messages.upsert", { messages: [raw("m1")] });
    emit("messages.upsert", { messages: [raw("m2")] });

    // Nothing may publish while the announcement is still in flight.
    await flush();
    expect(published).toHaveLength(0);

    releaseMetadata();
    await vi.waitFor(() => expect(published).toHaveLength(3));
    expect(published.map((e) => e.type)).toEqual([
      "chat.upserted",
      "message.created",
      "message.created",
    ]);
    const texts = published
      .filter((e) => e.type === "message.created")
      .map((e) => (e.type === "message.created" ? e.message.text : undefined));
    expect(texts).toEqual(["m1", "m2"]);
    // Claimed synchronously before the await, so two events for the same new chat in the same tick
    // announce exactly once.
    expect(groupMetadata).toHaveBeenCalledTimes(1);
  });

  it("does not stall publishing forever when groupMetadata() never settles -- the chat is still announced without participants, and later events still publish", async () => {
    vi.useFakeTimers();
    // Restored in the finally (SPC-34), not as the last statement inside the try.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Never resolves or rejects on its own -- models a hung Baileys round-trip. Without a bound
      // on the wait, this would head-of-line-block emit()'s shared chain indefinitely (Baileys'
      // own defaultQueryTimeoutMs is 60000, so an unanswered query would otherwise burn a full
      // minute per unresponsive group, serialized on that one chain).
      const groupMetadata = vi.fn(
        () =>
          new Promise<{ subject?: string; participants: { id: string }[] }>(
            () => {},
          ),
      );
      const { connection, emit } = makeFakeConnection(groupMetadata);
      const { publisher, published } = makeFakePublisher();
      new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
            message: { conversation: "hi" },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });

      // Advance well past the bridge's own bound (5-10s) so the timeout side of the race wins
      // instead of groupMetadata() (which never settles on its own).
      await vi.advanceTimersByTimeAsync(15_000);
      // tickAsync yields between fired timers, not after the last one -- drain the remaining
      // microtask hops (reject -> describeChat's catch -> ensureChatAnnounced -> chain.then ->
      // publish) explicitly rather than assuming they happened to fit inside the tick.
      await flushMicrotasks();

      expect(published.map((e) => e.type)).toEqual([
        "chat.upserted",
        "message.created",
      ]);
      const [first] = published;
      expect(
        first?.type === "chat.upserted" && first.chat.participantIds,
      ).toEqual([]);
      expect(errorSpy).toHaveBeenCalled();

      // The chain itself must have kept moving, not just recovered for this one event: a later
      // event (for an unrelated, non-group chat, so it takes no groupMetadata() round-trip at
      // all) must still publish normally.
      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m2", remoteJid: "9@s.whatsapp.net", fromMe: false },
            message: { conversation: "hi again" },
            messageTimestamp: 1_700_000_001,
          },
        ],
      });
      await flushMicrotasks();
      expect(published.map((e) => e.type)).toEqual([
        "chat.upserted",
        "message.created",
        "chat.upserted",
        "message.created",
      ]);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("flush() waits for an in-flight chain link to finish before resolving", async () => {
    vi.useFakeTimers();
    try {
      let resolveGroupMetadata: (() => void) | undefined;
      const groupMetadata = vi.fn(
        () =>
          new Promise<{ subject?: string; participants: { id: string }[] }>(
            (resolve) => {
              resolveGroupMetadata = () =>
                resolve({ subject: undefined, participants: [] });
            },
          ),
      );
      const { connection, emit } = makeFakeConnection(groupMetadata);
      const { publisher, published } = makeFakePublisher();
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
            message: { conversation: "hi" },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });
      await flushMicrotasks();

      let flushed = false;
      const flushing = bridge.flush().then(() => {
        flushed = true;
      });

      // Well before the bound: the chain is still legitimately in flight, so flush() must not
      // have given up yet.
      await vi.advanceTimersByTimeAsync(500);
      expect(flushed).toBe(false);

      resolveGroupMetadata?.();
      await flushing;

      expect(flushed).toBe(true);
      expect(published.some((e) => e.type === "chat.upserted")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flush() times out and logs, without throwing, when the chain never settles", async () => {
    vi.useFakeTimers();
    // Restored in the finally (SPC-34), not as the last statement inside the try.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const groupMetadata = vi.fn(
        () =>
          new Promise<{ subject?: string; participants: { id: string }[] }>(
            () => {},
          ),
      );
      const { connection, emit } = makeFakeConnection(groupMetadata);
      const { publisher } = makeFakePublisher();
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
            message: { conversation: "hi" },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });
      await flushMicrotasks();

      let flushed = false;
      const flushing = bridge.flush().then(() => {
        flushed = true;
      });

      await vi.advanceTimersByTimeAsync(1_000); // CHAIN_FLUSH_TIMEOUT_MS
      await flushing;

      expect(flushed).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        "whatsapp-adapter: chain flush timed out, some in-flight events may be lost",
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("flush() waits for a still-downloading attachment to finish before resolving, since it's upstream of the chain entirely", async () => {
    vi.useFakeTimers();
    try {
      let resolveDownload: (() => void) | undefined;
      mockedCacheWaAttachment.mockImplementationOnce(
        () =>
          new Promise<Buffer<ArrayBuffer>>((resolve) => {
            resolveDownload = () => resolve(Buffer.from("bytes"));
          }),
      );
      const { connection, emit } = makeFakeConnection();
      const { publisher, published } = makeFakePublisher();
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: { imageMessage: { mimetype: "image/jpeg" } },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });
      await flushMicrotasks();

      let flushed = false;
      const flushing = bridge.flush().then(() => {
        flushed = true;
      });

      // Well before the bound: the download is still legitimately in flight, and hasn't even
      // reached emit() yet -- so the chain alone (empty at this point) must not be enough to
      // resolve flush().
      await vi.advanceTimersByTimeAsync(500);
      expect(flushed).toBe(false);
      expect(published).toHaveLength(0);

      resolveDownload?.();
      await flushing;

      expect(flushed).toBe(true);
      expect(published.some((e) => e.type === "message.created")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // SPC-34 item 8. drainPending() used to be a single `await Promise.all(this.pendingUpserts)`,
  // which snapshots the Set: an upsert starting after that call was simply not waited on. It was
  // correct only because WhatsAppBackend.stop() -- a different file -- always closes the socket
  // first, so nothing new can arrive mid-drain. Nothing tied the two together, and dropping that
  // upstream ordering would silently reopen SPC-31's loss window. flush() is now correct on its own.
  it("flush() waits for an upsert that starts AFTER its pendingUpserts snapshot", async () => {
    vi.useFakeTimers();
    try {
      let resolveFirstDownload: (() => void) | undefined;
      let resolveSecondDownload: (() => void) | undefined;
      mockedCacheWaAttachment
        .mockImplementationOnce(
          () =>
            new Promise<Buffer<ArrayBuffer>>((resolve) => {
              resolveFirstDownload = () => resolve(Buffer.from("bytes"));
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<Buffer<ArrayBuffer>>((resolve) => {
              resolveSecondDownload = () => resolve(Buffer.from("bytes"));
            }),
        );
      const { connection, emit } = makeFakeConnection();
      const { publisher, published } = makeFakePublisher();
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: { imageMessage: { mimetype: "image/jpeg" } },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });
      await flushMicrotasks();

      let flushed = false;
      const flushing = bridge.flush().then(() => {
        flushed = true;
      });
      // Lets drainPending() reach its Promise.all -- the snapshot now holds m1's upsert only.
      await flushMicrotasks();

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m2", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: { imageMessage: { mimetype: "image/jpeg" } },
            messageTimestamp: 1_700_000_001,
          },
        ],
      });
      await flushMicrotasks();

      // m1 settles, which is the whole of the snapshot. A snapshotting flush() resolves right here,
      // abandoning m2 -- and in production the publisher closes on the very next line of stop().
      resolveFirstDownload?.();
      await vi.advanceTimersByTimeAsync(500); // still well under CHAIN_FLUSH_TIMEOUT_MS
      expect(flushed).toBe(false);

      resolveSecondDownload?.();
      await flushing;

      expect(flushed).toBe(true);
      expect(
        published
          .filter((e) => e.type === "message.created")
          .map((e) => (e.type === "message.created" ? e.message.id : "")),
      ).toEqual(["whatsapp:msg:m1", "whatsapp:msg:m2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flush() times out and logs, without throwing, when a pending attachment download never settles", async () => {
    vi.useFakeTimers();
    // Restored in the finally (SPC-34), not as the last statement inside the try.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedCacheWaAttachment.mockImplementationOnce(
        () => new Promise<Buffer<ArrayBuffer>>(() => {}),
      );
      const { connection, emit } = makeFakeConnection();
      const { publisher } = makeFakePublisher();
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: { imageMessage: { mimetype: "image/jpeg" } },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });
      await flushMicrotasks();

      let flushed = false;
      const flushing = bridge.flush().then(() => {
        flushed = true;
      });

      await vi.advanceTimersByTimeAsync(1_000); // CHAIN_FLUSH_TIMEOUT_MS
      await flushing;

      expect(flushed).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        "whatsapp-adapter: chain flush timed out, some in-flight events may be lost",
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("SPC-31 shutdown budget", () => {
  it("the two flush bounds this feature added stay under the teardown headroom floor", () => {
    // CHAIN_FLUSH_TIMEOUT_MS (this file, 1000ms) + CLOSE_FLUSH_TIMEOUT_MS (@parole/standard,
    // 1500ms) must stay under MIN_TEARDOWN_HEADROOM_MS (3000ms) -- WhatsAppBackend.stop() spends
    // both bounds sequentially (bridge.flush() then publisher.close()) inside the same teardown
    // window shutdown.ts allocates. A future bump to either constant that blows this budget should
    // fail here, not silently at runtime during a real shutdown.
    expect(CHAIN_FLUSH_TIMEOUT_MS + CLOSE_FLUSH_TIMEOUT_MS).toBeLessThan(
      MIN_TEARDOWN_HEADROOM_MS,
    );
  });
});

describe("messaging-history.set", () => {
  // Regression guard for the invariant at the top of this plan. Nothing orders messages.upsert
  // against messaging-history.set, and history sync is pairing-only -- so if the named announce were
  // suppressed by the earlier nameless one, this chat's name would never reach Postgres again.
  it("re-announces with the name even when a live message already announced the chat nameless", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher, "/tmp/wa-media");

    // Live message FIRST -> announces the chat with no name.
    emit("messages.upsert", {
      messages: [
        {
          key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
          message: { conversation: "hi" },
          messageTimestamp: 1_700_000_000,
        },
      ],
    });
    await vi.waitFor(() => expect(published).toHaveLength(2));

    // History sync AFTER -> carries the real name. It must publish anyway.
    emit("messaging-history.set", {
      chats: [{ id: "1@s.whatsapp.net", name: "Alice" }],
      messages: [],
    });
    await flush();

    const announces = published.filter((e) => e.type === "chat.upserted");
    expect(announces).toHaveLength(2);
    expect(
      announces[0]?.type === "chat.upserted" && announces[0].chat.name,
    ).toBeUndefined();
    expect(
      announces[1]?.type === "chat.upserted" && announces[1].chat.name,
    ).toBe("Alice");
  });

  it("publishes history chats and messages to AMQP, chats first, with occurredAt = sentAt", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher, "/tmp/wa-media");

    emit("messaging-history.set", {
      chats: [{ id: "1@s.whatsapp.net", name: "Alice" }],
      messages: [
        {
          key: { id: "old1", remoteJid: "1@s.whatsapp.net", fromMe: false },
          message: { conversation: "old" },
          messageTimestamp: 1_600_000_000,
        },
      ],
    });

    await vi.waitFor(() => expect(published).toHaveLength(2));
    expect(published[0]?.type).toBe("chat.upserted");
    expect(
      published[0]?.type === "chat.upserted" && published[0].chat.name,
    ).toBe("Alice");

    const created = published.find((e) => e.type === "message.created");
    expect(created).toBeDefined();
    // A 2020 message must not claim to have just happened.
    expect(created?.occurredAt).toBe(
      created?.type === "message.created" ? created.message.sentAt : undefined,
    );
  });

  it("announces a history chat the payload's messages reference, so no message precedes its chat", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher, "/tmp/wa-media");

    // A history payload whose chats[] does NOT cover every chat its messages[] references: the
    // lazy path must still announce the uncovered one before its message goes out.
    emit("messaging-history.set", {
      chats: [{ id: "1@s.whatsapp.net", name: "Alice" }],
      messages: [
        {
          key: { id: "old1", remoteJid: "2@s.whatsapp.net", fromMe: false },
          message: { conversation: "orphan" },
          messageTimestamp: 1_600_000_000,
        },
      ],
    });

    await vi.waitFor(() => expect(published).toHaveLength(3));
    expect(published.map((e) => e.type)).toEqual([
      "chat.upserted",
      "chat.upserted",
      "message.created",
    ]);
    expect(published[1] && chatIdOf(published[1])).toBe(
      "whatsapp:chat:2@s.whatsapp.net",
    );
    expect(published[2] && chatIdOf(published[2])).toBe(
      "whatsapp:chat:2@s.whatsapp.net",
    );
  });
});

describe("EventBridge: offline queue (SPC-28)", () => {
  it("stamps an append-tagged message with its sentAt, not with now", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    // 2024-01-01T00:00:00Z, in WhatsApp's seconds-since-epoch.
    emit("messages.upsert", {
      type: "append",
      messages: [
        {
          key: { id: "M1", remoteJid: "111@s.whatsapp.net", fromMe: false },
          message: { conversation: "queued while we were down" },
          messageTimestamp: 1704067200,
        },
      ],
    });
    await vi.waitFor(() => {
      expect(published.some((e) => e.type === "message.created")).toBe(true);
    });

    const created = published.find((e) => e.type === "message.created");
    expect(created?.occurredAt).toBe(created?.message.sentAt);
    expect(created?.occurredAt).toBe("2024-01-01T00:00:00.000Z");
  });

  it("still stamps a notify-tagged (live) message with now", async () => {
    const { connection, emit } = makeFakeConnection();
    const { publisher, published } = makeFakePublisher();
    new EventBridge(connection, publisher);

    const before = Date.now();
    emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { id: "M2", remoteJid: "111@s.whatsapp.net", fromMe: false },
          message: { conversation: "live" },
          messageTimestamp: 1704067200,
        },
      ],
    });
    await vi.waitFor(() => {
      expect(published.some((e) => e.type === "message.created")).toBe(true);
    });

    const created = published.find((e) => e.type === "message.created");
    expect(created?.occurredAt).not.toBe(created?.message.sentAt);
    expect(new Date(created?.occurredAt ?? 0).getTime()).toBeGreaterThanOrEqual(
      before,
    );
  });

  it("warns when the server hands over fewer messages than it advertised", async () => {
    const { connection, emitNode } = makeFakeConnection();
    const { publisher } = makeFakePublisher();
    // Restored in a finally (SPC-34), not after the last expect().
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      new EventBridge(connection, publisher);

      // The server says it has 150 messages queued...
      emitNode("CB:ib,,offline_preview", {
        tag: "ib",
        content: [
          {
            tag: "offline_preview",
            attrs: { count: "151", message: "150", notification: "0" },
          },
        ],
      });
      // ...and then says it handed over 100. That gap is the batch bound biting, and those 50 are
      // gone. Note the detector never looks at a single messages.upsert: both numbers are the
      // server's.
      emitNode("CB:ib,,offline", {
        tag: "ib",
        content: [{ tag: "offline", attrs: { count: "100" } }],
      });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("offline queue shortfall"),
        expect.objectContaining({
          advertised: 150,
          handedOver: 100,
          missing: 50,
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  // The off-by-one regression, at the EventBridge level, using the real numbers from a live run:
  // preview count=20 / message=19, offline node count=19. A detector reading the preview's `count`
  // would compare 19 against 20 and report `missing: 1` — on a reconnect where nothing whatsoever
  // was lost — and would do so on every reconnect, forever.
  it("does NOT warn on a healthy drain, where count is message + 1", async () => {
    const { connection, emitNode } = makeFakeConnection();
    const { publisher } = makeFakePublisher();
    // Restored in a finally (SPC-34), not after the last expect().
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      new EventBridge(connection, publisher);

      emitNode("CB:ib,,offline_preview", {
        tag: "ib",
        content: [
          { tag: "offline_preview", attrs: { count: "20", message: "19" } },
        ],
      });
      emitNode("CB:ib,,offline", {
        tag: "ib",
        content: [{ tag: "offline", attrs: { count: "19" } }],
      });

      // A bare assertion, NOT wrapped in vi.waitFor: a negative expectation is trivially true on
      // the first tick, so waitFor would resolve immediately and pin nothing. This whole path is
      // synchronous, so asserting directly is both honest and stronger.
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining("offline queue shortfall"),
        expect.anything(),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
