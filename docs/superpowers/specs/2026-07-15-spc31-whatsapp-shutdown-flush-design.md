# SPC-31: flush, don't drop, in-flight WhatsApp events on graceful shutdown

**Status:** Approved, pending implementation plan
**Ref:** SPC-31, PR #4 (SPC-28) whole-branch review

## Problem

SPC-28 gave every service a real `SIGINT`/`SIGTERM` shutdown path. For iMessage that closes
the loop completely — `chat.db` is a durable outbox, so `AmqpPublisher.close()` rejecting
whatever's still unconfirmed is fine: `Watcher.pollOnce()` catches the rejection, skips
persisting its cursor, and re-reads the same rows from `chat.db` on the next boot.

WhatsApp has no such durable local store. Anything still unconfirmed when `close()` rejects
the outbox — or still upstream of the outbox entirely — is gone: WhatsApp will not redeliver
a message Baileys has already acked. Tracing the actual shutdown path surfaces two distinct
gaps, not one:

1. **In the outbox, unconfirmed.** `AmqpPublisher.close()`
   (`packages/standard/src/amqpPublisher.ts:317`) rejects every pending `publish()` rather than
   giving the broker a chance to confirm them.
2. **Not yet in the outbox at all.** `EventBridge.emit()` (`packages/whatsapp-adapter/src/internal/eventBridge.ts`)
   serializes every event through a private `chain` before it ever reaches `publish()` — e.g. a
   new group chat's `groupMetadata()` round-trip, or a message's eager attachment download. An
   event still in that chain when `WhatsAppBackend.stop()` calls `publisher.close()` never makes
   it into the outbox, so flushing the outbox alone would not save it. This includes
   `connection.stop()`'s own synthesized `connection.status` (disconnected) event, which goes
   through the same chain and today races `publisher.close()` on equal footing.

A fix that only addresses gap 1 is incomplete: it would not close the loss window the ticket
describes, and — because `GROUP_METADATA_TIMEOUT_MS` (8s) already exceeds the ~3s teardown
budget described below — naively awaiting the chain *unboundedly* to close gap 2 would be worse
than doing nothing, since a stuck chain would then block `publisher.close()` from running at
all, and the forced-exit timer would hard-kill the process with the outbox (gap 1's target)
never even attempted.

This is not a regression — nothing called `stop()` before SPC-28, so the same events were lost
to a bare `SIGKILL`. SPC-28 made the loss visible by giving shutdown a real code path.

## Goals

- Bound the loss window on a graceful WhatsApp shutdown to genuinely unavoidable cases (the
  broker is unreachable, or a bounded flush window elapses) rather than "any event not already
  fully flushed at the instant `stop()` is called."
- Preserve `AmqpPublisher.close()`'s existing contract for iMessage exactly: `Watcher`'s
  poll-unwind (SPC-28) depends on `close()` always eventually settling the outbox, promptly, even
  with no live broker session.
- No public interface changes. `AmqpPublisher`'s `{ publish, close }` shape and
  `connectAmqpPublisher(url)`'s signature are unchanged; both adapters' call sites are unchanged
  except for `WhatsAppBackend.stop()`'s internal sequencing.

## Non-goals

- Surviving a broker outage that coincides with shutdown by attempting a fresh reconnect during
  `close()`. Only an *already-live* session gets a bounded chance to flush; if there's no live
  session when `close()` is called, the outbox rejects immediately, unchanged from today. A
  reconnect-during-close would only help a narrow compound coincidence (broker down at the exact
  moment of shutdown *and* recovering within the flush bound), at the cost of real complexity and
  eating into the same tight budget iMessage's poll-unwind depends on to unblock promptly.
- Bounding `connection.stop()`'s `socket.end()` call or the publisher's final
  `channel.close()`/`connection.close()` calls. Both are unbounded today; this design doesn't
  change that (see Budget below).
- A shared/threaded deadline object passed between `EventBridge.flush()` and
  `AmqpPublisher.close()`. Two independent fixed-size timeout constants match this codebase's
  existing style of static, policy-driven budget slices (`FORCED_EXIT_MS`,
  `MAX_INFLIGHT_REQUEST_MS`, `KEEP_ALIVE_TIMEOUT_MS`, `MIN_TEARDOWN_HEADROOM_MS` are all fixed,
  not computed at runtime) — there is no precedent in this codebase for a threaded-deadline
  pattern, and it would touch `AmqpPublisher`'s public interface for a benefit that mostly
  matters if the two bounds are simply sized wrong.

## Design

### 1. `AmqpPublisher.close()`: flush-then-reject-remainder

New behavior, same public signature:

1. Set `closing = true` and `cancelSleeps()`, as today — no new reconnect attempts get
   scheduled, and any `publish()` call after this point rejects immediately.
2. If there is a currently-live session and the outbox is non-empty, give the existing
   `drainOutbox` loop up to `CLOSE_FLUSH_TIMEOUT_MS` (**1500ms**) to actually deliver and confirm
   what's already queued: `Promise.race([drainToEmpty(), timeoutAfter(CLOSE_FLUSH_TIMEOUT_MS)])`.
   Each event that confirms within the bound resolves its caller's `publish()` promise for real.
3. Whatever remains in the outbox once the bound expires — or immediately, if there was no live
   session — is rejected exactly as today (same error, same message). This is what keeps
   iMessage's poll-unwind timing intact: no live session at close-time still settles
   synchronously.
4. Close the channel/connection as today, unconditionally if there was an active session.

FIFO ordering is preserved for free: the bounded flush reuses `drainOutbox`'s existing
head-first, one-at-a-time draining, so if the head event never confirms within the bound, the
whole remaining tail rejects together rather than letting a later event overtake it. This is
correct, not a defect — it's the same ordering guarantee that keeps `chat.upserted` ahead of
anything referencing it, which the aggregator's foreign keys depend on.

Implementation note for the plan: `drainOutbox`/`drain()`'s `while (!closing)` loop condition
currently conflates "stop draining" with "the publisher is closing" — under this design those
are no longer the same thing (a bounded flush must keep draining *during* `closing`), so that
guard needs to change to distinguish them.

### 2. `EventBridge.flush()`: bound the chain, not just the outbox

A new method, internal to `whatsapp-adapter` (not exported beyond the package — only
`WhatsAppBackend.stop()` calls it):

```ts
async flush(): Promise<void> {
  await Promise.race([this.chain, timeoutAfter(CHAIN_FLUSH_TIMEOUT_MS)]).catch((error) => {
    console.error(
      "whatsapp-adapter: chain flush timed out, some in-flight events may be lost",
      error,
    );
  });
}
```

`CHAIN_FLUSH_TIMEOUT_MS = 1000`. Same `timeoutAfter` pattern the file already uses for
`GROUP_METADATA_TIMEOUT_MS`. Deliberately a flat bound with no attempt to distinguish "waiting on
a fast attachment write" from "waiting on a `groupMetadata()` round-trip" — if the chain doesn't
settle in time, whatever's still upstream of `publish()` is logged and lost, the same
honest-not-hidden framing as the outbox rejection.

### 3. `WhatsAppBackend.stop()`: new sequencing

```ts
async stop(): Promise<void> {
  await this.config.connection.stop();    // closes the socket; also enqueues one more chain
                                           // event (the "disconnected" connection.status) via
                                           // dispatch()
  await this.bridge.flush();              // bounded — lets that event, and anything else
                                           // already queued, reach publish() before we close it
  try {
    await this.config.publisher?.close(); // bounded flush, then reject-remainder, per above
  } catch (error) {
    // unchanged
  }
}
```

This directly fixes the detail that motivated adding `flush()` at all: today,
`connection.stop()`'s own synthesized "disconnected" event races `publisher.close()`. With
`flush()` awaited in between, that event is given a bounded chance to at least reach the outbox
before the publisher starts winding down.

### Budget

`CHAIN_FLUSH_TIMEOUT_MS` (1000) + `CLOSE_FLUSH_TIMEOUT_MS` (1500) = 2500ms, against
`MIN_TEARDOWN_HEADROOM_MS`'s 3000ms floor — itself a worst-case guarantee (`shutdown.ts`'s
teardown budget is what's left of `FORCED_EXIT_MS` after the HTTP drain, which often finishes far
faster than its own worst-case allowance). `connection.stop()`'s `socket.end()` call and the
publisher's final `channel.close()`/`connection.close()` calls share the remaining ~500ms —
unbounded today, and unbounded after this change; not a new problem this design introduces (see
Non-goals).

## Error handling & edge cases

- **A flush timeout is loud, not silent.** Both `EventBridge.flush()`'s timeout and the
  remaining-outbox rejection in `AmqpPublisher.close()` log what happened via `console.error`,
  matching the rest of the shutdown path's convention (`shutdown.ts`, `eventBridge.ts`).
- **No live session at `close()` time still settles synchronously.** Unchanged from today —
  load-bearing for iMessage's poll-unwind (SPC-28).
- **`publisher` is optional on `WhatsAppBackend`** (some tests construct it without one).
  `bridge.flush()` doesn't depend on the publisher being present — it awaits the chain, not the
  outbox — so it remains a safe no-op-adjacent call in that configuration;
  `this.config.publisher?.close()` stays optionally-chained as today.

## Testing

- `amqpPublisher.test.ts`:
  - An unconfirmed event that confirms *within* the flush bound: `close()` resolves it rather
    than rejecting it (fake timers; confirm before advancing past `CLOSE_FLUSH_TIMEOUT_MS`).
  - The existing "close() rejects unflushed events instead of hanging their callers" test needs
    updating to use fake timers and advance *past* the bound before asserting the rejection — its
    current form (assert immediate rejection, no confirm ever happens) needs that to keep passing
    once `close()` waits out a bound before giving up.
  - No live session at `close()` time: immediate rejection, no timer armed for the flush bound.
- `eventBridge.test.ts`:
  - `flush()` resolves once an in-flight chain link (e.g., mid-`groupMetadata()`) completes.
  - `flush()` times out and logs (does not throw) when the chain doesn't settle in time — same
    fake-timer + `vi.advanceTimersByTimeAsync` pattern the existing `GROUP_METADATA_TIMEOUT_MS`
    test already uses.
- `whatsappBackend.test.ts`:
  - `stop()`'s call order is `connection.stop()` → `bridge.flush()` → `publisher.close()`,
    asserted via mock call-order — this ordering is what makes `connection.stop()`'s own
    synthesized "disconnected" event survive.
- No manual-test changes needed. `serverSubprocess.manual.test.ts` (SPC-35) already exercises a
  real boot+shutdown and will implicitly exercise this path, but doesn't need new assertions for
  this ticket.
