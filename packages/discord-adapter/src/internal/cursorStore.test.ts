import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CorruptCursorFileError,
  createCursorStore,
  createMemoryCursorStore,
} from "./cursorStore.js";
import { CursorTracker } from "./cursorTracker.js";

const origin = { guildId: "1", parentId: null };

describe("cursor file", () => {
  it("round-trips, and null means a genuine first run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "discord-cursors-"));
    const store = createCursorStore(dir);
    expect(store.load()).toBeNull();
    await store.save({
      "10": {
        ...origin,
        high: "99",
        backfill: { state: "done" },
        threadsScannedAtMs: null,
        parentId: null,
      },
    });
    expect(createCursorStore(dir).load()?.["10"]?.high).toBe("99");
  });

  it("refuses a corrupt file instead of silently re-backfilling", () => {
    const dir = mkdtempSync(join(tmpdir(), "discord-cursors-"));
    writeFileSync(join(dir, "discord-cursors.json"), "{ not json");
    expect(() => createCursorStore(dir).load()).toThrow(CorruptCursorFileError);
  });
});

describe("CursorTracker", () => {
  it("holds a live message's id back while its channel is healing, so a crash cannot skip the gap", async () => {
    const store = createMemoryCursorStore({
      "10": {
        ...origin,
        high: "100",
        backfill: { state: "done" },
        threadsScannedAtMs: null,
      },
    });
    const tracker = new CursorTracker(store, () => {});
    tracker.beginHeal("10");
    await tracker.observe("10", "500");
    expect(store.saved()?.["10"]?.high).toBe("100");
    await tracker.endHeal("10", "250");
    expect(store.saved()?.["10"]?.high).toBe("500");
  });

  it("never moves the high-water id backwards", async () => {
    const store = createMemoryCursorStore({
      "10": {
        ...origin,
        high: "100",
        backfill: { state: "done" },
        threadsScannedAtMs: null,
      },
    });
    const tracker = new CursorTracker(store, () => {});
    await tracker.observe("10", "50");
    expect(tracker.get("10")?.high).toBe("100");
  });
});
