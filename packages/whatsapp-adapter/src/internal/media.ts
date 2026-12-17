import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { downloadContentFromMessage } from "baileys";
import { isRecord } from "./binaryNode.js";
import type { WaAttachmentSource } from "./mapping.js";

// downloadContentFromMessage takes just {mediaKey, directPath, url} + a media type — it fetches
// and decrypts directly from WhatsApp's CDN, with no dependency on a live socket (confirmed
// against the real, installed `baileys@7.0.0-rc13` package: lib/Utils/messages-media.d.ts).
// WhatsApp expires old media server-side; once that happens, downloadContentFromMessage throws a
// `@hapi/boom` Boom whose `output.statusCode` is 404 or 410 (verified against the installed
// package's lib/Utils/messages-media.js: getHttpStream throws `new Boom(msg, {statusCode:
// response.status})` on a non-ok CDN response — the same pair of codes Baileys' own
// `REUPLOAD_REQUIRED_STATUS` constant in lib/Utils/messages.js treats as reupload-triggering).
// isExpiredMediaError() below detects exactly that, so WhatsAppBackend.getAttachment() (the only
// caller with access to the live socket connection this function doesn't have) can request a
// fresh reupload before giving up — see EventBridge.reuploadAttachmentSource().
export async function downloadWaAttachment(
  source: WaAttachmentSource,
): Promise<Buffer> {
  const stream = await downloadContentFromMessage(
    {
      mediaKey: source.mediaKey,
      directPath: source.directPath,
      url: source.url,
    },
    source.mediaType,
  );
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The two HTTP statuses WhatsApp's CDN uses for media it has expired and garbage-collected.
// Duck-typed against the real `@hapi/boom` Boom shape (`isBoom: true`, `output.statusCode`)
// rather than importing @hapi/boom's own Boom class, since this package depends on it only
// transitively (through baileys), not directly — duck-typing needs no new dependency declaration.
// Note Baileys' OWN downloadMediaMessage() helper checks `error.status` instead, which a real
// Boom never sets (only `output.statusCode`); that mismatch (verified against the installed
// baileys@7.0.0-rc13 and @hapi/boom@9.1.4 packages) is why this adapter drives the reupload retry
// itself (see whatsappBackend.ts's getAttachment()) rather than delegating to Baileys'
// README-recommended `reuploadRequest` wiring.
const REUPLOAD_REQUIRED_STATUS_CODES: ReadonlySet<number> = new Set([404, 410]);

export function isExpiredMediaError(error: unknown): boolean {
  return (
    isRecord(error) &&
    error.isBoom === true &&
    isRecord(error.output) &&
    typeof error.output.statusCode === "number" &&
    REUPLOAD_REQUIRED_STATUS_CODES.has(error.output.statusCode)
  );
}

// The on-disk cache location for a given attachment's bytes, keyed by the WhatsApp message's own
// native id. encodeURIComponent() keeps a native id containing "/" (or any path separator) from
// escaping mediaDir. Both the eager download path (EventBridge) and the lazy fallback
// (WhatsAppBackend.getAttachment) resolve a cached file through here, so they can never disagree
// on where a given attachment's bytes live.
export function cachedAttachmentPath(
  mediaDir: string,
  nativeMessageId: string,
): string {
  return join(mediaDir, encodeURIComponent(nativeMessageId));
}

// Download an attachment's bytes and write them through to the on-disk cache, returning the bytes.
// Shared by the eager (on-receipt) and lazy (on-first-request) paths so both agree on the cached
// file's path.
export async function cacheWaAttachment(
  nativeMessageId: string,
  source: WaAttachmentSource,
  mediaDir: string,
): Promise<Buffer> {
  const data = await downloadWaAttachment(source);
  await mkdir(mediaDir, { recursive: true });
  await writeFile(cachedAttachmentPath(mediaDir, nativeMessageId), data);
  return data;
}
