import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChatId,
  makeChatId,
  NotSupportedError,
  SendFailedError,
  ValidationError,
} from "@parole/standard";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WhatsAppConnection } from "./socket.js";
import { WhatsAppBackend } from "./whatsappBackend.js";

// cacheWaAttachment (not downloadWaAttachment) is the module boundary to mock: it and
// downloadWaAttachment live in the same file, and cacheWaAttachment's internal call to
// downloadWaAttachment is a plain intra-module function call that never crosses a vi.mock
// boundary -- mocking downloadWaAttachment alone leaves the real (network-hitting)
// cacheWaAttachment calling the real downloadWaAttachment regardless. The mock still performs a
// real file write, so this exercises whatsappBackend.ts's own cache-hit/cache-miss logic
// (cachedAttachmentPath stays real) against real files, only the CDN download is stubbed.
const { cacheWaAttachment } = vi.hoisted(() => ({
  cacheWaAttachment: vi.fn(
    async (nativeMessageId: string, _source: unknown, mediaDir: string) => {
      const data = Buffer.from("fake-bytes");
      await mkdir(mediaDir, { recursive: true });
      await writeFile(join(mediaDir, nativeMessageId), data);
      return data;
    },
  ),
}));
vi.mock("./media.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./media.js")>();
  return { ...actual, cacheWaAttachment };
});

function makeFakeConnection(): WhatsAppConnection {
  return {
    onEvent: vi.fn(),
    onNode: vi.fn(),
    sendMessage: vi.fn(async () => {}),
    groupMetadata: vi.fn(async () => ({
      subject: undefined,
      participants: [],
    })),
    updateMediaMessage: vi.fn(async (message) => message),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
}

// `emitNode` is not optional decoration: without it (SPC-34) this fixture registered a real onNode
// that recorded into a map nothing could ever drain -- registration worked, firing was impossible,
// which is precisely the "a no-op fake is a trap" hazard the recording map was added to avoid.
// Mirrors eventBridge.test.ts's fake.
function makeFakeConnectionWithEmit(): {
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
    groupMetadata: vi.fn(async () => ({
      subject: undefined,
      participants: [],
    })),
    updateMediaMessage: vi.fn(async (message) => message),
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

describe("WhatsAppBackend", () => {
  it("send() calls connection.sendMessage with a text payload and returns an optimistic Message", async () => {
    const connection = makeFakeConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const message = await backend.send({
      target: {
        in: "chat",
        chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
      },
      text: "hi",
      attachments: [],
    });
    expect(message.text).toBe("hi");
    // SPC-51 moved this literal into @parole/standard's buildOptimisticSentMessage, so the drift
    // risk moved with it: the platform and the participant-id kind are now two plain-string
    // ARGUMENTS this call site passes, and passing iMessage's ("imessage"/"handle") — or swapping
    // the two — still compiles. Nothing but these assertions distinguishes that from a correct
    // call; before the move the suite only ever checked `message.text`.
    expect(message.platform).toBe("whatsapp");
    expect(message.senderId).toBe("whatsapp:jid:self");
    expect(message.id).toMatch(/^whatsapp:msg:/);
    expect(connection.sendMessage).toHaveBeenCalledWith("1@s.whatsapp.net", {
      text: "hi",
    });
  });

  // SPC-42. The sibling imessage path (sender.test.ts's "wraps a runAppleScript failure in
  // SendFailedError") has always had this; without it here, a Baileys rejection reached the shared
  // onError unmapped and the caller got an empty-body 500 instead of a 502 SEND_FAILED body.
  it("send() wraps a connection.sendMessage failure in SendFailedError", async () => {
    // The seam logs the raw cause now (SPC-56) -- spied, both to keep the suite's stderr clean and
    // to assert the detail really does still reach an operator rather than being dropped.
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const connection = makeFakeConnection();
      const cause = new Error("WhatsApp connection not started");
      connection.sendMessage = vi.fn(async () => {
        throw cause;
      });
      const backend = new WhatsAppBackend({
        connection,
        mediaDir: "/tmp/media",
      });

      const rejection = backend.send({
        target: {
          in: "chat",
          chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
        },
        text: "hi",
        attachments: [],
      });

      await expect(rejection).rejects.toThrow(SendFailedError);
      await expect(rejection).rejects.toMatchObject({
        code: "SEND_FAILED",
        platform: "whatsapp",
        cause,
      });
      // SPC-56 narrowed what SPC-42 shipped: the platform's own text stays in `cause` and reaches
      // the logs, but NOT the client-facing message that server.ts copies into the response body --
      // this same expression also carries a @hapi/boom rejection wrapping whatever WhatsApp's
      // servers replied.
      await expect(rejection).rejects.toThrow("WhatsApp send failed");
      await expect(rejection).rejects.not.toThrow(
        "WhatsApp connection not started",
      );
      expect(errorLog).toHaveBeenCalledWith(
        "whatsapp-adapter: send failed",
        cause,
      );
    } finally {
      errorLog.mockRestore();
    }
  });

  it("send() with an image attachment sends the raw buffer as `image`, keyed off the real mimeType", async () => {
    const connection = makeFakeConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const data = Buffer.from([1, 2, 3]);
    const message = await backend.send({
      target: {
        in: "chat",
        chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
      },
      text: "look",
      attachments: [{ filename: "photo.jpg", mimeType: "image/jpeg", data }],
    });
    expect(message.text).toBe("look");
    // Never echoed back: the uploaded file has no AttachmentId until the message is read back off
    // the event stream, so there is nothing schema-valid to put in the optimistic response.
    expect(message.attachments).toEqual([]);
    expect(connection.sendMessage).toHaveBeenCalledWith("1@s.whatsapp.net", {
      image: data,
      caption: "look",
    });
  });

  it("send() with a non-inline-renderable image mime (e.g. image/heic) routes to the document branch, not image", async () => {
    const connection = makeFakeConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const data = Buffer.from([7, 8, 9]);
    const message = await backend.send({
      target: {
        in: "chat",
        chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
      },
      text: "heic photo",
      attachments: [{ filename: "photo.heic", mimeType: "image/heic", data }],
    });
    expect(message.text).toBe("heic photo");
    expect(connection.sendMessage).toHaveBeenCalledWith("1@s.whatsapp.net", {
      document: data,
      fileName: "photo.heic",
      mimetype: "image/heic",
      caption: "heic photo",
    });
  });

  it("send() with a non-image attachment sends the raw buffer as `document`, carrying the real filename/mimeType", async () => {
    const connection = makeFakeConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const data = Buffer.from([4, 5, 6]);
    const message = await backend.send({
      target: {
        in: "chat",
        chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
      },
      text: "doc",
      attachments: [
        { filename: "report.pdf", mimeType: "application/pdf", data },
      ],
    });
    expect(message.text).toBe("doc");
    expect(connection.sendMessage).toHaveBeenCalledWith("1@s.whatsapp.net", {
      document: data,
      fileName: "report.pdf",
      mimetype: "application/pdf",
      caption: "doc",
    });
  });

  it("send() with multiple attachments sends only the first (known limitation, parity with today)", async () => {
    const connection = makeFakeConnection();
    const backend = new WhatsAppBackend({ connection, mediaDir: "/tmp/media" });
    const first = Buffer.from([1]);
    const second = Buffer.from([2]);
    await backend.send({
      target: {
        in: "chat",
        chatId: makeChatId("whatsapp", "1@s.whatsapp.net"),
      },
      attachments: [
        { filename: "one.jpg", mimeType: "image/jpeg", data: first },
        { filename: "two.jpg", mimeType: "image/jpeg", data: second },
      ],
    });
    expect(connection.sendMessage).toHaveBeenCalledOnce();
    expect(connection.sendMessage).toHaveBeenCalledWith("1@s.whatsapp.net", {
      image: first,
      caption: undefined,
    });
  });

  it("listChats/history/search throw NotSupportedError -- WhatsApp has no queryable history", async () => {
    const backend = new WhatsAppBackend({
      connection: makeFakeConnection(),
      mediaDir: "/tmp/wa-media",
    });
    await expect(backend.listChats()).rejects.toBeInstanceOf(NotSupportedError);
    await expect(
      backend.history("whatsapp:chat:1@s.whatsapp.net"),
    ).rejects.toBeInstanceOf(NotSupportedError);
    await expect(backend.search("hi")).rejects.toBeInstanceOf(
      NotSupportedError,
    );
  });

  it("reports listChats/history/search as unsupported capabilities", () => {
    const backend = new WhatsAppBackend({
      connection: makeFakeConnection(),
      mediaDir: "/tmp/wa-media",
    });
    const caps = backend.getCapabilities();
    expect(caps.operations).toMatchObject({
      send: true,
      getAttachment: true,
      listChats: false,
      history: false,
      search: false,
    });
  });

  it("send() and getAttachment() reject an unresolvable id with ValidationError (400), not a bare Error", async () => {
    const backend = new WhatsAppBackend({
      connection: makeFakeConnection(),
      mediaDir: "/tmp/media",
    });
    // A malformed chatId can only reach the Backend layer if a caller bypasses Service's Zod
    // validation (real callers always go through Service.send, which rejects this first) — this
    // test exercises the Backend's own defensive check directly, so it casts past the ChatId brand.
    // The instanceof also pins SPC-42's boundary: parseJid runs OUTSIDE send()'s try/catch, so this
    // caller fault must stay a 400 ValidationError rather than being wrapped into a 502 SEND_FAILED.
    const malformedChatId = "not-a-valid-chat-id" as ChatId;
    await expect(
      backend.send({
        target: { in: "chat", chatId: malformedChatId },
        text: "hi",
        attachments: [],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      backend.getAttachment("whatsapp:att:../../../etc/passwd"),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  describe("getAttachment() download + cache", () => {
    const mediaDirs: string[] = [];
    afterEach(async () => {
      cacheWaAttachment.mockClear();
      await Promise.all(
        mediaDirs
          .splice(0)
          .map((dir) => rm(dir, { recursive: true, force: true })),
      );
    });

    it("downloads eagerly on receipt (not on first request) and serves getAttachment() from that cache", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "IMG1", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: { imageMessage: { mimetype: "image/jpeg" } },
          },
        ],
        type: "notify",
      });

      // handleUpsert's eager download is fire-and-forget from emit()'s perspective (the
      // messages.upsert wire closure does `void this.handleUpsert(...).catch(...)`) -- wait for it
      // to actually land on disk before asserting on it, rather than racing it.
      await vi.waitFor(async () => {
        expect((await readFile(join(mediaDir, "IMG1"))).toString()).toBe(
          "fake-bytes",
        );
      });
      expect(cacheWaAttachment).toHaveBeenCalledOnce();

      const first = await backend.getAttachment("whatsapp:att:IMG1");
      expect(first.data.toString()).toBe("fake-bytes");
      expect(first.mimeType).toBe("image/jpeg");
      // Served from the already-warm eager cache -- no additional download.
      expect(cacheWaAttachment).toHaveBeenCalledOnce();

      const second = await backend.getAttachment("whatsapp:att:IMG1");
      expect(second.data.toString()).toBe("fake-bytes");
      expect(cacheWaAttachment).toHaveBeenCalledOnce();
    });

    it("caches an attachment by native message id, safe even with an attacker-controlled document fileName", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "DOC1", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: {
              documentMessage: {
                mimetype: "application/pdf",
                fileName: "../../../etc/passwd",
              },
            },
          },
        ],
        type: "notify",
      });

      // The cache key is the native message id (encodeURIComponent'd), never the
      // attacker-controlled fileName -- structurally incapable of a "../" escape regardless of
      // what fileName the sender supplies, so this no longer needs (or has) a rejection path.
      await vi.waitFor(async () => {
        expect((await readFile(join(mediaDir, "DOC1"))).toString()).toBe(
          "fake-bytes",
        );
      });

      const result = await backend.getAttachment("whatsapp:att:DOC1");
      expect(result.data.toString()).toBe("fake-bytes");
    });
  });

  describe("getAttachment() reupload on expired media (SPC-18)", () => {
    const mediaDirs: string[] = [];
    afterEach(async () => {
      cacheWaAttachment.mockClear();
      await Promise.all(
        mediaDirs
          .splice(0)
          .map((dir) => rm(dir, { recursive: true, force: true })),
      );
    });

    function boomError(statusCode: number): unknown {
      return Object.assign(new Error("Failed to fetch stream"), {
        isBoom: true,
        output: { statusCode },
      });
    }

    it("reuploads expired media once and retries the download, instead of failing outright", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const expiredError = boomError(404);
        cacheWaAttachment
          .mockImplementationOnce(async () => {
            throw expiredError;
          }) // the eager download during message ingestion
          .mockImplementationOnce(async () => {
            throw expiredError;
          }); // getAttachment()'s first (lazy) attempt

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
        await vi.waitFor(() =>
          expect(cacheWaAttachment).toHaveBeenCalledOnce(),
        );

        connection.updateMediaMessage = vi.fn(async (message) => ({
          ...message,
          message: {
            imageMessage: {
              mediaKey: new Uint8Array([9]),
              directPath: "/fresh",
              url: "https://fresh.invalid",
            },
          },
        }));

        const result = await backend.getAttachment("whatsapp:att:IMG1");

        expect(result.data.toString()).toBe("fake-bytes");
        expect(connection.updateMediaMessage).toHaveBeenCalledOnce();
        // 1 eager (failed) + 1 lazy first attempt (failed) + 1 lazy retry (succeeded, via the
        // default mock impl that's still active once both mockImplementationOnce calls are spent)
        expect(cacheWaAttachment).toHaveBeenCalledTimes(3);
        // The retry (3rd call) must use the REFRESHED source (/fresh, from updateMediaMessage's
        // response above), not the stale one (/stale) getAttachment() started with -- the shared
        // default mock ignores its source argument, so this checks the actual call args directly
        // rather than relying on the mock's return value to prove it.
        expect(cacheWaAttachment).toHaveBeenNthCalledWith(
          3,
          "IMG1",
          expect.objectContaining({
            directPath: "/fresh",
            url: "https://fresh.invalid",
            mediaKey: new Uint8Array([9]),
          }),
          mediaDir,
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("surfaces the original download error when reuploadAttachmentSource() can't rebuild a retry request", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const expiredError = boomError(404);
        cacheWaAttachment
          .mockImplementationOnce(async () => {
            throw expiredError;
          }) // eager
          .mockImplementationOnce(async () => {
            throw expiredError;
          }); // lazy first attempt

        emit("messages.upsert", {
          messages: [
            {
              key: { id: "IMG4", remoteJid: "1@s.whatsapp.net", fromMe: false },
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
        await vi.waitFor(() =>
          expect(cacheWaAttachment).toHaveBeenCalledOnce(),
        );

        // Exercises downloadAttachment()'s defensive "no message key on file" branch directly --
        // unreachable through the public API today (EventBridge always populates attachmentSources
        // and attachmentMessageKeys together, in toMessage()), but the fallback must still surface
        // the ORIGINAL download error, not a confusing new one, if reuploadAttachmentSource() ever
        // returns undefined despite resolveAttachmentSource() having found a source. Bracket
        // notation reaches WhatsAppBackend's private `bridge` field -- TypeScript's `private` is a
        // compile-time-only check and explicitly permits this for exactly this kind of test.
        vi.spyOn(
          backend["bridge"],
          "reuploadAttachmentSource",
        ).mockResolvedValueOnce(undefined);

        await expect(backend.getAttachment("whatsapp:att:IMG4")).rejects.toBe(
          expiredError,
        );
        expect(connection.updateMediaMessage).not.toHaveBeenCalled();
        // Only the eager + lazy-first-attempt downloads happened -- no retry download was attempted
        // since reuploadAttachmentSource() returned nothing to retry with.
        expect(cacheWaAttachment).toHaveBeenCalledTimes(2);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("does not attempt reupload for a non-expired-media failure, and propagates it unchanged", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const networkError = new Error("ECONNRESET");
        cacheWaAttachment
          .mockImplementationOnce(async () => {
            throw networkError;
          })
          .mockImplementationOnce(async () => {
            throw networkError;
          });

        emit("messages.upsert", {
          messages: [
            {
              key: { id: "IMG2", remoteJid: "1@s.whatsapp.net", fromMe: false },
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
        await vi.waitFor(() =>
          expect(cacheWaAttachment).toHaveBeenCalledOnce(),
        );

        connection.updateMediaMessage = vi.fn();

        await expect(backend.getAttachment("whatsapp:att:IMG2")).rejects.toBe(
          networkError,
        );
        expect(connection.updateMediaMessage).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("logs when the retried download still fails after a successful reupload", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const expiredError = boomError(404);
        const retryError = new Error("still unreachable");
        cacheWaAttachment
          .mockImplementationOnce(async () => {
            throw expiredError;
          }) // eager
          .mockImplementationOnce(async () => {
            throw expiredError;
          }) // lazy first attempt
          .mockImplementationOnce(async () => {
            throw retryError;
          }); // retry after a successful reupload

        emit("messages.upsert", {
          messages: [
            {
              key: { id: "IMG3", remoteJid: "1@s.whatsapp.net", fromMe: false },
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
        await vi.waitFor(() =>
          expect(cacheWaAttachment).toHaveBeenCalledOnce(),
        );

        connection.updateMediaMessage = vi.fn(async (message) => ({
          ...message,
          message: {
            imageMessage: {
              mediaKey: new Uint8Array([9]),
              directPath: "/fresh",
              url: "https://fresh.invalid",
            },
          },
        }));

        await expect(backend.getAttachment("whatsapp:att:IMG3")).rejects.toBe(
          retryError,
        );
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining("retry after reupload still failed"),
          retryError,
        );
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  it("stop() closes the publisher, not just the socket", async () => {
    let closed = false;
    const connection = makeFakeConnection();
    const backend = new WhatsAppBackend({
      connection,
      mediaDir: "/tmp",
      publisher: {
        publish: async () => {},
        close: async () => {
          closed = true;
        },
      },
    });

    await backend.stop();

    expect(connection.stop).toHaveBeenCalled();
    expect(closed).toBe(true);
  });

  // SPC-34 item 4. connection.stop() and bridge.flush() used to sit outside any try, so a
  // synchronously-throwing `connection.update` listener -- socket.ts's dispatch() invokes listeners
  // unguarded -- rejected connection.stop() and skipped BOTH the flush and the publisher close, i.e.
  // exactly the two steps that exist to save in-flight events.
  it("stop() still flushes in-flight events and closes the publisher when connection.stop() rejects", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let resolveGroupMetadata: (() => void) | undefined;
      const handlers = new Map<string, ((payload: unknown) => void)[]>();
      const connection: WhatsAppConnection = {
        onEvent: (event, handler) => {
          const list = handlers.get(event) ?? [];
          list.push(handler as (payload: unknown) => void);
          handlers.set(event, list);
        },
        onNode: vi.fn(),
        sendMessage: vi.fn(async () => {}),
        groupMetadata: vi.fn(
          () =>
            new Promise<{ subject?: string; participants: { id: string }[] }>(
              (resolve) => {
                resolveGroupMetadata = () =>
                  resolve({ subject: undefined, participants: [] });
              },
            ),
        ),
        updateMediaMessage: vi.fn(async (message) => message),
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {
          throw new Error("a connection.update listener threw");
        }),
      };
      const publishedTypes: string[] = [];
      let closed = false;
      const backend = new WhatsAppBackend({
        connection,
        mediaDir: "/tmp",
        publisher: {
          publish: async (event) => {
            publishedTypes.push(event.type);
          },
          close: async () => {
            closed = true;
          },
        },
      });

      for (const h of handlers.get("messages.upsert") ?? []) {
        h({
          messages: [
            {
              key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
              message: { conversation: "hi" },
              messageTimestamp: 1_700_000_000,
            },
          ],
        });
      }
      await vi.advanceTimersByTimeAsync(0);

      const stopping = backend.stop();
      await vi.advanceTimersByTimeAsync(500);
      expect(closed).toBe(false);

      resolveGroupMetadata?.();
      // Resolves, never rejects: an escaping rejection would skip the composition root's
      // process.exit(0) and leave a clean shutdown lingering until the forced-exit timer.
      await expect(stopping).resolves.toBeUndefined();

      expect(publishedTypes).toContain("chat.upserted");
      expect(closed).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        "whatsapp-adapter: socket close failed during shutdown",
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stop() still closes the publisher when the socket close fails and there is nothing in flight", async () => {
    const connection = makeFakeConnection();
    connection.stop = vi.fn(async () => {
      throw new Error("a connection.update listener threw");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let closed = false;
      const backend = new WhatsAppBackend({
        connection,
        mediaDir: "/tmp",
        publisher: {
          publish: async () => {},
          close: async () => {
            closed = true;
          },
        },
      });

      await expect(backend.stop()).resolves.toBeUndefined();

      expect(closed).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  // The backend is what wires EventBridge to the connection's RAW node stream; nothing else covers
  // that at this level, and it is what makeFakeConnectionWithEmit's emitNode exists to drive.
  it("wires the offline-queue node listeners through to the bridge's shortfall detector", () => {
    const { connection, emitNode } = makeFakeConnectionWithEmit();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      new WhatsAppBackend({ connection, mediaDir: "/tmp" });

      emitNode("CB:ib,,offline_preview", {
        tag: "ib",
        content: [
          {
            tag: "offline_preview",
            attrs: { count: "151", message: "150", notification: "0" },
          },
        ],
      });
      emitNode("CB:ib,,offline", {
        tag: "ib",
        content: [{ tag: "offline", attrs: { count: "100" } }],
      });

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("offline queue shortfall"),
        expect.objectContaining({ advertised: 150, handedOver: 100 }),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("stop() flushes the event bridge's chain before closing the publisher, so a still-announcing chat is not lost", async () => {
    vi.useFakeTimers();
    try {
      let resolveGroupMetadata: (() => void) | undefined;
      const handlers = new Map<string, ((payload: unknown) => void)[]>();
      const connection: WhatsAppConnection = {
        onEvent: (event, handler) => {
          const list = handlers.get(event) ?? [];
          list.push(handler as (payload: unknown) => void);
          handlers.set(event, list);
        },
        onNode: vi.fn(),
        sendMessage: vi.fn(async () => {}),
        groupMetadata: vi.fn(
          () =>
            new Promise<{ subject?: string; participants: { id: string }[] }>(
              (resolve) => {
                resolveGroupMetadata = () =>
                  resolve({ subject: undefined, participants: [] });
              },
            ),
        ),
        updateMediaMessage: vi.fn(async (message) => message),
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      };
      const publishedTypes: string[] = [];
      let closed = false;
      const backend = new WhatsAppBackend({
        connection,
        mediaDir: "/tmp",
        publisher: {
          publish: async (event) => {
            publishedTypes.push(event.type);
          },
          close: async () => {
            closed = true;
          },
        },
      });

      for (const h of handlers.get("messages.upsert") ?? []) {
        h({
          messages: [
            {
              key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
              message: { conversation: "hi" },
              messageTimestamp: 1_700_000_000,
            },
          ],
        });
      }
      await vi.advanceTimersByTimeAsync(0);

      const stopping = backend.stop();

      // The chat announcement is still awaiting groupMetadata() -- the publisher must not have
      // been closed yet.
      await vi.advanceTimersByTimeAsync(500);
      expect(closed).toBe(false);

      resolveGroupMetadata?.();
      await stopping;

      expect(connection.stop).toHaveBeenCalled();
      expect(publishedTypes).toContain("chat.upserted");
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
