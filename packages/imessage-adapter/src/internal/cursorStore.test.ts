import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CorruptCursorFileError, createCursorStore } from "./cursorStore.js";
import type { FiveCursors } from "./database.js";

function freshStateDir(): string {
  return mkdtempSync(join(tmpdir(), "parole-cursor-"));
}

const CURSORS: FiveCursors = {
  messageRowId: 42,
  dateEdited: 700000000000000000,
  dateRetracted: 0,
  dateRead: 3,
  dateDelivered: 4,
};

describe("cursorStore", () => {
  it("returns null when the file is absent — a genuine first run", () => {
    const store = createCursorStore(freshStateDir());
    expect(store.load()).toBeNull();
  });

  // The trap this closes: requireEnv only checks STATE_DIR is a non-empty string, so it can point
  // at a directory that does not exist. Without the mkdir, readFileSync would ENOENT, load() would
  // read that as "first run", and the adapter would silently tip-seed — SPC-28 all over again.
  it("creates STATE_DIR when it does not exist", async () => {
    const dir = join(freshStateDir(), "nested", "state");
    expect(existsSync(dir)).toBe(false);
    const store = createCursorStore(dir);
    expect(existsSync(dir)).toBe(true);
    await store.save(CURSORS);
    expect(store.load()).toEqual(CURSORS);
  });

  it("round-trips cursors through save/load", async () => {
    const dir = freshStateDir();
    await createCursorStore(dir).save(CURSORS);
    expect(createCursorStore(dir).load()).toEqual(CURSORS);
  });

  it("leaves no temp file behind — the write is atomic", async () => {
    const dir = freshStateDir();
    await createCursorStore(dir).save(CURSORS);
    expect(existsSync(join(dir, "cursors.json"))).toBe(true);
    expect(existsSync(join(dir, "cursors.json.tmp"))).toBe(false);
  });

  it("overwrites a previous position rather than appending to it", async () => {
    const dir = freshStateDir();
    const store = createCursorStore(dir);
    await store.save(CURSORS);
    await store.save({ ...CURSORS, messageRowId: 99 });
    expect(store.load()?.messageRowId).toBe(99);
    const raw: unknown = JSON.parse(
      readFileSync(join(dir, "cursors.json"), "utf8"),
    );
    expect(raw).toEqual({ ...CURSORS, messageRowId: 99 });
  });

  it("throws CorruptCursorFileError on unparseable JSON — never falls back to the tip", () => {
    const dir = freshStateDir();
    writeFileSync(join(dir, "cursors.json"), "{ not json");
    expect(() => createCursorStore(dir).load()).toThrow(CorruptCursorFileError);
  });

  it("throws CorruptCursorFileError when a cursor field is missing", () => {
    const dir = freshStateDir();
    writeFileSync(
      join(dir, "cursors.json"),
      JSON.stringify({ messageRowId: 1 }),
    );
    expect(() => createCursorStore(dir).load()).toThrow(CorruptCursorFileError);
  });

  it("throws CorruptCursorFileError when a cursor field is the wrong type", () => {
    const dir = freshStateDir();
    writeFileSync(
      join(dir, "cursors.json"),
      JSON.stringify({ ...CURSORS, dateRead: "3" }),
    );
    expect(() => createCursorStore(dir).load()).toThrow(CorruptCursorFileError);
  });
});
