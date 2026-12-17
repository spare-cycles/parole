import { describe, expect, it } from "vitest";
import { createS3AttachmentStore } from "./s3.js";

// Manual integration test, deliberately excluded from `pnpm test`/CI (see vitest.config.ts's
// **/*.manual.test.ts exclusion) — it opens a REAL S3-compatible connection and can only be
// verified by hand, against the `docker compose up -d` MinIO from Task 14. Run it directly
// (after creating the `openmsg-test` bucket via the MinIO console at localhost:9001 or `mc mb`)
// with:
//   MANUAL_S3_ENDPOINT=http://localhost:9000 \
//     AWS_ACCESS_KEY_ID=openmsg AWS_SECRET_ACCESS_KEY=openmsg123 \
//     pnpm --filter @parole/aggregator exec vitest run src/internal/s3.manual.test.ts
const S3_ENDPOINT = process.env.MANUAL_S3_ENDPOINT;

describe.skipIf(!S3_ENDPOINT)("S3/MinIO (manual)", () => {
  it("upload then fetch round-trips the same bytes", async () => {
    const store = createS3AttachmentStore({
      bucket: "openmsg-test",
      region: "us-east-1",
      endpoint: S3_ENDPOINT,
      forcePathStyle: true,
    });
    await store.upload("manual-test-key", Buffer.from("hello"), "text/plain");
    const result = await store.fetch("manual-test-key");
    expect(result?.data.toString()).toBe("hello");
    expect(result?.mimeType).toBe("text/plain");
  });

  it("delete() removes the object so a subsequent fetch() returns null", async () => {
    const store = createS3AttachmentStore({
      bucket: "openmsg-test",
      region: "us-east-1",
      endpoint: S3_ENDPOINT,
      forcePathStyle: true,
    });
    await store.upload("manual-delete-key", Buffer.from("bye"), "text/plain");
    await store.delete("manual-delete-key");
    await expect(store.fetch("manual-delete-key")).resolves.toBeNull();
  });
});
