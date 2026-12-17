# SPC-39 + SPC-25 Batch Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land two independent, low-difficulty Parole backlog fixes in one PR: reword three
stale production comments left over from SPC-16 (SPC-39), and add a missing table to a
manual test's completeness check (SPC-25).

**Architecture:** Both tasks are surgical, single-purpose edits with zero production behavior
change. Task 1 touches only comments (no code, no tests, no behavior). Task 2 touches only a
`*.manual.test.ts` file's own assertion list and is verified against a real, disposable
Postgres instance via Docker — not just hand-traced.

**Tech Stack:** TypeScript, Vitest, Drizzle ORM (`@parole/aggregator`), pnpm/Turborepo monorepo.

## Global Constraints

- Both tasks are independent, low-risk, comment/test-only changes — **no production logic
  changes anywhere** in this plan.
- Both land in the **same single PR**, referencing both SPC-39 and SPC-25.
- No new dependencies, no schema changes, no API changes.
- Comment wording (Task 1) must match the established post-SPC-16 phrasing style already used
  in `packages/aggregator/src/internal/ingestion/upsert.ts` (see Task 1 for the exact reference
  text) — describing a **bounded retry-then-dead-letter mechanism (5 attempts, 30s apart, via
  `x-death` counting, dead-lettered after the 5th failure)**, not the old "nacks and requeues
  forever" behavior.

---

### Task 1: Reword SPC-16-stale comments (SPC-39)

**Files:**
- Modify: `packages/standard/src/amqpPublisher.ts:77-79`
- Modify: `packages/whatsapp-adapter/src/internal/eventBridge.ts:293-297`
- Modify: `packages/imessage-adapter/src/internal/watcher.ts:342-346`

**Interfaces:**
- Consumes: nothing (comment-only, no code dependency on any other task).
- Produces: nothing (no other task depends on this one).

This task changes comment text only. No test file changes, no behavior changes. The existing
full test suite must still pass unmodified afterward (Step 5 below verifies this).

- [ ] **Step 1: Read each file's current comment to confirm it hasn't drifted**

Run these three commands and confirm the output matches what's shown below (if any has drifted,
stop and re-read the surrounding function before editing — do not blind-replace):

```bash
sed -n '74,80p' packages/standard/src/amqpPublisher.ts
sed -n '288,298p' packages/whatsapp-adapter/src/internal/eventBridge.ts
sed -n '339,347p' packages/imessage-adapter/src/internal/watcher.ts
```

Expected `amqpPublisher.ts` (lines 74-80):
```ts
export async function connectAmqpPublisher(
  url: string,
): Promise<AmqpPublisher> {
  // FIFO, drained by exactly one loop, so publish order IS wire order — which is what lets an
  // adapter guarantee a chat.upserted reaches the aggregator before any event referencing that
  // chat (otherwise the aggregator's insert hits a foreign-key violation and requeues forever).
  const outbox: Outboxed[] = [];
```

Expected `eventBridge.ts` (lines 288-298):
```ts
    await this.chain;
  }

  // Single fan-out path: AMQP only. The adapter no longer serves a WS /events stream -- clients
  // connect to the aggregator, which is durable and replayable; an adapter-level socket was a
  // strictly inferior second delivery path. AMQP_URL is required at boot (see server.ts), so
  // `publisher` is always present in production.
  //
  // Contract obligation: an adapter MUST publish chat.upserted for a chat before any other event
  // referencing it. Enforced here, in the single fan-out path, so no call site can forget --
  // messages.chat_id (and chat_participants.chat_id) are foreign keys to chats(id) in the
  // aggregator, and a message for an unannounced chat is an FK violation that nacks and requeues
```

Expected `watcher.ts` (lines 339-347):
```ts
  // Single fan-out path: AMQP only. The adapter no longer serves a WS /events stream -- clients
  // connect to the aggregator. AMQP_URL is required at boot (see server.ts).
  //
  // Contract obligation: an adapter MUST publish chat.upserted for a chat before any other event
  // referencing it. Enforced here, in the single fan-out path, so no call site can forget --
  // messages.chat_id (and chat_participants.chat_id) are foreign keys to chats(id) in the
  // aggregator, and a message for an unannounced chat is an FK violation that nacks and requeues
  // forever (SPC-27).
  //
```

- [ ] **Step 2: Edit `amqpPublisher.ts`**

Replace this exact text (lines 77-79):
```ts
  // FIFO, drained by exactly one loop, so publish order IS wire order — which is what lets an
  // adapter guarantee a chat.upserted reaches the aggregator before any event referencing that
  // chat (otherwise the aggregator's insert hits a foreign-key violation and requeues forever).
```

With:
```ts
  // FIFO, drained by exactly one loop, so publish order IS wire order — which is what lets an
  // adapter guarantee a chat.upserted reaches the aggregator before any event referencing that
  // chat (otherwise the aggregator's insert hits a foreign-key violation, and the queue consumer
  // turns that into a bounded retry-then-dead-letter (SPC-16) rather than resolving instantly).
```

- [ ] **Step 3: Edit `eventBridge.ts`**

Replace this exact text (lines 293-297):
```ts
  // Contract obligation: an adapter MUST publish chat.upserted for a chat before any other event
  // referencing it. Enforced here, in the single fan-out path, so no call site can forget --
  // messages.chat_id (and chat_participants.chat_id) are foreign keys to chats(id) in the
  // aggregator, and a message for an unannounced chat is an FK violation that nacks and requeues
  // forever (SPC-27).
```

With:
```ts
  // Contract obligation: an adapter MUST publish chat.upserted for a chat before any other event
  // referencing it. Enforced here, in the single fan-out path, so no call site can forget --
  // messages.chat_id (and chat_participants.chat_id) are foreign keys to chats(id) in the
  // aggregator, and a message for an unannounced chat is an FK violation that the queue consumer
  // turns into a bounded retry-then-dead-letter (SPC-16) rather than resolving instantly (SPC-27).
```

- [ ] **Step 4: Edit `watcher.ts`**

Replace this exact text (lines 342-346):
```ts
  // Contract obligation: an adapter MUST publish chat.upserted for a chat before any other event
  // referencing it. Enforced here, in the single fan-out path, so no call site can forget --
  // messages.chat_id (and chat_participants.chat_id) are foreign keys to chats(id) in the
  // aggregator, and a message for an unannounced chat is an FK violation that nacks and requeues
  // forever (SPC-27).
```

With:
```ts
  // Contract obligation: an adapter MUST publish chat.upserted for a chat before any other event
  // referencing it. Enforced here, in the single fan-out path, so no call site can forget --
  // messages.chat_id (and chat_participants.chat_id) are foreign keys to chats(id) in the
  // aggregator, and a message for an unannounced chat is an FK violation that the queue consumer
  // turns into a bounded retry-then-dead-letter (SPC-16) rather than resolving instantly (SPC-27).
```

- [ ] **Step 5: Verify no behavior changed**

Run:
```bash
pnpm --filter @parole/standard typecheck
pnpm --filter @parole/whatsapp-adapter typecheck
pnpm --filter @parole/imessage-adapter typecheck
pnpm --filter @parole/standard test
pnpm --filter @parole/whatsapp-adapter test
pnpm --filter @parole/imessage-adapter test
```
Expected: all exit 0, all tests pass (comment-only changes cannot change test outcomes — if
anything fails, something else was accidentally touched; re-check the diff with `git diff`).

- [ ] **Step 6: Commit**

```bash
git add packages/standard/src/amqpPublisher.ts \
        packages/whatsapp-adapter/src/internal/eventBridge.ts \
        packages/imessage-adapter/src/internal/watcher.ts
git commit -m "docs: reword stale pre-SPC-16 queue-consumer comments (SPC-39)"
```

---

### Task 2: Add `chat_participants` to postgres.manual.test.ts's table check (SPC-25)

**Files:**
- Modify: `packages/aggregator/src/internal/postgres.manual.test.ts:44-51`

**Interfaces:**
- Consumes: nothing (independent of Task 1).
- Produces: nothing (no other task depends on this one).

**Files:**
- Modify: `packages/aggregator/src/internal/postgres.manual.test.ts:44-51`

- [ ] **Step 1: Read the current table list to confirm it hasn't drifted**

Run:
```bash
sed -n '38,54p' packages/aggregator/src/internal/postgres.manual.test.ts
```

Expected:
```ts
    const names = result.rows.map((r) => r.table_name);
    // chat_participants is deliberately not checked here -- confirmed pre-existing (not
    // introduced by the Drizzle migration), left as-is rather than silently "fixed" as a bonus.
    for (const table of [
      "chats",
      "participants",
      "messages",
      "attachments",
      "reactions",
      "receipts",
    ]) {
      expect(names).toContain(table);
    }
    await db.$client.end();
  });
```

If the output differs, stop and re-read the surrounding function before editing.

- [ ] **Step 2: Add `chat_participants` to the table list, and remove the now-stale comment
  explaining its omission**

Replace this exact text:
```ts
    const names = result.rows.map((r) => r.table_name);
    // chat_participants is deliberately not checked here -- confirmed pre-existing (not
    // introduced by the Drizzle migration), left as-is rather than silently "fixed" as a bonus.
    for (const table of [
      "chats",
      "participants",
      "messages",
      "attachments",
      "reactions",
      "receipts",
    ]) {
```

With:
```ts
    const names = result.rows.map((r) => r.table_name);
    for (const table of [
      "chats",
      "participants",
      "chat_participants",
      "messages",
      "attachments",
      "reactions",
      "receipts",
    ]) {
```

(The comment is removed because it explained a deliberate *omission* that no longer exists —
leaving it in place would itself become a stale comment, the exact class of problem SPC-39 in
Task 1 is fixing elsewhere in this same PR.)

- [ ] **Step 3: Start a disposable local Postgres**

This sandbox has two quirks `docker-compose.yml`'s plain `docker compose up -d postgres` doesn't
account for: (1) the `docker` CLI needs `sudo` here (the invoking user isn't in the `docker`
group — confirmed: unprivileged `docker ps` fails with `permission denied`); (2) host port 5432
is already bound by a real, non-Docker PostgreSQL process (confirmed via `ss -tlnp`), so even
`sudo docker compose up -d postgres` would fail to bind that port. Check for and reuse a
disposable container on an alternate port instead:

```bash
sudo -n docker inspect parole-manual-postgres >/dev/null 2>&1 && \
  sudo -n docker start parole-manual-postgres || \
  sudo -n docker run --name parole-manual-postgres \
    -e POSTGRES_USER=openmsg -e POSTGRES_PASSWORD=openmsg -e POSTGRES_DB=openmsg \
    -p 5434:5432 -d postgres:16
sleep 2
sudo -n docker exec parole-manual-postgres pg_isready -U openmsg -d openmsg
```
Expected final line: `/var/run/postgresql:5432 - accepting connections` (the `5432` there is the
container's *internal* port — the host-side mapping is 5434, used in Step 4 below). If it instead
reports "no response" (container still starting up), wait a few seconds and re-run the
`pg_isready` line alone until it reports accepting connections.

- [ ] **Step 4: Run the manual test for real against that Postgres**

Run:
```bash
MANUAL_DATABASE_URL=postgres://openmsg:openmsg@localhost:5434/openmsg \
  pnpm --filter @parole/aggregator run test:manual src/internal/postgres.manual.test.ts
```
Expected: all tests in the file pass, including the "runMigrations creates every table" test
now asserting on `chat_participants` too. If this specific test fails, check whether the actual
migrated table is spelled differently (e.g. check `packages/aggregator/src/internal/schema.ts`
for the `chatParticipants` table's declared name) before assuming the assertion itself is wrong.

- [ ] **Step 5: Run the standard (non-manual) suite and typecheck to confirm nothing else broke**

Run:
```bash
pnpm --filter @parole/aggregator typecheck
pnpm --filter @parole/aggregator test
```
Expected: both exit 0. The manual test file must NOT appear in the `pnpm test` run's file list
(it's excluded by `vitest.config.ts` when `VITEST_MANUAL` is unset) — if it does appear, the
exclusion glob is broken and that's a separate, pre-existing issue to flag, not fix here.

- [ ] **Step 6: Commit**

```bash
git add packages/aggregator/src/internal/postgres.manual.test.ts
git commit -m "test(aggregator): add chat_participants to postgres.manual.test.ts's table check (SPC-25)"
```
