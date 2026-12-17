# iMessage Historical Backfill (SPC-14) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a genuine first run (no persisted cursor yet), the iMessage adapter's `Watcher` backfills `chat.db`'s full history into the aggregator instead of silently starting at the tip — without ever materializing the whole message table (and every attachment it references) in one query or one poll tick.

**Architecture:** Two changes to `packages/imessage-adapter/src/internal/`, both minimal and reusing existing machinery:
1. `database.ts`'s `queryChanges()` gains an optional `limit` parameter (mirroring the `resolveLimit()` pattern `queryHistory`/`querySearch` already use), so it returns at most one bounded, `ORDER BY ROWID ASC` chunk instead of the entire table.
2. `watcher.ts`'s constructor seeds a genuine first run's cursors at all-zero (`ZERO_CURSORS` — "replay everything") instead of `database.queryCurrentCursors()` (the tip), and `runPoll()` forwards a new `WatcherOptions.queryChangesLimit` through to `queryChanges()`.

No new chunking loop, no new "backfill mode," and no changes to `cursorStore.ts` or the aggregator: `Watcher.start()`'s existing `setInterval` poll tick already repeats `runPoll()`'s single-query → emit → confirm → persist-cursor cycle (SPC-28) forever, so bounding the query with `LIMIT` turns each *existing* poll tick into one backfill chunk for free. The timer is the pacer between chunks; the untouched confirm-then-persist cursor logic makes each chunk resumable across a restart.

**Tech Stack:** TypeScript, `node:sqlite` (`DatabaseSync`), Vitest. No new dependencies.

## Global Constraints

- `tsconfig.base.json`'s `noUncheckedIndexedAccess: true` is enforced by CI (`pnpm typecheck`) — guard any new array/tuple indexing with `?.` or `!`.
- No `as`-casts in production code (`biome-plugins/no-as-cast.grit` bans `TsAsExpression` outside `*.test.ts`). Test files may use `as` freely.
- Biome `noFloatingPromises`/`noMisusedPromises`/`noExplicitAny`/`noConsole`/`noExcessiveCognitiveComplexity` are raised to `error`; `pnpm lint` must stay clean.
- Comments only where the WHY is non-obvious (hidden constraint, subtle invariant) — match this file's existing terse style, no "what this code does" narration.
- Every new/changed test must pass under `pnpm --filter @parole/imessage-adapter test` (this ticket's tests are ordinary unit tests against an in-memory `node:sqlite` fixture — no `*.manual.test.ts` involved).

---

## File Structure

- Modify: `packages/imessage-adapter/src/internal/database.ts` — add `limit` param + `DEFAULT_CHANGES_LIMIT`/`resolveChangesLimit` to `queryChanges()`.
- Modify: `packages/imessage-adapter/src/internal/database.test.ts` — new tests for the LIMIT behavior.
- Modify: `packages/imessage-adapter/src/internal/watcher.ts` — flip the first-run seed to `ZERO_CURSORS`; add `WatcherOptions.queryChangesLimit` and thread it into `runPoll()`'s `queryChanges()` call.
- Modify: `packages/imessage-adapter/src/internal/watcher.test.ts` — flip the now-stale "falls back to chat.db's tip" test to assert full replay; add a new `describe("Watcher: chunked backfill (SPC-14)")` block.
- Modify: `CLAUDE.md` — update the stale "iMessage has no historical backfill" Gotcha bullet (lines 453-469) now that SPC-14 is implemented.

---

### Task 1: Bounded, paced `queryChanges()`

**Files:**
- Modify: `packages/imessage-adapter/src/internal/database.ts:166-189` (the `queryChanges` method)
- Test: `packages/imessage-adapter/src/internal/database.test.ts:24-153` (the `describe("ImessageDatabase.queryChanges", ...)` block)

**Interfaces:**
- Consumes: nothing new — `FiveCursors` (already defined at `database.ts:15-21`).
- Produces: `queryChanges(cursors: FiveCursors, limit?: number): RawMessageRow[]` — same return shape as today, now bounded. A non-positive/non-integer/omitted `limit` falls back to `DEFAULT_CHANGES_LIMIT = 500`. Task 2's `Watcher` consumes this new second parameter.

- [ ] **Step 1: Write the failing tests**

Add these two `it` blocks at the end of the existing `describe("ImessageDatabase.queryChanges", ...)` block in `packages/imessage-adapter/src/internal/database.test.ts` (immediately before its closing `});` — currently line 153):

```ts
  it("limits the returned rows to the requested chunk size, oldest ROWID first", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, { handleId, text: "first", date: 100 });
    insertMessage(raw, chatId, { handleId, text: "second", date: 200 });
    insertMessage(raw, chatId, { handleId, text: "third", date: 300 });
    const db = new ImessageDatabase(raw);

    const changes = db.queryChanges(
      {
        messageRowId: 0,
        dateEdited: 0,
        dateRetracted: 0,
        dateRead: 0,
        dateDelivered: 0,
      },
      2,
    );
    expect(changes).toHaveLength(2);
    expect(changes.map((row) => row.text)).toEqual(["first", "second"]);
  });

  it("falls back to the default chunk size for a non-positive or non-integer limit", () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, { handleId, text: "only", date: 100 });
    const db = new ImessageDatabase(raw);
    const cursors = {
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    };

    expect(db.queryChanges(cursors, 0)).toHaveLength(1);
    expect(db.queryChanges(cursors, -5)).toHaveLength(1);
    expect(db.queryChanges(cursors, 1.5)).toHaveLength(1);
  });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @parole/imessage-adapter test -- database.test.ts`
Expected: FAIL — `queryChanges` currently accepts only one argument; the `limit` param is silently ignored by the current implementation (no LIMIT clause exists), so the first new test fails because all 3 rows come back instead of 2. (The second test technically can't fail on arity since TS is compiled, but will fail at the assertion once the first test's expectation exposes the missing behavior — confirm both new tests are red before proceeding.)

- [ ] **Step 3: Implement the LIMIT-bounded query**

In `packages/imessage-adapter/src/internal/database.ts`, add a new constant and helper near the existing `DEFAULT_HISTORY_LIMIT`/`resolveLimit` (around line 146-156):

```ts
const DEFAULT_HISTORY_LIMIT = 50;
const SQLITE_BUSY_TIMEOUT_MS = 5000;
// SPC-14: queryChanges() has no other pacing mechanism of its own — Watcher's poll timer is what
// spaces chunks apart, but the chunk SIZE has to be bounded here, or a genuine first run (which
// seeds from ROWID 0, see watcher.ts) would return chat.db's entire message table in one call.
const DEFAULT_CHANGES_LIMIT = 500;

// Defense in depth for direct callers of this class (imessageBackend.ts validates its own input,
// but this is the layer that actually builds the SQL): a non-positive limit reaches SQLite's
// LIMIT clause directly, and SQLite treats a negative value as "no limit", returning every row.
function resolveLimit(limit: number | undefined): number {
  return typeof limit === "number" && Number.isInteger(limit) && limit > 0
    ? limit
    : DEFAULT_HISTORY_LIMIT;
}

function resolveChangesLimit(limit: number | undefined): number {
  return typeof limit === "number" && Number.isInteger(limit) && limit > 0
    ? limit
    : DEFAULT_CHANGES_LIMIT;
}
```

Then replace the `queryChanges` method body (`database.ts:166-189`):

```ts
  queryChanges(cursors: FiveCursors, limit?: number): RawMessageRow[] {
    // The Apple-epoch-nanosecond date columns of present-day messages overflow
    // Number.MAX_SAFE_INTEGER, so read integers as bigint (setReadBigInts is not chainable —
    // it returns undefined — so hold the statement in a local const first).
    //
    // SPC-14: LIMIT is safe to combine with ORDER BY m.ROWID ASC here, even though the WHERE
    // clause is a 5-way OR across independently-advancing cursors, not a single monotonic key.
    // `m.ROWID > cursor.messageRowId` alone unconditionally matches every row in
    // (old messageRowId, new messageRowId] regardless of the other four cursors, so
    // nextCursors()'s advance to MAX(ROWID) over a fetched chunk can never skip a row -- and a
    // row mutated after its own chunk already passed is still caught, out of ROWID order, via
    // whichever of the other four cursors it tripped, on the very next poll. Do not change this
    // ORDER BY, or apply LIMIT differently, without re-deriving that argument: it is the entire
    // correctness basis for chunked backfill, and there is no test that would catch a violation
    // of it under a query shape this comment doesn't already cover.
    const stmt = this.db.prepare(`
      ${MESSAGE_SELECT}
      WHERE m.ROWID > ? OR m.date_edited > ? OR m.date_retracted > ? OR m.date_read > ? OR m.date_delivered > ?
      ORDER BY m.ROWID ASC
      LIMIT ?
    `);
    stmt.setReadBigInts(true);
    const rows = stmt.all(
      cursors.messageRowId,
      cursors.dateEdited,
      cursors.dateRetracted,
      cursors.dateRead,
      cursors.dateDelivered,
      resolveChangesLimit(limit),
    );
    const result: RawMessageRow[] = [];
    for (const row of rows) {
      const mapped = toRawMessageRow(row);
      if (mapped) result.push(mapped);
    }
    return result;
  }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @parole/imessage-adapter test -- database.test.ts`
Expected: PASS — all `queryChanges` tests green, including the two new ones. The five pre-existing `queryChanges` tests (each inserting only 1 row) are unaffected, since `DEFAULT_CHANGES_LIMIT = 500` never truncates them.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/imessage-adapter typecheck && pnpm --filter @parole/imessage-adapter lint`
Expected: both exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/imessage-adapter/src/internal/database.ts packages/imessage-adapter/src/internal/database.test.ts
git commit -m "feat(imessage): bound queryChanges to a paced LIMIT (SPC-14)"
```

---

### Task 2: Backfill from ROWID 0 on a genuine first run

**Files:**
- Modify: `packages/imessage-adapter/src/internal/watcher.ts:87-89` (new constant), `:108-123` (`WatcherOptions`), `:151-160` (constructor seed + first-run log), `:230-234` (`runPoll`'s `queryChanges` call)
- Test: `packages/imessage-adapter/src/internal/watcher.test.ts:428-449` (flip existing test), new `describe` block after line 774, plus five other pre-existing tests updated in Step 3b (~117-118, ~153-154, ~182-188, ~246-247, ~286-287) and one replaced (451-488) — all broken by the `cursorStore`-omission default change, per handoff review
- Modify: `CLAUDE.md:453-469`

**Interfaces:**
- Consumes: `ImessageDatabase.queryChanges(cursors, limit?)` from Task 1.
- Produces: `WatcherOptions.queryChangesLimit?: number` — test-only lever (production always leaves it `undefined` and gets Task 1's `DEFAULT_CHANGES_LIMIT`). A genuine first run's `Watcher.cursors` is now seeded from an all-zero `FiveCursors`, not `database.queryCurrentCursors()`, and the constructor logs a loud, one-time `console.log` notice when that happens (hardening round 1 — see below): a genuine first run and an ephemeral/wiped `STATE_DIR` are indistinguishable by design (existing SPC-28 limitation), and after this change that ambiguity means a full history replay on every restart instead of a silent downtime-window loss, so it must be visible in boot logs rather than invisible.

- [ ] **Step 1: Write the failing tests**

**1a.** In `packages/imessage-adapter/src/internal/watcher.test.ts`, replace the existing test at lines 428-449 (currently titled `"falls back to chat.db's tip when no cursor has been persisted yet"`, which asserts the pre-SPC-14 behavior this ticket reverses):

```ts
  it("backfills chat.db's full history when no cursor has been persisted yet (genuine first run, SPC-14)", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      text: "before first boot",
      date: dateToAppleTime(new Date()),
    });
    const database = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();

    const watcher = new Watcher(database, {
      publisher,
      cursorStore: { load: () => null, save: async () => {} },
    });
    await watcher.pollOnce();

    const texts = published
      .filter((event) => event.type === "message.created")
      .map((event) => event.message.text);
    expect(texts).toContain("before first boot");
  });
```

**1b.** Add this new `describe` block to `packages/imessage-adapter/src/internal/watcher.test.ts`, between the closing `});` of `describe("Watcher: cursor durability (SPC-28)", ...)` (line 774) and the start of `describe("Watcher: shutdown (SPC-28)", ...)` (line 776):

```ts
describe("Watcher: chunked backfill (SPC-14)", () => {
  it("walks chat.db in LIMIT-bounded chunks across multiple polls, replaying full history exactly once and converging to chat.db's tip", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    for (const text of ["m1", "m2", "m3", "m4", "m5"]) {
      insertMessage(raw, chatId, {
        handleId,
        text,
        date: dateToAppleTime(new Date()),
      });
    }
    const database = new ImessageDatabase(raw);

    let stored: FiveCursors | null = null;
    const store = {
      load: () => stored,
      save: async (cursors: FiveCursors) => {
        stored = cursors;
      },
    };
    const allTexts: string[] = [];

    // Chunk size 2 over 5 rows: three polls (2 + 2 + 1) are needed to fully catch up.
    for (let i = 0; i < 3; i++) {
      const { publisher, published } = makeFakePublisher();
      const watcher = new Watcher(database, {
        publisher,
        cursorStore: store,
        queryChangesLimit: 2,
      });
      await watcher.pollOnce();
      allTexts.push(
        ...published
          .filter((event) => event.type === "message.created")
          .map((event) => event.message.text),
      );
    }

    expect(allTexts).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(stored).toEqual(database.queryCurrentCursors());
  });

  it("still catches a message retracted after its own chunk already passed, without skipping the next chunk", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    const m1RowId = insertMessage(raw, chatId, {
      handleId,
      text: "m1",
      date: dateToAppleTime(new Date()),
    });
    insertMessage(raw, chatId, {
      handleId,
      text: "m2",
      date: dateToAppleTime(new Date()),
    });
    const database = new ImessageDatabase(raw);

    let stored: FiveCursors | null = null;
    const store = {
      load: () => stored,
      save: async (cursors: FiveCursors) => {
        stored = cursors;
      },
    };

    // Poll 1 (limit 1): only m1 is caught up on, as a new row.
    const first = makeFakePublisher();
    await new Watcher(database, {
      publisher: first.publisher,
      cursorStore: store,
      queryChangesLimit: 1,
    }).pollOnce();
    expect(
      first.published
        .filter((e) => e.type === "message.created")
        .map((e) => e.message.text),
    ).toEqual(["m1"]);

    // m1 is retracted (unsent) AFTER its own chunk already advanced past it.
    raw
      .prepare("UPDATE message SET date_retracted = ? WHERE ROWID = ?")
      .run(dateToAppleTime(new Date()), m1RowId);

    // Poll 2 (limit 1): m1 is picked up again via the dateRetracted cursor, out of ROWID order —
    // NOT m2, which has a higher ROWID and would win a naive ROWID-only ordering.
    const second = makeFakePublisher();
    await new Watcher(database, {
      publisher: second.publisher,
      cursorStore: store,
      queryChangesLimit: 1,
    }).pollOnce();
    expect(
      second.published
        .filter((e) => e.type === "message.deleted")
        .map((e) => e.messageId),
    ).toHaveLength(1);
    expect(
      second.published.filter((e) => e.type === "message.created"),
    ).toHaveLength(0);

    // Poll 3 (limit 1): m2 is NOT skipped — it is still reachable via the ROWID cursor.
    const third = makeFakePublisher();
    await new Watcher(database, {
      publisher: third.publisher,
      cursorStore: store,
      queryChangesLimit: 1,
    }).pollOnce();
    expect(
      third.published
        .filter((e) => e.type === "message.created")
        .map((e) => e.message.text),
    ).toEqual(["m2"]);
  });

  it("logs a loud, one-time notice when backfilling from a genuine first run", () => {
    const raw = createFixtureDb();
    const database = new ImessageDatabase(raw);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    new Watcher(database, {
      cursorStore: { load: () => null, save: async () => {} },
    });

    expect(logSpy).toHaveBeenCalledWith(
      "imessage-adapter: no persisted cursor found -- backfilling chat.db from ROWID 0",
    );
    logSpy.mockRestore();
  });

  it("does NOT log the first-run notice when a cursor has already been persisted", () => {
    const raw = createFixtureDb();
    const database = new ImessageDatabase(raw);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    new Watcher(database, {
      cursorStore: { load: () => ZERO_CURSORS, save: async () => {} },
    });

    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @parole/imessage-adapter test -- watcher.test.ts`
Expected: FAIL — the flipped test (1a) fails because the constructor still seeds from `database.queryCurrentCursors()` (the tip), so `"before first boot"` is never replayed. The two new chunked-backfill tests (1b) fail with a TypeScript error / runtime `undefined` behavior, since `WatcherOptions` has no `queryChangesLimit` field yet and `queryChanges` (pre-Task-1... already done, so this compiles) is never called with it.

- [ ] **Step 3: Implement the seed change and limit threading**

In `packages/imessage-adapter/src/internal/watcher.ts`, add a module-level constant near `DEFAULT_POLL_INTERVAL_MS` (line 87):

```ts
const DEFAULT_POLL_INTERVAL_MS = 2000;
const QUERY_RETRY_MAX_ATTEMPTS = 3;
const QUERY_RETRY_BASE_DELAY_MS = 50;

// SPC-14: a genuine first run (no persisted cursor) now backfills chat.db's full history instead
// of tip-seeding. All five cursors at zero means "nothing has been seen yet" -- queryChanges's
// LIMIT-bounded, ROWID-ordered chunking then walks forward from here one poll tick at a time,
// exactly like SPC-28's steady-state catch-up already does.
const ZERO_CURSORS: FiveCursors = {
  messageRowId: 0,
  dateEdited: 0,
  dateRetracted: 0,
  dateRead: 0,
  dateDelivered: 0,
};
```

Add `queryChangesLimit` to `WatcherOptions` (line 108-123):

```ts
export interface WatcherOptions {
  pollIntervalMs?: number;
  // Bounds each poll's queryChanges() call (SPC-14) -- a genuine first run now backfills from
  // ROWID 0, and an unbounded query there would materialise chat.db's entire message table (and
  // every attachment it references) in one poll tick. Optional only so tests can exercise
  // multi-poll chunking without needing hundreds of fixture rows; production always leaves this
  // undefined and gets database.ts's own DEFAULT_CHANGES_LIMIT.
  queryChangesLimit?: number;
  // Lets a caller (ImessageBackend) hydrate a freshly-created message's real attachments —
  // which requires DB access and AttachmentStore registration that this class has no reference
  // to — instead of always emitting `message.created` events with an empty attachments array.
  mapRowToMessage?: (row: RawMessageRow) => Message;
  // Every emitted event is published to the shared openmsg.events exchange, fire-and-forget.
  // AMQP_URL is required at boot (see server.ts), so this is always present in production --
  // optional only so tests can construct a Watcher without a real broker.
  publisher?: AmqpPublisher;
  // Where the five cursors survive a restart. Optional only so tests can construct a Watcher
  // without touching a filesystem -- STATE_DIR is required at boot (see server.ts), so in
  // production this is always present. When absent, save() is a no-op and the watcher keeps its
  // pre-SPC-28 behaviour of seeding from chat.db's tip on every boot.
  cursorStore?: CursorStore;
}
```

Change the constructor's seed and comments (line 151-160), and add a loud one-time log when a
genuine first run is detected — hardening round 1: this state is indistinguishable, by design,
from an ephemeral/wiped `STATE_DIR` (an existing SPC-28 limitation), and after this change hitting
it means a full history replay into AMQP/S3/the aggregator on *every* restart instead of a silent
downtime-window loss, so it must show up in boot logs rather than being invisible:

```ts
    // A persisted position wins. Absent (a genuine first run) -> replay everything chat.db has,
    // chunked via queryChangesLimit (SPC-14). Corrupt -> load() throws CorruptCursorFileError and
    // the adapter refuses to boot, which is deliberate: see cursorStore.ts.
    const loaded = this.cursorStore?.load() ?? null;
    this.cursors = loaded ?? ZERO_CURSORS;
    if (loaded === null) {
      // This is indistinguishable, by design, from an ephemeral/wiped STATE_DIR -- a persistent
      // deployment hits this exactly once, ever; a misconfigured one hits it on every restart and
      // silently re-floods AMQP/S3/the aggregator with the adapter's entire history each time.
      // Loud on purpose, so that failure mode is visible in boot logs instead of invisible.
      // biome-ignore lint/suspicious/noConsole: deliberate one-time visibility line, not debug output.
      console.log(
        "imessage-adapter: no persisted cursor found -- backfilling chat.db from ROWID 0",
      );
    }
    // Nothing on disk yet: the backfill seed lives only in memory, so the first poll MUST write it
    // even if it finds no rows. Otherwise a restart before the first message re-seeds all over
    // again, and everything that arrived in between is lost -- which is SPC-28, the bug this class
    // exists to fix.
    this.cursorsPersisted = loaded !== null;
```

This replaces the constructor's existing seed line, its surrounding two comments (which currently
describe the old tip-seed behavior), and the `this.cursorsPersisted = loaded !== null;` line
immediately below it (all originally at `watcher.ts:151-160`) — the new version keeps that same
final assignment, just with the log call inserted before it.

Change `runPoll()`'s `queryChanges` call (line 230-234):

```ts
      const rows = await retryWithBackoff(
        () =>
          this.database.queryChanges(
            this.cursors,
            this.options.queryChangesLimit,
          ),
        QUERY_RETRY_MAX_ATTEMPTS,
        QUERY_RETRY_BASE_DELAY_MS,
      );
```

- [ ] **Step 3b: Fix six pre-existing tests broken by the seed-default change (handoff review finding)**

`WatcherOptions.cursorStore`'s *omitted* meaning just changed from "seed at chat.db's tip" to
"seed at ROWID 0, replay everything." Five existing tests in `watcher.test.ts` construct a
*second* `Watcher` instance with no `cursorStore`, after messages already exist in the fixture
DB, relying on the old tip-seed to treat those pre-existing rows as already-caught-up — under
Step 3's change, each would start failing. Fix each by giving that construction an explicit
`cursorStore` that reconstructs the exact old tip-seed timing (`db.queryCurrentCursors()` at
construction), since none of these five tests are actually about backfill — they're testing
reaction-linking, edit-history reconstruction, and receipt classification, and need their
*other* pre-existing message(s) to already be "seen" so only the row under test is new.

**In `"emits reaction.added referencing the target message id, not the reaction row's own guid"` (around line 117-118), change:**

```ts
    const { publisher: publisher2, published } = makeFakePublisher();
    const watcher2 = new Watcher(db, { publisher: publisher2 });
```

to:

```ts
    const { publisher: publisher2, published } = makeFakePublisher();
    const watcher2 = new Watcher(db, {
      publisher: publisher2,
      // Seed past "original" (inserted above, before this instance exists) the same way
      // tip-seeding used to do automatically pre-SPC-14 -- this test's subject is reaction
      // linking, not backfill, so watcher2 must start already caught up.
      cursorStore: { load: () => db.queryCurrentCursors(), save: async () => {} },
    });
```

**In `"strips chat.db's part-index prefix from a reaction's target guid so it matches the target message's real MessageId"` (around line 153-154), make the identical change** (same original two lines, same replacement, same comment).

**In `"emits one message.edited event per historical edit step plus the current text, oldest first, with correct previousText pairing"` (around line 182-188), change:**

```ts
    const db = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();
    const watcher = new Watcher(db, { publisher });
    // The row already existed when the watcher was constructed (queryCurrentCursors() snapshots
    // its horizon past it), so this first poll finds nothing new -- a defensive no-op, not an
    // assertion point.
    await watcher.pollOnce();
```

to:

```ts
    const db = new ImessageDatabase(raw);
    const { publisher, published } = makeFakePublisher();
    const watcher = new Watcher(db, {
      publisher,
      // Seed past this row explicitly (SPC-14 changed the no-cursorStore default from
      // tip-seeding to backfill-from-zero) -- this test's subject is edit-history
      // reconstruction, not backfill, so the row must already be "seen" before the edit lands.
      cursorStore: { load: () => db.queryCurrentCursors(), save: async () => {} },
    });
    // The row is already seeded past (see cursorStore above), so this first poll finds nothing
    // new -- a defensive no-op, not an assertion point.
    await watcher.pollOnce();
```

**In `"emits receipt.read/receipt.delivered only for messages the local user sent, attributed to the chat's other participant"` (around line 246-247), change:**

```ts
    const { publisher: publisher2, published } = makeFakePublisher();
    const watcher2 = new Watcher(db, { publisher: publisher2 });
```

to:

```ts
    const { publisher: publisher2, published } = makeFakePublisher();
    const watcher2 = new Watcher(db, {
      publisher: publisher2,
      // Seed past both pre-existing messages the same way tip-seeding used to do automatically
      // pre-SPC-14 -- this test's subject is receipt-vs-new-row classification, not backfill, so
      // watcher2 must treat the date_read/date_delivered bumps below as MUTATIONS, not new rows.
      cursorStore: { load: () => db.queryCurrentCursors(), save: async () => {} },
    });
```

**In `"falls back to an unresolved participantId for a group chat's receipt (no per-participant tracking in chat.db)"` (around line 286-287), make the identical change** (same original two lines, same replacement; the comment may reference the receipt test above instead of repeating in full).

**In `"persists the tip on an idle first-run poll, so a restart does not re-seed"` (lines 451-488), replace the whole test** — its "idle poll" premise no longer holds once a pre-existing message is itself backfilled instead of ignored:

```ts
  it("persists the tip on an idle first-run poll, so a restart does not re-seed", async () => {
    const raw = createFixtureDb();
    const handleId = insertHandle(raw, "+1");
    const chatId = insertChat(raw, "+1");
    insertMessage(raw, chatId, {
      handleId,
      text: "already here at first boot",
      date: dateToAppleTime(new Date()),
    });
    const database = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();

    let stored = null as FiveCursors | null;
    const watcher = new Watcher(database, {
      publisher,
      cursorStore: {
        load: () => stored,
        save: async (cursors) => {
          stored = cursors;
        },
      },
    });

    // A first run with NOTHING new: no rows, so nothing to publish. The tip-seed still has to reach
    // disk, or the next boot tip-seeds again and the outage window is lost.
    await watcher.pollOnce();

    expect(stored).not.toBeNull();
    expect(stored?.messageRowId).toBeGreaterThan(0);
  });
```

with:

```ts
  it("persists the zero-seed on an idle first-run poll (empty chat.db), so a restart does not re-log/re-seed", async () => {
    const raw = createFixtureDb();
    const database = new ImessageDatabase(raw);
    const { publisher } = makeFakePublisher();

    let stored = null as FiveCursors | null;
    const watcher = new Watcher(database, {
      publisher,
      cursorStore: {
        load: () => stored,
        save: async (cursors) => {
          stored = cursors;
        },
      },
    });

    // A first run against a genuinely empty chat.db: no rows, so nothing to publish. The
    // zero-seed still has to reach disk, or the next boot re-logs the first-run notice and
    // re-attempts a (still-empty) backfill instead of recognizing it already caught up.
    await watcher.pollOnce();

    expect(stored).not.toBeNull();
    expect(stored).toEqual({
      messageRowId: 0,
      dateEdited: 0,
      dateRetracted: 0,
      dateRead: 0,
      dateDelivered: 0,
    });
  });
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @parole/imessage-adapter test -- watcher.test.ts`
Expected: PASS — all `watcher.test.ts` tests green, including the flipped test, the four new tests in `describe("Watcher: chunked backfill (SPC-14)")` (chunked replay + convergence, retraction-during-backfill, and the two first-run-log tests), and the six pre-existing tests fixed in Step 3b. Also run the full package suite to catch any other test relying on tip-seeding: `pnpm --filter @parole/imessage-adapter test`.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/imessage-adapter typecheck && pnpm --filter @parole/imessage-adapter lint`
Expected: both exit 0.

- [ ] **Step 6: Update CLAUDE.md's stale Gotcha bullet**

Replace lines 453-469 of `CLAUDE.md` (the bullet starting `- **iMessage has no historical backfill, but adapter downtime is no longer a gap.**`) with:

```markdown
- **iMessage now backfills its full history on a genuine first run, chunked to avoid flooding
  AMQP/S3 (SPC-14).** `Watcher` seeds its five cursors from `cursorStore.load() ?? ZERO_CURSORS`
  (`watcher.ts`) — a persisted position wins; absent (a genuine first run) now means "replay
  everything chat.db has," not chat.db's tip. `queryChanges()` takes an optional `limit`
  (`database.ts`, `DEFAULT_CHANGES_LIMIT = 500` when omitted) so each poll fetches at most one
  bounded, `ORDER BY ROWID ASC` chunk instead of the whole table. No new backfill loop exists:
  SPC-28's existing `setInterval`-driven poll tick IS the pacer between chunks, and its
  confirm-then-persist cursor machinery (unchanged) makes each chunk resumable across a
  restart — a crash mid-backfill re-reads from the last persisted chunk boundary, not from ROWID
  0 again. The 5-way-OR `WHERE` clause (`ROWID > ? OR dateEdited > ? OR ...`) stays correct under
  chunking: since `ROWID > cursor.messageRowId` alone unconditionally matches every row in
  `(old, new]`, `nextCursors()`'s advance to `MAX(ROWID)` over a fetched chunk can never skip a
  row, and a message mutated after its own chunk already passed gets picked up again — out of
  ROWID order — via whichever of the other four cursors it tripped (`watcher.test.ts`'s
  `describe("Watcher: chunked backfill (SPC-14)")` pins this with a message retracted between two
  polls). This needs `STATE_DIR` to point at **persistent** storage; on an ephemeral volume the
  adapter reverts to backfilling from ROWID 0 on every boot — which is SPC-28 all over again, now
  with a bigger blast radius (a full history replay into AMQP/S3/the aggregator every restart,
  not just a lost downtime window). It is no longer silent, at least: the constructor logs
  `"imessage-adapter: no persisted cursor found -- backfilling chat.db from ROWID 0"` every time
  this path is taken, so a misconfigured `STATE_DIR` shows up as a suspicious repeating line in
  boot logs rather than nothing at all — but nothing *prevents* it; watch for that log recurring
  across restarts that shouldn't be first runs. It also needs the `SIGINT`/`SIGTERM` handler in
  `server.ts` to actually run — without it `backend.stop()` is never called and the fix covers
  only crashes, not redeploys. WhatsApp's side of SPC-14 stays as documented above: Baileys'
  `messaging-history.set` gives it a bounded, **pairing-time-only** backfill, routed to AMQP by
  `handleHistorySet` — an entirely separate mechanism, unaffected by this.
```

- [ ] **Step 7: Commit**

```bash
git add packages/imessage-adapter/src/internal/watcher.ts packages/imessage-adapter/src/internal/watcher.test.ts CLAUDE.md
git commit -m "feat(imessage): backfill chat.db from ROWID 0 on a genuine first run (SPC-14)"
```

---

## Self-Review

**Spec coverage:** The ticket's two concrete asks — (1) change the genuine-first-run seed from tip to ROWID 0, (2) add a batched/paced read path so a ROWID-0 seed doesn't materialize the whole table — map directly to Task 2 Step 3 and Task 1 Step 3 respectively. The ticket's explicit worry ("how to avoid re-publishing the entire history on every restart") is addressed by design: SPC-28's untouched confirm-then-persist-per-chunk machinery means a restart mid-backfill resumes from the last persisted chunk boundary, never re-publishing already-confirmed chunks — proven by Task 2's first new test (`stored` cursor advances incrementally across 3 polls, matches `queryCurrentCursors()` only once fully caught up). WhatsApp is explicitly out of scope per the ticket (arrives for free via SPC-13) and untouched by this plan. `cursorStore.ts`/`nextCursors()` need no changes, confirmed by the codebase survey (Phase 1) — no task touches them.

**Placeholder scan:** No "TBD"/"handle edge cases"/"similar to Task N" language; every step has complete, runnable code and exact commands.

**Type consistency:** `queryChanges(cursors: FiveCursors, limit?: number): RawMessageRow[]` (Task 1) is called identically in Task 2's `runPoll()` change (`this.database.queryChanges(this.cursors, this.options.queryChangesLimit)`) and in Task 1's/Task 2's tests. `WatcherOptions.queryChangesLimit?: number` (Task 2 Step 3) matches every test's usage (Task 2 Step 1b). `ZERO_CURSORS: FiveCursors` matches the `FiveCursors` shape defined in `database.ts:15-21` exactly (all five fields, `number` type).

## Hardening (round 1)

**Finding (major):** a genuine first run and an ephemeral/wiped `STATE_DIR` are indistinguishable by design (pre-existing SPC-28 limitation) — after this plan ships, hitting that ambiguity means a full `chat.db` history replay into AMQP/S3/the aggregator on *every* restart, not just a silent downtime-window loss as today, and `runPoll()` has no log line for a successful poll, so this would be entirely invisible in production.

**Resolution (user-selected):** add a loud, one-time `console.log` in the constructor when `cursorStore.load()` returns `null`, mirroring `server.ts`'s existing informational-startup-log convention (`biome-ignore lint/suspicious/noConsole`) rather than `watcher.ts`'s own error-only `console.error` idiom, since this is an expected, non-error condition. This does not prevent a misconfigured-`STATE_DIR` restart loop — it makes it observable. Folded into Task 2 Step 3 (constructor), Task 2 Step 1b (two new tests: notice fires on a genuine first run, does not fire when a cursor is already persisted), and Task 2 Step 6 (`CLAUDE.md` wording updated to describe the new log line and the residual risk it doesn't cover).

**Other findings considered and ruled out:** backfilling old rows whose attachment files have since been evicted from local disk cannot crash the watcher — `AttachmentStore.register()` (`attachments.ts:13-21`) only validates the path stays within the sandbox root and never touches the filesystem; the file is read lazily, only if/when the aggregator later calls `getAttachment()`. That lazy-read failure path is pre-existing and out of this ticket's scope (it touches `getAttachment()`/aggregator ingestion resilience, not `Watcher`/`queryChanges`), so it is not a collateral-damage finding here, though backfill will make such failures more frequent in practice than they are today — worth a separate ticket if it proves to matter, not a blocker for this one.

## Handoff review

A full re-read of `watcher.test.ts` (all 840 lines) under the interface/contract and
two-implementer-divergence lenses found one critical and one major issue the hardening rounds
missed, both now fixed in Task 2:

- **Critical:** `WatcherOptions.cursorStore`'s omitted-value meaning silently changed from
  "seed at chat.db's tip" to "seed at ROWID 0, replay everything." Five pre-existing tests
  construct a second `Watcher` with no `cursorStore` after messages already exist, relying on
  the old tip-seed default — each would start failing with no plan guidance on why. Fixed by
  Task 2 Step 3b, giving each an explicit `cursorStore: { load: () => db.queryCurrentCursors(),
  save: async () => {} }` to reconstruct the exact old timing for tests that aren't actually
  about backfill.
- **Major:** `"persists the tip on an idle first-run poll…"` (pre-existing, not originally
  touched by this plan) asserted a scenario ("idle poll, nothing new") that no longer holds once
  its pre-existing fixture message is itself backfilled instead of skipped. Fixed by Task 2 Step
  3b, replacing it with a genuinely-empty-chat.db version of the same assertion.
- A third finding (minor→addressed as part of the critical fix, not separately): the LIMIT+ORDER
  BY correctness argument existed only in `CLAUDE.md` prose, not at its enforcement site — Task 1
  Step 3 now carries the same reasoning as an in-code comment directly above the SQL.

No further findings after this round — the plan is ready for Phase 6 (IMPLEMENT).

No further findings surfaced in this round — stopping here (round 1 of plan-hardening).
