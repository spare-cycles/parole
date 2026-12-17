import { mkdir, mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  materializeOutboundAttachments,
  OUTBOUND_TEMP_PREFIX,
  sweepOutboundTempDirs,
} from "./outboundAttachments.js";

describe("materializeOutboundAttachments", () => {
  it("writes each buffer to a real temp file and preserves the filename basename", async () => {
    const { paths, cleanup } = await materializeOutboundAttachments([
      {
        filename: "photo.jpg",
        mimeType: "image/jpeg",
        data: Buffer.from([1, 2, 3]),
      },
    ]);
    expect(paths).toHaveLength(1);
    expect(paths[0]!.endsWith("photo.jpg")).toBe(true);
    expect([...(await readFile(paths[0]!))]).toEqual([1, 2, 3]);
    await cleanup();
  });

  it("strips path separators from the filename so no caller path escapes", async () => {
    const { paths, cleanup } = await materializeOutboundAttachments([
      {
        filename: "../../etc/passwd",
        mimeType: "text/plain",
        data: Buffer.from([0]),
      },
    ]);
    expect(paths[0]!.endsWith("passwd")).toBe(true);
    expect(paths[0]!.includes("..")).toBe(false);
    await cleanup();
  });

  it("strips control characters (e.g. a newline) from the filename so the AppleScript literal can't be corrupted", async () => {
    const { paths, cleanup } = await materializeOutboundAttachments([
      {
        filename: "photo\n.jpg",
        mimeType: "image/jpeg",
        data: Buffer.from([1, 2, 3]),
      },
    ]);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: deliberately asserts no ASCII control character (U+0000-U+001F) survived into the materialized path.
    expect(/[\x00-\x1f]/.test(paths[0]!)).toBe(false);
    expect([...(await readFile(paths[0]!))]).toEqual([1, 2, 3]);
    await cleanup();
  });

  it("keeps colliding filenames separate", async () => {
    const { paths, cleanup } = await materializeOutboundAttachments([
      { filename: "a.txt", mimeType: "text/plain", data: Buffer.from([1]) },
      { filename: "a.txt", mimeType: "text/plain", data: Buffer.from([2]) },
    ]);
    expect(paths[0]).not.toBe(paths[1]);
    expect([...(await readFile(paths[0]!))]).toEqual([1]);
    expect([...(await readFile(paths[1]!))]).toEqual([2]);
    await cleanup();
  });

  it("cleanup removes every temp file", async () => {
    const { paths, cleanup } = await materializeOutboundAttachments([
      { filename: "a.txt", mimeType: "text/plain", data: Buffer.from([1]) },
    ]);
    await cleanup();
    await expect(stat(paths[0]!)).rejects.toThrow();
  });

  it("returns no paths for an empty list", async () => {
    const { paths, cleanup } = await materializeOutboundAttachments([]);
    expect(paths).toEqual([]);
    await cleanup();
  });
});

// SPC-59. Cleanup is deferred rather than immediate, because whether `osascript send` returns only
// after Messages.app has taken its own copy is unverified -- so this sweep is what stops the
// deferral from turning into an unbounded leak across crashes, redeploys and cancelled timers.
describe("sweepOutboundTempDirs", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function scratchDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "parole-sweep-test-"));
    roots.push(dir);
    return dir;
  }

  async function agedDir(parent: string, name: string, ageMs: number) {
    const dir = join(parent, name);
    await mkdir(dir);
    const when = new Date(Date.now() - ageMs);
    await utimes(dir, when, when);
    return dir;
  }

  it("removes an outbound temp dir older than the retention window", async () => {
    const parent = await scratchDir();
    const old = await agedDir(
      parent,
      `${OUTBOUND_TEMP_PREFIX}old`,
      10 * 60_000,
    );

    const swept = await sweepOutboundTempDirs({
      dir: parent,
      retentionMs: 5 * 60_000,
    });

    expect(swept).toEqual([old]);
    await expect(stat(old)).rejects.toThrow();
  });

  // The one that matters most: a send that is still in flight -- possibly from a SECOND adapter
  // process sharing this tmpdir -- must survive. Age is the only thing separating "abandoned" from
  // "in use", since the sweeper has no visibility into another process's pending timers.
  it("leaves a dir younger than the retention window alone", async () => {
    const parent = await scratchDir();
    const fresh = await agedDir(parent, `${OUTBOUND_TEMP_PREFIX}fresh`, 1_000);

    const swept = await sweepOutboundTempDirs({
      dir: parent,
      retentionMs: 5 * 60_000,
    });

    expect(swept).toEqual([]);
    await expect(stat(fresh)).resolves.toBeTruthy();
  });

  // Scoped by prefix: os.tmpdir() is shared with the rest of the machine, so an old directory that
  // isn't ours is not ours to delete, however stale it looks.
  it("never touches a directory that isn't this adapter's, however old", async () => {
    const parent = await scratchDir();
    const other = await agedDir(parent, "someone-elses-temp", 60 * 60_000);

    expect(await sweepOutboundTempDirs({ dir: parent })).toEqual([]);
    await expect(stat(other)).resolves.toBeTruthy();
  });

  it("resolves quietly when the directory does not exist", async () => {
    await expect(
      sweepOutboundTempDirs({ dir: join(tmpdir(), "parole-nonexistent-xyz") }),
    ).resolves.toEqual([]);
  });
});
