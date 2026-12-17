import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CorruptStateFileError, createSlackState } from "./state.js";

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "slack-state-"));
}

describe("createSlackState", () => {
  it("translates an aliased channel both ways and survives a restart", async () => {
    const dir = freshDir();
    const first = createSlackState(dir);
    await first.recordAlias("G_NEW", "G_OLD");
    expect(first.paroleChannelId("G_NEW")).toBe("G_OLD");
    expect(first.slackChannelId("G_OLD")).toBe("G_NEW");
    expect(first.paroleChannelId("C_OTHER")).toBe("C_OTHER");

    const second = createSlackState(dir);
    expect(second.paroleChannelId("G_NEW")).toBe("G_OLD");
    expect(second.slackChannelId("G_OLD")).toBe("G_NEW");
  });

  it("keeps pointing a second rename at the id Parole first published", async () => {
    const state = createSlackState(freshDir());
    await state.recordAlias("G_2", "G_1");
    await state.recordAlias("G_3", "G_2");
    expect(state.paroleChannelId("G_3")).toBe("G_1");
  });

  it("persists per-team channel progress", async () => {
    const dir = freshDir();
    const state = createSlackState(dir);
    expect(state.progress("T1", "C1")).toEqual({});
    await state.setProgress("T1", "C1", { cursor: "1765900000.000100" });
    await state.setProgress("T2", "C9", {
      backfill: { newest: "5.0", resumeBefore: "3.0" },
    });
    const reloaded = createSlackState(dir);
    expect(reloaded.progress("T1", "C1").cursor).toBe("1765900000.000100");
    expect(reloaded.knownChannels("T1")).toEqual(["C1"]);
    expect(reloaded.progress("T2", "C9").backfill?.resumeBefore).toBe("3.0");
  });

  it("refuses to start on a corrupt file instead of treating it as a first run", () => {
    const dir = freshDir();
    writeFileSync(join(dir, "slack-state.json"), "{not json");
    expect(() => createSlackState(dir)).toThrow(CorruptStateFileError);
  });
});
