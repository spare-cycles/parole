import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildOpenApiDocument } from "./openapi.js";

describe("buildOpenApiDocument", () => {
  it("assembles all six routes into one OpenAPI document", () => {
    const doc = buildOpenApiDocument();
    expect(Object.keys(doc.paths ?? {})).toEqual(
      expect.arrayContaining([
        "/messages",
        "/chats",
        "/chats/{chatId}/history",
        "/search",
        "/attachments/{attachmentId}",
        "/capabilities",
      ]),
    );
    expect(doc.info.title).toBe("Open Messaging Standard");
  });

  // The drift guard its AsyncAPI sibling has always had (SPC-55). Before this, buildOpenApiDocument
  // had no caller outside this file at all -- it assembled the REST half of the contract and then
  // threw it away, so a route whose Zod schema changed silently changed the published contract with
  // nothing to notice. Regenerate with `pnpm --filter @parole/standard generate:openapi`.
  it("the committed src/openapi.yaml matches the generator's current output", () => {
    const generated = buildOpenApiDocument();
    const committedPath = fileURLToPath(
      new URL("./openapi.yaml", import.meta.url),
    );
    const committed = parse(readFileSync(committedPath, "utf-8"));
    expect(committed).toEqual(generated);
  });
});
