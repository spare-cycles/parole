# SPC-18: WhatsApp Media Reupload-on-Expiry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `WhatsAppBackend.getAttachment()` requests a Baileys media reupload (over the live
socket) and retries the download once, instead of permanently failing, when WhatsApp's CDN has
expired the requested media.

**Architecture:** `EventBridge` gains a small parallel cache (`attachmentMessageKeys`, alongside
its existing `attachmentSources`) holding just the WhatsApp message-key fields Baileys'
`updateMediaMessage()` needs, plus a new bounded method (`reuploadAttachmentSource()`) that
requests a fresh `directPath`/`url` and re-caches it. `media.ts` gains a small detector
(`isExpiredMediaError()`) for the specific CDN failure this recovers from. `WhatsAppBackend.
getAttachment()` wires the two together: on an expired-media failure, ask the bridge to reupload,
then retry the download once with the refreshed source.

**Tech Stack:** TypeScript, Baileys `7.0.0-rc13` (`sock.updateMediaMessage`), Vitest.

## Global Constraints

- No `as`-casts in production code (`biome-plugins/no-as-cast.grit` bans `TsAsExpression` outside
  `*.test.ts`). Use a non-null assertion, a type guard, or the real type instead.
- `tsconfig.base.json`'s `noUncheckedIndexedAccess: true` is enforced by `pnpm typecheck` in CI —
  guard any array/tuple indexing.
- Mocking an internal module in a test needs `vi.hoisted()` for any shared mock state referenced
  inside the `vi.mock()` factory.
- Biome raises `noExplicitAny`, `noConsole` (a `biome-ignore` comment with a reason is the
  established escape hatch for deliberate error-visibility sinks), `noExcessiveCognitiveComplexity`,
  and `useImportType`/`useExportType` to `error`.
- `internal/` is package-private to each package — not relevant to this plan, since every file
  touched here already lives inside `packages/whatsapp-adapter/src/internal/`.

## Design notes (read before Task 1)

Two things were verified directly against the installed `baileys@7.0.0-rc13` package's own source
(not docs, not guesses — see CLAUDE.md's "verify platform semantics against real sources" gotcha)
and materially shape every task below:

1. **Baileys' own README-recommended reupload wiring is broken in this installed version.** The
   README recommends `downloadMediaMessage(msg, type, opts, {reuploadRequest:
   sock.updateMediaMessage})`. Internally (`lib/Utils/messages.js`), that helper only triggers a
   reupload when `typeof error?.status === "number"` — but the error `downloadContentFromMessage`
   (this adapter's existing download path, `media.ts`) actually throws is a `@hapi/boom` `Boom`
   instance (`lib/Utils/messages-media.js`'s `getHttpStream`: `throw new Boom(msg, {statusCode:
   response.status})`), and `@hapi/boom`'s own `internals.initialize()` (installed `@hapi/boom@
   9.1.4`) only ever sets `error.output.statusCode` — never `error.status`. So Baileys' own trigger
   condition never matches its own thrown error. **This adapter must detect the failure itself**
   (matching Baileys' own `REUPLOAD_REQUIRED_STATUS = [404, 410]` constant by value, duck-typed)
   rather than delegate to that helper — and must keep calling `downloadContentFromMessage`
   directly, exactly as today.
2. **`sock.updateMediaMessage()` has no built-in timeout.** Its internal wait
   (`lib/Socket/messages-send.js`'s `waitForMsgMediaUpdate`) is invoked with no `timeoutMs`
   argument, and `lib/Utils/generics.js`'s `promiseTimeout(ms, promise)` special-cases a falsy `ms`
   to skip arming a timer entirely (`if (!ms) { return new Promise(promise); }`). An unresponsive
   device would hang the call forever. **This adapter must bound the call itself**, using the same
   `timeoutAfter()` + `Promise.race` pattern `eventBridge.ts` already uses for
   `GROUP_METADATA_TIMEOUT_MS`.

Scope is `WhatsAppBackend.getAttachment()`'s lazy download path only, per the ticket title. The
eager on-receipt download (`EventBridge`'s `cacheAttachment()`, called from `toMessage()`) is
deliberately **not** extended — a freshly-arrived message's media cannot plausibly have already
expired (WhatsApp's server-side retention window is weeks, not seconds), so this failure mode
doesn't practically occur there.

At most one reupload is attempted per `getAttachment()` call (no retry loop) — in the worst case
(expired media, reupload takes the full `MEDIA_REUPLOAD_TIMEOUT_MS`, then the retried download
also fails) a single request can take several seconds longer than today's immediate failure. This
is acceptable: `whatsapp-adapter`'s Hono server has no request-level timeout of its own
(`server.ts` only sets `KEEP_ALIVE_TIMEOUT_MS`, which governs idle connections, not in-flight
request duration — see CLAUDE.md's `KEEP_ALIVE_TIMEOUT_MS` gotcha for why those are different), and
nothing proxies this specific call through another service with a shorter timeout — the aggregator
serves attachment reads from its own S3-backed store rather than proxying live to the adapter (see
CLAUDE.md's Architecture section), so `getAttachment()` here is a direct client-to-adapter REST
call with no intermediate hop to race against.

---

### Task 1: `isExpiredMediaError()` detection helper in `media.ts`

**Files:**
- Modify: `packages/whatsapp-adapter/src/internal/media.ts`
- Create: `packages/whatsapp-adapter/src/internal/media.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: `isExpiredMediaError(error: unknown): boolean`, exported from `media.ts`. Task 4
  (`whatsappBackend.ts`) imports and calls this to decide whether a `cacheWaAttachment()` failure
  should trigger a reupload attempt.

- [ ] **Step 1: Write the failing tests**

Create `packages/whatsapp-adapter/src/internal/media.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { isExpiredMediaError } from "./media.js";

function boomError(statusCode: number): unknown {
  return Object.assign(new Error("Failed to fetch stream from https://example.invalid"), {
    isBoom: true,
    output: { statusCode },
  });
}

describe("isExpiredMediaError", () => {
  it("returns true for a Boom error whose output.statusCode is 404", () => {
    expect(isExpiredMediaError(boomError(404))).toBe(true);
  });

  it("returns true for a Boom error whose output.statusCode is 410", () => {
    expect(isExpiredMediaError(boomError(410))).toBe(true);
  });

  it("returns false for a Boom error with an unrelated status code", () => {
    expect(isExpiredMediaError(boomError(400))).toBe(false);
  });

  it("returns false for a plain Error with no isBoom flag", () => {
    expect(isExpiredMediaError(new Error("ECONNRESET"))).toBe(false);
  });

  it("returns false for a non-object or missing thrown value", () => {
    expect(isExpiredMediaError("not an error")).toBe(false);
    expect(isExpiredMediaError(undefined)).toBe(false);
    expect(isExpiredMediaError(null)).toBe(false);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @parole/whatsapp-adapter test -- media`
Expected: FAIL — `isExpiredMediaError` is not exported from `./media.js` (module resolution / TS
error surfaced by Vitest).

- [ ] **Step 3: Implement `isExpiredMediaError` and update the stale header comment**

Replace the top of `packages/whatsapp-adapter/src/internal/media.ts` (everything from the imports
through the end of `downloadWaAttachment`) with:

```ts
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { downloadContentFromMessage } from "baileys";
import { isRecord } from "./binaryNode.js";
import type { WaAttachmentSource } from "./mapping.js";

// downloadContentFromMessage takes just {mediaKey, directPath, url} + a media type — it fetches
// and decrypts directly from WhatsApp's CDN, with no dependency on a live socket (confirmed
// against the real, installed `baileys@7.0.0-rc13` package: lib/Utils/messages-media.d.ts).
// WhatsApp expires old media server-side; once that happens, downloadContentFromMessage throws a
// `@hapi/boom` Boom whose `output.statusCode` is 404 or 410 (verified against the installed
// package's lib/Utils/messages-media.js: getHttpStream throws `new Boom(msg, {statusCode:
// response.status})` on a non-ok CDN response — the same pair of codes Baileys' own
// `REUPLOAD_REQUIRED_STATUS` constant in lib/Utils/messages.js treats as reupload-triggering).
// isExpiredMediaError() below detects exactly that, so WhatsAppBackend.getAttachment() (the only
// caller with access to the live socket connection this function doesn't have) can request a
// fresh reupload before giving up — see EventBridge.reuploadAttachmentSource().
export async function downloadWaAttachment(
  source: WaAttachmentSource,
): Promise<Buffer> {
  const stream = await downloadContentFromMessage(
    {
      mediaKey: source.mediaKey,
      directPath: source.directPath,
      url: source.url,
    },
    source.mediaType,
  );
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The two HTTP statuses WhatsApp's CDN uses for media it has expired and garbage-collected.
// Duck-typed against the real `@hapi/boom` Boom shape (`isBoom: true`, `output.statusCode`)
// rather than importing @hapi/boom's own Boom class, since this package depends on it only
// transitively (through baileys), not directly — duck-typing needs no new dependency declaration.
// Note Baileys' OWN downloadMediaMessage() helper checks `error.status` instead, which a real
// Boom never sets (only `output.statusCode`); that mismatch (verified against the installed
// baileys@7.0.0-rc13 and @hapi/boom@9.1.4 packages) is why this adapter drives the reupload retry
// itself (see whatsappBackend.ts's getAttachment()) rather than delegating to Baileys'
// README-recommended `reuploadRequest` wiring.
const REUPLOAD_REQUIRED_STATUS_CODES: ReadonlySet<number> = new Set([404, 410]);

export function isExpiredMediaError(error: unknown): boolean {
  return (
    isRecord(error) &&
    error.isBoom === true &&
    isRecord(error.output) &&
    typeof error.output.statusCode === "number" &&
    REUPLOAD_REQUIRED_STATUS_CODES.has(error.output.statusCode)
  );
}
```

Leave `cachedAttachmentPath` and `cacheWaAttachment` (the rest of the file, below
`downloadWaAttachment`) unchanged.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm --filter @parole/whatsapp-adapter test -- media`
Expected: PASS — all 5 tests in `media.test.ts`.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/whatsapp-adapter typecheck && pnpm --filter @parole/whatsapp-adapter lint`
Expected: both exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/whatsapp-adapter/src/internal/media.ts packages/whatsapp-adapter/src/internal/media.test.ts
git commit -m "feat(whatsapp-adapter): detect WhatsApp's expired-media CDN failure (SPC-18)"
```

---

### Task 2: `updateMediaMessage` seam on `WhatsAppConnection`/`RawWhatsAppSocket`

**Files:**
- Modify: `packages/whatsapp-adapter/src/internal/socket.ts`
- Test: `packages/whatsapp-adapter/src/internal/socket.test.ts`
- Modify (fixture-only, no new test bodies): `packages/whatsapp-adapter/src/internal/whatsappBackend.test.ts`
- Modify (fixture-only, no new test bodies): `packages/whatsapp-adapter/src/internal/eventBridge.test.ts`

**Post-implementation note:** this list turned out not to be exhaustive. `pnpm typecheck` after
Step 3 surfaces two more `WhatsAppConnection`-typed object literals this list missed: a third,
inline literal inside `whatsappBackend.test.ts`'s pre-existing "stop() flushes the event bridge's
chain..." test (not one of the two named factory functions), and
`packages/whatsapp-adapter/src/testing/index.ts`'s `createFakeWhatsAppConnection()` (the package's
public testing-seam export, consumed by `src/server.test.ts`). Both need the identical mechanical,
additive-only `updateMediaMessage: vi.fn(async (message) => message)` (or equivalent) field —
without them the change does not typecheck. Task 2's implementer found and fixed both via the
compiler; a future implementer should run `pnpm --filter @parole/whatsapp-adapter typecheck` after
Step 3 and fix any further `TS2741` "missing property" errors the same way, rather than treating
this file list as closed.

**Interfaces:**
- Consumes: nothing new.
- Produces: `WhatsAppConnection.updateMediaMessage(message: WAMessage): Promise<WAMessage>` and
  `RawWhatsAppSocket.updateMediaMessage(message: WAMessage): Promise<WAMessage>` (the real Baileys
  `WAMessage` type, imported `type`-only from `"baileys"` — see the comment in Step 3 for why this
  interface uses the real type instead of a narrowed one, unlike its sibling methods). Task 3
  (`eventBridge.ts`) calls `connection.updateMediaMessage(...)`.

- [ ] **Step 1: Write the failing tests in `socket.test.ts`**

Add `import type { WAMessage } from "baileys";` as the first import line in
`packages/whatsapp-adapter/src/internal/socket.test.ts` (before the existing `node:fs`/`node:os`/
`node:path`/`vitest` imports — matches this repo's convention of external-package imports before
relative ones).

Replace `makeFakeRawSocket()` (currently lines 12-60) with:

```ts
function makeFakeRawSocket(): {
  socket: RawWhatsAppSocket;
  emit: (event: string, payload: unknown) => void;
  emitNode: (event: string, node: unknown) => void;
  sendMessage: ReturnType<typeof vi.fn>;
  updateMediaMessage: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
} {
  const handlers = new Map<string, ((payload: unknown) => void)[]>();
  const nodeHandlers = new Map<string, ((node: unknown) => void)[]>();
  const sendMessage = vi.fn(async () => ({}));
  const updateMediaMessage = vi.fn(async (message: WAMessage) => message);
  const end = vi.fn(async () => {});
  const socket: RawWhatsAppSocket = {
    ev: {
      on: (event: string, handler: (payload: unknown) => void) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    },
    ws: {
      on: (event: string, handler: (node: unknown) => void) => {
        const list = nodeHandlers.get(event) ?? [];
        list.push(handler);
        nodeHandlers.set(event, list);
      },
    },
    sendMessage,
    groupMetadata: async (_jid: string) => ({
      subject: undefined,
      participants: [],
    }),
    updateMediaMessage,
    end,
  };
  return {
    socket,
    emit: (event, payload) => {
      for (const h of handlers.get(event) ?? []) {
        h(payload);
      }
    },
    emitNode: (event, node) => {
      for (const h of nodeHandlers.get(event) ?? []) {
        h(node);
      }
    },
    sendMessage,
    updateMediaMessage,
    end,
  };
}
```

Add this new `describe` block at the end of the file (after `describe("createBaileysSocketFactory
socket config overrides", ...)`'s closing brace):

```ts
describe("createWhatsAppConnection: media reupload", () => {
  it("updateMediaMessage delegates to the current raw socket", async () => {
    const fake = makeFakeRawSocket();
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);
    await connection.start();

    const message: WAMessage = {
      key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
      message: { imageMessage: { mediaKey: new Uint8Array([1]) } },
    };
    await connection.updateMediaMessage(message);

    expect(fake.updateMediaMessage).toHaveBeenCalledWith(message);
  });

  it("updateMediaMessage rejects when the connection hasn't been started", async () => {
    const fake = makeFakeRawSocket();
    const factory: SocketFactory = vi.fn(async () => fake.socket);
    const connection = createWhatsAppConnection(factory);

    const message: WAMessage = {
      key: { id: "m1", remoteJid: "1@s.whatsapp.net", fromMe: false },
      message: {},
    };
    await expect(connection.updateMediaMessage(message)).rejects.toThrow(
      "WhatsApp connection not started",
    );
  });
});
```

- [ ] **Step 2: Run the tests to verify the new ones fail**

Run: `pnpm --filter @parole/whatsapp-adapter test -- socket`
Expected: FAIL — both new tests fail with "connection.updateMediaMessage is not a function" (or
equivalent). All pre-existing tests in the file still pass (the fixture's extra field is inert
until something calls it).

- [ ] **Step 3: Implement `updateMediaMessage` in `socket.ts`, and update the two other fixtures**

In `packages/whatsapp-adapter/src/internal/socket.ts`, add a new import right after the existing
`import { DisconnectReason, makeWASocket, useMultiFileAuthState } from "baileys";` line:

```ts
import type { WAMessage } from "baileys";
```

In the `RawWhatsAppSocket` interface, add `updateMediaMessage` between `groupMetadata` and `end`:

```ts
  groupMetadata(
    jid: string,
  ): Promise<{ subject?: string; participants: { id: string }[] }>;
  // Requests the phone re-upload media WhatsApp's CDN has since expired (verified against the
  // installed baileys@7.0.0-rc13 package: lib/Socket/messages-send.d.ts). Real signature is
  // `(message: WAMessage) => Promise<WAMessage>` — used directly here, unlike this interface's
  // other narrowed methods, because WAMessage is protobuf-generated with every field optional at
  // every level (down to key.id/key.remoteJid), so a hand-narrowed type requiring any field would
  // not be assignable FROM the real return type without an `as`-cast (banned) — the real type is
  // simplest AND safest here, not a shortcut.
  updateMediaMessage(message: WAMessage): Promise<WAMessage>;
  end(error: Error | undefined): Promise<void>;
```

In the `WhatsAppConnection` interface, add `updateMediaMessage` between `groupMetadata` and
`start`:

```ts
  groupMetadata: (
    jid: string,
  ) => Promise<{ subject?: string; participants: { id: string }[] }>;
  // See RawWhatsAppSocket.updateMediaMessage above — same signature, same reasoning for using the
  // real WAMessage type instead of a narrowed one.
  updateMediaMessage: (message: WAMessage) => Promise<WAMessage>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
```

In `createWhatsAppConnection()`'s returned object, add `updateMediaMessage` between
`groupMetadata` and `start`:

```ts
    async groupMetadata(jid) {
      if (state.currentSocket === null) {
        throw new Error("WhatsApp connection not started");
      }
      return await state.currentSocket.groupMetadata(jid);
    },
    async updateMediaMessage(message) {
      if (state.currentSocket === null) {
        throw new Error("WhatsApp connection not started");
      }
      return await state.currentSocket.updateMediaMessage(message);
    },
    async start() {
```

Now update the two other files' fixtures so they keep satisfying the widened `WhatsAppConnection`
interface (no new test bodies here — purely additive, one field each):

In `packages/whatsapp-adapter/src/internal/whatsappBackend.test.ts`, in `makeFakeConnection()`,
add `updateMediaMessage` between `groupMetadata` and `start`:

```ts
function makeFakeConnection(): WhatsAppConnection {
  return {
    onEvent: vi.fn(),
    onNode: vi.fn(),
    sendMessage: vi.fn(async () => {}),
    groupMetadata: vi.fn(async () => ({
      subject: undefined,
      participants: [],
    })),
    updateMediaMessage: vi.fn(async (message) => message),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
}
```

In the same file, in `makeFakeConnectionWithEmit()`, add the identical field in the same position:

```ts
function makeFakeConnectionWithEmit(): {
  connection: WhatsAppConnection;
  emit: (event: string, payload: unknown) => void;
} {
  const handlers = new Map<string, ((payload: unknown) => void)[]>();
  const nodeHandlers = new Map<string, ((node: unknown) => void)[]>();
  const connection: WhatsAppConnection = {
    onEvent: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler as (payload: unknown) => void);
      handlers.set(event, list);
    },
    onNode: (event, handler) => {
      const list = nodeHandlers.get(event) ?? [];
      list.push(handler);
      nodeHandlers.set(event, list);
    },
    sendMessage: vi.fn(async () => {}),
    groupMetadata: vi.fn(async () => ({
      subject: undefined,
      participants: [],
    })),
    updateMediaMessage: vi.fn(async (message) => message),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  return {
    connection,
    emit: (event, payload) => {
      for (const h of handlers.get(event) ?? []) h(payload);
    },
  };
}
```

In `packages/whatsapp-adapter/src/internal/eventBridge.test.ts`, replace `makeFakeConnection()`
(currently lines 25-59) with a version that accepts an optional `updateMediaMessage` override,
mirroring the existing `groupMetadata` override parameter — Task 3's tests will use it:

```ts
type GroupMetadataFn = WhatsAppConnection["groupMetadata"];
type UpdateMediaMessageFn = WhatsAppConnection["updateMediaMessage"];

// The default groupMetadata resolves with no subject and no participants -- the shape a chat that
// isn't a group (or one WhatsApp won't describe) effectively has. Tests that care about the group
// roster, or about what happens while the round-trip is still in flight, pass their own. Same for
// updateMediaMessage -- the default just echoes the message back unchanged.
function makeFakeConnection(
  groupMetadata?: GroupMetadataFn,
  updateMediaMessage?: UpdateMediaMessageFn,
): {
  connection: WhatsAppConnection;
  emit: (event: string, payload: unknown) => void;
  emitNode: (event: string, node: unknown) => void;
} {
  const handlers = new Map<string, ((payload: unknown) => void)[]>();
  const nodeHandlers = new Map<string, ((node: unknown) => void)[]>();
  const connection: WhatsAppConnection = {
    onEvent: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler as (payload: unknown) => void);
      handlers.set(event, list);
    },
    onNode: (event, handler) => {
      const list = nodeHandlers.get(event) ?? [];
      list.push(handler);
      nodeHandlers.set(event, list);
    },
    sendMessage: vi.fn(async () => {}),
    groupMetadata:
      groupMetadata ??
      vi.fn(async () => ({ subject: undefined, participants: [] })),
    updateMediaMessage:
      updateMediaMessage ?? vi.fn(async (message) => message),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  return {
    connection,
    emit: (event, payload) => {
      for (const h of handlers.get(event) ?? []) h(payload);
    },
    emitNode: (event, node) => {
      for (const h of nodeHandlers.get(event) ?? []) h(node);
    },
  };
}
```

- [ ] **Step 4: Run the tests to verify everything passes**

Run: `pnpm --filter @parole/whatsapp-adapter test -- socket whatsappBackend eventBridge`
Expected: PASS — every test in all three files, including the two new ones.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/whatsapp-adapter typecheck && pnpm --filter @parole/whatsapp-adapter lint`
Expected: both exit 0. If the `WAMessage`-typed object literals in Step 1/3 don't typecheck
cleanly, the fix is to adjust field-level types to match — never introduce an `as`-cast.

- [ ] **Step 6: Commit**

```bash
git add packages/whatsapp-adapter/src/internal/socket.ts packages/whatsapp-adapter/src/internal/socket.test.ts packages/whatsapp-adapter/src/internal/whatsappBackend.test.ts packages/whatsapp-adapter/src/internal/eventBridge.test.ts
git commit -m "feat(whatsapp-adapter): add updateMediaMessage to the WhatsAppConnection seam (SPC-18)"
```

---

### Task 3: `EventBridge.reuploadAttachmentSource()`

**Files:**
- Modify: `packages/whatsapp-adapter/src/internal/eventBridge.ts`
- Test: `packages/whatsapp-adapter/src/internal/eventBridge.test.ts`

**Interfaces:**
- Consumes: `WhatsAppConnection.updateMediaMessage(message: WAMessage): Promise<WAMessage>`
  (Task 2).
- Produces: `EventBridge.reuploadAttachmentSource(nativeMessageId: string): Promise<WaAttachmentSource
  | undefined>`. Task 4 (`whatsappBackend.ts`) calls this.

- [ ] **Step 1: Write the failing tests**

Add `import type { WAMessage } from "baileys";` as the first import line in
`packages/whatsapp-adapter/src/internal/eventBridge.test.ts`.

Add these three tests inside the existing `describe("EventBridge", ...)` block, right after the
existing `it("resolveAttachmentSource returns undefined for a message never seen", ...)` test:

```ts
  it("reuploadAttachmentSource() requests a fresh directPath/url over the live socket, re-caches it, and preserves the real mimeType/fileName/sizeBytes instead of degrading them to generic defaults", async () => {
    // Echoes back whatever documentMessage fields it actually received (like the real Baileys
    // updateMediaMessage, which mutates the SAME object it's given), overwriting only
    // directPath/url -- this is what makes the mimeType/fileName/sizeBytes assertions below prove
    // a real round trip, not a canned response that happens to match.
    const updateMediaMessage = vi.fn(async (message: WAMessage) => {
      const content = message.message as
        | { documentMessage?: Record<string, unknown> }
        | undefined;
      return {
        ...message,
        message: {
          documentMessage: {
            ...content?.documentMessage,
            directPath: "/fresh/path",
            url: "https://fresh.invalid",
          },
        },
      };
    });
    const { connection, emit } = makeFakeConnection(undefined, updateMediaMessage);
    const { publisher, published } = makeFakePublisher();
    const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

    emit("messages.upsert", {
      messages: [
        {
          key: { id: "DOC1", remoteJid: "1@s.whatsapp.net", fromMe: false },
          message: {
            documentMessage: {
              mimetype: "application/pdf",
              fileName: "contract.pdf",
              fileLength: 123_456,
              mediaKey: new Uint8Array([1]),
              directPath: "/stale/path",
            },
          },
        },
      ],
      type: "notify",
    });
    await vi.waitFor(() => expect(published).toHaveLength(2));

    const refreshed = await bridge.reuploadAttachmentSource("DOC1");

    expect(refreshed?.directPath).toBe("/fresh/path");
    expect(refreshed?.url).toBe("https://fresh.invalid");
    // Not degraded to the generic "application/octet-stream" / synthesized "DOC1.bin" defaults
    // extractWaAttachmentSource() falls back to when these fields are absent from the response.
    expect(refreshed?.mimeType).toBe("application/pdf");
    expect(refreshed?.fileName).toBe("contract.pdf");
    expect(refreshed?.sizeBytes).toBe(123_456);
    expect(bridge.resolveAttachmentSource("DOC1")?.directPath).toBe("/fresh/path");
    // Also pins buildReuploadMessageContent's branch selection: a document must be sent back as
    // `documentMessage`, not any of the other three media-type keys.
    expect(updateMediaMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        key: {
          id: "DOC1",
          remoteJid: "1@s.whatsapp.net",
          fromMe: false,
          participant: undefined,
        },
        message: {
          documentMessage: expect.objectContaining({
            mediaKey: new Uint8Array([1]),
            directPath: "/stale/path",
            url: undefined,
            mimetype: "application/pdf",
            fileName: "contract.pdf",
            fileLength: 123_456,
          }),
        },
      }),
    );
  });

  it("reuploadAttachmentSource() returns undefined for a message never seen", async () => {
    const { connection } = makeFakeConnection();
    const bridge = new EventBridge(connection);
    await expect(
      bridge.reuploadAttachmentSource("never-seen"),
    ).resolves.toBeUndefined();
  });

  it("reuploadAttachmentSource() times out and rejects when the device never responds -- Baileys' own updateMediaMessage has no built-in timeout", async () => {
    vi.useFakeTimers();
    try {
      const updateMediaMessage = vi.fn(() => new Promise<WAMessage>(() => {}));
      const { connection, emit } = makeFakeConnection(undefined, updateMediaMessage);
      const { publisher } = makeFakePublisher();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const bridge = new EventBridge(connection, publisher, "/tmp/wa-media");

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "IMG1", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: {
              imageMessage: {
                mimetype: "image/jpeg",
                mediaKey: new Uint8Array([1]),
                directPath: "/stale",
              },
            },
          },
        ],
        type: "notify",
      });
      await flushMicrotasks();

      const reuploading = bridge.reuploadAttachmentSource("IMG1");
      const rejection = expect(reuploading).rejects.toThrow(/timed out/);
      // Advance well past the bridge's own bound (8s) so the timeout side of the race wins
      // instead of updateMediaMessage() (which never settles on its own).
      await vi.advanceTimersByTimeAsync(15_000);
      await rejection;

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("media reupload for IMG1 failed"),
        expect.anything(),
      );
      errorSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
```

- [ ] **Step 2: Run the tests to verify the new ones fail**

Run: `pnpm --filter @parole/whatsapp-adapter test -- eventBridge`
Expected: FAIL — the three new tests fail with "bridge.reuploadAttachmentSource is not a
function". All pre-existing tests in the file still pass.

- [ ] **Step 3: Implement `reuploadAttachmentSource` in `eventBridge.ts`**

Add a new import right after `import { randomUUID } from "node:crypto";` (the first line of the
file):

```ts
import type { WAMessage } from "baileys";
```

Add `type WaMediaType` to the existing `from "./mapping.js"` import list (which currently reads
`classifyPresence, classifyReactionText, extractMessageText, extractWaAttachmentSource,
mapGroupUpdateToChangeType, mapParticipantActionToChangeType, mapWaChatToChat,
mapWaMessageToMessage, type WaAttachmentSource`):

```ts
import {
  classifyPresence,
  classifyReactionText,
  extractMessageText,
  extractWaAttachmentSource,
  mapGroupUpdateToChangeType,
  mapParticipantActionToChangeType,
  mapWaChatToChat,
  mapWaMessageToMessage,
  type WaAttachmentSource,
  type WaMediaType,
} from "./mapping.js";
```

Add a new constant right after the existing `GROUP_METADATA_TIMEOUT_MS` declaration:

```ts
const GROUP_METADATA_TIMEOUT_MS = 8_000;

// Bounds a media reupload request to the phone (EventBridge.reuploadAttachmentSource, below).
// Verified against the installed baileys@7.0.0-rc13 package that Baileys' OWN updateMediaMessage
// has no built-in timeout of its own: its internal wait (lib/Socket/messages-send.js's
// waitForMsgMediaUpdate) is called with no `timeoutMs` argument, and lib/Utils/generics.js's
// promiseTimeout() special-cases a falsy `ms` to skip arming a timer entirely
// (`if (!ms) { return new Promise(promise); }`) -- so an unresponsive device would hang this call
// forever without this bound. Unlike GROUP_METADATA_TIMEOUT_MS, this isn't guarding emit()'s
// shared chain (reuploadAttachmentSource is called directly by WhatsAppBackend.getAttachment(),
// never through emit()), so a slower bound here doesn't risk head-of-line-blocking anything else
// -- picked to match GROUP_METADATA_TIMEOUT_MS anyway, as a reasonable live-socket-round-trip
// budget.
const MEDIA_REUPLOAD_TIMEOUT_MS = 8_000;
```

Add a new interface and a new module-level helper function right after the existing
`toMessageTimestamp` function (before the `export class EventBridge` line):

```ts
// Just the WhatsApp message-key fields Baileys' updateMediaMessage needs to build a retry request
// (encryptMediaRetryRequest reads key.id/remoteJid/fromMe/participant -- verified against the
// installed baileys@7.0.0-rc13 package's lib/Utils/messages-media.js).
interface WaAttachmentMessageKey {
  id: string;
  remoteJid: string;
  fromMe: boolean;
  participant: string | undefined;
}

// Rebuilds just enough of a WAMessage's `message` field for Baileys' updateMediaMessage to act on
// -- verified against the installed baileys@7.0.0-rc13 package's real implementation
// (lib/Socket/messages-send.js's updateMediaMessage): it reads only the matched media
// submessage's `mediaKey`, and writes back `directPath`/`url` on that SAME submessage -- nothing
// else on the message is ever touched. Literal per-branch property names (not a computed
// `{[field]: media}`) so each branch typechecks against WAMessage["message"]'s actual named
// fields directly.
function buildReuploadMessageContent(
  mediaType: WaMediaType,
  media: {
    mediaKey: Uint8Array | undefined;
    directPath: string | undefined;
    url: string | undefined;
    mimetype: string | undefined;
    fileName: string | undefined;
    fileLength: number | undefined;
  },
): NonNullable<WAMessage["message"]> {
  switch (mediaType) {
    case "image":
      return { imageMessage: media };
    case "video":
      return { videoMessage: media };
    case "document":
      return { documentMessage: media };
    case "audio":
      return { audioMessage: media };
  }
}
```

Add a new private field right after the existing `attachmentSources` field declaration:

```ts
  private readonly attachmentSources = new Map<string, WaAttachmentSource>();
  // Keyed by native message id, alongside attachmentSources -- populated at the exact same call
  // site (toMessage(), below) so the two can never disagree about which native ids they know.
  private readonly attachmentMessageKeys = new Map<
    string,
    WaAttachmentMessageKey
  >();
```

Replace the `toMessage` method with:

```ts
  private async toMessage(
    raw: Record<string, unknown>,
    remoteJid: string,
  ): Promise<Message> {
    const key = raw.key;
    const messageTimestamp = toMessageTimestamp(raw.messageTimestamp);
    const participant =
      isRecord(key) && typeof key.participant === "string"
        ? key.participant
        : undefined;
    const nativeMessageId =
      isRecord(key) && typeof key.id === "string" ? key.id : "";
    const fromMe = isRecord(key) && key.fromMe === true;
    const content = isRecord(raw.message) ? raw.message : undefined;
    const source = extractWaAttachmentSource(content, nativeMessageId);
    if (source) {
      this.attachmentSources.set(nativeMessageId, source);
      this.attachmentMessageKeys.set(nativeMessageId, {
        id: nativeMessageId,
        remoteJid,
        fromMe,
        participant,
      });
      await this.cacheAttachment(nativeMessageId, source);
    }
    return mapWaMessageToMessage(
      {
        key: {
          id: nativeMessageId,
          fromMe,
          participant,
        },
        message: content,
        messageTimestamp,
      },
      remoteJid,
    );
  }
```

Add a new public method right after `resolveAttachmentSource`'s closing brace (before the comment
block introducing `flush()`):

```ts
  // Used by WhatsAppBackend.getAttachment() when a download fails because WhatsApp's CDN has
  // expired the media (see media.ts's isExpiredMediaError) -- the one case this adapter
  // previously had no way to recover from (see media.ts's former header comment, and CLAUDE.md's
  // "WhatsApp attachments are resolved lazily" gotcha). Requests a fresh directPath/url from the
  // sender's device over the LIVE socket (Baileys' updateMediaMessage) and re-caches the
  // refreshed source so a later request for the same attachment doesn't need to reupload again.
  // Bounded by MEDIA_REUPLOAD_TIMEOUT_MS -- see its comment for why that bound is mandatory, not
  // defensive paranoia. Returns undefined if this attachment's message key was never seen
  // (mirrors resolveAttachmentSource's contract) -- there is nothing to rebuild a retry request
  // from.
  async reuploadAttachmentSource(
    nativeMessageId: string,
  ): Promise<WaAttachmentSource | undefined> {
    const existing = this.attachmentSources.get(nativeMessageId);
    const key = this.attachmentMessageKeys.get(nativeMessageId);
    if (!existing || !key) {
      return undefined;
    }
    // Carries mimetype/fileName/fileLength through, not just mediaKey/directPath/url --
    // updateMediaMessage() only reads mediaKey and writes directPath/url (see
    // buildReuploadMessageContent's comment), so it never touches these three fields either way.
    // But extractWaAttachmentSource() (below) falls back to a generic mimeType/synthesized
    // fileName/undefined sizeBytes when they're absent from the response -- omitting them here
    // would silently degrade a document reupload's real "contract.pdf"/"application/pdf" to
    // "DOC1.octet-stream"/"application/octet-stream" on every successful reupload, even though
    // nothing about the reupload changed the file's actual name or type.
    const media = {
      mediaKey: existing.mediaKey,
      directPath: existing.directPath,
      url: existing.url,
      mimetype: existing.mimeType,
      fileName: existing.fileName,
      fileLength: existing.sizeBytes,
    };
    try {
      const updated = await Promise.race([
        this.connection.updateMediaMessage({
          key: {
            id: key.id,
            remoteJid: key.remoteJid,
            fromMe: key.fromMe,
            participant: key.participant,
          },
          message: buildReuploadMessageContent(existing.mediaType, media),
        }),
        timeoutAfter(MEDIA_REUPLOAD_TIMEOUT_MS),
      ]);
      const refreshed = extractWaAttachmentSource(
        updated.message ?? undefined,
        nativeMessageId,
      );
      if (!refreshed) {
        throw new Error(
          `whatsapp-adapter: media reupload for ${nativeMessageId} returned no recognizable media content`,
        );
      }
      this.attachmentSources.set(nativeMessageId, refreshed);
      return refreshed;
    } catch (error) {
      // Loud, not silent -- matches every other bounded operation in this file (flush(),
      // describeChat()'s groupMetadata race): a caller (WhatsAppBackend.getAttachment()) still
      // needs to see this rejection to fall back correctly, but it must also be visible in
      // operator-facing logs, not just as a swallowed-by-a-500 HTTP failure.
      // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a failed media reupload.
      console.error(
        `whatsapp-adapter: media reupload for ${nativeMessageId} failed`,
        error,
      );
      throw error;
    }
  }
```

- [ ] **Step 4: Run the tests to verify everything passes**

Run: `pnpm --filter @parole/whatsapp-adapter test -- eventBridge`
Expected: PASS — every test in the file, including the three new ones.

If the object literal passed to `this.connection.updateMediaMessage({...})` or the
`updated.message ?? undefined` read-back don't typecheck cleanly in Step 5, adjust field-level
types to match the real `WAMessage`/`IMessage` shapes — never introduce an `as`-cast. The
`extractWaAttachmentSource(content, nativeMessageId)` call already accepts exactly this
"content typed as `Record<string, unknown>` or narrower" shape elsewhere in this same file
(`toMessage`'s own `content` variable), which is the precedent to match.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/whatsapp-adapter typecheck && pnpm --filter @parole/whatsapp-adapter lint`
Expected: both exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/whatsapp-adapter/src/internal/eventBridge.ts packages/whatsapp-adapter/src/internal/eventBridge.test.ts
git commit -m "feat(whatsapp-adapter): add EventBridge.reuploadAttachmentSource() (SPC-18)"
```

---

### Task 4: Wire the retry into `WhatsAppBackend.getAttachment()`

**Files:**
- Modify: `packages/whatsapp-adapter/src/internal/whatsappBackend.ts`
- Test: `packages/whatsapp-adapter/src/internal/whatsappBackend.test.ts`

**Interfaces:**
- Consumes: `isExpiredMediaError(error: unknown): boolean` (Task 1);
  `EventBridge.reuploadAttachmentSource(nativeMessageId: string): Promise<WaAttachmentSource |
  undefined>` (Task 3).
- Produces: `WhatsAppBackend.getAttachment()`'s updated (retrying) behavior; no new exported
  symbols.

- [ ] **Step 1: Write the failing tests**

Add this new `describe` block inside `packages/whatsapp-adapter/src/internal/whatsappBackend.test.ts`,
as a sibling of the existing `describe("getAttachment() download + cache", ...)` block (i.e.
still inside the outer `describe("WhatsAppBackend", ...)`, right after that block's closing
brace):

```ts
  describe("getAttachment() reupload on expired media (SPC-18)", () => {
    const mediaDirs: string[] = [];
    afterEach(async () => {
      cacheWaAttachment.mockClear();
      await Promise.all(
        mediaDirs
          .splice(0)
          .map((dir) => rm(dir, { recursive: true, force: true })),
      );
    });

    function boomError(statusCode: number): unknown {
      return Object.assign(new Error("Failed to fetch stream"), {
        isBoom: true,
        output: { statusCode },
      });
    }

    it("reuploads expired media once and retries the download, instead of failing outright", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const expiredError = boomError(404);
      cacheWaAttachment
        .mockImplementationOnce(async () => {
          throw expiredError;
        }) // the eager download during message ingestion
        .mockImplementationOnce(async () => {
          throw expiredError;
        }); // getAttachment()'s first (lazy) attempt

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "IMG1", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: {
              imageMessage: {
                mimetype: "image/jpeg",
                mediaKey: new Uint8Array([1]),
                directPath: "/stale",
              },
            },
          },
        ],
        type: "notify",
      });
      await vi.waitFor(() => expect(cacheWaAttachment).toHaveBeenCalledOnce());

      connection.updateMediaMessage = vi.fn(async (message) => ({
        ...message,
        message: {
          imageMessage: {
            mediaKey: new Uint8Array([9]),
            directPath: "/fresh",
            url: "https://fresh.invalid",
          },
        },
      }));

      const result = await backend.getAttachment("whatsapp:att:IMG1");

      expect(result.data.toString()).toBe("fake-bytes");
      expect(connection.updateMediaMessage).toHaveBeenCalledOnce();
      // 1 eager (failed) + 1 lazy first attempt (failed) + 1 lazy retry (succeeded, via the
      // default mock impl that's still active once both mockImplementationOnce calls are spent)
      expect(cacheWaAttachment).toHaveBeenCalledTimes(3);

      errorSpy.mockRestore();
    });

    it("does not attempt reupload for a non-expired-media failure, and propagates it unchanged", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const networkError = new Error("ECONNRESET");
      cacheWaAttachment
        .mockImplementationOnce(async () => {
          throw networkError;
        })
        .mockImplementationOnce(async () => {
          throw networkError;
        });

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "IMG2", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: {
              imageMessage: {
                mimetype: "image/jpeg",
                mediaKey: new Uint8Array([1]),
                directPath: "/stale",
              },
            },
          },
        ],
        type: "notify",
      });
      await vi.waitFor(() => expect(cacheWaAttachment).toHaveBeenCalledOnce());

      connection.updateMediaMessage = vi.fn();

      await expect(backend.getAttachment("whatsapp:att:IMG2")).rejects.toBe(
        networkError,
      );
      expect(connection.updateMediaMessage).not.toHaveBeenCalled();

      errorSpy.mockRestore();
    });

    it("logs when the retried download still fails after a successful reupload", async () => {
      const mediaDir = await mkdtemp(join(tmpdir(), "wa-media-"));
      mediaDirs.push(mediaDir);
      const { connection, emit } = makeFakeConnectionWithEmit();
      const backend = new WhatsAppBackend({ connection, mediaDir });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const expiredError = boomError(404);
      const retryError = new Error("still unreachable");
      cacheWaAttachment
        .mockImplementationOnce(async () => {
          throw expiredError;
        }) // eager
        .mockImplementationOnce(async () => {
          throw expiredError;
        }) // lazy first attempt
        .mockImplementationOnce(async () => {
          throw retryError;
        }); // retry after a successful reupload

      emit("messages.upsert", {
        messages: [
          {
            key: { id: "IMG3", remoteJid: "1@s.whatsapp.net", fromMe: false },
            message: {
              imageMessage: {
                mimetype: "image/jpeg",
                mediaKey: new Uint8Array([1]),
                directPath: "/stale",
              },
            },
          },
        ],
        type: "notify",
      });
      await vi.waitFor(() => expect(cacheWaAttachment).toHaveBeenCalledOnce());

      connection.updateMediaMessage = vi.fn(async (message) => ({
        ...message,
        message: {
          imageMessage: {
            mediaKey: new Uint8Array([9]),
            directPath: "/fresh",
            url: "https://fresh.invalid",
          },
        },
      }));

      await expect(backend.getAttachment("whatsapp:att:IMG3")).rejects.toBe(
        retryError,
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("retry after reupload still failed"),
        retryError,
      );

      errorSpy.mockRestore();
    });
  });
```

- [ ] **Step 2: Run the tests to verify the new ones fail**

Run: `pnpm --filter @parole/whatsapp-adapter test -- whatsappBackend`
Expected: FAIL — the first and third new tests fail (nothing retries yet, so
`backend.getAttachment(...)` rejects with the original error instead of resolving, or instead of
rejecting with the distinctly-named `retryError` and logging the "retry after reupload still
failed" message). The second may already superficially pass by accident of current behavior, but
re-verify it once Task 4 lands to ensure it stays green for the right reason — the retry path
being correctly skipped, not merely absent. All pre-existing tests in the file still pass.

- [ ] **Step 3: Implement the retry in `whatsappBackend.ts`**

Replace the imports block at the top of `packages/whatsapp-adapter/src/internal/whatsappBackend.ts`
with:

```ts
import { randomUUID } from "node:crypto";
import { basename, extname, resolve } from "node:path";
import {
  type AdapterCapabilities,
  type AmqpPublisher,
  type Chat,
  type Message,
  makeMessageId,
  makeParticipantId,
  NotSupportedError,
  type SendMessageRequest,
  ValidationError,
} from "@parole/standard";
import type { Backend, HistoryOptions, HistoryPage } from "./backend.js";
import { EventBridge } from "./eventBridge.js";
import {
  cachedAttachmentPath,
  cacheWaAttachment,
  isExpiredMediaError,
} from "./media.js";
import type { WaAttachmentSource } from "./mapping.js";
import type { WhatsAppConnection } from "./socket.js";
```

Replace the `getAttachment` method with:

```ts
  async getAttachment(
    attachmentId: string,
  ): Promise<{ data: Buffer; mimeType: string; filename: string }> {
    const match = ATTACHMENT_ID_PATTERN.exec(attachmentId);
    if (!match?.[1]) {
      throw new ValidationError(
        "whatsapp",
        `Invalid attachmentId: ${attachmentId}`,
      );
    }
    const nativeMessageId = decodeURIComponent(match[1]);
    const source = this.bridge.resolveAttachmentSource(nativeMessageId);
    if (!source) {
      throw new ValidationError(
        "whatsapp",
        `Unknown attachment, or its message hasn't been seen yet: ${attachmentId}`,
      );
    }
    // The cached file's path is keyed by the native message id (encodeURIComponent'd — never a "../"
    // traversal vector), the same convention EventBridge's eager download writes through, so both
    // paths always agree on where the bytes live.
    const cachedPath = cachedAttachmentPath(this.mediaDir, nativeMessageId);
    const { readFile } = await import("node:fs/promises");
    const cached = await readFile(cachedPath).catch(() => null);
    if (cached) {
      return {
        data: cached,
        mimeType: source.mimeType,
        filename: source.fileName,
      };
    }
    return this.downloadAttachment(nativeMessageId, source);
  }

  // Split out of getAttachment() so the reupload retry (SPC-18) below can call back into the same
  // download-and-cache logic with a refreshed source, without duplicating it.
  private async downloadAttachment(
    nativeMessageId: string,
    source: WaAttachmentSource,
  ): Promise<{ data: Buffer; mimeType: string; filename: string }> {
    try {
      const data = await cacheWaAttachment(
        nativeMessageId,
        source,
        this.mediaDir,
      );
      return { data, mimeType: source.mimeType, filename: source.fileName };
    } catch (error) {
      // Only WhatsApp's CDN having expired this media is worth a reupload attempt -- any other
      // failure (a network blip, a malformed response) propagates unchanged, same as before this
      // ticket. See media.ts's isExpiredMediaError for exactly which failures qualify, and why.
      if (!isExpiredMediaError(error)) {
        throw error;
      }
      const refreshed =
        await this.bridge.reuploadAttachmentSource(nativeMessageId);
      if (!refreshed) {
        // No message key on file to rebuild a retry request from (shouldn't happen in practice --
        // resolveAttachmentSource() already found a source above, and EventBridge always
        // populates both caches together -- but there is nothing more this call can do about it).
        // Surface the original download failure, not a confusing new one.
        throw error;
      }
      try {
        const data = await cacheWaAttachment(
          nativeMessageId,
          refreshed,
          this.mediaDir,
        );
        return {
          data,
          mimeType: refreshed.mimeType,
          filename: refreshed.fileName,
        };
      } catch (retryError) {
        // Loud, not silent: this adapter's server.ts only logs a thrown MessagingError (its
        // onError handler re-throws anything else for Hono's default handling, which does not
        // log) -- without this, a reupload that succeeded but still failed to download afterward
        // (e.g. a transient network blip right after the retry) would be completely invisible to
        // an operator, indistinguishable from every other silently-swallowed 500.
        // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink for a failed post-reupload retry.
        console.error(
          `whatsapp-adapter: getAttachment() retry after reupload still failed for ${nativeMessageId}`,
          retryError,
        );
        throw retryError;
      }
    }
  }
```

- [ ] **Step 4: Run the tests to verify everything passes**

Run: `pnpm --filter @parole/whatsapp-adapter test -- whatsappBackend`
Expected: PASS — every test in the file, including the three new ones.

- [ ] **Step 5: Typecheck and lint**

Run: `pnpm --filter @parole/whatsapp-adapter typecheck && pnpm --filter @parole/whatsapp-adapter lint`
Expected: both exit 0.

- [ ] **Step 6: Run the full package test suite**

Run: `pnpm --filter @parole/whatsapp-adapter test`
Expected: PASS — every test file in the package (confirms Tasks 1-4 compose correctly together).

- [ ] **Step 7: Commit**

```bash
git add packages/whatsapp-adapter/src/internal/whatsappBackend.ts packages/whatsapp-adapter/src/internal/whatsappBackend.test.ts
git commit -m "feat(whatsapp-adapter): retry getAttachment() once via reupload on expired media (SPC-18)"
```

---

### Task 5: Update CLAUDE.md's stale "WhatsApp attachments are resolved lazily" gotcha

**Files:**
- Modify: `CLAUDE.md`

**Interfaces:**
- Consumes: nothing code-level — documents Tasks 1-4's shipped behavior.
- Produces: nothing code-level.

- [ ] **Step 1: Replace the stale gotcha**

Find this existing bullet in CLAUDE.md's `## Gotchas` section:

```markdown
- **WhatsApp attachments are resolved lazily, not persisted eagerly.** `EventBridge` caches each
  attachment's `{mediaKey, directPath, url}` in memory (keyed by the WhatsApp message's own native
  id) as messages arrive; `WhatsAppBackend.getAttachment()` downloads via Baileys'
  `downloadContentFromMessage` (`internal/media.ts`) only on first request, then write-throughs to
  `mediaDir` so a repeat call doesn't re-download. No support for Baileys' reupload-on-expired-media
  flow (needs a live socket) — a `getAttachment()` call for sufficiently old media can fail.
```

Replace it with:

```markdown
- **WhatsApp attachments are resolved lazily, not persisted eagerly — and expired media now
  self-heals via reupload (SPC-18).** `EventBridge` caches each attachment's `{mediaKey,
  directPath, url}` in memory (keyed by the WhatsApp message's own native id) as messages arrive;
  `WhatsAppBackend.getAttachment()` downloads via Baileys' `downloadContentFromMessage`
  (`internal/media.ts`) only on first request, then write-throughs to `mediaDir` so a repeat call
  doesn't re-download. When WhatsApp's CDN has since expired that media
  (`downloadContentFromMessage` throwing a `@hapi/boom` Boom whose `output.statusCode` is 404 or
  410 — `media.ts`'s `isExpiredMediaError`), `getAttachment()` now requests a fresh reupload over
  the LIVE socket before giving up (`EventBridge.reuploadAttachmentSource()`, backed by Baileys'
  `updateMediaMessage`) — the one case this adapter previously had no way to recover from. Two
  things verified directly against the installed `baileys@7.0.0-rc13` package shaped this: (1)
  Baileys' own README-recommended wiring for this (`downloadMediaMessage(...,
  {reuploadRequest: sock.updateMediaMessage})`) never actually fires in this version — its trigger
  checks `error.status`, but the real thrown error only ever sets `error.output.statusCode` — so
  this adapter detects the failure itself rather than delegating to that helper; (2)
  `updateMediaMessage` has no built-in timeout of its own (`lib/Utils/generics.js`'s
  `promiseTimeout` skips arming a timer when called with no `ms`, which is exactly how
  `updateMediaMessage` calls it) — an unresponsive device would hang the request forever without
  `eventBridge.ts`'s own `MEDIA_REUPLOAD_TIMEOUT_MS` bound. Scoped to `getAttachment()`'s lazy
  path only — the eager on-receipt download isn't extended, since freshly-arrived media cannot
  plausibly already be expired.
```

- [ ] **Step 2: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: update CLAUDE.md for SPC-18's media reupload support"
```

---
