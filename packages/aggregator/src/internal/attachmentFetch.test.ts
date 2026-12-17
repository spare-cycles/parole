import { AttachmentUnavailableError } from "@parole/standard";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFetchAttachmentBytes } from "./attachmentFetch.js";

const routes = [
  { platform: "imessage", baseUrl: "http://imessage.local" },
  { platform: "whatsapp", baseUrl: "http://whatsapp.local" },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createFetchAttachmentBytes", () => {
  it("fetches from the adapter that owns the platform and returns its bytes and content type", async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(Buffer.from("bytes"), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createFetchAttachmentBytes(routes)(
      "imessage",
      "imessage:att:1",
    );

    expect(result.data).toEqual(Buffer.from("bytes"));
    expect(result.mimeType).toBe("image/jpeg");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "http://imessage.local/attachments/imessage%3Aatt%3A1",
    );
  });

  it("falls back to application/octet-stream when the adapter sends no content type", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(Buffer.from("bytes"), { status: 200 })),
    );

    const result = await createFetchAttachmentBytes(routes)(
      "imessage",
      "imessage:att:1",
    );

    expect(result.mimeType).toBe("application/octet-stream");
  });

  // SPC-57. The distinction this whole extraction exists for: a 404 means the bytes are gone for
  // good (the OS evicted an old iMessage blob and left chat.db's row behind), and nothing will ever
  // make a retry succeed. Every other failure may resolve on its own.
  it("translates a 404 into AttachmentUnavailableError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );

    await expect(
      createFetchAttachmentBytes(routes)("imessage", "imessage:att:1"),
    ).rejects.toBeInstanceOf(AttachmentUnavailableError);
  });

  it("throws a plain error for any other non-200, which is NOT permanent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );

    const rejection = createFetchAttachmentBytes(routes)(
      "imessage",
      "imessage:att:1",
    );

    await expect(rejection).rejects.toThrow("returned 503");
    await expect(rejection).rejects.not.toBeInstanceOf(
      AttachmentUnavailableError,
    );
  });

  // Never upload an error body to S3 as though it were the attachment -- the reason the status is
  // checked at all rather than the response being taken at face value.
  it("does not return a body for a non-200 response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(Buffer.from("<html>502 Bad Gateway</html>"), {
            status: 502,
          }),
      ),
    );

    await expect(
      createFetchAttachmentBytes(routes)("imessage", "imessage:att:1"),
    ).rejects.toThrow();
  });

  it("throws when no adapter is configured for the platform", async () => {
    await expect(
      createFetchAttachmentBytes([])("imessage", "imessage:att:1"),
    ).rejects.toThrow("No route configured");
  });
});
