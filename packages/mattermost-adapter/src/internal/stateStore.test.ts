import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CorruptStateFileError, createStateStore } from "./stateStore.js";

describe("state store", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "mm-state-"));

  it("is null on a genuine first run and round-trips a save", async () => {
    const stateDir = dir();
    const store = createStateStore(stateDir, "acme");
    expect(store.load()).toBeNull();
    const state = {
      teams: ["t"],
      channels: {
        c: {
          type: "O" as const,
          lastUpdateAt: 5,
          backfill: { beforePostId: null, cutoff: 1 },
        },
      },
    };
    await store.save(state);
    expect(createStateStore(stateDir, "acme").load()).toEqual(state);
    expect(createStateStore(stateDir, "other").load()).toBeNull();
  });

  it("refuses a corrupt file instead of treating it as a first run", () => {
    const stateDir = dir();
    writeFileSync(join(stateDir, "mattermost-acme.json"), "{not json");
    expect(() => createStateStore(stateDir, "acme").load()).toThrow(
      CorruptStateFileError,
    );
    writeFileSync(
      join(stateDir, "mattermost-acme.json"),
      JSON.stringify({ teams: "x" }),
    );
    expect(() => createStateStore(stateDir, "acme").load()).toThrow(
      CorruptStateFileError,
    );
  });
});
