# AGENTS.md record of removed content

What the 2026-12-16 rewrite of `CLAUDE.md` into `AGENTS.md` removed, so nothing is lost. Line numbers (`L<start>-<end>`) refer to `CLAUDE.md` at `78317ff` (`git show 78317ff:CLAUDE.md`). The full original also stays in git history (`git log -- CLAUDE.md`).

Reasons:

- `history`: ticket narratives, "used to", superseded designs, past mutation-test or CI anecdotes.
- `measurement`: past live measurements and one-off version stamps that change no action.
- `corrected`: a claim the code contradicts; the arrow gives what AGENTS.md says now and the evidence.
- `dropped-false`: a false claim with no replacement.
- `duplicate`: stated elsewhere; the AGENTS.md heading where it lives is named.
- `rationale-trimmed`: explanation that changes no action; the fact survives in AGENTS.md in shorter form.
- `dropped-low-value`: a true detail not restated in AGENTS.md.


## CLAUDE.md lines 1-250, 346-375, 606-668, 742-760

### L1-13 — Parole intro
(all facts kept)

### L15-19 — Linear project
(all facts kept)

### L21-35 — Commands
(all facts kept)

### L37-51 — The adapter rule: an adapter never maintains a store
- **corrected**: "clients connect to the
aggregator's instead, which is durable and replayable, unlike a per-adapter socket" → the aggregator's `/events` is live-only and refuses a `cursors` resume token with 1008 (AGENTS.md "Aggregator: HTTP routes, send proxy, `/events`"; evidence: CLAUDE.md's own SPC-55 `/events` gotcha, not in the report)
- **corrected**: "Each adapter's own local `Backend` interface (`internal/backend.ts`) is
now just `send`/`getAttachment`/`stop` plus, for iMessage, `listChats`/`history`/`search`" → WhatsApp's `Backend` declares `listChats`/`history`/`search` and implements them by throwing `NotSupportedError`; both declare `getCapabilities` (evidence: packages/whatsapp-adapter/src/internal/backend.ts:12-25, packages/imessage-adapter/src/internal/backend.ts:12-25)

### L53-60 — The AMQP publisher itself lives once
(all facts kept)

### L62-65 — imessage-adapter
(all facts kept)

### L66-68 — whatsapp-adapter
- **history**: "No store of its own any
  more — `MessageStore`/`InMemoryMessageStore` were deleted along with the WS stream"

### L69-84 — aggregator
- **corrected**: "**iMessage has no backfill at all** — despite `chat.db` retaining full history and the
  adapter already being able to read it, `Watcher` only ever emits events for changes *after* its
  cursors' current position (see Gotchas). Open as SPC-14." → iMessage replays all of `chat.db` from ROWID 0 on a first run, in 500-row chunks (AGENTS.md "iMessage adapter"; evidence: watcher.ts:60, :149, :157; database.ts:151)
- **corrected**: "Postgres/S3-backed for five
  `Backend` operations" → the aggregator serves `listWorkspaces`, `listChats`, `history`, `search`, `listThreads`, `getThread`, `threadHistory`, `getAttachment` and `watch` from Postgres/S3 (AGENTS.md "Architecture: the adapter rule"; evidence: packages/aggregator/src/internal/backend.ts:33-80)

### L86-95 — history/search are cursor-paginated
- **rationale-trimmed**: "without a count query"
- **history**: "it used to be three near-copies, and they had
already drifted: the aggregator's inline version omitted the integer check, so `?limit=2.5` floored
to 2 there while both adapters answered with the default (SPC-46)."

### L97-111 — Model
- **history**: "`WorkspaceId` (`ws`) and `ThreadId` (`thread`) are new"

### L113-115 — Sending stays read-only bridging until the aggregator has auth
(all facts kept)

### L116-118 — Losing access never deletes
(all facts kept)

### L119-121 — Old flat fields stay until a contract v2
- **rationale-trimmed**: "so a client written against the flat `Chat`
  and `Message` keeps parsing"

### L122-124 — Ordering: workspace.upserted before a chat.upserted
(all facts kept)

### L128-131 — internal/ is package-private
(all facts kept)

### L132-134 — biome.json's noRestrictedImports pattern hardcodes the package scope
(all facts kept)

### L135-137 — No as-casts in production code
(all facts kept)

### L138-152 — Biome config is curated, not preset: "all"
- **rationale-trimmed**: "(`all`
  fires on every rule, including framework-specific ones this Node backend will never trigger —
  e.g. Qwik/React/Vue rules — so it's noise, not signal)"
- **history**: "(a real unhandled-rejection bug shipped in an earlier
  draft)"
- **rationale-trimmed**: "100% false positives there, phone numbers/`describe()` names read
  as \"high-entropy secrets\""
- **rationale-trimmed**: "(no JSX/HTML anywhere)"

### L153-156 — noUncheckedIndexedAccess: true
(all facts kept)

### L157-170 — asyncapi.yaml AND openapi.yaml are committed, generated artifacts
- **dropped-low-value**: "`buildAsyncApiDocument()`/`buildOpenApiDocument()`'s"
- **history**: "The OpenAPI half of that pair is new in
  SPC-55: `buildOpenApiDocument()` had no caller anywhere but its own test, so the package assembled
  the REST half of the contract it exists to define and then threw it away — a route whose Zod
  schema changed silently changed the published contract with nothing to notice, while its AsyncAPI
  sibling had had a script, an artifact and a guard from the start."

### L171-188 — *.manual.test.ts files are real integration tests
(all facts kept)

### L189-221 — A fourth manual-test guard, MANUAL_SUBPROCESS
- **rationale-trimmed**: "against disposable fixtures"
- **corrected**: "every service's
  `isMainModule` block `await`s `connectAmqpPublisher()` *before* `serve()`" → only the adapters await `connectAmqpPublisher()` before `serve()`; the aggregator fails loudly at `consumer.start()` (AGENTS.md "Required environment variables"; evidence: imessage server.ts:154→160, whatsapp server.ts:142→151, aggregator server.ts:371-396)
- **rationale-trimmed**: "(an optional env var read by `readEnvConfig`, threaded into
  `createBaileysSocketFactory`'s `waWebSocketUrl` override)"
- **measurement**: "confirmed live that"
- **rationale-trimmed**: "(no
  hang, exit code 0)"
- **rationale-trimmed**: "via cgroups"
- **history**: "Ref: SPC-35."

### L222-232 — Channels and threads … are tagged unions
- **duplicate**: "`Chat` (`dm|group|channel`), `Message`
  (`regular|system`; the aggregator also serves `MessageDeleted` tombstones in `MessageView`) and
  `Thread` (`reply_chain|named`) switch on `kind`" (now in "Contract model: workspaces, chats, threads, messages")

### L233-239 — The aggregator's read and ingestion paths are tested against a real Postgres in-process
(all facts kept)

### L240-250 — A foreign-key violation is reachable only in …pglite… and postgres.manual
- **history**: "so only they can catch an SPC-27-class queue stall."

### L346-354 — docs/superpowers/plans/ and docs/superpowers/specs/ … were deleted
- **corrected**: "**`docs/superpowers/plans/` and `docs/superpowers/specs/` (the implementation plans and design
  specs, 2026-07-11 through 2026-07-14) were deleted on 2026-07-14.**" → AGENTS.md "Linear": both directories keep only the 2026-07-15 files; a citation of a 2026-07-11..14 file points at a deleted file (evidence: `docs/superpowers/` listing)
- **history**: "Whatever from them still
  mattered was already folded into this file's Gotchas or into the corresponding Linear ticket
  (team `Spare Cycles`, project `Parole`) before the docs went"
- **history**: "If a ticket's *entire* subject was
  fixing drift inside one of these files — SPC-15 is the example, whose sole content was \"update
  `docs/superpowers/specs/2026-07-12-aggregator-backend-design.md`'s stale backfill description\" —
  the ticket is now moot rather than actionable; it was closed for exactly this reason."

### L355-364 — Known gaps documented in this file are also tracked as Linear issues
- **history**: "SPC-13 through SPC-37 as of
  2026-07-14"
- **history**: "(e.g. SPC-14's WhatsApp scope going from \"blocked\" to \"arrives for free\" once SPC-13
  landed, or SPC-34 losing an item once SPC-30 fixed it)"

### L365-375 — A Linear ticket with no PR attached is not automatically a tracking gap
- **history**: "This repo only
  started opening real GitHub PRs from PR #2 onward (the aggregator backend); everything before
  that — including foundation-era tickets that are marked `Done` today, e.g. SPC-17's cursor
  pagination and SPC-23's CI workflow — shipped as a direct or squashed commit straight to `main`
  with no PR ever opened"
- **rationale-trimmed**: "so Linear's GitHub integration had nothing to auto-attach."
- **history**: "SPC-17's original implementing commits, for
  example, live only on the abandoned `feat/open-messaging-standard-foundation` branch; the code
  that actually reached `main` came in via a differently-shaped squash commit."

### L606-610 — httpStatusForError returns ErrorHttpStatus
- **corrected**: "`ErrorHttpStatus` (`400 | 500 | 501 | 502 | 503`)" → `ErrorHttpStatus` = `400 | 404 | 500 | 501 | 502 | 503` (AGENTS.md "HTTP errors: `httpErrorHandler.ts` and `errors.ts`"; evidence: packages/standard/src/errors.ts:36)
- **history**: "which is exactly what all three
  `server.ts` files carried, in triplicate, free to drift from the mapper it guarded."

### L611-640 — POST /messages is registered once, by registerSendRoute
- **history**: "(SPC-60)"
- **history**: "The `bodyLimit` middleware, the 413 body, the
  `formData()` try/catch and a private `HTTP_PAYLOAD_TOO_LARGE` const were copy-pasted into all
  three `server.ts` files, differing only by the platform literal, with nothing making the three
  agree."
- **history**: "SPC-58's whole point is that"
- **rationale-trimmed**: "so a request still
     waiting has read nothing and its bytes are held back by TCP. Written as a wrapper, that
     ordering is structural: no call site can get it wrong."
- **rationale-trimmed**: "which asserts on
     `c.req.raw.bodyUsed` either side of `run()`."
- **rationale-trimmed**: "(the body is refused by `bodyLimit` before any handler runs, so no `MessagingError`
     exists), and adding it would widen the union that keeps `c.json(body, status)` cast-free."
- **rationale-trimmed**: "Every caller
     passes an `OpenAPIHono`, whose default env is hono's `Env`; `Hono<BlankEnv>` is *not* a
     supertype of it (`fetch`'s `Env` parameter makes them mutually unassignable)"
- **history**: "The platform is now an argument, so the drift risk moved from the body shape to the literal
     each server passes."
- **rationale-trimmed**: "that assertion is the only thing catching a
     copy-paste in the new call sites."
- **rationale-trimmed**: "so test-only code stays out of the production bundle."
- **history**: "It existed as **six**
  byte-identical private copies, one more than SPC-60's description counted
  (`packages/aggregator/src/service.test.ts` was missed)."

### L641-655 — The three shapes every Backend method is built from live in @parole/standard
- **history**: "each
  package's `internal/backend.ts` now declares only its own `Backend` interface (SPC-51)."
- **rationale-trimmed**: "(beside `resolveLimit`, whose input is
  exactly `HistoryOptions.limit` and whose `limit + 1` trick is what produces `HistoryPage.nextCursor`)"
- **rationale-trimmed**: "merging would put a `Buffer` there"
- **history**: "The page shape had **three**
  hand-maintained TS copies and two more inline zod copies in `operations.ts`'s history/search 200
  bodies; the attachment shape had **twelve** anonymous object literals plus one local
  `FetchedAttachment` alias."
- **rationale-trimmed**: "Nothing ever complained, and that is the point: these are structurally
  typed, so a drifted copy compiles fine right up until it reaches a route response — i.e. the wire
  contract this package exists to own."
- **measurement**: "Extracting `operations.ts`'s `HistoryPageResponse` is verified
  byte-identical against the committed `openapi.yaml` (a shared `z.object` with no `.openapi(\"Name\")`
  still inlines rather than becoming a `$ref`)"

### L656-667 — buildOptimisticSentMessage owns the placeholder Message
- **history**: "and the drift risk moved to the two
  arguments each call site passes (SPC-51).** Same shape as SPC-60's platform literal:"
- **history**: "before the move, both suites checked `message.text` and nothing else, so five
  of the seven fields were produced by copy-paste and verified by nothing."
- **rationale-trimmed**: "and minting one from the filename, the tempting \"fix\",
  *typechecks*, so only `sendMessage.test.ts` stands between it and shipping"
- **rationale-trimmed**: "since `Message.sentAt` is `z.iso.datetime()` and no adapter ever parsed its
  own return value (a branded id and a timestamp are both just `string` to the compiler)."

### L668-671 — One error line, one implementation: consoleErrorSink
- **rationale-trimmed**: "The
  `(message, cause?) => void` shape was already the de-facto contract (`createShutdownHandler`'s
  required `error`)"
- **history**: "but its body was copy-pasted verbatim into all three composition roots."

### L742-751 — Message.platform, not Message.service
- **history**: "(SPC-54) — and the DB column was renamed with it."
- **rationale-trimmed**: "Every other place this concept appears in the contract calls it `platform` (`makeChatId`,
  `makeMessageId`, `makeParticipantId`, the event envelope, `AdapterCapabilities.platform`); this
  one field disagreed"
- **rationale-trimmed**: "This is a **wire-contract change** — the JSON field name in
  every REST response and AMQP event — safe here only because all three services live in this repo
  and ship together."
- **history**: "The Drizzle migration is a true `ALTER TABLE ... RENAME COLUMN` (plus the
  index)"

### L752-760 — ParticipantId's kind segment is an open token
- **history**: "not `handle|jid` (SPC-54)."
- **rationale-trimmed**: "as a closed enum they
  forced a release of `@parole/standard` on any third adapter that wanted its own — the exact
  coupling `Message.platform`'s own comment forbids, five lines away. The regex still enforces the
  *shape*; it no longer enumerates which platforms may exist."
- **rationale-trimmed**: "exported from `events.ts` and" … "(`GroupChangedEvent[\"changeType\"]`)"
- **history**: "because both adapters previously hand-copied those
  unions — whatsapp's `eventBridge.types.ts` imported nothing from the contract at all — so adding
  a member left stale copies with no compiler error anywhere."

## CLAUDE.md lines 251-263, 376-469, 716-741, 785-800, 820-917, 937-962

### L251-263 — Every adapter MUST publish `chat.upserted` for a chat before any other event
- **corrected**: "called from both `upsertMessage()` and `applyGroupChanged()`" → called from message, `group.changed` and thread upserts (evidence: packages/aggregator/src/internal/ingestion/upsert.ts:277, 501, 919)

### L376-390 — The aggregator's DB layer is Drizzle ORM
- **history**: "pinned to the pre-1.0 `1.0.0-rc.4` line — an explicit choice, since that's what Drizzle's own official docs currently recommend installing, even though npm's `latest` tag still points at 0.45.x), not raw `pg`."
- **rationale-trimmed**: "(`pgTable()` declarations)"
- **rationale-trimmed**: "via `drizzle-orm/node-postgres/migrator`'s"
- **history**: "same \"idempotent at every boot\" convention the old hand-rolled `runMigrations()` had"
- **rationale-trimmed**: "Drizzle auto-aliases every selected column to its camelCase JS property name, so a hand-written snake_case interface would be actively wrong, not just redundant."
- **measurement**: "(confirmed against the installed `drizzle-orm` package's `pg-core/codecs.js`: `textToDate = (v) => new Date(v)`)"
- **history**: "— same behavior raw `pg` always had via `pg-types`."
- **rationale-trimmed**: "(all of which require a real ISO string)"

### L391-398 — Testing Drizzle-based code: `vi.mock("pg", ...)` alone does not intercept
- **rationale-trimmed**: "Vitest externalizes `node_modules` packages by default (loaded via native require, untransformed); `drizzle-orm`'s CJS build does `require(\"pg\")` internally (`node-postgres/driver.cjs`), and that call bypasses the mock entirely unless both packages are inlined."
- **rationale-trimmed**: "— it doesn't error, it just fails confusingly (mock assertions never see the calls they're checking for)."

### L399-411 — Drizzle's node-postgres driver queries `.select()` calls with `rowMode: "array"`
- **measurement**: "This is undocumented and `.toSQL()` never reveals it (it doesn't execute anything) — confirmed empirically by inspecting what a mocked `pg.Pool.query()` actually receives."
- **corrected**: "`aggregatorBackend.test.ts` has small `*RowArray()` converter helpers that centralize each query's known column order so tests can still write readable named fields" → `attachmentWithS3RowArray()` is the pattern (the only remaining helper) (evidence: aggregatorBackend.test.ts:59-80)
- **corrected**: "(e.g. `history()`'s cursor null-check)" → example dropped; `history()` now uses keyset SQL, the general two-parameters fact is kept (evidence: verify report L402 note)

### L412-423 — `participants` is just an id
- **history**: "`display_name` was dropped in SPC-48, and the contract's `Participant` schema is the thing to check before re-adding it."
- **history**: "No writer ever set the column (every insert in `upsert.ts` is a bare `{ id }`) and no reader ever selected it, so every row's value was NULL and always would be; the migration is a plain `ALTER TABLE ... DROP COLUMN` (no `--hints` needed — a drop with no matching new column is unambiguous, unlike SPC-54's rename)."
- **corrected**: "`@parole/standard`'s `message.ts` **does** declare `Participant` with an optional `displayName`, which reads like an external mandate for keeping the column — it isn't: nothing in the contract uses `Participant` at all (no route response, no event payload, no `Backend` method), so it is an unused export rather than a promise to anyone." → `participant.upserted` carries a `Participant` and feeds `participant_profiles` (evidence: packages/standard/src/events.ts:386-393, upsert.ts:314)
- **corrected**: "Whoever wires one up re-adds the column with its own migration, at which point it finally has a writer." → profile data lives in `participant_profiles` (keyed by participant and workspace scope); `participants` stays id-only (evidence: schema.ts:238-251, drizzle/20261216215131_channels_threads/migration.sql)
- **corrected**: "Note this change was **not** verified against real Postgres (no local broker/DB on the machine it landed from) — `postgres.manual.test.ts` is the only thing that ever applies these migrations for real." → PGlite tests apply the committed migrations in `pnpm test` (evidence: internal/pgliteTestDb.ts:11-26)

### L424-431 — `assertMessageExists` takes the event's own `type` field
- **history**: "(SPC-48)"
- **corrected**: "the shared form of the guard-then-throw that opened both `applyReactionAdded` and `applyReceipt`" → three callers: `applyReactionAdded`, `applyReactionsReplaced`, `applyReceipt` (evidence: upsert.ts:768, 812, 860)
- **rationale-trimmed**: "Passing a string literal per call site typechecks and lets a copy-paste report `reaction.added` for a `receipt.read`; `upsert.test.ts` asserts the full message on both paths, which is the only thing catching that."
- **history**: "exactly SPC-51's shape."

### L432-438 — `queueConsumer.ts` sets `channel.prefetch(1)` deliberately
- **rationale-trimmed**: "(RabbitMQ's default prefetch is unbounded, and amqplib doesn't wait for a handler's promise before invoking the next one)"

### L439-469 — `queueConsumer.stop()` cancels, THEN drains, THEN closes
- **history**: "(SPC-36).** Before this, `stop()` closed the channel immediately, so an `onEvent` still inside `upsertMessage()` (attachment fetch + S3 upload) reached its `channel.ack()` on a dead channel and threw."
- **history**: "which is exactly why it survived: the cost was one scary error line and one redelivered message per shutdown-during-ingest. Four parts hold the fix together:"
- **rationale-trimmed**: "because a channel that already died (broker went away before the shutdown) rejects it, and `stop()` is the aggregator's teardown thunk — a rejection there is `createShutdownHandler`'s failure branch."
- **history**: "The delivery handler is written never to reject, but that is what the pre-SPC-36 unhandled rejection was also relying on:"
- **history**: "— same class of failure, new disguise."
- **rationale-trimmed**: "and the removing `.then()` is attached before the drain's `Promise.all` ever sees the entry (the `drainPending`/SPC-34 argument: that is what makes the `do`/`while` terminate)."
- **rationale-trimmed**: "A drain that resolved when `onEvent` resolved would still close the channel out from under the `settle(() => channel.ack(msg))` that follows it"
- **history**: "— i.e. reproduce the exact throw the ticket exists to stop producing."
- **rationale-trimmed**: "— fully allocated, same shape as `shutdown.test.ts`'s budget test, so widening the window is a real decision."
- **rationale-trimmed**: "which is the operator's signal that this deployment's attachment/S3 latency outgrew the window."

### L717-741 — The AMQP queue consumer dead-letters after 5 retries, 30s apart
- **history**: "(SPC-16)."
- **rationale-trimmed**: "— a silently dead-lettered event is the same data loss as a silently dropped one."
- **history**: "**This also fixed a latent busy-loop, not just the missing dead-letter path**: with `prefetch(1)` and the old same-queue `nack(msg, false, true)`, a persistently-failing message was redelivered to the same idle consumer near-instantly, blocking every message behind it"
- **history**: "(previously: an immediate, unretried `console.warn` + drop)"
- **rationale-trimmed**: "giving a briefly out-of-order redelivery — an adapter's own event-ordering interleave, or a reaction/receipt on a message still mid-flight — up to ~2.5 minutes to resolve itself before the event is finally dead-lettered."
- **corrected**: "(e.g. a tapback on a message predating the aggregator's first-ever boot — SPC-14, no backfill)" → iMessage now replays all of `chat.db` on a first run ("iMessage adapter"); an unattachable event still dead-letters after `MAX_RETRY_ATTEMPTS` (evidence: verify report L716, queueConsumer.ts:49-50)
- **history**: "exactly as before."

### L786-800 — `persistAttachment` returns early on a non-null `s3_key`
- **history**: "(SPC-24)."
- **history**: "— and every attachment that had already been fetched and uploaded used to be fetched and uploaded again. The trigger is narrower than the ticket's original text says:"
- **rationale-trimmed**: "so what actually causes the redelivery is a local Postgres failure, most typically a *later* attachment's `update ... set s3_key` in the same message."
- **measurement**: "each mutation fails exactly one test"
- **rationale-trimmed**: "(`upsert.test.ts` pins both directions;"
- **corrected**: "the only path that deletes an S3 object (`applyMessageDeleted`) deletes the row with it" → `applyMessageDeleted`, `removeAttachments` and `applyThreadDeleted` each delete attachment rows with the S3 objects (evidence: upsert.ts:602-614, 632, 674, 706)

### L821-840 — `POST /messages` on the aggregator is admission-controlled in BYTES
- **history**: "(SPC-58)."
- **rationale-trimmed**: "`c.req.formData()` + `parseSendMessageFormData`'s per-file `Buffer`, then `buildSendMessageFormData`'s re-serialisation for the forward"
- **history**: "which is inherent to the multipart re-forward design SPC-41 chose. What was missing was any ceiling on how many can be in flight:"
- **rationale-trimmed**: "**Bytes rather than a request count, because the two are not interchangeable here**: a text-only send costs nothing, and a count limit low enough to bound 100 MB uploads would throttle ordinary chat traffic for no reason."
- **rationale-trimmed**: "(that call is what buffers — admitting first and measuring later measures memory already spent, and a waiting request has read nothing, its bytes held back by TCP)"
- **rationale-trimmed**: "or steady small-send traffic would starve a large one forever."
- **rationale-trimmed**: "so a client that understates it is under-counted — this is a capacity guard against honest load, not a defence against a hostile client (the aggregator has no auth to defeat in the first place)."
- **history**: "Note it does **not** solve the double-buffering itself; true streaming pass-through remains the real fix, and remains out of scope."

### L841-848 — `AggregatorBackend.getCapabilities()` is all-or-nothing across adapters
- **history**: "on purpose for now (SPC-49)."
- **history**: "That behaviour is now pinned by a test, deliberately, rather than quietly fixed:"
- **rationale-trimmed**: "the test is there so it lands as a visible one."

### L849-879 — `createApp` takes the `Service` and NOTHING else
- **history**: "(SPC-50).** The aggregator's `createApp` used to take `(service, backend: AggregatorBackend)`, for the sole benefit of `/capabilities`: the aggregator's local `Backend` interface (`internal/backend.ts`) declared the other six operations but not that one, so the route reached past the class `CLAUDE.md` documents as this process's request-validation boundary and called the concrete backend directly."
- **history**: "Two consequences, both of which are the actual reason this matters rather than a tidiness argument. First, it was a **second, undeclared server→backend edge**: six routes honoured the boundary and one silently did not, and nothing in the types said which."
- **rationale-trimmed**: "Adding `getCapabilities()` to `Backend` is what makes dropping the parameter possible at all — without it, `Service` (typed against `Backend`) has nothing to forward to."
- **history**: "Second, every test in `server.test.ts` had to hand the *same* fake object to both constructors and cast it `as never` twice; a fake could satisfy one path and not the other with no compiler complaint."
- **history**: "**All three `createApp`s now have that shape (SPC-52).** Both adapters carried the same second edge in a different disguise: an optional `capabilities?: AdapterCapabilities` parameter, defaulted to a module-level `DEFAULT_CAPABILITIES` literal in `server.ts` that restated `ImessageBackend`/`WhatsAppBackend.getCapabilities()` field for field with nothing tying the two together. Both pairs were still in agreement when this landed — the ticket's claim that iMessage's had *drifted* was wrong — which is exactly why it was worth removing: the duplication is only ever discovered by the drift it eventually produces. The fix is SPC-50's, applied twice: `getCapabilities()` added to each adapter's local `Backend`, a pass-through added to `Service`, the parameter and the literal deleted."
- **rationale-trimmed**: "The route test's **spy** is load-bearing and its body assertion is not, per SPC-50 — with one addition: `imessage-adapter`'s `server.test.ts` fake returns capabilities with **every flag inverted** from the real ones, so the body assertion distinguishes \"asked the Service\" from \"answered from a literal that happens to agree\", which a copy of the real answer could not."
- **rationale-trimmed**: "`FAKE_CAPABILITIES`"
- **rationale-trimmed**: "— a `return { ...this.backend.getCapabilities() }` passes any `toEqual`."

### L880-887 — Route resolution has one owner: `routing.ts`
- **history**: "(SPC-50)."
- **rationale-trimmed**: "Pinned by \"does not accept a prefixed id — it matches the platform exactly\":"
- **rationale-trimmed**: "and the ingestion path starts silently accepting ids in a slot that is documented to take a platform."

### L888-894 — `resolveAdapterRoute`'s parameter is `platformPrefixedId`, NOT `chatId`
- **history**: "— the old name invited a real bug (SPC-50)."
- **rationale-trimmed**: "to find the origin adapter for an attachment whose bytes were never uploaded to S3."
- **history**: "Under the old name that read as a type mismatch rather than as intended usage, and the obvious \"fix\" — guarding on the id being a chat id — breaks the attachment fallback for every message."
- **rationale-trimmed**: "Pinned by \"resolves a message id exactly as it resolves a chat id\"."

### L895-905 — `queueConsumer.ts` consumes on a CONFIRM channel
- **history**: "(SPC-47)."
- **rationale-trimmed**: "A plain `Channel.publish()` returns synchronously with nothing but a flow-control hint, so acking straight after it hands the pipeline's last copy to a write nobody ever checked; the surrounding `settle()` cannot help, since it only catches a *synchronous* throw."
- **rationale-trimmed**: "it returns in `RETRY_DELAY_MS`, lands in the same give-up branch (`countPriorAttempts` only grows) and re-attempts the park. Retrying a hopeless park every 30s is the right side to err on when the alternative is losing the only remaining copy."
- **history**: "Note the asymmetry with the sibling `amqpPublisher.ts`, which used `createConfirmChannel()` from the start for the same reason."

### L906-917 — `RETRY_EXCHANGE` (`@parole/standard`'s `amqp.ts`) is a shared constant
- **history**: "**This also means the shift itself is a one-time breaking change**: any RabbitMQ broker that already has `aggregator.openmsg.events` declared under pre-SPC-16 code"
- **rationale-trimmed**: "(this repo's own local dev `docker-compose.yml` persists it in a named `rabbitmq-data` volume across `down`/`up` cycles)"
- **rationale-trimmed**: "`docker compose down -v`, or"
- **rationale-trimmed**: "Does not affect `pnpm test`/CI, which mocks `amqplib` and never touches a real broker."

### L938-951 — The aggregator's real `/events` handler is exercised by `serverEvents.test.ts`
- **history**: "(SPC-43)."
- **rationale-trimmed**: "because it is measuring the *drain*, and a real handler would only add noise"
- **history**: "the consequence was that `createApp`'s actual handler — its cursors refusal, its 1008 close, the `service.subscribe` → `ws.send` wiring — ran in no test at all."
- **rationale-trimmed**: "`applyStandardEvent`"
- **rationale-trimmed**: "— the server's `onClose`, which is what fires `unsubscribe()`, lands strictly later."
- **measurement**: "in ws 8.21.0 (`sendAfterClose` only reports via a callback, and only `CONNECTING` throws)"

### L952-962 — The aggregator's `/events` is live-only, and REFUSES a `cursors` query param
- **history**: "(SPC-55).** It used to `JSON.parse` the param, reject malformed JSON, and thread the result through `Service.subscribe` into an `AggregatorBackend.watch()` that named it `_cursors` and never read it — so a client handing over a resume token was told the token was accepted and then quietly served a live-only stream, losing every event between its cursor and now with no way to tell."
- **rationale-trimmed**: "`EventCursors` is gone from `Backend.watch` and `Service.subscribe` entirely."
- **rationale-trimmed**: "(chats/messages/reactions/receipts)"

## CLAUDE.md lines 470-605, 669-672, 697-715, 761-767, 963-979

### L470-499 — Reconnect lifecycle lives once too
- **history**: "(SPC-48) — same
  argument as `shutdown.ts` above."
- **history**: "`nextReconnectDelayMs` was byte-identical in three files
  (`amqpPublisher.ts`, the aggregator's `queueConsumer.ts`, WhatsApp's `socket.ts`), the sleepers
  trio and the four-listener loss watch in two, each copy's comment naming the others."
- **history**: "and each is pinned by a mutation-verified test in
  `reconnect.test.ts`"
- **history**: "— deleting either one alone still fails a test."
- **rationale-trimmed**: "(a failed assert, a `PRECONDITION_FAILED`)"
- **history**: "watching only the
     connection is exactly the silent-detach bug both sides originally had."
- **history**: "(verified — that mutation fails
     five tests)"

### L500-510 — Process lifecycle lives once, in `shutdown.ts`
- **history**: "which owns four properties that were previously written
  twice, tested zero times, and got one of them wrong"
- **history**: "— if you ever find that test annoying, read SPC-30 before touching it."

### L511-529 — `FORCED_EXIT_MS` (8s) is a budget shared between the DRAIN and the TEARDOWN
- **measurement**: "is measured, not guessed"
- **measurement**: "+ ~1s"
- **rationale-trimmed**: "Node ≥19's `server.close()` calls `closeIdleConnections()` first"
- **measurement**: "a client holding a 60s
  keep-alive with nothing in flight costs the drain **0–1ms** (measured)."
- **rationale-trimmed**: "So keep-alive time is paid **on top of** the request, never instead of it — which
  is why `KEEP_ALIVE_TIMEOUT_MS` is **1s and not Node's 5s default**, and why `applyKeepAliveTimeout()`
  exists at all."
- **measurement**: "Measured: a 2s in-flight request drains in **7902ms** at `keepAliveTimeout=5000`, and
  in **1908ms** at 1000."
- **rationale-trimmed**: "so changing any one constant
  forces a real decision."
- **history**: "An earlier version of this invariant omitted the request term entirely; it
  passed while a 500ms request already left the teardown 1593ms of the 3000ms it promised, and a 2.1s
  request blew the budget outright."
- **rationale-trimmed**: "so a 10s forced exit would race the SIGKILL — and since stderr to a log
  driver is a pipe (async writes, not flushed by `process.exit()`), the one diagnostic explaining the
  failure would likely never be written."

### L530-538 — The forced-exit timer must stay ARMED on the failure path
- **rationale-trimmed**: "and that asymmetry is the whole design"
- **rationale-trimmed**: "(`queueConsumer.stop()` does `await channel.close(); await connection.close();` — a throwing
  `channel.close()` leaves the AMQP TCP connection open forever). "Let the loop drain naturally" is
  least likely to be true precisely when you are relying on it."
- **history**: "A single `settled` flag set in the
  catch disarms the timer and the process then **hangs forever** with `exitCode` set and nothing
  exiting — verified."

### L539-544 — `createShutdownHandler`'s returned handler NEVER rejects
- **rationale-trimmed**: "on Node's defaults"

### L545-559 — The aggregator's shutdown MUST terminate its WebSocket clients before the HTTP drain
- **measurement**: "Measured (Node v26, `ws` 8.21.0, `@hono/node-server` 2.0.8): `close(cb)` did
  not fire within 3000ms with one subscriber attached."
- **rationale-trimmed**: "(with `noServer: true` it only stops accepting
  and then *waits* for clients to leave voluntarily)"
- **measurement**: "measured at 30004ms, 4× the entire shutdown budget."
- **rationale-trimmed**: "`terminate()` is abrupt deliberately."

### L560-569 — The top-level HTTP `onError` lives once, in `httpErrorHandler.ts`
- **history**: "(SPC-45).** All three `server.ts` files previously inlined an identical
  handler that logged nothing"
- **measurement**: "2.0.8's"
- **history**: "So every unmapped exception — a bug, an unwrapped
  subprocess failure, a Zod parse failure inside `fetchAdapterCapabilities` — surfaced as an opaque
  empty-body 5xx with nothing at all server-side."
- **rationale-trimmed**: "(a SQL error, a filesystem path, a Baileys stack) to unauthenticated callers."

### L570-579 — 1. Mapped `MessagingError`s are answered without a log line
- **rationale-trimmed**: "(loop `GET /attachments/<random>`), and
     the *same* condition is a silent 400 on both adapters."

### L580-584 — 2. It logs the route *pattern*
- **history**: "Nothing reached the log from this path before SPC-45, so the concrete path would
     newly ship phone numbers to stderr, one line per failure."

### L585-595 — 3. The dedup guard is not decoration
- **measurement**: "Measured (hono 4.12.29 +
     `@hono/zod-openapi`): `GET /attachments/:attachmentId` re-enters **3** times, `GET
     /chats/:chatId/history` **4**, and the attachments route with two extra `app.use("*")` frames **5**.
     But `GET /chats` and `GET /capabilities` re-enter only **once**"
- **rationale-trimmed**: "`hono-base.js:291`'s"
- **rationale-trimmed**: "on the error alone a memoised `Error` would log only once ever;
     on the Context alone a second, different error later in the same request — the one that actually
     decides the response — is dropped."
- **rationale-trimmed**: "since hono's `route()`
     runs a mounted sub-app's `errorHandler` against the parent's `Context`."

### L596-600 — 4. It forwards `HTTPException` via `getResponse()`
- **rationale-trimmed**: "Hono's stock handler has two branches and
     installing an `onError` replaces it wholesale; without this, any middleware's deliberate
     `HTTPException(429)` becomes an empty-body 500 plus a spurious "unhandled error" line"
- **measurement**: "(verified:
     stock answers `429 "slow down"`)"
- **rationale-trimmed**: "Reachable the moment hono's own `bodyLimit` is used without a
     custom `onError`, or `basic-auth`/`bearer-auth`/`jwt` is added."

### L602-605 — Two residual gaps it cannot close from there
- **rationale-trimmed**: "(which `@smithy/node-http-handler` raises for the S3 timeouts behind `getAttachment()`)"

### L669-672 — One error line, one implementation: `consoleErrorSink`
- **history**: "The
  `(message, cause?) => void` shape was already the de-facto contract (`createShutdownHandler`'s
  required `error`), but its body was copy-pasted verbatim into all three composition roots."

### L697-706 — Each `Service` validates ids with `requireChatId`/`requireAttachmentId`
- **history**: "`Service` is documented as its process's
  request-validation boundary, but only `send()` validated anything; `history()`/`getAttachment()`
  took bare strings."
- **rationale-trimmed**: "Over HTTP the OpenAPI route params already catch a malformed id, so this is
  defense in depth for a non-HTTP caller — and it makes a bad id fail identically in all three
  services instead of however that platform's backend happens to react."

### L707-715 — A composition root that no test imports is a place bugs go to hide
- **corrected**: "The three `server.ts`
  `isMainModule` blocks are still not executed by any test" → they run in no CI test; the manual `MANUAL_SUBPROCESS` suites are their only tests (evidence: each service's `src/internal/serverSubprocess.manual.test.ts` spawns `dist/server.js`)
- **rationale-trimmed**: "and the blocks themselves are down to wiring."
- **history**: "The precedent: the last thing added to that block
  without a test (`cursorStore: createCursorStore(stateDir)`) could be deleted with **CI staying
  green** — typecheck exit 0, all 328 tests passing, `biome check` exit 0 (two `noUnused*` *warnings*,
  which the bare `pnpm lint` in CI does not fail on) — while silently reintroducing SPC-28 in
  production."

### L761-767 — A nacked publish's backoff is honoured even while other publishes arrive
- **history**: "(SPC-54)"
- **rationale-trimmed**: "not just on `draining` — the latter is *false* while the
  retry timer sleeps"
- **history**: "so any `publish()` landing in that window used to re-enter and republish the
  same failing head immediately. The delay therefore applied only when the publisher happened to be
  idle, which on a busy chat is never."
- **history**: "(SPC-31)"

### L963-974 — `AmqpPublisher.close()` resolves, always
- **history**: "(SPC-44)"
- **rationale-trimmed**: "— `toClosed()` swaps in a `sendImmediately` that throws
  `IllegalOperationError`, and `Channel.close()`'s `closeBecause()` calls it first thing
  (amqplib@0.10.9)."
- **history**: "Two distinct failures followed from one unguarded `await`: the rejection escaped
  `close()` (breaking its resolve-only contract, so `createShutdownHandler` took its failure branch
  on an otherwise clean exit), and it skipped `connection.close()` — leaking a live TCP connection
  in exactly the case where **only the channel** had died."

### L975-979 — The `amqpPublisher.test.ts` fake broker models three amqplib behaviours
(all facts kept)

## CLAUDE.md lines 264-345, 673-696, 1025-1045, 1071-1102

### L264-284 — WhatsApp attachments are resolved lazily
- **corrected**: "WhatsApp attachments are resolved lazily, not persisted eagerly" → AGENTS.md "WhatsApp adapter › Attachments": `AttachmentTracker.capture()` downloads into `WHATSAPP_MEDIA_DIR` on receipt; `getAttachment()` serves the cached file first and downloads only as a fallback (evidence: `WA/attachmentTracker.ts:102-115`, `WA/whatsappBackend.ts:189-198`)
- **corrected**: "`EventBridge` caches each attachment's `{mediaKey, directPath, url}` in memory" → AGENTS.md: `AttachmentTracker.capture()` records it in its two Maps (evidence: `WA/attachmentTracker.ts:86,89`; `WA/eventBridge.ts:71`)
- **corrected**: "`eventBridge.ts`'s own `MEDIA_REUPLOAD_TIMEOUT_MS` bound" → AGENTS.md: `timeoutAfter(MEDIA_REUPLOAD_TIMEOUT_MS)` (8000), listed under `internal/attachmentTracker.ts` (evidence: `WA/attachmentTracker.ts:23,167`)
- **history**: "— and expired media now self-heals via reupload (SPC-18)."
- **history**: "— the one case this adapter previously had no way to recover from."
- **rationale-trimmed**: "Two things verified directly against the installed `baileys@7.0.0-rc13` package shaped this:"
- **rationale-trimmed**: "(`lib/Utils/generics.js`'s `promiseTimeout` skips arming a timer when called with no `ms`, which is exactly how `updateMediaMessage` calls it) — an unresponsive device would hang the request forever without"
- **rationale-trimmed**: "since freshly-arrived media cannot plausibly already be expired."

### L285-302 — WhatsApp's history sync is pairing-time only
- **rationale-trimmed**: "Verified against the installed `baileys@7.0.0-rc13`: history is requested only in `generateRegistrationNode` (`Utils/validate-connection.js`), sent only when `!creds.me` (`Socket/socket.js`). Every reconnect with saved creds sends `generateLoginNode`, which carries no history request."
- **history**: "See SPC-28."
- **rationale-trimmed**: "— do not conflate the two. The server queues notifications for an offline linked device; Baileys requests them on reconnect (`Socket/socket.js:802`)"
- **measurement**: "Measured live: 11/11, 3/3 and 19/19 redelivered."
- **rationale-trimmed**: "and are why `OfflineQueueMonitor` exists:"
- **rationale-trimmed**: "(an outage longer than it *is* still lossy)"

### L303-330 — `OfflineQueueMonitor` compares two numbers
- **history**: "Three separate designs for this were refuted before this one, so the constraints are worth stating plainly:"
- **measurement**: "It is measured to be `message + 1` on every real reconnect (12/11, 4/3, 20/19 across three live runs)"
- **rationale-trimmed**: "so a `count`-based detector would false-alarm on every reconnect, forever."
- **corrected**: "Baileys does not decrypt the offline queue in its `CB:ib,,offline` handler — it enqueues the stanzas fire-and-forget (`messages-recv.js:1605`) onto a detached async loop (`Utils/offline-node-processor.js`)." → AGENTS.md: "Baileys decrypts the queue on a detached loop, so ingestion lags the `offline` node" (evidence: enqueue is in per-node `processNode`, `messages-recv.js:1603-1606`; the `CB:ib,,offline` handler `socket.js:829-838` only logs, flushes, emits)
- **measurement**: "Measured: only **6 of an eventual 19** messages had been ingested when that node fired."
- **rationale-trimmed**: "— at the node, at `receivedPendingNotifications` (which Baileys emits *synchronously from inside that same handler*), or after any fixed settle window — invents a large phantom loss on every healthy reconnect."
- **rationale-trimmed**: "`CB:ib,,offline_preview` is a persistent listener, so a server driving a second batch just sends a second preview, and if each batch ends with its own `offline` node then the first hand-over of a >100 drain reads as a shortfall while nothing was lost."
- **rationale-trimmed**: "the two numbers agree even on a genuinely truncated queue. Baileys never reads the preview's attrs (`socket.js:803` only logs them), so no amount of source-reading settles either question —"

### L331-340 — Verify platform semantics against real sources
- **history**: "Several of this repo's `classifyGroupAction`/attachment-mapping bugs existed because earlier work guessed instead of doing this — e.g."
- **rationale-trimmed**: "matching what `imessage-exporter` itself does; `chat.db`'s own `chats.style` column is unused."

### L341-345 — Mocking an internal module in a test needs `vi.hoisted()`
- **corrected**: "(see `whatsappBackend.test.ts`'s `downloadWaAttachment` mock)" → AGENTS.md "Test mocking rules": WhatsApp tests mock `cacheWaAttachment`, not `downloadWaAttachment` (evidence: `WA/whatsappBackend.test.ts:15-22,32`)

### L673-684 — Every adapter's platform send seam wraps its raw failure
- **history**: "(SPC-42)"
- **rationale-trimmed**: "Both seams reject with a value that is not a `MessagingError` — `execFile`'s failure for iMessage, a Baileys/`@hapi/boom` rejection for WhatsApp, including the bare `Error("WhatsApp connection not started")` that `socket.ts` throws for the whole of every reconnect backoff."
- **history**: "WhatsApp was missing the wrap for a long time while iMessage had it, which is the shape to watch for: the two adapters' equivalent seams drifting apart."

### L685-696 — A `MessagingError`'s `message` is AUTHORED
- **history**: "(SPC-56)"
- **rationale-trimmed**: "The iMessage seam is the proof: a promisified `execFile` rejection embeds the entire invoked command line, and that command line is the AppleScript — carrying the recipient's native chat guid (**a phone number or email**), the message text, and every attachment's temp path. WhatsApp's equivalent carries whatever a `@hapi/boom` wrapped from WhatsApp's servers."
- **rationale-trimmed**: "That logging is deliberate and specific — a known-fallible platform seam reporting its own failure, the same shape as `whatsappBackend`'s reupload-retry line —"

### L1025-1037 — `EventBridge.trackUpsert()` takes an error MESSAGE
- **history**: "(SPC-34)"
- **rationale-trimmed**: "A rejection there would skip the chain entirely, silently dropping whatever was still queued on it."
- **history**: "The callback form held only because both call sites happened to pass a plain `console.error`, which cannot throw — a string cannot regress that; reintroducing the callback is a compile error, not a test failure."
- **history**: "so an upsert starting mid-drain was not waited on; that was correct only because `WhatsAppBackend.stop()` — a different file — closes the socket first."

### L1038-1045 — A `vi.spyOn(console, "error")` restore belongs in a `finally`
- **history**: "and in the WhatsApp adapter's two biggest suites it now always is (SPC-34)."

### L1071-1087 — WhatsApp's CDN concern lives in `internal/attachmentTracker.ts`
- **history**: "(SPC-53)"
- **history**: "the method that used to do all of that inline was called `toMessage`, read exactly like the pure `mapWaXToY` helpers beside it, and behind a bare `Promise<Message>` also wrote two instance Maps and hit the filesystem. It now returns"
- **rationale-trimmed**: "Five things are load-bearing."
- **measurement**: "(a `void`-ed capture leaves all three `flush()` tests failing, so it is pinned)"
- **rationale-trimmed**: "so a lookup is never blocked on a hung CDN fetch"

### L1088-1097 — The offline-queue wiring is `wireOfflineQueueMonitor()`
- **history**: "(SPC-53).** SPC-53 asked for the ~20 lines of wiring to be folded into the class's own constructor;"
- **rationale-trimmed**: "that would hand a documented-pure state machine a socket and a `console.error`, and its purity is what lets `offlineQueueMonitor.test.ts` pin every comparison rule as a plain function call."
- **rationale-trimmed**: "Its monitor is a **local captured by the two listener closures**, never a field: nothing else ever read it."

### L1098-1102 — WhatsApp's group classifiers are `classifyGroupUpdate`/`classifyParticipantAction`
- **history**: "(SPC-53).** Renamed from `mapGroupUpdateToChangeType`/`mapParticipantActionToChangeType`"

## CLAUDE.md lines 768-784, 801-819, 918-936, 980-1024, 1046-1070

### L768-784 — A locally-evicted iMessage attachment is `AttachmentUnavailableError`
- **history**: "(SPC-57)"
- **history**: "— SPC-14's full-history backfill is what turned that from a rarity into something a first run against a real `chat.db` hits constantly."
- **rationale-trimmed**: "a permissions failure, an I/O error, or revoked Full Disk Access can all come back, and calling those "unavailable" would tell an operator to stop looking at exactly the wrong moment."
- **history**: "— extracted out of `server.ts`'s untested `isMainModule` block precisely because it *decides what a response means* rather than merely wiring things"
- **history**: "— the ticket's premise that it dead-letters was already stale —"
- **rationale-trimmed**: "so what the distinction buys is a log line, and a future repair job scanning `WHERE s3_key IS NULL`, that can tell "gone forever" from "the adapter was down"."

### L801-813 — The other arm of that same branch: `EACCES`/`EPERM`
- **rationale-trimmed**: "and it is the only place in the repo that class is constructed"
- **history**: "(SPC-55)."
- **rationale-trimmed**: "macOS revoking Full Disk Access takes away `~/Library/Messages` wholesale, so *every* attachment read starts failing at once"
- **history**: "Before this, the recoverable case fell through as a bare rethrow and the shared `onError` answered an **empty-body 500**, indistinguishable from a server bug, for a condition where re-granting access makes the identical request succeed."
- **history**: "`AuthenticationError` had been in the taxonomy since the beginning with zero production constructors; deleting it was the alternative, and wiring it was chosen because the failure mode its own test comment describes ("FDA revoked") is real, documented here, and was being mis-answered."
- **history**: "Per SPC-56"

### L814-819 — `imessageBackend.test.ts` mocks `node:fs/promises`
(all facts kept)

### L918-936 — iMessage's outbound attachment temp files are deleted on a DELAY
- **corrected**: "deleted on a DELAY, not when `osascript` returns" → AGENTS.md adds "It deletes immediately only when the AppleScript send itself failed." (evidence: imessageBackend.ts:155-163; imessageBackend.test.ts:233)
- **history**: "(SPC-59)"
- **rationale-trimmed**: "confirming it needs a real outbound iMessage, with an attachment, to a real recipient, on a Mac with Messages configured."
- **rationale-trimmed**: "is a deliberate over-estimate, not a measurement. Three parts hold it together and removing any one breaks it:"
- **rationale-trimmed**: "(a temp file must never keep a process alive)"
- **rationale-trimmed**: "(shutdown is exactly when a send is most likely to be seconds old, so running cleanup there would hit the race at its worst)"
- **rationale-trimmed**: "— including one belonging to a second adapter process sharing the same `os.tmpdir()`, which it has no other way to know about."
- **rationale-trimmed**: "If someone does run the verification and `osascript` turns out to block until the copy completes, all of this can be deleted in favour of the original immediate `cleanup()`."

### L980-1006 — iMessage now backfills its full history on a genuine first run
- **history**: "now" … "(SPC-14)." … "now means"
- **rationale-trimmed**: "chunked to avoid flooding AMQP/S3"
- **rationale-trimmed**: "takes an optional `limit` (`database.ts`, `DEFAULT_CHANGES_LIMIT = 500` when omitted)" … "instead of the whole table."
- **history**: "No new backfill loop exists: SPC-28's existing" … "(unchanged)"
- **rationale-trimmed**: "(`ROWID > ? OR dateEdited > ? OR ...`) stays correct under chunking: since `ROWID > cursor.messageRowId` alone unconditionally matches every row in `(old, new]`," … "can never skip a row,"
- **corrected**: "`nextCursors()`'s advance to `MAX(ROWID)` over a fetched chunk" → "`nextCursors()` advances each cursor to its column's max over the chunk" (evidence: watcher.ts:71-83)
- **rationale-trimmed**: "— out of ROWID order —"
- **rationale-trimmed**: "(`watcher.test.ts`'s `describe("Watcher: chunked backfill (SPC-14)")` pins this with a message retracted between two polls)."
- **history**: "— which is SPC-28 all over again, now with a bigger blast radius (" … "not just a lost downtime window)."
- **rationale-trimmed**: "the constructor logs" … "so a misconfigured `STATE_DIR` shows up as a suspicious repeating line in boot logs rather than nothing at all — but nothing *prevents* it; watch for that log recurring across restarts that shouldn't be first runs."

### L1007-1024 — Both adapters' shutdown paths carry four invariants
- **history**: "that used to be defended by nothing, and three of them now fail loudly if reverted (SPC-34).** Every one was already *correct*; the problem was that mutation-testing each revert left the whole suite green, which is exactly how a well-meaning refactor deletes one."
- **history**: "(SPC-34)" (in the `describe` name)
- **rationale-trimmed**: "(reachable via `ensureChatAnnounced`'s live `chat.db` reads)"
- **rationale-trimmed**: "leaving `pending` unassigned and the publishes it already started with no rejection handler, so `publisher.close()` later turns them into an unhandled rejection and Node kills the process"
- **rationale-trimmed**: "— moved below the awaits, the interval keeps firing for the whole publisher-close window"
- **measurement**: "(measured: 20 extra polls in a 200ms window at `pollIntervalMs: 10`)"

### L1046-1064 — iMessage's row→event derivation lives in `internal/eventMapper.ts`
- **history**: "(SPC-52).** `rowsToEvents(rows, since, lookups)` and its five helpers moved out of the class;"
- **rationale-trimmed**: "and `Watcher` keeps only the orchestration" … "what stayed is polling, cursor durability and the publish-ordering rule. Three things about the seam are load-bearing."
- **rationale-trimmed**: "— and that is the entire point: `eventMapper.test.ts` derives real events with no database, no fixture schema, no publisher and no timer, where the equivalent assertion through `Watcher` needs a live chat.db fixture with chats/handles/messages inserted in the right order. Widen it to take the database and that goes away."
- **rationale-trimmed**: "so importing the module's own would silently drop every attachment from every `message.created` (pinned by "builds message.created through the injected mapRowToMessage")."
- **rationale-trimmed**: "this module is stateless, not I/O-free:" … "and outside the guard it becomes the unhandled rejection that kills the process."
- **rationale-trimmed**: "(`rowsToEvents` returns events in row order, `runPoll` publishes them in sequence into a FIFO outbox), which is what keeps a `chat.upserted` ahead of the message that needs it;"
- **dropped-false**: "`watcher.test.ts` only ever polls a single changed row, so the multi-row ordering test in `eventMapper.test.ts` is the only thing pinning it." (watcher.test.ts:764 and :717 also pin multi-row ordering)

### L1065-1070 — `classifyGroupAction`'s `item_type=3` codes are 0/1/2/4/6
- **history**: "(SPC-52).** The five cases are now a `Record<number, GroupChangeType>` lookup rather than a switch, with `?? null` standing in for the old `default:`"
- **rationale-trimmed**: "(an absent key is `undefined` under `noUncheckedIndexedAccess`). A table built from a range, or an off-by-one shift of the constants, would silently start classifying 3 and 5;"
- **rationale-trimmed**: "`mapping.test.ts` asserts both are unclassified for exactly that reason,"
- **history**: "because the pre-existing far-out-of-range `99` case cannot catch it."
