# Runbook — measuring WhatsApp's offline queue (SPC-28)

Four probes against a **real, paired WhatsApp session**. They exist because the offline queue's
behaviour is *server-side* and therefore invisible in Baileys' source: no amount of reading
`node_modules` can tell you how long WhatsApp holds a queue, or whether it truncates. Only the wire
can.

**Related:** SPC-28 ·
[design spec](../superpowers/specs/2026-07-13-adapter-downtime-durability-design.md)

---

## What is already settled (don't re-measure this)

From `baileys@7.0.0-rc13`'s own source:

| Fact | Source |
|---|---|
| WhatsApp queues notifications for an offline linked device and redelivers them on **every reconnect** | `Socket/socket.js:802` — on the server's `offline_preview` node, Baileys requests the queue: `<ib><offline_batch count="100"/></ib>` |
| The client is told when the queue is fully drained | `Socket/socket.js:829` — `CB:ib,,offline` emits `connection.update { receivedPendingNotifications: true }` |
| Queued messages arrive as ordinary `messages.upsert`, **tagged** | `Socket/messages-recv.js:1432` — `upsertMessage(msg, node.attrs.offline ? 'append' : 'notify')` |

Confirmed live, three runs (2026-07-13/14):

| run | preview `count` | preview `message` | `offline` node | delivered | tag |
|---|---|---|---|---|---|
| 1 | 12 | 11 | 11 | 11 | `append` |
| 2 | 4 | 3 | 3 | 3 | `append` |
| 3 | 20 | 19 | 19 | 19 | `append` |

**Consequences:**

- **Short WhatsApp outages heal themselves.** They did so even *before* SPC-28, by accident:
  `EventBridge.handleUpsert` never inspected `payload.type`, so it treated replayed messages as live
  and published them with their correct `sentAt` regardless — the healing worked precisely *because*
  the adapter was oblivious to it. **As of SPC-28 the adapter is no longer oblivious**: `wire()`
  passes `payload.type === "append"` through as `handleUpsert`'s `historical` flag, so a replayed
  message now keeps its true `sentAt` *and* stops claiming, via `occurredAt`, to have just happened.
  The healing is unchanged; only the timestamp it was stamping on them is fixed.
- **This is a different mechanism from `messaging-history.set`**, which really is pairing-only.
  (Run 1 appeared to show history sync firing on a reconnect, but was confounded — the session had
  just been paired, and WhatsApp streams the initial sync in chunks. Run 2, on an established
  session, showed `false`.)
- ⚠️ **`offline_preview.count` is off by one.** It is consistently `message + 1`. Both the `offline`
  node and the actual delivery agree with the per-category **`message`** attr, never with `count`.
  A truncation detector built on the obvious-looking `count` field would fire a false alarm on
  **every reconnect, forever** — worse than no detector, because that is the kind of alarm that gets
  muted and then ignored on the day it is real.

> ⚠️ **Baileys does not ingest the offline queue inside its `CB:ib,,offline` handler.** It *enqueues*
> the stanzas fire-and-forget (`Socket/messages-recv.js:1605`) onto a detached async loop that
> decrypts one at a time and yields to the event loop every 10 nodes
> (`Utils/offline-node-processor.js`). Measured: **6 of 19** messages ingested at the moment that node
> fired. `receivedPendingNotifications` is emitted *synchronously from inside that same handler*, so
> it is no better. **Any truncation check that counts the messages we have received — at either
> signal, or after any fixed delay — reports a large phantom loss on every healthy reconnect.**
> Compare the server's own two numbers instead: the preview's `message` against the `offline` node's
> `count`.

## What is still unknown (this is what the probes are for)

1. **Retention window.** How long does the server hold the queue? An outage longer than it is still
   permanent, silent data loss. → **Probe 3**
2. **Truncation past 100.** Baileys requests one `offline_batch` of 100 with no visible loop.
   Does the server keep feeding batches, or drop the rest? → **Probe 2**
3. **The empty-queue case.** Every measurement so far had items pending. → **Probe 1**

---

## Prerequisite: pair a session (once)

The adapter has **no pairing path** — Baileys surfaces a `qr` string on `connection.update` and
nothing in this repo renders it, so there is no QR to scan. Use the pairing-code script instead.

```bash
WHATSAPP_AUTH_DIR=./.wa-auth WHATSAPP_PHONE_NUMBER=<intl digits, no + or spaces> \
  pnpm --filter @parole/whatsapp-adapter run pair
```

It prints an 8-character code. On your phone: **WhatsApp → Settings → Linked Devices → Link a
device → "Link with phone number instead"** → enter the code.

Credentials land in `packages/whatsapp-adapter/.wa-auth/` (all these commands run with the package
as their working directory). The directory is **gitignored** — these are live device credentials,
and committing them would let anyone with repo access read and send as that account.

**Expect a restart.** The output goes `device linked → restart requested → reconnecting with saved
credentials → PAIRED`. That restart is **not an error, it is the protocol**: once the phone accepts
the code, WhatsApp tears the stream down with `restartRequired` (515) and the client must reconnect
with the newly-saved creds. Baileys says so itself — *"pairing configured successfully, expect to
restart the connection..."* (`Socket/socket.js:731`).

**Troubleshooting**

| Symptom | Cause / fix |
|---|---|
| Hangs after "device linked" | Old bug, fixed. Pull latest. |
| `401` refusal, no explanation | A half-finished pairing left `registered: false` in the auth dir; its ephemeral key is spent and the server refuses its reuse. The script now clears such a dir automatically. Also delete stale entries from **Linked Devices** on the phone — you only get four slots. |
| Anything else | Re-run with `WHATSAPP_PAIR_LOG_LEVEL=debug` to see every node on the wire, and read the `server said:` line — it carries WhatsApp's own reason. |

---

## Probe 0 — baseline (the original experiment)

Confirms the queue drains and messages come back tagged `append`. Already run; re-run only if you
change the probe code.

```bash
WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
  pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineQueue.manual.test.ts
```

Disconnects, gives you 90s to send messages from your phone, reconnects, reports.
Tunable: `OFFLINE_WINDOW_MS`, `CAPTURE_MS`.

## Probe 1 — the empty-queue reconnect

**~2 minutes. Send nothing.**

```bash
WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
  pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineQueueIdle.manual.test.ts
```

**Answers:** does the server send an `offline_preview` node at all when nothing is pending — and if
so, is `count` still `message + 1` (i.e. `count:1, message:0`)?

**Why it matters:** the off-by-one is currently *two data points being generalised into a rule*.
Zero is the third point that confirms it or breaks it. And the empty queue is what virtually every
production reconnect will do — the detector's most-travelled path, and its least-tested.

**Reading the result**

| Output | Meaning |
|---|---|
| `count = message + 1 HOLDS at zero` | The +1 is a constant offset. Comparing against `message` is correct; the design stands. |
| `count = message + 1 DOES NOT HOLD` | The offset is not constant. **Stop and redesign the detector's comparison rule before implementing it.** |
| `preview on empty queue : NOT SENT` | The detector must treat *absence of a preview* as "nothing was pending" — never as "everything was truncated". |

## Probe 2 — does the queue truncate past 100?

**~10 minutes. No messages sent to anyone.**

```bash
WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
  pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineQueueAppdata.manual.test.ts
```

**The trick:** you do **not** need to send 100 messages. The preview node is a per-category manifest
(`message`, `receipt`, `notification`, `appdata`, `call`, `status`) and Baileys' batch of 100 is a
**total**, not a message quota. `appdata` is app-state sync — archiving, pinning, muting, marking
read — all generated by **your own phone acting on your own chats**. No recipient, no outbound
traffic, nothing a spam heuristic would ever look at.

It disconnects and gives you 5 minutes (`APPDATA_WINDOW_MS` to change). On your phone, as fast as
you can, repeatedly:

- archive a chat → unarchive it
- pin → unpin
- mute → unmute
- mark read → mark unread

Repetition on a single chat is fine. Aim for **130+ actions**, comfortably past the bound so a
truncation is unambiguous rather than a borderline off-by-a-few.

Then it reads the only two numbers that matter — what the preview **advertised** as pending, and
what the `offline` node says the server actually **handed over**. Neither requires counting what we
received.

**Reading the result**

| Verdict | Meaning |
|---|---|
| `NO TRUNCATION` | The server keeps feeding batches past 100. WhatsApp downtime is bounded by **retention only**, not volume. The truncation detector is defence against nothing — consider dropping it. |
| `TRUNCATION CONFIRMED` | Everything past the bound is dropped, permanently. WhatsApp downtime **is** lossy by volume, the detector is load-bearing, and gap-healing (`fetchMessageHistory`) stops being optional — it becomes the fix. |
| `INCONCLUSIVE` | The advertised total never passed 100. If `app-state events` is high but `advertised pending` didn't move, **`appdata` bypasses the offline queue** (it likely goes through WhatsApp's separate syncd patch log instead) and this route cannot answer the question. That is an honest outcome, not a failed run. |

> The assumption that `appdata` flows through the offline queue at all is **unverified**. The reason
> to think it does is that the preview node counts a category by that name. The `INCONCLUSIVE`
> branch exists precisely because it might not.

## Probe 3 — the retention window

**Two commands, separated by however long you want. Near-zero attention.**

This is the **biggest unmeasured risk in the WhatsApp design.** An outage longer than the retention
window is permanent, silent loss, and nothing in Baileys' source can tell us whether that window is
an hour or a fortnight.

```bash
# 1. Before bed: drain the queue, record a baseline, exit. Then leave it disconnected.
PHASE=mark WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
  pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineRetention.manual.test.ts

# 2. Have messages sent to the account during the gap. In the morning:
PHASE=check WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
  pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineRetention.manual.test.ts
```

`mark` writes `.wa-probe-state.json` (gitignored). `check` reports the gap in hours and how many
messages were redelivered.

**Bracket the window** by repeating across widening gaps — 1h, 6h, 24h, 3d. The interesting result
is the **first gap at which messages sent during it fail to come back**.

> ⚠️ **`check` cannot distinguish an expired queue from an empty one.** If nothing comes back, the
> first thing to verify is that messages were genuinely sent during the gap. The probe says so in
> its own output, but it is worth internalising before you conclude you've found the bound.

---

## Results log

Fill this in as you run them. The numbers are the deliverable.

| Date | Probe | Result |
|---|---|---|
| 2026-07-13 | 0 (baseline) | Queue drains. 11/11 and 3/3 redelivered, all `type=append`. `count` = `message + 1` both times. |
| 2026-07-14 | 1b (drain ordering) | preview `count:20 message:19`; `offline` node `count:19`; **only 6 of 19 appends ingested by the time that node fired**, last one +106ms later. Confirms the queue is decrypted on a detached async loop — so a detector must NEVER compare against our own ingestion count. Off-by-one confirmed a 3rd time (20/19). |
| | 1 (empty queue) | |
| | 2 (truncation) | |
| | 3 (retention, 1h) | |
| | 3 (retention, 24h) | |

---

## Notes on the harness

- All probes are `*.manual.test.ts` and are **excluded from `pnpm test` and CI**. They only run via
  `test:manual`, which sets `VITEST_MANUAL=1`. A plain `vitest run <path>` matches **zero files** and
  exits looking like a pass — always use `run test:manual`.
- Each also `describe.skipIf`s itself into a silent no-op unless `WHATSAPP_MANUAL_AUTH_DIR` points
  at a directory that exists.
- Shared instrumentation lives in `src/internal/offlineProbe.ts`. It is **not** in tsup's entry
  graph (`tsup.config.json` builds `src/server.ts` only), so it never ships in the build.
- The probes hook the **raw protocol nodes** via `sock.ws`, not Baileys' cooked event stream. The
  queue's counts exist only there — `offline_preview` is merely *logged* by Baileys, and the
  `offline` node's count surfaces as nothing but a boolean.
- Set `WA_PROBE_LOG_LEVEL=debug` on any probe to see Baileys' own view of the handshake.
