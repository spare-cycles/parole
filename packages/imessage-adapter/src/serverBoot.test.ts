import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AmqpPublisher } from "@parole/standard";
import { beforeEach, describe, expect, it, vi } from "vitest";
// biome-ignore lint/style/noRestrictedImports: a test for server.ts's boot composition needs the same internal types server.ts itself composes.
import type { FiveCursors } from "./internal/database.js";
import { createBackendConfig, readEnvConfig } from "./server.js";

// createBackendConfig never touches the db or the publisher -- it only threads them into the config
// object -- so opaque stand-ins are honest here. `as` is permitted in *.test.ts (no-as-cast.grit
// exempts test files); it is banned in the production code under test.
const fakeDb = {} as never;
const fakePublisher: AmqpPublisher = {
  publish: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
};

const CURSORS: FiveCursors = {
  messageRowId: 4242,
  dateEdited: 1,
  dateRetracted: 2,
  dateRead: 3,
  dateDelivered: 4,
};

function fullEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    CHAT_DB_PATH: "/tmp/chat.db",
    ATTACHMENTS_SANDBOX_ROOT: "/tmp/attachments",
    STATE_DIR: "/tmp/state",
    AMQP_URL: "amqp://localhost",
    ...overrides,
  };
}

describe("readEnvConfig", () => {
  it("reads every required variable", () => {
    expect(readEnvConfig(fullEnv())).toEqual({
      chatDbPath: "/tmp/chat.db",
      attachmentsSandboxRoot: "/tmp/attachments",
      stateDir: "/tmp/state",
      amqpUrl: "amqp://localhost",
      port: 3000,
    });
  });

  it("honours PORT when set, and defaults to 3000 when not", () => {
    expect(readEnvConfig(fullEnv({ PORT: "9999" })).port).toBe(9999);
    expect(readEnvConfig(fullEnv()).port).toBe(3000);
  });

  // Each of these is required for a reason the process cannot recover from: no STATE_DIR means the
  // watcher re-seeds from chat.db's tip on every boot (SPC-28); no AMQP_URL means events have
  // nowhere to go at all, since the WS /events stream is gone.
  it.each([
    "CHAT_DB_PATH",
    "ATTACHMENTS_SANDBOX_ROOT",
    "STATE_DIR",
    "AMQP_URL",
  ])("refuses to boot without %s", (name) => {
    expect(() => readEnvConfig(fullEnv({ [name]: undefined }))).toThrow(
      new RegExp(name),
    );
  });
});

describe("createBackendConfig", () => {
  let stateDir: string;

  // createBackendConfig is NOT pure: createCursorStore() calls mkdirSync(stateDir) at construction
  // (internal/cursorStore.ts:57). A test that just used fullEnv()'s hardcoded "/tmp/state" would
  // silently create that directory on whatever machine ran the suite, and would fail for reasons
  // having nothing to do with its assertion on a box where /tmp/state already exists as a FILE.
  // Every test in this block gets a real, disposable directory.
  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "spc30-imessage-"));
  });

  // MUTATION (d). THE test this ticket exists for. Delete
  // `cursorStore: createCursorStore(env.stateDir)` from server.ts and, before this test existed, CI
  // stayed GREEN -- typecheck exit 0, all 328 tests passing, biome exit 0 (two noUnused* warnings,
  // which CI does not fail on) -- while production silently reverted to re-seeding the watcher's
  // cursors from chat.db's tip on every restart. That is SPC-28: permanent data loss on every
  // redeploy, with nothing anywhere to tell you.
  //
  // It asserts the cursor store is not merely PRESENT but rooted at STATE_DIR, by round-tripping
  // through the real filesystem: a stub that satisfies `toBeDefined()` while writing to the wrong
  // directory would be the same bug wearing a passing test.
  it("wires a cursorStore rooted at STATE_DIR", async () => {
    const config = createBackendConfig(
      readEnvConfig(fullEnv({ STATE_DIR: stateDir })),
      { db: fakeDb, publisher: fakePublisher },
    );

    expect(config.cursorStore).toBeDefined();
    await config.cursorStore?.save(CURSORS);

    const written: unknown = JSON.parse(
      readFileSync(join(stateDir, "cursors.json"), "utf8"),
    );
    expect(written).toEqual(CURSORS);
    expect(config.cursorStore?.load()).toEqual(CURSORS);
  });

  it("threads the db, the publisher and the sandbox root through untouched", () => {
    const config = createBackendConfig(
      readEnvConfig(fullEnv({ STATE_DIR: stateDir })),
      { db: fakeDb, publisher: fakePublisher },
    );
    expect(config.db).toBe(fakeDb);
    expect(config.publisher).toBe(fakePublisher);
    expect(config.attachmentsSandboxRoot).toBe("/tmp/attachments");
  });
});
