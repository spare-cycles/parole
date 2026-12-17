import type { WAMessage } from "baileys";
import { describe, expect, it, vi } from "vitest";
import {
  AttachmentTracker,
  type CapturedAttachment,
} from "./attachmentTracker.js";
import type { WaAttachmentSource, WaMediaType } from "./mapping.js";
import type { WhatsAppConnection } from "./socket.js";

// The eager download is the one piece of real I/O in this module; mocked so no test ever touches a
// real WhatsApp CDN. See AGENTS.md: mocking an internal module needs vi.hoisted() so the fn
// survives the mock-factory hoist.
const { mockedCacheWaAttachment } = vi.hoisted(() => ({
  mockedCacheWaAttachment: vi.fn(async () => Buffer.from("bytes")),
}));
vi.mock("./media.js", () => ({ cacheWaAttachment: mockedCacheWaAttachment }));

type UpdateMediaMessageFn = WhatsAppConnection["updateMediaMessage"];

// AttachmentTracker calls exactly one method of the socket (updateMediaMessage), so the rest are
// inert stubs. That narrowness is the point of the extraction: this file exercises the whole CDN
// concern with no publisher, no event wiring and no serializing chain -- the equivalent assertions
// through EventBridge all have to drive a full messages.upsert first.
function makeConnection(
  updateMediaMessage?: UpdateMediaMessageFn,
): WhatsAppConnection {
  return {
    onEvent: () => {},
    onNode: () => {},
    sendMessage: vi.fn(async () => {}),
    groupMetadata: vi.fn(async () => ({
      subject: undefined,
      participants: [],
    })),
    updateMediaMessage: updateMediaMessage ?? vi.fn(async (m) => m),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
}

function makeCaptured(
  nativeMessageId: string,
  mediaType: WaMediaType,
  overrides: Partial<WaAttachmentSource> = {},
): CapturedAttachment {
  return {
    nativeMessageId,
    source: {
      mediaType,
      mimeType: "application/octet-stream",
      fileName: `${nativeMessageId}.bin`,
      sizeBytes: 12,
      mediaKey: new Uint8Array([7]),
      directPath: "/stale/path",
      url: undefined,
      ...overrides,
    },
    key: {
      id: nativeMessageId,
      remoteJid: "1@s.whatsapp.net",
      fromMe: false,
      participant: undefined,
    },
  };
}

describe("AttachmentTracker", () => {
  it("resolves a captured source, and returns undefined for one never captured", async () => {
    const tracker = new AttachmentTracker(makeConnection(), "/tmp/wa-media");
    await tracker.capture(makeCaptured("IMG1", "image"));

    expect(tracker.resolve("IMG1")?.directPath).toBe("/stale/path");
    expect(tracker.resolve("never-seen")).toBeUndefined();
  });

  // The two Map writes happen BEFORE the download is awaited, so a lookup is never blocked on a
  // slow (or hung) CDN fetch. Written with a download that never settles: if the writes moved below
  // the await, resolve() would answer undefined here forever.
  it("records the source before the eager download resolves, not after", async () => {
    mockedCacheWaAttachment.mockImplementationOnce(
      () => new Promise<Buffer<ArrayBuffer>>(() => {}),
    );
    const tracker = new AttachmentTracker(makeConnection(), "/tmp/wa-media");

    // Deliberately never awaited: this capture() cannot resolve. It also cannot reject (the
    // download hangs rather than failing), so nothing is left unhandled.
    void tracker.capture(makeCaptured("IMG1", "image"));
    // Let capture() run up to its first await and no further.
    await Promise.resolve();

    expect(tracker.resolve("IMG1")?.mediaType).toBe("image");
  });

  // A failed eager download must not block message ingestion: handleUpsert awaits capture() before
  // it emits, so a rejection propagating out of here would abort that message's broadcast entirely
  // over a merely-cold cache. getAttachment()'s lazy path is the fallback.
  it("swallows (and logs) a failing eager download instead of rejecting", async () => {
    // Restored in a finally (SPC-34), not after the last expect().
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedCacheWaAttachment.mockRejectedValueOnce(new Error("cdn is down"));
      const tracker = new AttachmentTracker(makeConnection(), "/tmp/wa-media");

      await expect(
        tracker.capture(makeCaptured("IMG1", "image")),
      ).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("eager attachment download failed"),
        expect.anything(),
      );
      // Still resolvable: the source was recorded even though its bytes are not warm.
      expect(tracker.resolve("IMG1")).toBeDefined();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("reupload() returns undefined for a message never captured, without touching the socket", async () => {
    const updateMediaMessage = vi.fn(async (m: WAMessage) => m);
    const tracker = new AttachmentTracker(
      makeConnection(updateMediaMessage),
      "/tmp/wa-media",
    );

    await expect(tracker.reupload("never-seen")).resolves.toBeUndefined();
    expect(updateMediaMessage).not.toHaveBeenCalled();
  });

  // buildReuploadMessageContent's per-media-type branch selection. eventBridge.test.ts pins the
  // `document` branch; a table-driven mix-up (or a copy-paste between two branches) would leave
  // Baileys unable to find the mediaKey it is asked to retry, and only these cases would notice.
  it.each([
    ["video", "videoMessage"],
    ["audio", "audioMessage"],
    ["image", "imageMessage"],
  ] as const)("reupload() of a %s sends it back under %s", async (mediaType, expectedField) => {
    const updateMediaMessage = vi.fn(async (message: WAMessage) => {
      const content = message.message as Record<
        string,
        Record<string, unknown> | undefined
      >;
      return {
        ...message,
        message: {
          [expectedField]: {
            ...content[expectedField],
            directPath: "/fresh/path",
          },
        },
      };
    });
    const tracker = new AttachmentTracker(
      makeConnection(updateMediaMessage),
      "/tmp/wa-media",
    );
    await tracker.capture(makeCaptured("MED1", mediaType));

    const refreshed = await tracker.reupload("MED1");

    expect(refreshed?.directPath).toBe("/fresh/path");
    expect(updateMediaMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: {
          [expectedField]: expect.objectContaining({
            mediaKey: new Uint8Array([7]),
          }),
        },
      }),
    );
  });

  // A response the mapper cannot read is a FAILED reupload, and getAttachment() must see it as one:
  // resolving undefined here is indistinguishable from "never captured", which sends the caller
  // down the "nothing to retry" path instead of surfacing a real platform failure.
  it("reupload() throws when the device answers with no recognizable media content", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const updateMediaMessage = vi.fn(async (message: WAMessage) => ({
        ...message,
        message: { conversation: "not media at all" },
      }));
      const tracker = new AttachmentTracker(
        makeConnection(updateMediaMessage),
        "/tmp/wa-media",
      );
      await tracker.capture(makeCaptured("DOC1", "document"));

      await expect(tracker.reupload("DOC1")).rejects.toThrow(
        /no recognizable media content/,
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("media reupload for DOC1 failed"),
        expect.anything(),
      );
      // The stale source is left in place, not blanked by the failed refresh.
      expect(tracker.resolve("DOC1")?.directPath).toBe("/stale/path");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
