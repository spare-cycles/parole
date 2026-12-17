import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentUnavailableError,
  AuthenticationError,
  makeChatId,
  makeParticipantId,
  ValidationError,
} from "@parole/standard";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImessageBackend } from "./imessageBackend.js";
import { OUTBOUND_RETENTION_MS } from "./outboundAttachments.js";
import {
  createFixtureDb,
  insertAttachment,
  insertChat,
  insertChatHandle,
  insertHandle,
  insertMessage,
} from "./testFixtureDb.js";

// readFile stays real for every test in this file except the Full-Disk-Access one, which needs a
// specific errno that no fixture can produce portably (see that test). vi.mock factories are
// hoisted above every const, so the shared handle has to come from vi.hoisted() -- see AGENTS.md.
const { readFileMock } = vi.hoisted(() => ({ readFileMock: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  readFileMock.mockImplementation(actual.readFile);
  return { ...actual, readFile: readFileMock };
});

// Polls for a path's disappearance without depending on how many event-loop turns a fire-and-forget
// rm() takes. stat() is real I/O even under fake timers, so awaiting it is what yields.
async function waitUntilGone(path: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: polling is sequential by definition -- and the await IS the yield.
      await stat(path);
    } catch {
      return;
    }
  }
  throw new Error(`${path} was never removed`);
}

describe("ImessageBackend", () => {
  const sandboxDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(
      sandboxDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("send() builds and runs an AppleScript targeting the resolved native chat guid", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1");
    insertMessage(raw, chatRowId, { handleId, date: 1 }); // any existing row, unrelated to the send

    const runAppleScript = vi.fn(async (_script: string) => {});
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
      senderDeps: { runAppleScript },
    });

    const message = await backend.send({
      target: { in: "chat", chatId: makeChatId("imessage", String(chatRowId)) },
      text: "hi there",
      attachments: [],
    });
    expect(message.text).toBe("hi there");
    // SPC-51 moved this literal into @parole/standard's buildOptimisticSentMessage, so the drift
    // risk moved with it: the platform and the participant-id kind are now two plain-string
    // ARGUMENTS this call site passes, and passing WhatsApp's ("whatsapp"/"jid") — or swapping the
    // two — still compiles. Nothing but these assertions distinguishes that from a correct call;
    // before the move the suite only ever checked `message.text`.
    expect(message.platform).toBe("imessage");
    expect(message.senderId).toBe("imessage:handle:self");
    expect(message.id).toMatch(/^imessage:msg:/);
    expect(runAppleScript).toHaveBeenCalledOnce();
    const script = runAppleScript.mock.calls[0]?.[0] ?? "";
    expect(script).toContain("iMessage;-;+1");
    // No attachments were sent, so the script must not carry a "send POSIX file" line at all.
    expect(script).not.toContain("POSIX file");
    await backend.stop();
  });

  it("send() with an attachment writes it to an adapter-generated temp path, sends only that path via osascript (never a caller-controlled string), and keeps it alive past send() (SPC-59)", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1");
    insertMessage(raw, chatRowId, { handleId, date: 1 });

    const runAppleScript = vi.fn(async (_script: string) => {});
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
      senderDeps: { runAppleScript },
    });

    const message = await backend.send({
      target: { in: "chat", chatId: makeChatId("imessage", String(chatRowId)) },
      attachments: [
        {
          filename: "photo.jpg",
          mimeType: "image/jpeg",
          data: Buffer.from([1, 2, 3]),
        },
      ],
    });
    // The optimistic response never echoes the request's attachments: they have no AttachmentId
    // yet (one is minted only when chat.db's own row is read back), so there is nothing
    // schema-valid to put here — and an attachment-only send still answers with text "".
    expect(message.attachments).toEqual([]);
    expect(message.text).toBe("");

    expect(runAppleScript).toHaveBeenCalledOnce();
    const script = runAppleScript.mock.calls[0]?.[0] ?? "";
    const match = /POSIX file "([^"]+)"/.exec(script);
    expect(match).not.toBeNull();
    const sentPath = match?.[1] ?? "";
    // The security invariant this whole task exists for: the ONLY path osascript ever sees is
    // this adapter's own mkdtemp'd temp path -- rooted under the OS temp dir -- never a caller
    // string passed straight through.
    expect(sentPath.startsWith(tmpdir())).toBe(true);
    // SPC-59, and the inverse of what this asserted before it: the file MUST still be there when
    // send() resolves. Deleting the instant osascript returns is only safe if Messages.app has
    // already taken its own copy by then -- unverified, and if it hasn't, the recipient silently
    // gets the text with no attachment while send() still answers 200.
    await expect(stat(sentPath)).resolves.toBeTruthy();

    await backend.stop();
  });

  // The other half of the deferral: it is a delay, not an abandonment. Without this the fix would
  // trade a data-loss race for an unbounded temp-file leak.
  it("send() removes the temp file once the retention window elapses (SPC-59)", async () => {
    vi.useFakeTimers();
    try {
      const raw = createFixtureDb();
      const handleId = insertHandle(raw, "+1");
      const chatRowId = insertChat(raw, "+1");
      insertMessage(raw, chatRowId, { handleId, date: 1 });

      let capturedScript = "";
      const runAppleScript = vi.fn(async (script: string) => {
        capturedScript = script;
      });
      const backend = new ImessageBackend({
        db: raw,
        attachmentsSandboxRoot: "/tmp/attachments",
        senderDeps: { runAppleScript },
      });

      await backend.send({
        target: {
          in: "chat",
          chatId: makeChatId("imessage", String(chatRowId)),
        },
        attachments: [
          {
            filename: "photo.jpg",
            mimeType: "image/jpeg",
            data: Buffer.from([1, 2, 3]),
          },
        ],
      });
      const sentPath = /POSIX file "([^"]+)"/.exec(capturedScript)?.[1] ?? "";
      await expect(stat(sentPath)).resolves.toBeTruthy();

      await vi.advanceTimersByTimeAsync(OUTBOUND_RETENTION_MS);

      // The timer fires the removal fire-and-forget (nothing awaits a temp-file delete on the way
      // out), so advancing the clock schedules it rather than completing it. Each stat() here is
      // real I/O, which yields to the event loop and lets that rm land -- fake timers don't hold
      // up real fs work.
      await waitUntilGone(sentPath);
      await backend.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // stop() CANCELS a pending cleanup rather than running it: shutdown is exactly when a send is
  // most likely to be recent, so firing early there would reintroduce the race at its worst
  // moment. The file surviving is the intended outcome -- the next boot's sweep collects it.
  it("stop() cancels a pending cleanup instead of running it early (SPC-59)", async () => {
    vi.useFakeTimers();
    try {
      const raw = createFixtureDb();
      const handleId = insertHandle(raw, "+1");
      const chatRowId = insertChat(raw, "+1");
      insertMessage(raw, chatRowId, { handleId, date: 1 });

      let capturedScript = "";
      const runAppleScript = vi.fn(async (script: string) => {
        capturedScript = script;
      });
      const backend = new ImessageBackend({
        db: raw,
        attachmentsSandboxRoot: "/tmp/attachments",
        senderDeps: { runAppleScript },
      });
      await backend.send({
        target: {
          in: "chat",
          chatId: makeChatId("imessage", String(chatRowId)),
        },
        attachments: [
          {
            filename: "photo.jpg",
            mimeType: "image/jpeg",
            data: Buffer.from([1, 2, 3]),
          },
        ],
      });
      const sentPath = /POSIX file "([^"]+)"/.exec(capturedScript)?.[1] ?? "";

      await backend.stop();
      await vi.advanceTimersByTimeAsync(OUTBOUND_RETENTION_MS * 2);

      await expect(stat(sentPath)).resolves.toBeTruthy();
      await rm(sentPath, { force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("send() with an attachment cleans up its temp file even when the AppleScript send fails", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1");
    insertMessage(raw, chatRowId, { handleId, date: 1 });

    let capturedScript = "";
    const runAppleScript = vi.fn(async (script: string) => {
      capturedScript = script;
      throw new Error("osascript failed");
    });
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
      senderDeps: { runAppleScript },
    });

    await expect(
      backend.send({
        target: {
          in: "chat",
          chatId: makeChatId("imessage", String(chatRowId)),
        },
        attachments: [
          {
            filename: "photo.jpg",
            mimeType: "image/jpeg",
            data: Buffer.from([1, 2, 3]),
          },
        ],
      }),
    ).rejects.toThrow();

    const match = /POSIX file "([^"]+)"/.exec(capturedScript);
    expect(match).not.toBeNull();
    const sentPath = match?.[1] ?? "";
    // Even on a failed send, materializeOutboundAttachments' cleanup (send()'s `finally`) must
    // still have removed the temp file -- a failure must not leak it.
    await expect(stat(sentPath)).rejects.toThrow();

    await backend.stop();
  });

  it("listChats/history/search delegate to ImessageDatabase and map rows to standard schema", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1", "Alice");
    insertMessage(raw, chatRowId, { handleId, text: "hello", date: 100 });

    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
    });
    const chats = await backend.listChats();
    expect(chats).toHaveLength(1);
    expect(chats[0]?.name).toBe("Alice");

    const history = await backend.history(chats[0]!.id, { limit: 10 });
    expect(history.messages[0]?.text).toBe("hello");
    expect(history.nextCursor).toBeUndefined();

    const search = await backend.search("hello");
    expect(search.messages).toHaveLength(1);
    await backend.stop();
  });

  it("listChats() resolves real participantIds via the chat's roster, not an empty array", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+33612345678");
    const chatRowId = insertChat(raw, "+33612345678", "Alice");
    insertChatHandle(raw, chatRowId, handleId);

    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
    });
    const chats = await backend.listChats();
    expect(chats[0]?.participantIds).toEqual([
      makeParticipantId("imessage", "handle", "+33612345678"),
    ]);
    await backend.stop();
  });

  it("history()/search() paginate via nextCursor: a limit-sized page reports more, and resuming from it returns the rest without repeats", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1");
    for (let i = 0; i < 3; i++) {
      insertMessage(raw, chatRowId, {
        handleId,
        text: `msg-${i}`,
        date: 100 + i,
      });
    }
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
    });
    const chatId = makeChatId("imessage", String(chatRowId));

    const firstPage = await backend.history(chatId, { limit: 2 });
    expect(firstPage.messages.map((m) => m.text)).toEqual(["msg-0", "msg-1"]);
    expect(firstPage.nextCursor).toBeDefined();

    const secondPage = await backend.history(chatId, {
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.messages.map((m) => m.text)).toEqual(["msg-2"]);
    expect(secondPage.nextCursor).toBeUndefined();

    await backend.stop();
  });

  it("history()'s limit falls back to the default instead of an invalid value silently truncating the page and dropping nextCursor", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1");
    for (let i = 0; i < 3; i++) {
      insertMessage(raw, chatRowId, {
        handleId,
        text: `msg-${i}`,
        date: 100 + i,
      });
    }
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
    });
    const chatId = makeChatId("imessage", String(chatRowId));

    // limit: 0 must not be taken literally — an unclamped 0 makes toHistoryPage's own
    // "fetch limit+1" trick collapse to an empty page with no nextCursor, even though rows exist.
    const page = await backend.history(chatId, { limit: 0 });
    expect(page.messages).toHaveLength(3);
    expect(page.nextCursor).toBeUndefined();

    await backend.stop();
  });

  it("history()/search() hydrate real attachments, and getAttachment() resolves the registered id back to file bytes + true mimeType", async () => {
    const sandboxRoot = await mkdtemp(join(tmpdir(), "imessage-attachments-"));
    sandboxDirs.push(sandboxRoot);
    const attachmentPath = join(sandboxRoot, "photo.jpg");
    await writeFile(attachmentPath, "fake-jpeg-bytes");

    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1");
    const messageRowId = insertMessage(raw, chatRowId, {
      handleId,
      text: "look at this",
      date: 100,
    });
    insertAttachment(raw, messageRowId, {
      filename: attachmentPath,
      mimeType: "image/jpeg",
      totalBytes: 15,
    });

    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: sandboxRoot,
    });

    const history = await backend.history(
      makeChatId("imessage", String(chatRowId)),
    );
    expect(history.messages[0]?.attachments).toHaveLength(1);
    const attachment = history.messages[0]!.attachments[0]!;
    expect(attachment.filename).toBe("photo.jpg");
    expect(attachment.mimeType).toBe("image/jpeg");
    expect(attachment.sizeBytes).toBe(15);

    const search = await backend.search("look at this");
    expect(search.messages[0]?.attachments).toHaveLength(1);

    const resolved = await backend.getAttachment(attachment.id);
    expect(resolved.data.toString()).toBe("fake-jpeg-bytes");
    expect(resolved.mimeType).toBe("image/jpeg");
    expect(resolved.filename).toBe("photo.jpg");

    await backend.stop();
  });

  it("getCapabilities reports iMessage as 5/5 operations and 10/12 events (no typing, no presence)", async () => {
    const raw = createFixtureDb();
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
    });
    const capabilities = backend.getCapabilities();
    expect(capabilities.platform).toBe("imessage");
    expect(Object.values(capabilities.operations).every(Boolean)).toBe(true);
    expect(capabilities.events.typing).toBe(false);
    expect(capabilities.events.presence).toBe(false);
    expect(capabilities.events.groupChanged).toBe(true);
    await backend.stop();
  });

  it("send() and getAttachment() reject an unknown id with ValidationError (400), not a bare Error", async () => {
    const raw = createFixtureDb();
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp/attachments",
    });
    await expect(
      backend.send({
        target: { in: "chat", chatId: makeChatId("imessage", "999") },
        text: "hi",
        attachments: [],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      backend.getAttachment("imessage:att:never-registered"),
    ).rejects.toBeInstanceOf(ValidationError);
    await backend.stop();
  });

  it("stop() waits for the watcher (and its publisher) before closing chat.db", async () => {
    const order: string[] = [];
    const raw = createFixtureDb();
    const realClose = raw.close.bind(raw);
    raw.close = () => {
      order.push("database.close");
      realClose();
    };
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: "/tmp",
      publisher: {
        publish: async () => {},
        // Resolves on a later tick, so a stop() that fails to await the watcher would reach
        // database.close() first and the order below would come back reversed.
        close: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          order.push("publisher.close");
        },
      },
    });

    await backend.stop();

    expect(order).toEqual(["publisher.close", "database.close"]);
  });
  // SPC-57. iOS/macOS evicts old attachment blobs as ordinary space reclamation while leaving
  // chat.db's row -- and its on-disk path -- intact. Before this the readFile ENOENT escaped as an
  // unmapped error: an empty-body 500 that said nothing about whether retrying could ever help.
  // SPC-14's full-history backfill turned that from a rarity into something a first run against a
  // real chat.db will hit routinely.
  it("getAttachment() reports an evicted attachment as AttachmentUnavailableError, not a bare ENOENT", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1");
    const messageRowId = insertMessage(raw, chatRowId, { handleId, date: 1 });
    const sandbox = await mkdtemp(join(tmpdir(), "parole-evicted-"));
    sandboxDirs.push(sandbox);
    // Registered from chat.db, inside the sandbox -- and never created on disk. That IS the
    // eviction: the row and the path survive, the bytes do not.
    insertAttachment(raw, messageRowId, {
      filename: join(sandbox, "gone.jpg"),
      mimeType: "image/jpeg",
    });
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: sandbox,
      senderDeps: { runAppleScript: vi.fn(async () => {}) },
    });
    const page = await backend.history(
      makeChatId("imessage", String(chatRowId)),
    );
    const attachmentId = page.messages[0]?.attachments[0]?.id;
    expect(attachmentId).toBeDefined();

    const rejection = backend.getAttachment(attachmentId ?? "");

    await expect(rejection).rejects.toBeInstanceOf(AttachmentUnavailableError);
    // 404, so a caller can tell "never ask again" from "the adapter was down".
    await expect(rejection).rejects.toMatchObject({
      code: "ATTACHMENT_UNAVAILABLE",
    });
    await backend.stop();
  });

  // SPC-55. The other half of the same branch: ENOENT is permanent, EPERM/EACCES is not. Revoking
  // Full Disk Access is the one failure this adapter is uniquely exposed to and it makes EVERY
  // attachment read fail at once -- so answering it with the empty-body 500 that an unmapped error
  // produces is the worst possible signal. 503 AUTHENTICATION_ERROR says "re-grant access and this
  // same request works", which is exactly true.
  it("getAttachment() reports a Full-Disk-Access failure as AuthenticationError (503), not an unmapped error", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatRowId = insertChat(raw, "+1");
    const messageRowId = insertMessage(raw, chatRowId, { handleId, date: 1 });
    const sandbox = await mkdtemp(join(tmpdir(), "parole-fda-"));
    sandboxDirs.push(sandbox);
    const blobPath = join(sandbox, "locked.jpg");
    await writeFile(blobPath, Buffer.from("secret"));
    insertAttachment(raw, messageRowId, {
      filename: blobPath,
      mimeType: "image/jpeg",
    });
    const backend = new ImessageBackend({
      db: raw,
      attachmentsSandboxRoot: sandbox,
      senderDeps: { runAppleScript: vi.fn(async () => {}) },
    });
    const page = await backend.history(
      makeChatId("imessage", String(chatRowId)),
    );
    const attachmentId = page.messages[0]?.attachments[0]?.id;
    expect(attachmentId).toBeDefined();
    // What revoked Full Disk Access looks like to readFile, injected rather than produced by a
    // chmod: CI runs its jobs as root, and root reads a mode-000 file happily -- so a
    // permissions-based fixture would pass locally and silently prove nothing in CI.
    readFileMock.mockRejectedValueOnce(
      Object.assign(
        new Error(`EACCES: permission denied, open '${blobPath}'`),
        { code: "EACCES" },
      ),
    );

    const rejection = backend.getAttachment(attachmentId ?? "");

    await expect(rejection).rejects.toBeInstanceOf(AuthenticationError);
    await expect(rejection).rejects.toMatchObject({
      code: "AUTHENTICATION_ERROR",
    });
    // SPC-56: the sandbox path lives in `cause`, never in the published message -- which is exactly
    // what the injected error's own text carries, so this would catch a `${cause}` interpolation.
    await expect(rejection).rejects.not.toMatchObject({
      message: expect.stringContaining(sandbox),
    });
    await backend.stop();
  });
});
