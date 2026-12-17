import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb, runMigrations } from "./db.js";
import { applyStandardEvent } from "./ingestion/upsert.js";
import { attachments, chats, messages, reactions, receipts } from "./schema.js";

// Manual integration test, deliberately excluded from `pnpm test`/CI — it opens a REAL Postgres
// connection and can only be verified by hand, against the `docker compose up -d postgres` from
// Task 14. Run it with the `test:manual` script, which sets VITEST_MANUAL=1 to drop
// vitest.config.ts's **/*.manual.test.ts exclusion:
//
//   docker compose up -d postgres
//   MANUAL_DATABASE_URL=postgres://openmsg:openmsg@localhost:5432/openmsg \
//     pnpm --filter @parole/aggregator run test:manual src/internal/postgres.manual.test.ts
//
// `exec vitest run <this file>` does NOT work and never did: a config `exclude` beats a CLI
// filename filter, so it matches zero test files and exits having run nothing at all. Nor does
// omitting MANUAL_DATABASE_URL — the describe.skipIf below then no-ops the whole suite, silently.
// Both failure modes look exactly like a pass, which is worth knowing about a file whose entire
// job is to be the safety net that a mocked `pg` pool structurally cannot be (SPC-27).
const DATABASE_URL = process.env.MANUAL_DATABASE_URL;

// Manual tests always run from source (never bundled by tsup), so this file's own location is a
// stable, correct anchor for the migrations folder -- unlike server.ts, which has to account for
// tsup inlining it into dist/server.js (see server.ts's own migrationsFolder comment).
const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../drizzle",
);

describe.skipIf(!DATABASE_URL)("Postgres (manual)", () => {
  it("runMigrations creates every table and is idempotent on a second run", async () => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    await runMigrations(db, migrationsFolder);
    const result = await db.execute<{ table_name: string }>(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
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
      expect(names).toContain(table);
    }
    await db.$client.end();
  });

  // Row ids are suffixed per-test so repeated manual runs against the same database don't collide.
  const deps = (db: ReturnType<typeof createDb>) => ({
    db,
    // No test below carries an attachment, so neither of these is ever reached. They throw rather
    // than no-op so that a future attachment-carrying test fails loudly instead of silently
    // passing against a stub.
    s3: {
      upload: () => Promise.reject(new Error("unexpected S3 upload")),
      fetch: () => Promise.reject(new Error("unexpected S3 fetch")),
      delete: () => Promise.reject(new Error("unexpected S3 delete")),
    },
    fetchAttachmentBytes: () =>
      Promise.reject(new Error("unexpected attachment fetch")),
  });

  // Ids are Zod-branded, so plain literals need `as never` -- the same convention upsert.test.ts:76
  // already uses. Participant ids are <platform>:<handle|jid>:<native>; there is no :participant:
  // segment.
  const senderFor = (platform: string) =>
    (platform === "imessage"
      ? "imessage:handle:+15550001111"
      : "whatsapp:jid:1@s.whatsapp.net") as never;

  const messageCreated = (platform: string, chatId: string, id: string) => ({
    eventId: `e-${id}`,
    platform,
    occurredAt: "2026-07-13T00:00:00.000Z",
    type: "message.created" as const,
    chatId: chatId as never,
    message: {
      kind: "regular" as const,
      mentions: [],
      id: id as never,
      chatId: chatId as never,
      senderId: senderFor(platform),
      text: "hi",
      attachments: [],
      sentAt: "2026-07-13T00:00:00.000Z",
      platform,
    },
  });

  const chatUpserted = (platform: string, chatId: string, name?: string) => ({
    eventId: `e-chat-${chatId}`,
    platform,
    occurredAt: "2026-07-13T00:00:00.000Z",
    type: "chat.upserted" as const,
    chatId: chatId as never,
    chat: {
      kind: "dm" as const,
      id: chatId as never,
      name,
      isGroup: false as const,
      participantIds: [],
    },
  });

  // Task 13 (SPC-27): ensureChat now inserts a placeholder chats row before the message, so this
  // no longer violates messages_chat_id_chats_id_fkey -- the FK is satisfied by the placeholder,
  // and the message persists. This is the real-Postgres assertion that a broken publish-order
  // guarantee (a second consumer, a sharded queue, an out-of-order redelivery) degrades into a
  // briefly-unnamed chat instead of a permanent FK-violation stall; it cannot be written against a
  // mocked pool, which never has real FK constraints to violate in the first place.
  it.each([
    ["whatsapp", "whatsapp:chat:fk1@s.whatsapp.net", "whatsapp:msg:fk1"],
    ["imessage", "imessage:chat:9001", "imessage:msg:fk2"],
  ])("%s: message.created for an unannounced chat succeeds, creating a placeholder chats row", async (platform, chatId, messageId) => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    await expect(
      applyStandardEvent(deps(db), messageCreated(platform, chatId, messageId)),
    ).resolves.toBeUndefined();

    const chatRows = await db.select().from(chats).where(eq(chats.id, chatId));
    const msgRows = await db
      .select()
      .from(messages)
      .where(eq(messages.id, messageId));
    expect(chatRows).toHaveLength(1);
    // The placeholder is deliberately minimal and wrong-but-harmless (see ensureChat's own
    // comment in upsert.ts): no name, not a group, since no chat.upserted ever announced it.
    expect(chatRows[0]?.name).toBeNull();
    expect(chatRows[0]?.isGroup).toBe(false);
    expect(msgRows).toHaveLength(1);
    await db.$client.end();
  });

  it.each([
    ["whatsapp", "whatsapp:chat:ok1@s.whatsapp.net", "whatsapp:msg:ok1"],
    ["imessage", "imessage:chat:9002", "imessage:msg:ok2"],
  ])("%s: chat.upserted then message.created lands both rows", async (platform, chatId, messageId) => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    await applyStandardEvent(deps(db), chatUpserted(platform, chatId, "Named"));
    await applyStandardEvent(
      deps(db),
      messageCreated(platform, chatId, messageId),
    );

    const chatRows = await db.select().from(chats).where(eq(chats.id, chatId));
    const msgRows = await db
      .select()
      .from(messages)
      .where(eq(messages.id, messageId));
    expect(chatRows).toHaveLength(1);
    expect(chatRows[0]?.name).toBe("Named");
    expect(msgRows).toHaveLength(1);
    await db.$client.end();
  });

  // ---------------------------------------------------------------------------------------------
  // SPC-27, part 2: reactions and receipts carry TWO foreign keys each (message_id → messages(id)
  // AND participant_id → participants(id)). Neither handler used to satisfy either one, so both
  // threw a real FK violation → nack-with-requeue → at prefetch(1) with no DLX, the queue stalls
  // forever. Each case below is a NORMAL occurrence, not an edge case, because the aggregator has
  // no backfill: it only ever sees events from whenever an adapter started publishing onward.
  //
  // These can only be caught here. The unit tests mock `pg`, and a mocked pool has no FK
  // constraints to violate in the first place — it will happily "insert" a reaction referencing a
  // message that does not exist and report success.
  // ---------------------------------------------------------------------------------------------

  const reactionAdded = (messageId: string, participantId: string) => ({
    eventId: `e-rx-${messageId}-${participantId}`,
    platform: "imessage",
    occurredAt: "2026-07-13T00:00:00.000Z",
    type: "reaction.added" as const,
    chatId: "imessage:chat:9100" as never,
    messageId: messageId as never,
    participantId: participantId as never,
    reaction: "love",
    reactedAt: "2026-07-13T00:00:00.000Z",
  });

  const receiptDelivered = (messageId: string, participantId: string) => ({
    eventId: `e-rc-${messageId}-${participantId}`,
    platform: "imessage",
    occurredAt: "2026-07-13T00:00:00.000Z",
    type: "receipt.delivered" as const,
    chatId: "imessage:chat:9100" as never,
    messageId: messageId as never,
    participantId: participantId as never,
    deliveredAt: "2026-07-13T00:00:00.000Z",
  });

  // The iMessage tapback-on-a-pre-cursor-message case. Watcher's five cursors start at chat.db's
  // tip, so every message that already existed is unknown to the aggregator forever. A tapback on
  // one throws when the message is missing (SPC-16) — the queue consumer's bounded retry gives the
  // real message a ~2.5 minute window to arrive before giving up and dead-lettering.
  it("reaction.added for an unknown message throws, so the queue consumer's bounded retry (SPC-16) can attach it once the message arrives", async () => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    const messageId = "imessage:msg:ghost-rx";
    const participantId = "imessage:handle:+15550009999";
    await expect(
      applyStandardEvent(deps(db), reactionAdded(messageId, participantId)),
    ).rejects.toThrow(
      "reaction.added references unknown message imessage:msg:ghost-rx",
    );
    const rows = await db
      .select()
      .from(reactions)
      .where(eq(reactions.messageId, messageId));
    expect(rows).toHaveLength(0);
    await db.$client.end();
  });

  // The WhatsApp-DM case: mapWaChatToChat returns participantIds: [] for non-groups, so a DM's
  // chat.upserted inserts no participants at all. The contact reads the message before ever
  // replying → a receipt naming a participant with no row → receipts_participant_id_fkey.
  // And the iMessage-group case: watcher.ts resolves a group receipt's participant to the literal
  // "unknown" (chat.db has no per-participant receipt table), i.e. `imessage:handle:unknown`, a
  // participant nothing will EVER insert. That one was a guaranteed permanent stall on the first
  // receipt.delivered for any message sent to any iMessage group.
  it("receipt.delivered for an unknown participant lands, auto-creating the participant", async () => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    const chatId = "imessage:chat:9100";
    const messageId = "imessage:msg:rc1";
    const participantId = "imessage:handle:unknown";
    await applyStandardEvent(
      deps(db),
      messageCreated("imessage", chatId, messageId),
    );
    await expect(
      applyStandardEvent(deps(db), receiptDelivered(messageId, participantId)),
    ).resolves.toBeUndefined();
    const rows = await db
      .select()
      .from(receipts)
      .where(eq(receipts.messageId, messageId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.participantId).toBe(participantId);
    expect(rows[0]?.kind).toBe("delivered");
    await db.$client.end();
  });

  // Same, for the reactions table's participant FK: a known message, a reactor we've never seen.
  it("reaction.added for an unknown participant lands, auto-creating the participant", async () => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    const chatId = "imessage:chat:9100";
    const messageId = "imessage:msg:rx2";
    const participantId = "imessage:handle:+15550008888";
    await applyStandardEvent(
      deps(db),
      messageCreated("imessage", chatId, messageId),
    );
    await expect(
      applyStandardEvent(deps(db), reactionAdded(messageId, participantId)),
    ).resolves.toBeUndefined();
    const rows = await db
      .select()
      .from(reactions)
      .where(eq(reactions.messageId, messageId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.participantId).toBe(participantId);
    expect(rows[0]?.reaction).toBe("love");
    await db.$client.end();
  });

  // The message FK on receipts, mirroring the reaction case above: a receipt for a message the
  // aggregator never ingested throws (SPC-16) — the queue consumer's bounded retry gives the
  // real message a ~2.5 minute window to arrive before giving up and dead-lettering.
  it("receipt.delivered for an unknown message throws, so the queue consumer's bounded retry (SPC-16) can attach it once the message arrives", async () => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    const messageId = "imessage:msg:ghost-rc";
    const participantId = "imessage:handle:unknown";
    await expect(
      applyStandardEvent(deps(db), receiptDelivered(messageId, participantId)),
    ).rejects.toThrow(
      "receipt.delivered references unknown message imessage:msg:ghost-rc",
    );
    const rows = await db
      .select()
      .from(receipts)
      .where(eq(receipts.messageId, messageId));
    expect(rows).toHaveLength(0);
    await db.$client.end();
  });

  // Adapters re-announce chats after every restart with no name (WhatsApp's history sync is
  // pairing-only and never re-runs), so a bare `excluded.name` would blank names on every reboot.
  it("a nameless re-announce does not blank an existing chat name", async () => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    const chatId = "whatsapp:chat:name1@s.whatsapp.net";
    await applyStandardEvent(
      deps(db),
      chatUpserted("whatsapp", chatId, "Real Name"),
    );
    await applyStandardEvent(
      deps(db),
      chatUpserted("whatsapp", chatId, undefined),
    );
    const rows = await db.select().from(chats).where(eq(chats.id, chatId));
    expect(rows[0]?.name).toBe("Real Name");
    await db.$client.end();
  });

  // SPC-24's skip check, against the real column rather than a mocked row. The unit test decides
  // what happens for a given s3_key value; only this one decides that a first ingest actually
  // WRITES an s3_key a second ingest can read back -- the `update ... set s3_key = $1, s3_uploaded_at
  // = now()` reaching the right row, and the redelivery's `select "s3_key" ... limit 1` seeing it.
  // A mocked pool answers whatever the test told it to and so can never disagree with the schema.
  it("a redelivered message.created does not re-fetch or re-upload an attachment already in S3 (SPC-24)", async () => {
    const db = createDb(DATABASE_URL as string);
    await runMigrations(db, migrationsFolder);
    // Unique per run, unlike every other id in this file: those tests are idempotent, but this one
    // asserts on what a FIRST ingest does, so a leftover row from an earlier manual run would make
    // the second execution start already-skipped and fail on `fetched === 1`.
    const runId = Date.now().toString(36);
    const chatId = `whatsapp:chat:att-${runId}@s.whatsapp.net`;
    const messageId = `whatsapp:msg:att-${runId}`;
    const attachmentId = `whatsapp:att:att-${runId}`;
    let fetched = 0;
    let uploaded = 0;
    const attachmentDeps = {
      db,
      s3: {
        upload: async () => {
          uploaded += 1;
        },
        fetch: () => Promise.reject(new Error("unexpected S3 fetch")),
        delete: () => Promise.reject(new Error("unexpected S3 delete")),
      },
      fetchAttachmentBytes: async () => {
        fetched += 1;
        return {
          data: Buffer.from("bytes"),
          mimeType: "image/jpeg",
          filename: "IMG1.jpeg",
        };
      },
    };
    const event = {
      ...messageCreated("whatsapp", chatId, messageId),
      message: {
        ...messageCreated("whatsapp", chatId, messageId).message,
        attachments: [
          {
            id: attachmentId as never,
            filename: "IMG1.jpeg",
            mimeType: "image/jpeg",
            sizeBytes: 5,
          },
        ],
      },
    };

    await applyStandardEvent(attachmentDeps, event);
    expect(fetched).toBe(1);
    expect(uploaded).toBe(1);
    const [afterFirst] = await db
      .select()
      .from(attachments)
      .where(eq(attachments.id, attachmentId));
    expect(afterFirst?.s3Key).toBe(attachmentId);

    // The redelivery. Everything else in upsertMessage still runs (idempotent upserts); only the
    // attachment's fetch+upload is skipped.
    await applyStandardEvent(attachmentDeps, event);
    expect(fetched).toBe(1);
    expect(uploaded).toBe(1);
    await db.$client.end();
  });
});
