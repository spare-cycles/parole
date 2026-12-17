# SPC-31: Flush-on-close for WhatsApp graceful shutdown — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop a graceful WhatsApp shutdown from dropping events that are still in flight — either sitting unconfirmed in `AmqpPublisher`'s outbox, or still upstream of it inside `EventBridge`'s serializing chain.

**Architecture:** Two independent, bounded primitives, composed in `WhatsAppBackend.stop()`. `AmqpPublisher.close()` gets a bounded flush (give an already-live session up to 1500ms to actually deliver and confirm what's queued) before falling back to its existing reject-the-remainder behavior. `EventBridge` gets a new `flush()` method that bound-awaits its private chain (up to 1000ms) so anything already mid-flight — including the shutdown's own synthesized "disconnected" status event — reaches the outbox before the publisher starts closing.

**Tech Stack:** TypeScript, Vitest (with `vi.useFakeTimers()`/`vi.advanceTimersByTimeAsync()` for bounded-timeout tests), pnpm/Turborepo monorepo.

## Global Constraints

- No public interface changes: `AmqpPublisher`'s `{ publish, close }` shape and `connectAmqpPublisher(url)`'s signature stay exactly as they are today. `WhatsAppBackend.stop()`'s internal sequencing is the only externally-observable behavior change.
- `AmqpPublisher.close()` must keep settling the outbox promptly when there is no live session at call time — this is load-bearing for `Watcher.stop()`'s poll-unwind (`packages/imessage-adapter/src/internal/watcher.ts`, SPC-28) and must not regress.
- `CLOSE_FLUSH_TIMEOUT_MS` (1500) + `CHAIN_FLUSH_TIMEOUT_MS` (1000) = 2500ms, must stay under `MIN_TEARDOWN_HEADROOM_MS`'s 3000ms floor (`packages/standard/src/shutdown.ts`).
- No reconnect attempts during `close()`'s flush window — only an already-live session gets a chance; see the design doc's Non-goals.
- `noUncheckedIndexedAccess: true` is enforced in CI — guard any new array indexing with `?.`/`!` as appropriate.
- Biome's `noExplicitAny`, `noConsole` (except designated error sinks with `biome-ignore`), and no-`as`-cast rules apply to all new production code.

**Ref:** `docs/superpowers/specs/2026-07-15-spc31-whatsapp-shutdown-flush-design.md`, SPC-31.

---

### Task 1: `AmqpPublisher.close()` — bounded flush before rejecting the remainder

**Files:**
- Modify: `packages/standard/src/amqpPublisher.ts`
- Test: `packages/standard/src/amqpPublisher.test.ts`

**Interfaces:**
- Consumes: nothing new — this task only touches `amqpPublisher.ts`'s own internals.
- Produces: `AmqpPublisher.close(): Promise<void>` keeps its existing signature but now flushes an already-live session's outbox for up to `CLOSE_FLUSH_TIMEOUT_MS` (1500ms) before rejecting whatever's left. This is what `WhatsAppBackend.stop()` (Task 3) and `Watcher.stop()` (unchanged) both call.

- [ ] **Step 1: Write the new/updated tests in `amqpPublisher.test.ts`**

Replace the existing test:
```ts
  it("close() rejects unflushed events instead of hanging their callers", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const pending = publisher.publish(anEvent("e1"));
    await settle();

    await publisher.close();

    await expect(pending).rejects.toThrow(/unflushed/);
  });
```
with:
```ts
  it("close() flushes an unconfirmed event within the bound instead of rejecting it", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const pending = publisher.publish(anEvent("e1"));
    await settle();

    const closed = publisher.close();
    // The broker confirms it DURING the flush window, not before -- this is the core case
    // SPC-31 exists to fix: an event that just hasn't been confirmed yet, not one that's stuck.
    broker.confirmLast();
    await closed;

    await expect(pending).resolves.toBeUndefined();
  });

  it("close() rejects an event that never confirms once the flush bound elapses", async () => {
    vi.useFakeTimers();
    try {
      const publisher = await connectAmqpPublisher("amqp://test");
      const pending = publisher.publish(anEvent("e1"));
      await vi.advanceTimersByTimeAsync(0);

      const closed = publisher.close();
      // Never confirmed -- SPC-31's flush bound (1500ms) must elapse before close() gives up.
      await vi.advanceTimersByTimeAsync(1_500);
      await closed;

      await expect(pending).rejects.toThrow(/unflushed/);
    } finally {
      vi.useRealTimers();
    }
  });
```

Replace the existing test:
```ts
  // Drives the drain loop's `outbox[0] === head` branch: close() empties the outbox out from under
  // an in-flight confirm, so the loop resumes onto a head that is no longer there.
  //
  // Honest scope: this pins the SCENARIO, not the guard. A blind `outbox.shift()` passes this test
  // too, and provably cannot fail any test — see the comment on that branch in amqpPublisher.ts.
  // What it does pin is the outcome a future change must not break: a confirm that lands after
  // close() must not resolve its caller behind close()'s back, and the queued tail must never reach
  // the wire.
  it("close() beating an in-flight confirm still rejects the caller, and never publishes the tail", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const a = publisher.publish(anEvent("a"));
    const b = publisher.publish(anEvent("b", "whatsapp"));
    await settle();

    // The broker confirms A, then close() empties the outbox — synchronously, before the drain
    // loop resumes to remove its head. The loop must only ever remove ITS OWN head.
    broker.confirmLast();
    const closed = publisher.close();
    await settle();
    await closed;

    await expect(a).rejects.toThrow(/unflushed/);
    await expect(b).rejects.toThrow(/unflushed/);
    expect(broker.publishCount()).toBe(1); // B never reached the wire
  });
```
with:
```ts
  // Before SPC-31, close() emptied and rejected the outbox SYNCHRONOUSLY, so even an event whose
  // confirm had already landed -- just not yet processed by the drain loop's own continuation --
  // was rejected anyway. SPC-31 replaces that with a bounded flush specifically so this case
  // resolves for real instead: the confirm already happened, there's no reason to throw it away.
  it("close() lets an already-confirmed event resolve for real, instead of rejecting it out from under the drain loop", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const a = publisher.publish(anEvent("a"));
    await settle();

    broker.confirmLast();
    const closed = publisher.close();
    await settle();
    await closed;

    await expect(a).resolves.toBeUndefined();
  });

  it("close()'s flush preserves FIFO: a later event is only attempted once the earlier one settles", async () => {
    const publisher = await connectAmqpPublisher("amqp://test");
    const eventA = anEvent("a");
    const eventB = anEvent("b", "whatsapp");
    const a = publisher.publish(eventA);
    const b = publisher.publish(eventB);
    await settle();

    // A confirms just before close() -- B must not be attempted until A is fully processed.
    broker.confirmLast();
    const closed = publisher.close();
    await settle();
    expect(broker.routingKeys()).toEqual([
      routingKeyFor(eventA),
      routingKeyFor(eventB),
    ]);

    // B, now attempted during the flush window, also confirms within the bound.
    broker.confirmLast();
    await closed;

    await expect(a).resolves.toBeUndefined();
    await expect(b).resolves.toBeUndefined();
  });
```

- [ ] **Step 2: Run the tests to verify the new/changed ones fail**

Run: `pnpm --filter @parole/standard test -- amqpPublisher`
Expected: FAIL — the four new/updated tests fail against the current (reject-only) `close()`. Other tests in the file still pass.

- [ ] **Step 3: Implement the bounded flush in `amqpPublisher.ts`**

Add a new constant right after `BINDING_PATTERN` (currently line 12-13):
```ts
// "#" — every routing key. The aggregator wants every event from every platform.
const BINDING_PATTERN = "#";

// Bounds how long close() waits for an ALREADY-live session to actually deliver and confirm what's
// still in the outbox, before falling back to rejecting the remainder -- see close() below.
// Deliberately does NOT cover reconnecting a session that's already down when close() is called;
// see the design doc (SPC-31) for why that's out of scope.
const CLOSE_FLUSH_TIMEOUT_MS = 1_500;
```

Add a `timeoutAfter` helper right after `asError` (currently line 46-48):
```ts
function asError(cause: unknown, fallback: string): Error {
  return cause instanceof Error ? cause : new Error(fallback, { cause });
}

// Rejects after `ms`, for racing against a flush that might never settle. `.unref()`'d so a
// pending timer never keeps the process alive; Promise.race attaches its own rejection handler to
// this promise (even when the other side wins the race first), so a late timeout firing is never
// an unhandledRejection. Same pattern eventBridge.ts's CHAIN_FLUSH_TIMEOUT_MS bound uses.
function timeoutAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
    timer.unref();
  });
}
```

Add `currentDrain` state right after `retryScheduled` (currently line 63-64, inside `connectAmqpPublisher`):
```ts
  let publishFailures = 0;
  let retryScheduled = false;
  // The currently-running drain's completion, so a caller that arrives while one is already in
  // flight (close(), or a publish() continuation) can genuinely await it finishing, rather than
  // drain()'s reentrancy guard resolving instantly, before any of that work has happened.
  let currentDrain: Promise<void> | undefined;
```

Replace `drainOutbox` (currently lines 227-265) with:
```ts
  // Publishes the outbox head-first, one at a time, removing an event only once the broker has
  // confirmed it. On any failure the event stays at the head and is republished on the next
  // session: at-least-once, never out of order, never dropped. That is what makes an adapter's
  // announcedChats Set sound — "in the Set" now really does mean "the aggregator will see it".
  //
  // Runs unconditionally, NOT gated on `closing`: close()'s own bounded flush (below) drives this
  // loop too, via drain(), and needs it to keep draining while closing is already true. The loop
  // still stops on its own the moment there's nothing left to do -- no head, no live session, or a
  // failed publish -- so removing the `closing` check doesn't change behavior before close() is
  // ever called, only what happens during it.
  async function drainOutbox(): Promise<void> {
    for (;;) {
      const head = outbox[0];
      if (!head) return;
      const active = session;
      // No session right now: the reconnect in flight re-enters drain() once there is one.
      if (!active) return;

      try {
        // biome-ignore lint/performance/noAwaitInLoops: THE ordering guarantee. Publishing the outbox concurrently (the rule's Promise.all suggestion) would let a message.created overtake the chat.upserted it depends on, and the aggregator would reject it on a foreign key.
        await Promise.race([publishConfirmed(active, head.event), active.lost]);
      } catch (error) {
        onPublishFailed(active, error);
        return;
      }

      publishFailures = 0;

      // Confirmed. close() may have emptied the outbox while we awaited, so only ever remove OUR
      // head — never blind-shift, which could drop somebody else's event.
      if (outbox[0] === head) {
        outbox.shift();
        head.resolve();
      }
    }
  }
```

Replace `drain` (currently lines 267-291) with:
```ts
  async function drain(): Promise<void> {
    if (draining) {
      // A publish, a reconnect, or close()'s own flush asked to drain while a drain was already in
      // flight. Record it — that in-flight loop must re-drain before it exits — and await THAT
      // execution's completion rather than returning immediately: a caller like close() needs to
      // genuinely wait for the work to happen, not just for its own call to resolve.
      drainRequested = true;
      await currentDrain;
      return;
    }
    draining = true;
    currentDrain = (async () => {
      try {
        do {
          drainRequested = false;
          // biome-ignore lint/performance/noAwaitInLoops: exactly one drain may run at a time; a second pass exists only to pick up work that arrived during the first.
          await drainOutbox();
        } while (drainRequested);
      } finally {
        draining = false;
      }
    })();
    await currentDrain;
  }
```

Replace `close()` (currently lines 307-327, inside the returned object) with:
```ts
    async close() {
      closing = true;
      // A reconnect (or a nack retry) may be mid-backoff. Its timer would otherwise hold the event
      // loop open for up to RECONNECT_MAX_DELAY_MS past the point the process wanted to exit.
      cancelSleeps();
      const active = session;
      // Give an ALREADY-live session a bounded chance to actually deliver what's queued, instead of
      // rejecting it outright — SPC-31. No live session right now means nothing to flush against:
      // settle immediately, same as before, which is what keeps a parked iMessage poll
      // (Watcher.stop()) unwinding promptly even when the broker is unreachable.
      if (active && outbox.length > 0) {
        await Promise.race([drain(), timeoutAfter(CLOSE_FLUSH_TIMEOUT_MS)]);
      }
      session = undefined;
      // Anything still unconfirmed once the flush window elapses is lost — the same class of gap as
      // the aggregator's missing dead-letter path, recorded in Known gaps rather than solved here.
      // Rejecting is at least honest: the caller learns the event did not make it, instead of
      // awaiting forever.
      for (const pending of outbox.splice(0)) {
        pending.reject(
          new Error("amqp publisher: closed with unflushed events"),
        );
      }
      if (!active) return;
      // Closing the channel fires onLost, which (with `closing` set) reconnects nothing and
      // unblocks a drain loop still waiting on a confirm.
      await active.channel.close();
      await active.connection.close();
    },
```

- [ ] **Step 4: Run the full file's tests to verify everything passes**

Run: `pnpm --filter @parole/standard test -- amqpPublisher`
Expected: PASS — all tests in `amqpPublisher.test.ts`, including the untouched reconnect/backoff/FIFO tests.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/standard typecheck && pnpm --filter @parole/standard lint`
Expected: both exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/standard/src/amqpPublisher.ts packages/standard/src/amqpPublisher.test.ts
git commit -m "fix(standard): flush AmqpPublisher's outbox on close() instead of rejecting it (SPC-31)"
```

---

### Task 2: `EventBridge.flush()` — bound-await the chain

**Files:**
- Modify: `packages/whatsapp-adapter/src/internal/eventBridge.ts`
- Test: `packages/whatsapp-adapter/src/internal/eventBridge.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: `EventBridge.flush(): Promise<void>` — awaits the bridge's private `chain` for up to `CHAIN_FLUSH_TIMEOUT_MS` (1000ms), logging (not throwing) on timeout. Consumed by `WhatsAppBackend.stop()` in Task 3.

- [ ] **Step 1: Write the new tests in `eventBridge.test.ts`**

Add these two tests inside the `describe("EventBridge", ...)` block, after the existing `"does not stall publishing forever when groupMetadata() never settles..."` test:

```ts
  it("flush() waits for an in-flight chain link to finish before resolving", async () => {
    vi.useFakeTimers();
    try {
      let resolveGroupMetadata: (() => void) | undefined;
      const groupMetadata = vi.fn(
        () =>
          new Promise<{ subject?: string; participants: { id: string }[] }>(
            (resolve) => {
              resolveGroupMetadata = () =>
                resolve({ subject: undefined, participants: [] });
            },
          ),
      );
      const { connection, emit } = makeFakeConnection(groupMetadata);
      const { publisher, published } = makeFakePublisher();
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
            message: { conversation: "hi" },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });
      await flushMicrotasks();

      let flushed = false;
      const flushing = bridge.flush().then(() => {
        flushed = true;
      });

      // Well before the bound: the chain is still legitimately in flight, so flush() must not
      // have given up yet.
      await vi.advanceTimersByTimeAsync(500);
      expect(flushed).toBe(false);

      resolveGroupMetadata?.();
      await flushing;

      expect(flushed).toBe(true);
      expect(published.some((e) => e.type === "chat.upserted")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flush() times out and logs, without throwing, when the chain never settles", async () => {
    vi.useFakeTimers();
    try {
      const groupMetadata = vi.fn(
        () =>
          new Promise<{ subject?: string; participants: { id: string }[] }>(
            () => {},
          ),
      );
      const { connection, emit } = makeFakeConnection(groupMetadata);
      const { publisher } = makeFakePublisher();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
            message: { conversation: "hi" },
            messageTimestamp: 1_700_000_000,
          },
        ],
      });
      await flushMicrotasks();

      let flushed = false;
      const flushing = bridge.flush().then(() => {
        flushed = true;
      });

      await vi.advanceTimersByTimeAsync(1_000); // CHAIN_FLUSH_TIMEOUT_MS
      await flushing;

      expect(flushed).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        "whatsapp-adapter: chain flush timed out, some in-flight events may be lost",
        expect.any(Error),
      );
    } finally {
      vi.useRealTimers();
    }
  });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @parole/whatsapp-adapter test -- eventBridge`
Expected: FAIL with "bridge.flush is not a function" (or a TypeScript error if run through `vitest`'s type-aware mode) — `EventBridge` has no `flush()` method yet.

- [ ] **Step 3: Implement `EventBridge.flush()`**

Add a new constant right after `GROUP_METADATA_TIMEOUT_MS` (currently lines 34-40):
```ts
const GROUP_METADATA_TIMEOUT_MS = 8_000;

// Bounds how long WhatsAppBackend.stop() waits for anything still mid-chain -- a groupMetadata()
// round-trip, an eager attachment download -- to reach publish() before the publisher itself
// closes. A flat bound, same style as GROUP_METADATA_TIMEOUT_MS: if the chain doesn't settle in
// time, whatever's still upstream of publish() is logged and lost, not silently dropped. See
// flush() below.
const CHAIN_FLUSH_TIMEOUT_MS = 1_000;
```

Add the `flush()` method right after `resolveAttachmentSource` (currently lines 106-110, inside the `EventBridge` class):
```ts
  resolveAttachmentSource(
    nativeMessageId: string,
  ): WaAttachmentSource | undefined {
    return this.attachmentSources.get(nativeMessageId);
  }

  // Called from WhatsAppBackend.stop(), after the socket is closed and before the publisher is.
  // Lets anything already mid-chain -- including the "disconnected" connection.status event
  // connection.stop() itself just enqueued -- reach publish() (and so the publisher's outbox)
  // before the publisher starts winding down. Bounded: see CHAIN_FLUSH_TIMEOUT_MS.
  async flush(): Promise<void> {
    await Promise.race([
      this.chain,
      timeoutAfter(CHAIN_FLUSH_TIMEOUT_MS),
    ]).catch((error: unknown) => {
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink on the shutdown path.
      console.error(
        "whatsapp-adapter: chain flush timed out, some in-flight events may be lost",
        error,
      );
    });
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter @parole/whatsapp-adapter test -- eventBridge`
Expected: PASS — all tests in `eventBridge.test.ts`.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/whatsapp-adapter typecheck && pnpm --filter @parole/whatsapp-adapter lint`
Expected: both exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/whatsapp-adapter/src/internal/eventBridge.ts packages/whatsapp-adapter/src/internal/eventBridge.test.ts
git commit -m "feat(whatsapp-adapter): add EventBridge.flush() to bound-await the emit chain (SPC-31)"
```

---

### Task 3: `WhatsAppBackend.stop()` — flush the bridge before closing the publisher

**Files:**
- Modify: `packages/whatsapp-adapter/src/internal/whatsappBackend.ts`
- Test: `packages/whatsapp-adapter/src/internal/whatsappBackend.test.ts`

**Interfaces:**
- Consumes: `EventBridge.flush(): Promise<void>` (Task 2), `AmqpPublisher.close(): Promise<void>` (Task 1, unchanged signature).
- Produces: `WhatsAppBackend.stop()`'s new call order — `connection.stop()` → `bridge.flush()` → `publisher.close()` — which is what the composition root (`server.ts`) relies on transitively.

- [ ] **Step 1: Write the new test in `whatsappBackend.test.ts`**

Add this test inside the `describe("WhatsAppBackend", ...)` block, after the existing `"stop() closes the publisher, not just the socket"` test:

```ts
  it("stop() flushes the event bridge's chain before closing the publisher, so a still-announcing chat is not lost", async () => {
    vi.useFakeTimers();
    try {
      let resolveGroupMetadata: (() => void) | undefined;
      const handlers = new Map<string, ((payload: unknown) => void)[]>();
      const connection: WhatsAppConnection = {
        onEvent: (event, handler) => {
          const list = handlers.get(event) ?? [];
          list.push(handler as (payload: unknown) => void);
          handlers.set(event, list);
        },
        onNode: vi.fn(),
        sendMessage: vi.fn(async () => {}),
        groupMetadata: vi.fn(
          () =>
            new Promise<{ subject?: string; participants: { id: string }[] }>(
              (resolve) => {
                resolveGroupMetadata = () =>
                  resolve({ subject: undefined, participants: [] });
              },
            ),
        ),
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      };
      const publishedTypes: string[] = [];
      let closed = false;
      const backend = new WhatsAppBackend({
        connection,
        mediaDir: "/tmp",
        publisher: {
          publish: async (event) => {
            publishedTypes.push(event.type);
          },
          close: async () => {
            closed = true;
          },
        },
      });

      for (const h of handlers.get("messages.upsert") ?? []) {
        h({
          messages: [
            {
              key: { id: "m1", remoteJid: "123@g.us", fromMe: false },
              message: { conversation: "hi" },
              messageTimestamp: 1_700_000_000,
            },
          ],
        });
      }
      await vi.advanceTimersByTimeAsync(0);

      const stopping = backend.stop();

      // The chat announcement is still awaiting groupMetadata() -- the publisher must not have
      // been closed yet.
      await vi.advanceTimersByTimeAsync(500);
      expect(closed).toBe(false);

      resolveGroupMetadata?.();
      await stopping;

      expect(connection.stop).toHaveBeenCalled();
      expect(publishedTypes).toContain("chat.upserted");
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @parole/whatsapp-adapter test -- whatsappBackend`
Expected: FAIL — `closed` becomes `true` before `resolveGroupMetadata()` is called, because `stop()` doesn't yet await the bridge's chain before closing the publisher.

- [ ] **Step 3: Implement the new sequencing in `whatsappBackend.ts`**

Replace the `stop()` method and its preceding comment (currently lines 145-168) with:
```ts
  // Socket first, chain second, publisher third. Closing the socket stops NEW events arriving;
  // flushing the bridge's chain lets anything already mid-flight -- including the "disconnected"
  // connection.status event connection.stop() itself just enqueued -- reach the publisher's outbox
  // before the publisher starts closing. See EventBridge.flush() (SPC-31) for the bound.
  //
  // publisher.close() itself now flushes an already-live session's outbox for a bounded window
  // before rejecting whatever's left (amqpPublisher.ts, SPC-31) -- so the loss window this method
  // leaves open is genuinely just "the flush bounds ran out", not "anything not already flushed at
  // the instant stop() was called".
  async stop(): Promise<void> {
    await this.config.connection.stop();
    await this.bridge.flush();
    try {
      await this.config.publisher?.close();
    } catch (error) {
      // Mirrors Watcher.stop(): a failed publisher close must not reject the whole shutdown. The
      // outbox is already rejected by close() before it can throw, so nothing is lost -- but an
      // escaping rejection here would skip process.exit(0) and leave the process lingering until
      // the forced-exit timer fires with a failure code, on an otherwise clean shutdown.
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink on the shutdown path.
      console.error(
        "whatsapp-adapter: publisher close failed during shutdown",
        error,
      );
    }
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter @parole/whatsapp-adapter test -- whatsappBackend`
Expected: PASS — all tests in `whatsappBackend.test.ts`.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/whatsapp-adapter typecheck && pnpm --filter @parole/whatsapp-adapter lint`
Expected: both exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/whatsapp-adapter/src/internal/whatsappBackend.ts packages/whatsapp-adapter/src/internal/whatsappBackend.test.ts
git commit -m "fix(whatsapp-adapter): flush the event bridge before closing the publisher on stop() (SPC-31)"
```

---

### Task 4: Full verification

**Files:** none (verification only).

**Interfaces:** none.

- [ ] **Step 1: Run the full monorepo build, test, typecheck, and lint — the same gate CI runs**

Run: `pnpm build && pnpm test && pnpm typecheck && pnpm lint`
Expected: all four exit 0. This confirms the three tasks above compose correctly and nothing elsewhere in the monorepo (in particular `packages/imessage-adapter`, whose `Watcher.stop()` also calls `AmqpPublisher.close()`) regressed.

- [ ] **Step 2: Confirm the SPC-31 budget invariant still holds**

No new command — a manual check against `packages/standard/src/shutdown.ts`'s current constants: `CLOSE_FLUSH_TIMEOUT_MS` (1500, from Task 1) + `CHAIN_FLUSH_TIMEOUT_MS` (1000, from Task 2) = 2500, must stay under `MIN_TEARDOWN_HEADROOM_MS` (3000). If any of these constants changed during implementation, redo this check before moving on.

- [ ] **Step 3: Update the SPC-31 Linear issue**

Move SPC-31 to Done (or the repo's equivalent terminal state) once Steps 1-2 are green, per this repo's convention of tracking gap status in Linear rather than in `CLAUDE.md`.
