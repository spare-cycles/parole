# SPC-16: AMQP Queue Consumer Dead-Letter-After-N-Retries Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the aggregator's queue consumer's "nack-and-requeue forever" failure path with a
bounded retry (5 attempts, 30 seconds apart, counted via AMQP's `x-death` header) that dead-letters
to a parking exchange/queue with a loud log on final failure — and ride `upsert.ts`'s
`applyReactionAdded`/`applyReceipt` unknown-message case on the same bounded-retry path instead of
dropping it immediately.

**Architecture:** A new retry queue (30s message TTL, its own dead-letter-exchange pointed back at
the main events exchange) sits between the main queue and RabbitMQ's automatic redelivery — nacking
a failed delivery without requeue routes it there, and RabbitMQ redelivers it to the main queue
automatically once the TTL expires, appending to the message's `x-death` header each cycle. The
consumer reads that header's count for the main queue's own `"rejected"` entry to decide: retry
again, or — past 5 attempts — explicitly republish the raw message to a durable "parking"
exchange/queue and ack it off the main queue, logging loudly. The retry exchange's name is a new
shared constant in `@parole/standard` (`RETRY_EXCHANGE`), because the main queue's
`x-dead-letter-exchange` argument is now part of `INGEST_QUEUE`'s declared shape, and **both** the
aggregator's consumer and every adapter's publisher assert that same queue themselves (existing,
deliberate design — see `INGEST_QUEUE`'s own comment in `amqp.ts`) — AMQP rejects a queue redeclare
whose arguments don't match what's already there, so the two sides must agree byte-for-byte or
whichever asserts second on a given boot crashes. `upsert.ts`'s two FK-guarded functions switch from
an immediate `console.warn`+drop to a throw, so a briefly out-of-order reaction/receipt gets the
same ~2.5 minute window to attach before being given up on.

**Tech Stack:** TypeScript, `amqplib` (already a dependency, exact-typed via `@types/amqplib`),
Vitest.

## Global Constraints

- `MAX_RETRY_ATTEMPTS = 5`, `RETRY_DELAY_MS = 30_000` (30 seconds) — fixed values, not
  env-configurable, matching this file's existing `RECONNECT_*` constants' convention.
- Retry-counting uses AMQP's `x-death` header exclusively (the approach named by the ticket) — no
  application-side counter, no extra Postgres/state-store bookkeeping.
- A dead-lettered event must be logged loudly (`console.error`, full event + error) at the moment
  it's given up on — a silently dead-lettered event is the same data loss as a silently dropped one.
- The dead-letter "parking" queue has no consumer in this ticket's scope — ops inspect it by hand.
  No reprocessing/replay tooling.
- `packages/aggregator/src/internal/ingestion/upsert.ts`'s `applyReactionAdded`/`applyReceipt` throw
  instead of dropping on an unknown `messageId`, so they ride the same bounded-retry path.
- **The aggregator's consumer and every adapter's publisher MUST declare `INGEST_QUEUE` with
  identical arguments.** Verified against RabbitMQ's own docs
  (https://www.rabbitmq.com/docs/queues): "When the existing queue attributes are not the same as
  those in the declaration a channel-level exception with code 406 (PRECONDITION_FAILED) will be
  raised." `INGEST_QUEUE`'s existing "publishers assert-and-bind this queue themselves...which makes
  delivery independent of process startup order" design depends on this — see Task 1 and the
  breaking-change note below.
- No other changes to `@parole/standard`'s public API beyond the one new constant Task 1 adds. The
  rest of the retry/dead-letter topology is a pure aggregator-consumer implementation detail derived
  from the existing `queueName` option.

---

## ⚠️ Breaking change: delete any pre-existing `aggregator.openmsg.events` queue before testing

Confirmed via `amqplib@0.10.9`'s own source (`lib/api_args.js:54-56`) that `deadLetterExchange`
maps directly to AMQP's `x-dead-letter-exchange` argument, and via RabbitMQ's docs (above) that a
queue redeclare with different arguments than what's already on the broker throws. Before this
ticket, both the aggregator's consumer (`queueConsumer.ts`) and every adapter's publisher
(`amqpPublisher.ts`, shared by both adapters) declared `INGEST_QUEUE`
(`"aggregator.openmsg.events"`) as plain `{ durable: true }`. After Task 1, both declare it with an
added `deadLetterExchange` argument.

**Any RabbitMQ broker where this queue was already created under the pre-SPC-16 code will reject
every subsequent assert against it** — including this repo's own local dev environment:
`docker-compose.yml`'s `rabbitmq` service (`rabbitmq:3-management`) uses a named, persistent volume
(`rabbitmq-data:/var/lib/rabbitmq`) that survives ordinary `docker compose down`/`up` cycles, so a
queue declared by a pre-SPC-16 boot is still there afterward.

**Before running anything that boots a real aggregator or adapter, or either of the manual AMQP
tests (`rabbitmq.manual.test.ts`, `serverSubprocess.manual.test.ts`), against a RabbitMQ that has
run this stack before**, reset it first — either is sufficient:

- `docker compose down -v` — wipes `rabbitmq-data` entirely (also wipes Postgres/MinIO data if
  those volumes are shared under the same `down -v`; simplest option for a from-scratch local dev
  reset).
- Or, to keep other broker state: open the management UI at `http://localhost:15672` (the
  `rabbitmq:3-management` image ships it, and `docker-compose.yml` maps port 15672) and delete the
  `aggregator.openmsg.events` queue by hand (default guest/guest credentials, per RabbitMQ's stock
  image). `rabbitmq.manual.test.ts`'s own `"manual-test-queue"` is a separate, unrelated queue name
  and only needs the same treatment if that specific manual test has been run before against the
  same broker.

**This does not affect `pnpm test`/CI.** Every unit test this plan adds or changes mocks `amqplib`
(`vi.mock("amqplib", ...)`) and never touches a real broker — this is purely a manual-testing/local-
dev gotcha, and Task 5 records it in `CLAUDE.md` so it isn't only discoverable here.

---

## File Structure

- **Modify** `packages/standard/src/amqp.ts` — adds the shared `RETRY_EXCHANGE` constant both the
  aggregator's consumer and every adapter's publisher must declare identically (see the breaking-
  change note above).
- **Modify** `packages/standard/src/amqpPublisher.ts` — the publisher's own `assertQueue(INGEST_QUEUE, ...)`
  call adds the matching `deadLetterExchange`.
- **Create** `packages/aggregator/src/internal/ingestion/retryTopology.ts` — pure, dependency-light
  helpers: deriving the retry/dead-letter exchange and queue names from the main queue's name (reusing
  `RETRY_EXCHANGE` for the shared one), and counting an `x-death` header's prior-attempt count. Split
  out so the trickiest logic (header parsing) is unit-testable without amqplib channel mocks, and so
  `queueConsumer.ts` — already a dense file managing connection/reconnect state — doesn't grow an
  unrelated second responsibility.
- **Modify** `packages/aggregator/src/internal/ingestion/queueConsumer.ts` — asserts the new topology
  every session (alongside the existing main exchange/queue), and replaces the
  nack-and-requeue-forever catch block with the retry-count-then-give-up logic.
- **Modify** `packages/aggregator/src/internal/ingestion/upsert.ts` — `applyReactionAdded`/
  `applyReceipt` throw instead of dropping on an unknown message; the explanatory comment above
  `messageExists()` is rewritten to describe the new bounded-retry behavior.
- **Modify** `CLAUDE.md` — replace the "no dead-letter-after-N-retries yet" gotcha with a description
  of the shipped mechanism, including the breaking queue-argument change.

---

### Task 1: Shared `RETRY_EXCHANGE` constant, and the publisher agrees on it

**Why this task exists and comes first:** the aggregator's consumer (Task 3) and every adapter's
publisher (`amqpPublisher.ts`, already-shipped code) both assert `INGEST_QUEUE` themselves — that's
the existing, deliberate "delivery independent of process startup order" design (see `INGEST_QUEUE`'s
comment in `amqp.ts`). Once the consumer's assert adds a `deadLetterExchange` argument, the publisher's
assert MUST add the exact same argument, or AMQP's 406 PRECONDITION_FAILED fires on whichever side
asserts second on any given boot — not a corner case, but the normal case whenever an adapter
happens to start before the aggregator. This task establishes the single shared value both sides
import, before Task 2 depends on it.

**Files:**
- Modify: `packages/standard/src/amqp.ts`
- Modify: `packages/standard/src/amqp.test.ts`
- Modify: `packages/standard/src/amqpPublisher.ts`
- Modify: `packages/standard/src/amqpPublisher.test.ts`

**Interfaces:**
- Produces: `export const RETRY_EXCHANGE: string` from `packages/standard/src/amqp.ts` (re-exported
  through `packages/standard/src/index.ts`'s existing `export * from "./amqp.js"`, no separate
  barrel edit needed) — value `"openmsg.events.retry"`. Task 2's `retryTopology.ts` imports this.

- [ ] **Step 1: Write the failing test for the new constant**

In `packages/standard/src/amqp.test.ts`, replace the entire file with:

```ts
import { describe, expect, it } from "vitest";
import { EVENTS_EXCHANGE, RETRY_EXCHANGE, routingKeyFor } from "./amqp.js";

describe("EVENTS_EXCHANGE", () => {
  it("is a stable, non-empty exchange name", () => {
    expect(EVENTS_EXCHANGE).toBe("openmsg.events");
  });
});

describe("RETRY_EXCHANGE", () => {
  it("is derived from EVENTS_EXCHANGE, so the two can never drift apart", () => {
    expect(RETRY_EXCHANGE).toBe("openmsg.events.retry");
  });
});

describe("routingKeyFor", () => {
  it("joins platform and type with a dot", () => {
    expect(
      routingKeyFor({ platform: "imessage", type: "message.created" }),
    ).toBe("imessage.message.created");
    expect(
      routingKeyFor({ platform: "whatsapp", type: "reaction.added" }),
    ).toBe("whatsapp.reaction.added");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @parole/standard exec vitest run src/amqp.test.ts`
Expected: FAIL — `RETRY_EXCHANGE` is not exported yet.

- [ ] **Step 3: Add the constant**

In `packages/standard/src/amqp.ts`, replace the entire file with:

```ts
import type { StandardEvent } from "./events.js";

export const EVENTS_EXCHANGE = "openmsg.events";

// The durable queue the aggregator consumes from, bound to EVENTS_EXCHANGE with "#".
//
// Part of the contract, not an aggregator implementation detail: a topic exchange DISCARDS messages
// that match no binding, so a publisher that starts before any queue is bound loses every event it
// sends, silently. Publishers therefore assert-and-bind this queue themselves (assertQueue and
// bindQueue are idempotent), which makes delivery independent of process startup order.
//
// "Idempotent" holds only because every asserter passes IDENTICAL arguments: AMQP's queue.declare
// rejects a redeclare whose arguments differ from what's already on the queue with a channel-level
// 406 PRECONDITION_FAILED (https://www.rabbitmq.com/docs/queues -- "the existing queue attributes
// are not the same as those in the declaration"). This is why the queue's dead-letter-exchange
// argument (SPC-16, see RETRY_EXCHANGE below) is declared HERE as a shared constant rather than
// being a private detail of the aggregator's own consumer -- if the aggregator's assertQueue and a
// publisher's assertQueue disagreed on it, whichever one runs SECOND on any given boot would crash
// instead of silently agreeing, defeating the startup-order independence this comment describes.
export const INGEST_QUEUE = "aggregator.openmsg.events";

// The dead-letter-exchange every INGEST_QUEUE assert (publisher AND aggregator consumer) must pass
// as `deadLetterExchange`, per INGEST_QUEUE's own comment above. The exchange itself, its bound
// retry queue, and the further dead-letter "parking" exchange/queue past the retry budget are all
// asserted by the aggregator's own consumer only
// (packages/aggregator/src/internal/ingestion/retryTopology.ts) -- a publisher never needs to touch
// them, since RabbitMQ does not require the target of x-dead-letter-exchange to exist at
// queue-declare time, only by the time a message is actually dead-lettered
// (https://www.rabbitmq.com/docs/dlx -- "does not have to be declared when the queue is declared
// but it should exist by the time messages need to be dead-lettered"), and that can only happen
// once the aggregator's consumer -- the only thing that ever nacks a message on this queue -- is
// already running, which means it has already asserted this exchange before it started consuming.
export const RETRY_EXCHANGE = `${EVENTS_EXCHANGE}.retry`;

export function routingKeyFor(
  event: Pick<StandardEvent, "platform" | "type">,
): string {
  return `${event.platform}.${event.type}`;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @parole/standard exec vitest run src/amqp.test.ts`
Expected: PASS — 3 tests.

- [ ] **Step 5: Write the failing test for the publisher's updated assertQueue call**

In `packages/standard/src/amqpPublisher.test.ts`, find the existing test (inside
`describe("connectAmqpPublisher", ...)`):

```ts
  it("asserts and binds the ingest queue, so publishing never goes into a void", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");

    expect(broker.channel().assertExchange).toHaveBeenCalledWith(
      "openmsg.events",
      "topic",
      { durable: true },
    );
    expect(broker.channel().assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      { durable: true },
    );
    expect(broker.channel().bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      "openmsg.events",
      "#",
    );

    await publisher.close();
  });
```

Replace it with:

```ts
  it("asserts and binds the ingest queue, so publishing never goes into a void", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");

    expect(broker.channel().assertExchange).toHaveBeenCalledWith(
      "openmsg.events",
      "topic",
      { durable: true },
    );
    // deadLetterExchange MUST match the aggregator consumer's own assertQueue call
    // (retryTopology.ts) exactly -- see amqp.ts's RETRY_EXCHANGE comment (SPC-16). A mismatch here
    // is not a cosmetic difference: AMQP rejects a queue redeclare whose arguments differ from an
    // existing queue's, so this test is what pins the two sides staying in sync.
    expect(broker.channel().assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      { durable: true, deadLetterExchange: "openmsg.events.retry" },
    );
    expect(broker.channel().bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      "openmsg.events",
      "#",
    );

    await publisher.close();
  });
```

- [ ] **Step 6: Run the test to verify it fails**

Run: `pnpm --filter @parole/standard exec vitest run src/amqpPublisher.test.ts`
Expected: FAIL — the one updated test fails (`assertQueue` was called with `{ durable: true }`
only, missing `deadLetterExchange`).

- [ ] **Step 7: Update the publisher**

In `packages/standard/src/amqpPublisher.ts`, find the import line:

```ts
import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import { EVENTS_EXCHANGE, INGEST_QUEUE, routingKeyFor } from "./amqp.js";
import type { StandardEvent } from "./events.js";
```

Replace it with:

```ts
import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import {
  EVENTS_EXCHANGE,
  INGEST_QUEUE,
  RETRY_EXCHANGE,
  routingKeyFor,
} from "./amqp.js";
import type { StandardEvent } from "./events.js";
```

Then find, inside `connectWithBackoff()`:

```ts
        // The publisher asserts and binds the queue ITSELF. A topic exchange discards messages
        // matching no binding, so leaving the binding to the aggregator would make delivery depend
        // on process startup order — an adapter that started first would publish into a void,
        // silently. Both calls are idempotent, so both sides may do this.
        await channel.assertQueue(INGEST_QUEUE, { durable: true });
        await channel.bindQueue(INGEST_QUEUE, EVENTS_EXCHANGE, BINDING_PATTERN);
```

Replace it with:

```ts
        // The publisher asserts and binds the queue ITSELF. A topic exchange discards messages
        // matching no binding, so leaving the binding to the aggregator would make delivery depend
        // on process startup order — an adapter that started first would publish into a void,
        // silently. Both calls are idempotent, so both sides may do this -- but ONLY because this
        // assert's arguments exactly match the aggregator consumer's own assertQueue call
        // (retryTopology.ts): a mismatched deadLetterExchange would make whichever side asserts
        // SECOND on a given boot crash instead of agreeing. See RETRY_EXCHANGE's own comment in
        // amqp.ts (SPC-16).
        await channel.assertQueue(INGEST_QUEUE, {
          durable: true,
          deadLetterExchange: RETRY_EXCHANGE,
        });
        await channel.bindQueue(INGEST_QUEUE, EVENTS_EXCHANGE, BINDING_PATTERN);
```

- [ ] **Step 8: Run tests to verify they pass**

Run: `pnpm --filter @parole/standard test`
Expected: PASS, all tests green (the updated `amqpPublisher.test.ts` test, plus everything else
unaffected — `amqpPublisher.test.ts:587`'s failure-injection test doesn't assert exact `assertQueue`
arguments, so it's untouched).

- [ ] **Step 9: Typecheck and lint**

Run: `pnpm --filter @parole/standard typecheck && pnpm --filter @parole/standard lint`
Expected: both exit 0.

- [ ] **Step 10: Commit**

```bash
git add packages/standard/src/amqp.ts packages/standard/src/amqp.test.ts packages/standard/src/amqpPublisher.ts packages/standard/src/amqpPublisher.test.ts
git commit -m "feat(standard): add shared RETRY_EXCHANGE constant so publisher and aggregator consumer agree on INGEST_QUEUE's dead-letter-exchange (SPC-16)"
```

---

### Task 2: Retry/dead-letter topology helpers

**Files:**
- Create: `packages/aggregator/src/internal/ingestion/retryTopology.ts`
- Test: `packages/aggregator/src/internal/ingestion/retryTopology.test.ts`

**Interfaces:**
- Consumes: `RETRY_EXCHANGE`, `EVENTS_EXCHANGE` from `@parole/standard` (Task 1).
- Produces: `export interface RetryTopology { retryExchange: string; retryQueue: string; deadExchange: string; deadQueue: string; }`
- Produces: `export function deriveRetryTopology(mainQueueName: string): RetryTopology`
- Produces: `export function countPriorAttempts(headers: ConsumeMessage["properties"]["headers"], mainQueueName: string): number` (the `ConsumeMessage` type comes from `amqplib`)

- [ ] **Step 1: Write the failing tests**

Create `packages/aggregator/src/internal/ingestion/retryTopology.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { countPriorAttempts, deriveRetryTopology } from "./retryTopology.js";

describe("deriveRetryTopology", () => {
  it("derives retry/dead exchange and queue names from the main queue name", () => {
    expect(deriveRetryTopology("aggregator.openmsg.events")).toEqual({
      retryExchange: "openmsg.events.retry",
      retryQueue: "aggregator.openmsg.events.retry",
      deadExchange: "openmsg.events.dead",
      deadQueue: "aggregator.openmsg.events.dead",
    });
  });

  it("derives distinct queue names, but the same shared exchange names, for a differently-named queue", () => {
    expect(deriveRetryTopology("manual-test-queue")).toEqual({
      retryExchange: "openmsg.events.retry",
      retryQueue: "manual-test-queue.retry",
      deadExchange: "openmsg.events.dead",
      deadQueue: "manual-test-queue.dead",
    });
  });
});

describe("countPriorAttempts", () => {
  const MAIN_QUEUE = "aggregator.openmsg.events";

  it("returns 0 when there are no headers at all", () => {
    expect(countPriorAttempts(undefined, MAIN_QUEUE)).toBe(0);
  });

  it("returns 0 when headers carry no x-death entry", () => {
    expect(countPriorAttempts({}, MAIN_QUEUE)).toBe(0);
  });

  it("returns 0 when x-death has entries for other queues/reasons only", () => {
    expect(
      countPriorAttempts(
        {
          "x-death": [
            {
              count: 3,
              reason: "expired",
              queue: `${MAIN_QUEUE}.retry`,
              exchange: "openmsg.events",
              time: { "!": "timestamp", value: 0 },
              "routing-keys": ["imessage.typing.started"],
            },
          ],
        },
        MAIN_QUEUE,
      ),
    ).toBe(0);
  });

  it("returns the count from the main queue's own 'rejected' x-death entry, not the retry queue's 'expired' entry", () => {
    expect(
      countPriorAttempts(
        {
          "x-death": [
            {
              count: 2,
              reason: "expired",
              queue: `${MAIN_QUEUE}.retry`,
              exchange: "openmsg.events",
              time: { "!": "timestamp", value: 0 },
              "routing-keys": ["imessage.typing.started"],
            },
            {
              count: 3,
              reason: "rejected",
              queue: MAIN_QUEUE,
              exchange: "openmsg.events",
              time: { "!": "timestamp", value: 0 },
              "routing-keys": ["imessage.typing.started"],
            },
          ],
        },
        MAIN_QUEUE,
      ),
    ).toBe(3);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @parole/aggregator exec vitest run src/internal/ingestion/retryTopology.test.ts`
Expected: FAIL — `Cannot find module './retryTopology.js'` (the file doesn't exist yet).

- [ ] **Step 3: Write the implementation**

Create `packages/aggregator/src/internal/ingestion/retryTopology.ts`:

```ts
import { EVENTS_EXCHANGE, RETRY_EXCHANGE } from "@parole/standard";
import type { ConsumeMessage, XDeath } from "amqplib";

export interface RetryTopology {
  retryExchange: string;
  retryQueue: string;
  deadExchange: string;
  deadQueue: string;
}

// Derives every retry/dead-letter topology name from the main queue's own name, so nothing but
// queueConsumer.ts's existing `options.queueName` needs to be threaded through -- see
// queueConsumer.ts's openSession(). retryExchange is @parole/standard's own RETRY_EXCHANGE, NOT
// derived independently here: it's also the value every INGEST_QUEUE assertQueue call (aggregator
// consumer AND every adapter's publisher) must pass as deadLetterExchange, and AMQP rejects a queue
// redeclare whose arguments don't match what's already there -- see RETRY_EXCHANGE's own comment in
// @parole/standard's amqp.ts (SPC-16). deadExchange and deadQueue stay purely local: nothing outside
// this aggregator ever needs to agree on them.
export function deriveRetryTopology(mainQueueName: string): RetryTopology {
  return {
    retryExchange: RETRY_EXCHANGE,
    retryQueue: `${mainQueueName}.retry`,
    deadExchange: `${EVENTS_EXCHANGE}.dead`,
    deadQueue: `${mainQueueName}.dead`,
  };
}

// How many times this delivery has already been dead-lettered OFF THE MAIN QUEUE specifically
// (reason "rejected") -- NOT the retry queue's own "expired" entry, which increments in lockstep
// but is a distinct {queue, reason} pair. RabbitMQ appends a new x-death array entry, or increments
// an existing one, per distinct (queue, reason) combination a message is dead-lettered through
// (see https://www.rabbitmq.com/docs/dlx#effects) -- so across N retry cycles the array holds (at
// most) two entries, one per queue in the cycle, and this reads the one that means "how many times
// has the main queue given up on this delivery so far".
export function countPriorAttempts(
  headers: ConsumeMessage["properties"]["headers"],
  mainQueueName: string,
): number {
  const entry = headers?.["x-death"]?.find(
    (candidate: XDeath) =>
      candidate.queue === mainQueueName && candidate.reason === "rejected",
  );
  return entry?.count ?? 0;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @parole/aggregator exec vitest run src/internal/ingestion/retryTopology.test.ts`
Expected: PASS — 6 tests.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/aggregator typecheck && pnpm --filter @parole/aggregator lint`
Expected: both exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/aggregator/src/internal/ingestion/retryTopology.ts packages/aggregator/src/internal/ingestion/retryTopology.test.ts
git commit -m "feat(aggregator): add retry/dead-letter topology helpers (SPC-16)"
```

---

### Task 3: Wire the bounded retry + dead-letter into the queue consumer

**Files:**
- Modify: `packages/aggregator/src/internal/ingestion/queueConsumer.ts` (whole-file replace — see
  Step 3; the file is 229 lines, small enough that a full replacement is less error-prone than
  line-anchored patches)
- Modify: `packages/aggregator/src/internal/ingestion/queueConsumer.test.ts` (whole-file replace —
  see Step 1)

**Interfaces:**
- Consumes: `deriveRetryTopology`, `countPriorAttempts`, `type RetryTopology` from
  `./retryTopology.js` (Task 2).
- No change to `QueueConsumerOptions`/`QueueConsumer`'s exported shape — `createQueueConsumer`'s
  public signature is unchanged; this task only changes the internals of `openSession()`.

- [ ] **Step 1: Replace the test file with the updated + new tests, so they fail against the current implementation first**

Replace the entire contents of `packages/aggregator/src/internal/ingestion/queueConsumer.test.ts`
with:

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockChannel, mockConnection, connect, emit, resetEventHandlers } =
  vi.hoisted(() => {
    // amqplib's Connection and Channel are both EventEmitters, and every reconnect path under test
    // hangs off their "error"/"close" events — so the mock has to be able to fire them. One
    // registry keyed by `${target}:${event}`; `emit()` is how a test simulates the broker going
    // away underneath a live consumer.
    type LostHandler = (cause?: unknown) => void;
    const handlers = new Map<string, LostHandler[]>();
    const onFor = (target: "connection" | "channel") =>
      vi.fn((event: string, handler: LostHandler) => {
        const key = `${target}:${event}`;
        handlers.set(key, [...(handlers.get(key) ?? []), handler]);
      });
    const emit = (
      target: "connection" | "channel",
      event: string,
      cause?: unknown,
    ) => {
      for (const handler of handlers.get(`${target}:${event}`) ?? []) {
        handler(cause);
      }
    };

    const mockChannel = {
      prefetch: vi.fn(async () => undefined),
      assertExchange: vi.fn(async () => undefined),
      assertQueue: vi.fn(async () => ({ queue: "q1" })),
      bindQueue: vi.fn(async () => undefined),
      // Typed with the real two-arg call shape (queue name, onMessage handler) so that
      // `consume.mock.calls[0]` below is typed as a two-element tuple instead of `[]` -- a bare
      // `vi.fn(async () => undefined)` infers a zero-param signature from its own (unused) body,
      // which then makes indexing into the recorded call args a type error.
      consume: vi.fn(
        async (_queue: string, _onMessage: (msg: unknown) => Promise<void>) =>
          undefined,
      ),
      ack: vi.fn(),
      nack: vi.fn(),
      publish: vi.fn(),
      on: onFor("channel"),
      // Closing a real channel/connection fires its own "close" event — which is precisely the
      // event that must NOT provoke a reconnect when it was stop() that did the closing. Emitting
      // it here is what keeps "stop() does not reconnect" an honest test rather than a vacuous one.
      close: vi.fn(async () => {
        emit("channel", "close");
      }),
    };
    const mockConnection = {
      createChannel: vi.fn(async () => mockChannel),
      on: onFor("connection"),
      close: vi.fn(async () => {
        emit("connection", "close");
      }),
    };
    return {
      mockChannel,
      mockConnection,
      emit,
      resetEventHandlers: () => handlers.clear(),
      connect: vi.fn(async () => mockConnection),
    };
  });
vi.mock("amqplib", () => ({ default: { connect } }));

const { createQueueConsumer } = await import("./queueConsumer.js");

// The consumer logs on every reconnect (deliberately — a silent reconnect hides the fact that
// ingestion ever stopped), so any test that provokes one has to silence the sink to keep the
// suite's output clean. Returns the console.error spy, which the reconnect tests also assert on.
//
// Restored by hand in afterEach rather than with vi.restoreAllMocks(), which would also strip the
// implementations off the vi.hoisted() amqplib mocks above and leave connect() returning undefined
// for every test after the first.
const consoleSpies: { mockRestore(): void }[] = [];
function silenceConsole() {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  consoleSpies.push(logSpy, errorSpy);
  return errorSpy;
}

describe("createQueueConsumer", () => {
  // The mocks above are vi.hoisted()'d module-level state, shared across every `it()` in this
  // file — without clearing between tests, mock.calls accumulates and a later test's
  // `consume.mock.calls[0]` would grab an earlier test's handler (bound to that earlier test's
  // own `onEvent`), not the handler this test's own consumer just registered.
  //
  // The event registry needs clearing too, and vi.clearAllMocks() does not touch it: the "close"
  // handlers a previous test's consumer registered on these same singleton mocks would otherwise
  // still be listening, and an emit() here would kick *that* dead consumer into reconnecting.
  beforeEach(() => {
    vi.clearAllMocks();
    resetEventHandlers();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const spy of consoleSpies.splice(0)) {
      spy.mockRestore();
    }
  });

  it("start() sets prefetch(1) before consuming, so deliveries are processed one at a time", async () => {
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    expect(mockChannel.prefetch).toHaveBeenCalledWith(1);
    expect(mockChannel.prefetch.mock.invocationCallOrder[0]).toBeLessThan(
      mockChannel.consume.mock.invocationCallOrder[0] as number,
    );
  });

  it("start() asserts the main exchange/queue (with its dead-letter-exchange pointed at the retry exchange), binds with #, and consumes", async () => {
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent,
    });
    await consumer.start();
    expect(mockChannel.assertExchange).toHaveBeenCalledWith(
      "openmsg.events",
      "topic",
      { durable: true },
    );
    expect(mockChannel.assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      {
        durable: true,
        deadLetterExchange: "openmsg.events.retry",
      },
    );
    expect(mockChannel.bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events",
      "openmsg.events",
      "#",
    );
    expect(mockChannel.consume).toHaveBeenCalled();
  });

  it("start() asserts the retry queue with a 30s TTL and a dead-letter-exchange back to the main exchange (SPC-16)", async () => {
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    expect(mockChannel.assertExchange).toHaveBeenCalledWith(
      "openmsg.events.retry",
      "topic",
      { durable: true },
    );
    expect(mockChannel.assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events.retry",
      {
        durable: true,
        deadLetterExchange: "openmsg.events",
        messageTtl: 30_000,
      },
    );
    expect(mockChannel.bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events.retry",
      "openmsg.events.retry",
      "#",
    );
  });

  it("start() asserts a durable dead-letter parking exchange/queue for exhausted retries (SPC-16)", async () => {
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    expect(mockChannel.assertExchange).toHaveBeenCalledWith(
      "openmsg.events.dead",
      "topic",
      { durable: true },
    );
    expect(mockChannel.assertQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events.dead",
      { durable: true },
    );
    expect(mockChannel.bindQueue).toHaveBeenCalledWith(
      "aggregator.openmsg.events.dead",
      "openmsg.events.dead",
      "#",
    );
  });

  it("acks after onEvent resolves", async () => {
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const event = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "now",
      type: "typing.started",
      chatId: "imessage:chat:1",
      participantId: "imessage:handle:+1",
    };
    const msg = { content: Buffer.from(JSON.stringify(event)) };
    await handler(msg);
    expect(onEvent).toHaveBeenCalledWith(event);
    expect(mockChannel.ack).toHaveBeenCalledWith(msg);
  });

  it("nacks WITHOUT requeue on a failure under the retry limit, routing to the retry queue instead of hammering the same delivery (SPC-16)", async () => {
    const onEvent = vi.fn(async () => {
      throw new Error("db down");
    });
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const msg = {
      content: Buffer.from(JSON.stringify({ type: "typing.started" })),
      fields: { routingKey: "imessage.typing.started" },
      properties: { headers: {} },
    };
    // The queue consumer deliberately logs the failure before nacking — silence it so this
    // expected-failure path doesn't spew noise into otherwise pristine test output.
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    await handler(msg);
    expect(mockChannel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(mockChannel.publish).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("dead-letters (does not nack again) once MAX_RETRY_ATTEMPTS prior attempts are already recorded on the message (SPC-16)", async () => {
    const onEvent = vi.fn(async () => {
      throw new Error("still broken");
    });
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "aggregator.openmsg.events",
      onEvent,
    });
    await consumer.start();
    const handler = mockChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const event = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "now",
      type: "typing.started",
      chatId: "imessage:chat:1",
      participantId: "imessage:handle:+1",
    };
    const msg = {
      content: Buffer.from(JSON.stringify(event)),
      fields: { routingKey: "imessage.typing.started" },
      properties: {
        headers: {
          "x-death": [
            {
              count: 5,
              reason: "rejected",
              queue: "aggregator.openmsg.events",
            },
          ],
        },
      },
    };
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    await handler(msg);
    expect(mockChannel.nack).not.toHaveBeenCalled();
    expect(mockChannel.publish).toHaveBeenCalledWith(
      "openmsg.events.dead",
      "imessage.typing.started",
      msg.content,
      { persistent: true, headers: msg.properties.headers },
    );
    expect(mockChannel.ack).toHaveBeenCalledWith(msg);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("stop() closes the channel and connection", async () => {
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    await consumer.stop();
    expect(mockChannel.close).toHaveBeenCalled();
    expect(mockConnection.close).toHaveBeenCalled();
  });

  // The bug these cover, seen for real: `docker compose restart rabbitmq` left the aggregator alive
  // and serving HTTP with 34 messages piled up in the queue and *zero* consumers attached to it,
  // logging nothing. AMQP is the only path into the aggregator, so a consumer that does not
  // re-attach is total, silent ingestion loss until a human notices.
  describe.each([
    { target: "connection", event: "close" },
    { target: "connection", event: "error" },
    { target: "channel", event: "close" },
    { target: "channel", event: "error" },
  ] as const)("when the $target emits $event", ({ target, event }) => {
    it("reconnects and re-establishes the consumer", async () => {
      vi.useFakeTimers();
      const errorSpy = silenceConsole();
      const consumer = createQueueConsumer({
        amqpUrl: "amqp://x",
        queueName: "q1",
        onEvent: vi.fn(async () => undefined),
      });
      await consumer.start();
      expect(connect).toHaveBeenCalledTimes(1);

      emit(target, event, new Error("broker went away"));
      await vi.advanceTimersByTimeAsync(0);

      // A fresh session, fully re-established: main exchange/queue/binding, retry
      // exchange/queue/binding, and dead-letter exchange/queue/binding all re-asserted (all
      // idempotent — 3 assertExchange + 3 assertQueue + 3 bindQueue calls per session-open),
      // prefetch(1) re-applied — dropping it on the new channel would silently restore the
      // concurrent-delivery foreign-key race PREFETCH_COUNT exists to prevent — and, the whole
      // point, a consumer re-attached to the queue.
      expect(connect).toHaveBeenCalledTimes(2);
      expect(mockChannel.assertExchange).toHaveBeenCalledTimes(6);
      expect(mockChannel.assertQueue).toHaveBeenCalledTimes(6);
      expect(mockChannel.bindQueue).toHaveBeenCalledTimes(6);
      expect(mockChannel.prefetch).toHaveBeenCalledTimes(2);
      expect(mockChannel.prefetch).toHaveBeenLastCalledWith(1);
      expect(mockChannel.consume).toHaveBeenCalledTimes(2);
      expect(mockChannel.prefetch.mock.invocationCallOrder[1]).toBeLessThan(
        mockChannel.consume.mock.invocationCallOrder[1] as number,
      );
      // Silent recovery from a silent failure is barely better than the failure: the operator has
      // to be able to see that ingestion stopped and restarted.
      expect(errorSpy).toHaveBeenCalled();
    });
  });

  it("the consumer re-attached on reconnect still acks handled deliveries", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const onEvent = vi.fn(async () => undefined);
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent,
    });
    await consumer.start();
    emit("connection", "close");
    await vi.advanceTimersByTimeAsync(0);

    // The handler registered by the SECOND consume() call — i.e. the post-reconnect one, which is
    // the only one the broker will deliver to from now on.
    const handler = mockChannel.consume.mock.calls[1]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const event = {
      eventId: "e1",
      platform: "imessage",
      occurredAt: "now",
      type: "typing.started",
      chatId: "imessage:chat:1",
      participantId: "imessage:handle:+1",
    };
    const msg = { content: Buffer.from(JSON.stringify(event)) };
    await handler(msg);
    expect(onEvent).toHaveBeenCalledWith(event);
    expect(mockChannel.ack).toHaveBeenCalledWith(msg);
  });

  it("retries a failed reconnect on a backoff instead of hammering the broker", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    // The realistic case: the broker is still down when the first reconnect attempt lands.
    connect.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    emit("connection", "close");
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(2);

    // Backoff base is 1000ms (the publisher's, deliberately): no retry before it elapses...
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(2);

    // ...and a full re-establishment once it does.
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(mockChannel.consume).toHaveBeenCalledTimes(2);
    expect(mockChannel.prefetch).toHaveBeenLastCalledWith(1);
  });

  it("stop() does not trigger a reconnect", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();

    // stop() closes the channel and the connection, and a real amqplib fires "close" on both when
    // it does (the mock's close() does the same). A deliberate shutdown must not look like a
    // broker failure and resurrect the consumer we just tore down.
    await consumer.stop();
    emit("connection", "close");
    await vi.advanceTimersByTimeAsync(30_000);

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("stop() cancels a pending reconnect backoff instead of holding the event loop open", async () => {
    vi.useFakeTimers();
    silenceConsole();
    const consumer = createQueueConsumer({
      amqpUrl: "amqp://x",
      queueName: "q1",
      onEvent: vi.fn(async () => undefined),
    });
    await consumer.start();
    // Only one rejection is needed: the attempt it fails is the one left sleeping on the backoff
    // that stop() has to cancel. A persistent mockRejectedValue would outlive this test — vi's
    // clearAllMocks() does not strip implementations — and break the next one.
    connect.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    emit("connection", "close");
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    await consumer.stop();

    // No timer left pending — a backoff sleeping on the 30s ceiling would otherwise keep Node's
    // event loop alive for 30s after the process asked to exit — and no further attempts.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
```

- [ ] **Step 2: Run tests to verify the new/changed ones fail**

Run: `pnpm --filter @parole/aggregator exec vitest run src/internal/ingestion/queueConsumer.test.ts`
Expected: FAIL — the new dead-letter-topology and give-up-vs-retry-again tests fail (behavior
doesn't exist yet), and the two updated tests ("asserts the main exchange/queue..." and "nacks
WITHOUT requeue...") fail against the current implementation's old assertions/behavior.

- [ ] **Step 3: Replace the implementation**

Replace the entire contents of `packages/aggregator/src/internal/ingestion/queueConsumer.ts` with:

```ts
import { EVENTS_EXCHANGE, type StandardEvent } from "@parole/standard";
import amqp, {
  type Channel,
  type ChannelModel,
  type ConsumeMessage,
} from "amqplib";
import {
  countPriorAttempts,
  deriveRetryTopology,
  type RetryTopology,
} from "./retryTopology.js";

export interface QueueConsumerOptions {
  amqpUrl: string;
  queueName: string;
  onEvent(event: StandardEvent): Promise<void>;
}

export interface QueueConsumer {
  start(): Promise<void>;
  stop(): Promise<void>;
}

const BINDING_PATTERN = "#";
// Unlimited (the amqplib/RabbitMQ default) lets the broker push every unacked message to this
// consumer at once, and the consume callback below isn't awaited between deliveries -- so without
// this, two messages for the same entity (e.g. a message.created still awaiting its attachment
// upload, and a reaction.added on that same message) can be handled concurrently and complete out
// of order. upsertMessage/applyReactionAdded rely on messages being inserted before anything that
// references them via a foreign key, so processing must be serialized to one in-flight message at
// a time.
const PREFETCH_COUNT = 1;

// The same backoff the publisher on the other side of this queue uses
// (packages/standard/src/amqpPublisher.ts) -- one reconnect strategy in this repo, not three.
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const RECONNECT_BACKOFF_FACTOR = 2;

// The delay a failed delivery waits in the retry queue before RabbitMQ redelivers it to the main
// queue (SPC-16) -- fixed, not exponential like the connection-reconnect backoff above: a single
// retry queue can only carry one static TTL, and the reconnect backoff above already absorbs a
// broker outage on its own axis. 5 retries * 30s = 2.5 minutes total window before a message is
// dead-lettered -- long enough to ride out a transient DB blip or a briefly out-of-order
// reaction/receipt (see upsert.ts's applyReactionAdded/applyReceipt), short enough that a
// genuinely poison message doesn't occupy prefetch(1)'s single in-flight slot for long.
const RETRY_DELAY_MS = 30_000;
const MAX_RETRY_ATTEMPTS = 5;

// One live connection and the channel consuming on it. `dead` is the session-generation guard: a
// dying connection also closes its channel, so the lost-handler below fires up to four times for
// one failure, and a stale one must never tear down the session that replaced it.
interface Session {
  connection: ChannelModel;
  channel: Channel;
  dead: boolean;
}

function nextReconnectDelayMs(attempt: number): number {
  return Math.min(
    RECONNECT_BASE_DELAY_MS * RECONNECT_BACKOFF_FACTOR ** attempt,
    RECONNECT_MAX_DELAY_MS,
  );
}

// Asserts the full topology every session needs: the main exchange/queue/binding this consumer has
// always had, PLUS the retry queue (a 30s TTL + a dead-letter-exchange back to the main exchange --
// RabbitMQ redelivers automatically once the TTL expires, no application-side polling) and the
// durable dead-letter "parking" exchange/queue exhausted retries are explicitly republished to
// (SPC-16). All asserts/binds are idempotent, so re-running this on every reconnect is safe and
// correct -- same convention the pre-existing main-exchange/queue asserts already followed. The
// main queue's deadLetterExchange MUST equal @parole/standard's RETRY_EXCHANGE (via
// deriveRetryTopology) -- every adapter's publisher asserts this SAME queue with that SAME value
// (amqpPublisher.ts, Task 1); a mismatch would make whichever side asserts second on a given boot
// crash with AMQP's 406 PRECONDITION_FAILED instead of agreeing.
async function assertTopology(
  channel: Channel,
  queueName: string,
  topology: RetryTopology,
): Promise<void> {
  await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });

  await channel.assertExchange(topology.retryExchange, "topic", {
    durable: true,
  });
  await channel.assertQueue(topology.retryQueue, {
    durable: true,
    deadLetterExchange: EVENTS_EXCHANGE,
    messageTtl: RETRY_DELAY_MS,
  });
  await channel.bindQueue(
    topology.retryQueue,
    topology.retryExchange,
    BINDING_PATTERN,
  );

  await channel.assertExchange(topology.deadExchange, "topic", {
    durable: true,
  });
  await channel.assertQueue(topology.deadQueue, { durable: true });
  await channel.bindQueue(
    topology.deadQueue,
    topology.deadExchange,
    BINDING_PATTERN,
  );

  await channel.assertQueue(queueName, {
    durable: true,
    deadLetterExchange: topology.retryExchange,
  });
  await channel.bindQueue(queueName, EVENTS_EXCHANGE, BINDING_PATTERN);
}

export function createQueueConsumer(
  options: QueueConsumerOptions,
): QueueConsumer {
  let session: Session | undefined;
  let closing = false;

  // Every backoff timer currently pending, so stop() can cancel them. Left alone, a reconnect
  // sleeping on the 30s ceiling keeps Node's event loop alive for 30s after the process asked to
  // exit.
  const sleepers = new Map<ReturnType<typeof setTimeout>, () => void>();

  function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const handle = setTimeout(() => {
        sleepers.delete(handle);
        resolve();
      }, ms);
      sleepers.set(handle, resolve);
    });
  }

  // Wakes every sleeper rather than abandoning it: the reconnect loop re-checks `closing` the
  // moment it resumes and unwinds, so nothing is left holding a promise that can never settle.
  function cancelSleeps(): void {
    for (const [handle, wake] of sleepers) {
      clearTimeout(handle);
      wake();
    }
    sleepers.clear();
  }

  // ack/nack/publish throw if the channel died while onEvent was running. That is not an error
  // worth crashing on -- an unacked delivery stays on the queue and the broker redelivers it to the
  // next session -- but it IS worth surviving: this runs inside amqplib's consume callback, which
  // amqplib never awaits, so a throw here escapes as an unhandled rejection and takes the process
  // down. Reconnect makes a channel dying mid-delivery an ordinary event rather than a terminal
  // one, which is exactly what makes this guard necessary now.
  function settle(run: () => void): void {
    try {
      run();
    } catch (error) {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for an ack/nack/publish on a channel that died mid-delivery.
      console.error(
        "aggregator: queue consumer could not settle a delivery, it will be redelivered",
        error,
      );
    }
  }

  // A failed delivery. Below MAX_RETRY_ATTEMPTS prior attempts (per the main queue's own x-death
  // "rejected" entry -- see retryTopology.ts's countPriorAttempts), nack without requeue: the main
  // queue's dead-letter-exchange (set in assertTopology) routes it to the retry queue, which
  // redelivers it here automatically after RETRY_DELAY_MS. At the limit, this is the one place an
  // event permanently leaves the pipeline -- log loudly (a silently dead-lettered event is the same
  // data loss as a silently dropped one), explicitly republish it to the dead-letter exchange
  // (preserving its original routing key, content and headers -- including its own x-death history,
  // for whoever inspects the parking queue by hand), then ack it off the main queue: we have handled
  // it by moving it elsewhere, so it must not also be redelivered from here.
  function handleFailedDelivery(
    channel: Channel,
    topology: RetryTopology,
    msg: ConsumeMessage,
    event: StandardEvent | undefined,
    error: unknown,
  ): void {
    const attempts = countPriorAttempts(
      msg.properties.headers,
      options.queueName,
    );
    if (attempts < MAX_RETRY_ATTEMPTS) {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a failed queue-message handler.
      console.error(
        `aggregator: queue consumer onEvent failed (attempt ${attempts + 1}/${MAX_RETRY_ATTEMPTS + 1}), retrying in ${RETRY_DELAY_MS}ms`,
        error,
      );
      settle(() => channel.nack(msg, false, false));
      return;
    }
    // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- a silently dead-lettered event is the same data loss as a silently dropped one.
    console.error(
      `aggregator: queue consumer giving up after ${MAX_RETRY_ATTEMPTS} retries, dead-lettering to ${topology.deadExchange}`,
      { event: event ?? msg.content.toString(), error },
    );
    settle(() => {
      channel.publish(
        topology.deadExchange,
        msg.fields.routingKey,
        msg.content,
        { persistent: true, headers: msg.properties.headers },
      );
      channel.ack(msg);
    });
  }

  async function openSession(): Promise<void> {
    // Declared out here so the catch can close it: amqp.connect() may well have SUCCEEDED and a
    // later step thrown (a mismatched assert, a broker mid-shutdown). Without this, a persistently
    // failing reconnect leaks one live TCP connection per attempt, forever.
    let connection: ChannelModel | undefined;
    try {
      connection = await amqp.connect(options.amqpUrl);
      const channel = await connection.createChannel();
      // Every one of these is re-run on every session, not just the first. A reconnect gets a
      // brand-new channel that carries none of the previous one's setup -- most sharply prefetch,
      // whose loss would silently reintroduce the concurrent-delivery foreign-key race
      // PREFETCH_COUNT exists to prevent. Every assert/bind below is idempotent, so re-running them
      // is both safe and correct.
      await channel.prefetch(PREFETCH_COUNT);
      const topology = deriveRetryTopology(options.queueName);
      await assertTopology(channel, options.queueName, topology);
      await channel.consume(options.queueName, async (msg) => {
        if (!msg) {
          return;
        }
        let event: StandardEvent | undefined;
        try {
          event = JSON.parse(msg.content.toString());
          await options.onEvent(event as StandardEvent);
        } catch (error) {
          handleFailedDelivery(channel, topology, msg, event, error);
          return;
        }
        settle(() => channel.ack(msg));
      });

      if (closing) {
        // stop() landed while this attempt was in flight; don't leak the connection.
        await channel.close();
        await connection.close();
        return;
      }

      const active: Session = { connection, channel, dead: false };
      session = active;

      const onLost = (cause?: unknown) => {
        // A dying connection closes its channel too, so this fires more than once per session. It
        // must run exactly once -- and must never clear a *newer* session installed since.
        if (active.dead) {
          return;
        }
        active.dead = true;
        if (session === active) {
          session = undefined;
        }
        if (closing) {
          return;
        }
        // biome-ignore lint/suspicious/noConsole: a reconnect that logs nothing is nearly as bad as no reconnect -- this is the only signal an operator gets that ingestion stopped, and AMQP is the aggregator's only input.
        console.error(
          "aggregator: queue consumer lost its AMQP session, reconnecting",
          cause,
        );
        void reconnectWithBackoff();
      };

      // A channel-level error (a failed assert, a PRECONDITION_FAILED) closes the channel while
      // leaving the connection up, after which no delivery ever arrives again. Watching only the
      // connection would leave the consumer silently detached in exactly that case -- and watching
      // neither, as this consumer originally did, meant a single `docker compose restart rabbitmq`
      // stopped ingestion permanently while the process stayed alive and looked healthy.
      connection.on("error", onLost);
      connection.on("close", onLost);
      channel.on("error", onLost);
      channel.on("close", onLost);
    } catch (error) {
      await connection?.close().catch(() => undefined);
      throw error;
    }
  }

  async function reconnectWithBackoff(): Promise<void> {
    for (let attempt = 0; !closing; attempt += 1) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: a retry loop -- each attempt exists only because the previous one failed, so it is sequential by definition.
        await openSession();
        if (closing) {
          return;
        }
        // biome-ignore lint/suspicious/noConsole: the other half of the reconnect signal above -- without it, the log says ingestion stopped and never says it came back.
        console.log("aggregator: queue consumer reconnected");
        return;
      } catch (error) {
        // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a broker that is still down.
        console.error(
          "aggregator: queue consumer reconnect failed, retrying",
          error,
        );
        await sleep(nextReconnectDelayMs(attempt));
      }
    }
  }

  return {
    async start() {
      closing = false;
      // Deliberately NOT the backoff loop: a broker that is unreachable at boot should fail the
      // process loudly (the caller awaits this), exactly as it did before. Backoff is for a broker
      // that goes away from under an already-running consumer, which is the case nothing handled.
      await openSession();
    },
    async stop() {
      closing = true;
      // A reconnect may be mid-backoff; its timer would otherwise hold the event loop open for up
      // to RECONNECT_MAX_DELAY_MS past the point the process wanted to exit.
      cancelSleeps();
      const active = session;
      session = undefined;
      if (!active) {
        return;
      }
      // Closing fires onLost, which -- with `closing` set above -- reconnects nothing.
      await active.channel.close();
      await active.connection.close();
    },
  };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @parole/aggregator exec vitest run src/internal/ingestion/queueConsumer.test.ts`
Expected: PASS — 16 tests total (the original 13 — 5 standalone + a 4-way `describe.each` + 4 more
standalone — with 1 renamed/updated ["nacks with requeue" → "nacks WITHOUT requeue"] and 1 updated
in place ["asserts the exchange/queue..."], plus 3 new: retry-queue-topology,
dead-queue-topology-parking, and dead-letters-after-limit).

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/aggregator typecheck && pnpm --filter @parole/aggregator lint`
Expected: both exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/aggregator/src/internal/ingestion/queueConsumer.ts packages/aggregator/src/internal/ingestion/queueConsumer.test.ts
git commit -m "feat(aggregator): dead-letter after 5 retries via x-death counting (SPC-16)"
```

---

### Task 4: Ride `upsert.ts`'s unknown-message case on the bounded retry

**Files:**
- Modify: `packages/aggregator/src/internal/ingestion/upsert.ts:207-278` (the comment above
  `messageExists()`, plus `applyReactionAdded` and `applyReceipt`)
- Modify: `packages/aggregator/src/internal/ingestion/upsert.test.ts:398-479` (the two
  "...for an unknown message is dropped, not inserted" tests, plus the comment above them)

**Interfaces:**
- Consumes: nothing new — no signature changes to `applyReactionAdded`/`applyReceipt`/
  `applyStandardEvent`, only their internal behavior on an unknown `messageId`.
- Produces: nothing new — this task changes behavior (throw instead of drop), not any exported
  interface. Task 3's `queueConsumer.ts` already handles an `onEvent` throw correctly regardless of
  which code path produced it.

- [ ] **Step 1: Write the failing tests**

In `packages/aggregator/src/internal/ingestion/upsert.test.ts`, replace lines 398-479 (from the
`// SPC-27. These assert the DROP...` comment through the end of the
`"receipt.delivered for an unknown message is dropped, not inserted"` test) with:

```ts
  // SPC-27 + SPC-16. These assert the THROW (not a drop): the queue consumer's bounded retry
  // (queueConsumer.ts) gives a briefly out-of-order reaction/receipt a window to attach once its
  // message arrives, and a genuinely unattachable one is eventually dead-lettered, never silently
  // lost. Cannot assert the thing that actually matters end-to-end -- that a real Postgres does not
  // raise 23503 on a genuine race, and that the dead-letter path really fires after 5 attempts --
  // because a mocked pool has no FK constraints to violate and this file never touches the queue
  // consumer; postgres.manual.test.ts and queueConsumer.test.ts are where those are pinned.
  it("reaction.added for an unknown message throws, so the queue consumer's bounded retry (SPC-16) can attach it once the message arrives", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e3b",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "reaction.added",
      chatId: "imessage:chat:1" as never,
      messageId: "imessage:msg:ghost" as never,
      participantId: "imessage:handle:+1" as never,
      reaction: "love",
      reactedAt: "2026-07-12T00:00:00.000Z",
    };
    await expect(
      applyStandardEvent(
        { db, s3: fakeS3(), fetchAttachmentBytes: vi.fn() },
        event,
      ),
    ).rejects.toThrow(
      "reaction.added references unknown message imessage:msg:ghost",
    );
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "reactions"'),
      ),
    ).toBe(false);
  });

  it("receipt.delivered upserts a receipts row, ensuring the participant exists", async () => {
    givenMessageExists();
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e3c",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "receipt.delivered",
      chatId: "imessage:chat:1" as never,
      messageId: "imessage:msg:g1" as never,
      // The literal participant iMessage resolves EVERY group receipt to (watcher.ts) -- a row
      // nothing else ever inserts, which made the first receipt on any iMessage group a permanent
      // queue stall until ensureParticipant was added here.
      participantId: "imessage:handle:unknown" as never,
      deliveredAt: "2026-07-12T00:00:00.000Z",
    };
    await applyStandardEvent(
      { db, s3: fakeS3(), fetchAttachmentBytes: vi.fn() },
      event,
    );
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "participants"'),
      ),
    ).toBe(true);
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "receipts"'),
      ),
    ).toBe(true);
  });

  it("receipt.delivered for an unknown message throws, so the queue consumer's bounded retry (SPC-16) can attach it once the message arrives", async () => {
    const db = fakeDb();
    const event: StandardEvent = {
      eventId: "e3d",
      platform: "imessage",
      occurredAt: "2026-07-12T00:00:00.000Z",
      type: "receipt.delivered",
      chatId: "imessage:chat:1" as never,
      messageId: "imessage:msg:ghost" as never,
      participantId: "imessage:handle:unknown" as never,
      deliveredAt: "2026-07-12T00:00:00.000Z",
    };
    await expect(
      applyStandardEvent(
        { db, s3: fakeS3(), fetchAttachmentBytes: vi.fn() },
        event,
      ),
    ).rejects.toThrow(
      "receipt.delivered references unknown message imessage:msg:ghost",
    );
    expect(
      mockPool.query.mock.calls.some((c) =>
        queryText(c[0]).includes('insert into "receipts"'),
      ),
    ).toBe(false);
  });
```

(This keeps the middle `"receipt.delivered upserts a receipts row..."` test — which was already
passing and is unrelated to the unknown-message case — in place between the two rewritten tests, so
the file's test order is unchanged.)

- [ ] **Step 2: Run tests to verify the two rewritten ones fail**

Run: `pnpm --filter @parole/aggregator exec vitest run src/internal/ingestion/upsert.test.ts`
Expected: FAIL — the two rewritten tests fail (`.rejects.toThrow(...)` against code that currently
resolves and logs a warning instead).

- [ ] **Step 3: Write the implementation**

In `packages/aggregator/src/internal/ingestion/upsert.ts`, replace lines 207-278 (from the
`// \`reactions\` and \`receipts\` each carry TWO foreign keys...` comment through the end of
`applyReactionAdded`, up to but not including the `applyReactionRemoved` function) with:

```ts
// `reactions` and `receipts` each carry TWO foreign keys -- message_id → messages(id) AND
// participant_id → participants(id) -- and neither used to be satisfied. Both fire in NORMAL
// operation, not at the edges, because the aggregator has no backfill: it only ever sees events
// from whenever each adapter started publishing onward.
//
// The two FKs get deliberately DIFFERENT treatment, because the right answer genuinely differs:
//
//  - participant_id → auto-create it (ensureParticipant), exactly as upsertMessage already does
//    for a message's sender. A participants row is nothing but an id, so inventing one fabricates
//    no facts and loses no information. This is REQUIRED in normal operation, not defensive
//    padding: a WhatsApp DM's chat.upserted announces `participantIds: []` (mapWaChatToChat
//    returns no participants for non-groups), so a contact who reads before ever replying names a
//    participant with no row; and iMessage resolves a *group* receipt's participant to the literal
//    "unknown" (chat.db has no per-participant receipt table -- a schema limitation, not an
//    adapter gap), i.e. `imessage:handle:unknown`, a row that nothing else will EVER insert. That
//    second one made the first receipt.delivered on any message sent to any iMessage group a
//    guaranteed permanent stall.
//
//  - message_id → CANNOT be invented, so THROW instead. A placeholder message would have to
//    fabricate a chat, a sender, a body and a timestamp, and would then be indistinguishable from
//    a real message in history()/search() output -- actively worse than not having it. A
//    reaction/receipt naming a message we haven't ingested YET is genuinely unattachable at this
//    instant -- but that instant is exactly the case worth tolerating: an ordering interleave
//    inside an adapter (a reaction published just ahead of its own still-in-flight
//    message.created) or a briefly-out-of-order redelivery both resolve within seconds. Throwing
//    hands this to the queue consumer's bounded retry (queueConsumer.ts, SPC-16): up to 5 attempts,
//    30s apart, giving the real message a ~2.5 minute window to arrive before this is retried
//    again. Only a GENUINELY unattachable event -- one naming a message that predates the
//    aggregator's first ever run and will never arrive (SPC-14, no backfill) -- exhausts that
//    budget and is dead-lettered. That dead-letter is loud (queueConsumer.ts's console.error on
//    giving up) -- SPC-27 stayed hidden precisely because a failure here was invisible, and the
//    same must never happen to whatever finally gives up on this path either.
async function messageExists(db: Db, messageId: string): Promise<boolean> {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.id, messageId))
    .limit(1);
  return rows.length > 0;
}

async function applyReactionAdded(
  db: Db,
  event: Extract<StandardEvent, { type: "reaction.added" }>,
): Promise<void> {
  if (!(await messageExists(db, event.messageId))) {
    // Throwing (not dropping) is deliberate -- see the comment above messageExists().
    throw new Error(
      `reaction.added references unknown message ${event.messageId}`,
    );
  }
  await ensureParticipant(db, event.participantId);
  await db
    .insert(reactions)
    .values({
      messageId: event.messageId,
      participantId: event.participantId,
      reaction: event.reaction,
      reactedAt: new Date(event.reactedAt),
    })
    .onConflictDoUpdate({
      target: [
        reactions.messageId,
        reactions.participantId,
        reactions.reaction,
      ],
      set: { reactedAt: sql`excluded.reacted_at` },
    });
}
```

Then, in the same file, replace the `applyReceipt` function (originally lines 297-328) with:

```ts
async function applyReceipt(
  db: Db,
  event:
    | Extract<StandardEvent, { type: "receipt.read" }>
    | Extract<StandardEvent, { type: "receipt.delivered" }>,
): Promise<void> {
  // Both FKs, same split as applyReactionAdded above -- see messageExists()'s comment for why
  // message_id throws (bounded retry, SPC-16) while participant_id is auto-created.
  if (!(await messageExists(db, event.messageId))) {
    throw new Error(
      `${event.type} references unknown message ${event.messageId}`,
    );
  }
  await ensureParticipant(db, event.participantId);
  const kind = event.type === "receipt.read" ? "read" : "delivered";
  const occurredAt =
    event.type === "receipt.read" ? event.readAt : event.deliveredAt;
  await db
    .insert(receipts)
    .values({
      messageId: event.messageId,
      participantId: event.participantId,
      kind,
      occurredAt: new Date(occurredAt),
    })
    .onConflictDoUpdate({
      target: [receipts.messageId, receipts.participantId, receipts.kind],
      set: { occurredAt: sql`excluded.occurred_at` },
    });
}
```

(No other functions in the file change. `applyReactionRemoved`, in between these two in the file,
is untouched — see its own comment for why it needs neither guard.)

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @parole/aggregator exec vitest run src/internal/ingestion/upsert.test.ts`
Expected: PASS — same test count as before (two tests rewritten in place, none added/removed).

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/aggregator typecheck && pnpm --filter @parole/aggregator lint`
Expected: both exit 0.

- [ ] **Step 6: Run the full aggregator test suite to confirm no other test depended on the old drop-and-resolve behavior**

Run: `pnpm --filter @parole/aggregator test`
Expected: PASS, all tests green. (`aggregatorBackend.test.ts` and any other consumer of
`applyStandardEvent`/`ingestEvent` should be unaffected — they don't exercise the unknown-message
path — but this step is what proves that rather than assumes it.)

- [ ] **Step 7: Commit**

```bash
git add packages/aggregator/src/internal/ingestion/upsert.ts packages/aggregator/src/internal/ingestion/upsert.test.ts
git commit -m "feat(aggregator): reaction/receipt on unknown message rides the bounded retry instead of dropping immediately (SPC-16)"
```

---

### Task 5: Update CLAUDE.md

**Files:**
- Modify: `CLAUDE.md:414-417`

**Interfaces:**
- Consumes: the shipped constants/behavior from Tasks 1-4 (`RETRY_EXCHANGE`,
  `MAX_RETRY_ATTEMPTS = 5`, `RETRY_DELAY_MS = 30_000`, topology names, `upsert.ts`'s
  throw-instead-of-drop, the breaking queue-argument change).
- Produces: nothing — documentation only.

- [ ] **Step 1: Replace the gotcha bullet**

In `CLAUDE.md`, replace lines 414-417 (the
`- **The AMQP queue consumer has no dead-letter-after-N-retries yet.**` bullet, 4 lines) with:

```markdown
- **The AMQP queue consumer dead-letters after 5 retries, 30s apart, via `x-death`-based counting
  (SPC-16).** `queueConsumer.ts` asserts a retry topology alongside the main queue: a retry queue
  (`<queueName>.retry`, bound to `@parole/standard`'s `RETRY_EXCHANGE` — `<EVENTS_EXCHANGE>.retry`,
  a topic exchange) with a 30s message TTL and its own dead-letter-exchange pointed back at the main
  `EVENTS_EXCHANGE` — so a nacked message cycles main queue → retry queue → (30s later,
  automatically, no application polling) → back onto the main queue. Each cycle appends to (or
  increments an existing entry in) the message's own `x-death` header; `retryTopology.ts`'s
  `countPriorAttempts()` reads the count off the *main queue's own* `{queue, reason: "rejected"}`
  entry specifically — not the retry queue's `"expired"` entry, which increments in lockstep but is
  a different header entry — to decide whether to retry again or give up. Past 5 attempts, the
  event is explicitly republished to a durable parking exchange/queue (`<EVENTS_EXCHANGE>.dead` /
  `<queueName>.dead` — nothing consumes it; ops inspect by hand) and acked off the main queue, with
  a loud `console.error` carrying the full event and the final error — a silently dead-lettered
  event is the same data loss as a silently dropped one. **This also fixed a latent busy-loop, not
  just the missing dead-letter path**: with `prefetch(1)` and the old same-queue
  `nack(msg, false, true)`, a persistently-failing message was redelivered to the same idle consumer
  near-instantly, blocking every message behind it — nacking to the retry queue instead frees the
  prefetch slot immediately, so other queued messages keep flowing during a failing message's 30s
  cooldown. **`upsert.ts`'s `applyReactionAdded`/`applyReceipt` now ride this same path**: a
  `reaction.added`/`receipt.*` naming a message the aggregator hasn't ingested yet throws
  (previously: an immediate, unretried `console.warn` + drop), giving a briefly out-of-order
  redelivery — an adapter's own event-ordering interleave, or a reaction/receipt on a message still
  mid-flight — up to ~2.5 minutes to resolve itself before the event is finally dead-lettered. A
  genuinely unattachable one (e.g. a tapback on a message predating the aggregator's first-ever
  boot — SPC-14, no backfill) still exhausts the retry budget and is dead-lettered, loudly, exactly
  as before.
- **`RETRY_EXCHANGE` (`@parole/standard`'s `amqp.ts`) is a shared constant, not an aggregator
  implementation detail, and that's load-bearing.** `INGEST_QUEUE`'s main queue now declares an
  `x-dead-letter-exchange` argument, and — per `INGEST_QUEUE`'s own comment — BOTH the aggregator's
  consumer and every adapter's publisher (`amqpPublisher.ts`) assert that same queue themselves, by
  design, so that delivery doesn't depend on which process boots first. AMQP rejects a queue
  redeclare whose arguments don't match what's already there (406 `PRECONDITION_FAILED`), so if the
  two sides ever declared a different `deadLetterExchange`, whichever asserts second on any given
  boot would crash. **This also means the shift itself is a one-time breaking change**: any
  RabbitMQ broker that already has `aggregator.openmsg.events` declared under pre-SPC-16 code (this
  repo's own local dev `docker-compose.yml` persists it in a named `rabbitmq-data` volume across
  `down`/`up` cycles) will reject every assert against it until that queue is deleted —
  `docker compose down -v`, or delete it by hand via the management UI at `localhost:15672`. Does
  not affect `pnpm test`/CI, which mocks `amqplib` and never touches a real broker.
```

- [ ] **Step 2: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: describe the shipped dead-letter-after-N-retries mechanism (SPC-16)"
```

---

## Risks

- **Every failure now waits a flat 30s before its first retry.** Previously, a transient failure
  (e.g. a brief DB reconnect blip) got requeued and redelivered near-instantly (limited only by
  consumer loop speed); now it waits 30s in the retry queue before RabbitMQ redelivers it. This is
  inherent to using `x-death`-based counting — a count only increments on a real dead-letter hop,
  not an in-place same-queue requeue — and is the approach the ticket explicitly named. Accepted
  trade-off, not a defect: it also fixes the busy-loop described above, and 30s is a small cost
  against the alternative of a stalled queue.
- **`upsert.ts`'s unknown-message case (Task 4) now always pays at least one 30s retry cycle**, even
  for the two known-common causes named in the ticket (an adapter's own event-ordering interleave;
  a receipt/reaction on a message the aggregator will never see because it predates first boot).
  For the first case this is the intended fix. For the second, a message that will NEVER arrive
  still burns the full 5-retry, ~2.5-minute budget before being dead-lettered, where it used to be
  dropped in milliseconds. This is deliberate (per the "Bundle both" scope decision) — flagged here
  so it isn't mistaken for a bug when observed in practice.
- **One-time breaking change to `INGEST_QUEUE`'s declared arguments** — see the "⚠️ Breaking change"
  section above and Task 1/Task 5. Verified against RabbitMQ's own docs
  (https://www.rabbitmq.com/docs/queues, https://www.rabbitmq.com/docs/dlx) and `amqplib@0.10.9`'s
  own source (`lib/api_args.js`). Does not affect `pnpm test`/CI.

## Out of scope (deferred, not silently dropped)

- Comments in other files that reference "no DLX"/"blocks the queue forever" in the context of
  scenarios already prevented by `ensureChat`/`ensureParticipant` (e.g.
  `packages/aggregator/src/internal/postgres.manual.test.ts:162`,
  `packages/imessage-adapter/src/internal/watcher.test.ts:721`) are left as-is. They describe
  already-prevented historical scenarios (illustrating why those specific guards exist), not a live
  claim about current queue-consumer behavior, and are outside this ticket's files. Worth a
  follow-up documentation pass if it bothers a future reader, not blocking here.
- No consumer/reprocessing tooling for the dead-letter parking queue (`<queueName>.dead`) — matches
  the "Global Constraints" decision above.
- No env-configurability of `MAX_RETRY_ATTEMPTS`/`RETRY_DELAY_MS`.
- `packages/aggregator/src/internal/rabbitmq.manual.test.ts` needs no code changes: `createQueueConsumer`
  now additionally asserts a retry/dead topology derived from whatever `queueName` that manual test
  passes (`"manual-test-queue"`), which is harmless (idempotent asserts) and doesn't affect any of
  its existing assertions — it's only subject to the same one-time queue-deletion note as everything
  else if it's been run against the same broker before (see the breaking-change section above).
