import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentStore } from "./attachments.js";

describe("AttachmentStore", () => {
  it("registers a path inside the sandbox and resolves it back by id", () => {
    const store = new AttachmentStore(
      "/Users/test/Library/Messages/Attachments",
    );
    const id = store.register(
      "token1",
      "/Users/test/Library/Messages/Attachments/ab/cd/photo.jpg",
    );
    expect(id).toBe("imessage:att:token1");
    expect(store.resolve(id)).toBe(
      "/Users/test/Library/Messages/Attachments/ab/cd/photo.jpg",
    );
  });

  it("throws when registering a path outside the sandbox root", () => {
    const store = new AttachmentStore(
      "/Users/test/Library/Messages/Attachments",
    );
    expect(() => store.register("token2", "/etc/passwd")).toThrow();
  });

  it("throws when registering a traversal path that resolves outside the sandbox", () => {
    const store = new AttachmentStore(
      "/Users/test/Library/Messages/Attachments",
    );
    expect(() =>
      store.register(
        "token3",
        "/Users/test/Library/Messages/Attachments/../../../../etc/passwd",
      ),
    ).toThrow();
  });

  it("resolve returns undefined for an id that was never registered (a guessed/crafted id)", () => {
    const store = new AttachmentStore(
      "/Users/test/Library/Messages/Attachments",
    );
    expect(store.resolve("imessage:att:never-registered")).toBeUndefined();
  });

  it("a sibling path that merely shares the sandbox root as a string prefix is still rejected", () => {
    const store = new AttachmentStore(
      "/Users/test/Library/Messages/Attachments",
    );
    expect(() =>
      store.register(
        "token4",
        "/Users/test/Library/Messages/AttachmentsEvil/photo.jpg",
      ),
    ).toThrow();
  });

  describe("symlink escapes (require real files on disk)", () => {
    const dirs: string[] = [];
    afterEach(async () => {
      await Promise.all(
        dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
      );
    });

    it("resolve() returns undefined for a path that is lexically inside the sandbox but a symlink to outside it", async () => {
      const sandboxRoot = await mkdtemp(join(tmpdir(), "attachments-sandbox-"));
      const outsideDir = await mkdtemp(join(tmpdir(), "attachments-outside-"));
      dirs.push(sandboxRoot, outsideDir);
      const secretFile = join(outsideDir, "secret.txt");
      await writeFile(secretFile, "top secret");
      const linkPath = join(sandboxRoot, "photo.jpg");
      await symlink(secretFile, linkPath);

      const store = new AttachmentStore(sandboxRoot);
      const id = store.register("token1", linkPath);
      expect(store.resolve(id)).toBeUndefined();
    });

    it("resolve() still returns the real path for a genuine file inside the sandbox", async () => {
      const sandboxRoot = await mkdtemp(join(tmpdir(), "attachments-sandbox-"));
      dirs.push(sandboxRoot);
      const filePath = join(sandboxRoot, "photo.jpg");
      await writeFile(filePath, "real bytes");

      const store = new AttachmentStore(sandboxRoot);
      const id = store.register("token1", filePath);
      expect(store.resolve(id)).toBe(await realpath(filePath));
    });
  });
});
