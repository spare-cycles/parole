import {
  type AttachmentPayload,
  AttachmentUnavailableError,
} from "@parole/standard";
import { type AdapterRoute, findRouteForPlatform } from "./routing.js";

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

const DEFAULT_MIME_TYPE = "application/octet-stream";

/**
 * Fetches an attachment's bytes from the adapter that owns it, for the ingestion path.
 *
 * Extracted from `server.ts`'s `isMainModule` block rather than left inlined there: that block is
 * executed by no test, and this closure is not wiring — it decides what an adapter's response
 * *means*, which is exactly the kind of thing that should not be living somewhere untestable.
 *
 * A **404** is translated into `AttachmentUnavailableError` (SPC-57). That is the adapter saying
 * the bytes are permanently gone — an iMessage attachment the OS evicted from local storage while
 * leaving `chat.db`'s row and path intact — and it is categorically different from every other
 * failure here, all of which may resolve on their own. `upsert.ts` keeps the row either way (with a
 * NULL `s3_key`, metadata preserved), but the distinction is what lets its log line say whether
 * anyone should ever look again.
 */
export function createFetchAttachmentBytes(routes: AdapterRoute[]) {
  return async (
    platform: string,
    attachmentId: string,
  ): Promise<AttachmentPayload> => {
    // routing.ts's helper, not an inline .find (SPC-50): route resolution has one owner, and this
    // path takes the platform directly because upsert.ts already has it — there is no id to strip.
    const route = findRouteForPlatform(routes, platform);
    if (!route) {
      throw new Error(`No route configured for platform: ${platform}`);
    }
    const response = await fetch(
      `${route.baseUrl}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    if (response.status === HTTP_NOT_FOUND) {
      throw new AttachmentUnavailableError(
        "aggregate",
        `${route.platform} no longer has the bytes for ${attachmentId}`,
      );
    }
    if (response.status !== HTTP_OK) {
      // Without this, a failed adapter response (an error body, an HTML 502 page from a proxy)
      // would be uploaded to S3 as though it were the attachment itself.
      throw new Error(
        `${route.baseUrl} returned ${response.status} for attachment ${attachmentId}`,
      );
    }
    return {
      data: Buffer.from(await response.arrayBuffer()),
      mimeType: response.headers.get("content-type") ?? DEFAULT_MIME_TYPE,
      filename: attachmentId,
    };
  };
}
