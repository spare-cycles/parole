import {
  NotFoundError,
  type StandardEvent,
  StandardEvent as StandardEventSchema,
} from "@parole/standard";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AggregatorBackend } from "./aggregatorBackend.js";
import type { Db } from "./db.js";
import { applyStandardEvent, type UpsertDeps } from "./ingestion/upsert.js";
import { createTestDb, migrationStatements } from "./pgliteTestDb.js";

// Spec §10, cases 16-23 and 25, against a REAL Postgres (PGlite): foreign keys, CHECK constraints
// and row-value comparisons all bite here, which a mocked `pg` pool structurally cannot show.

const T0 = "2026-07-11T12:00:00.000Z";
const ws = "slack:ws:T1";
const chat = "slack:chat:C1";
const user = "slack:user:U1";
const thread = "slack:thread:C1-1";
const rootMsg = "slack:msg:C1-1";

const asDb = (value: unknown) => value as Db;

let db: Db;
let s3Objects: Map<string, Buffer>;
let deps: UpsertDeps;
let backend: AggregatorBackend;

function ev(fields: Record<string, unknown>): StandardEvent {
  return StandardEventSchema.parse({
    eventId: "e",
    platform: "slack",
    occurredAt: T0,
    ...fields,
  });
}

const access = {
  state: "active",
  canSend: true,
  canSendInThreads: true,
  canReadHistory: true,
  canCreateThread: true,
};

const workspaceUpserted = () =>
  ev({
    type: "workspace.upserted",
    workspace: { id: ws, platform: "slack", name: "acme" },
  });
const channelUpserted = (id = chat) =>
  ev({
    type: "chat.upserted",
    chatId: id,
    chat: {
      kind: "channel",
      id,
      isGroup: true,
      participantIds: [],
      name: "general",
      workspaceId: ws,
      platformKind: "public_channel",
      visibility: "public",
      archived: false,
      posting: { mode: "messages" },
      access,
    },
  });

function message(
  id: string,
  sentAt: string,
  extra: Record<string, unknown> = {},
) {
  return ev({
    type: "message.created",
    chatId: chat,
    message: {
      kind: "regular",
      id,
      chatId: chat,
      senderId: user,
      text: `text ${id}`,
      attachments: [],
      mentions: [],
      sentAt,
      platform: "slack",
      ...extra,
    },
  });
}
const inThread = (alsoInChannel = false) => ({
  thread: { id: thread, alsoInChannel },
});
const replyChain = () =>
  ev({
    type: "thread.upserted",
    thread: {
      kind: "reply_chain",
      id: thread,
      chatId: chat,
      rootMessageId: rootMsg,
    },
  });

async function ingest(...events: StandardEvent[]) {
  for (const event of events) {
    await applyStandardEvent(deps, event);
  }
}
const count = async (table: string) =>
  Number(
    (await db.execute(sql.raw(`select count(*)::int as n from ${table}`)))
      .rows[0]?.n,
  );
async function seedChannel() {
  await ingest(workspaceUpserted(), channelUpserted());
}

beforeEach(async () => {
  db = asDb((await createTestDb()).db);
  s3Objects = new Map();
  deps = {
    db,
    s3: {
      upload: vi.fn(
        async (key: string, data: Buffer) => void s3Objects.set(key, data),
      ),
      fetch: vi.fn(async () => null),
      delete: vi.fn(async (key: string) => void s3Objects.delete(key)),
    },
    fetchAttachmentBytes: vi.fn(async () => ({
      data: Buffer.from("bytes"),
      mimeType: "image/png",
      filename: "a.png",
    })),
  };
  backend = new AggregatorBackend({ db, s3: deps.s3, routes: [] });
});

describe("case 16: a reply that beats its thread and its root", () => {
  it("is stored behind a placeholder thread, served by history, 404 until announced, then heals", async () => {
    await seedChannel();
    await ingest(
      message("slack:msg:C1-2", "2026-07-11T12:00:02.000Z", inThread()),
    );

    await expect(backend.getThread(thread)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect((await backend.listThreads(chat)).threads).toEqual([]);
    expect((await backend.history(chat)).messages.map((m) => m.id)).toEqual([
      "slack:msg:C1-2",
    ]);
    expect(
      (await backend.threadHistory(thread)).messages.map((m) => m.id),
    ).toEqual(["slack:msg:C1-2"]);

    await ingest(replyChain(), message(rootMsg, "2026-07-11T12:00:01.000Z"));
    const view = await backend.getThread(thread);
    expect(view.thread).toMatchObject({
      kind: "reply_chain",
      rootMessageId: rootMsg,
      replyCount: 1,
    });
    expect(view.root?.id).toBe(rootMsg);
    const root = (await backend.history(chat)).messages.find(
      (m) => m.id === rootMsg,
    );
    expect(root).toMatchObject({
      replies: { count: 1, lastReplyAt: "2026-07-11T12:00:02.000Z" },
    });
  });
});

describe("case 17: scope", () => {
  it("all returns replies; top returns roots and alsoInChannel replies only", async () => {
    await seedChannel();
    await ingest(
      replyChain(),
      message(rootMsg, "2026-07-11T12:00:01.000Z"),
      message("slack:msg:C1-2", "2026-07-11T12:00:02.000Z", inThread(false)),
      message("slack:msg:C1-3", "2026-07-11T12:00:03.000Z", inThread(true)),
    );
    const ids = async (scope?: "all" | "top") =>
      (await backend.history(chat, { scope })).messages.map((m) => m.id);
    expect(await ids()).toEqual([rootMsg, "slack:msg:C1-2", "slack:msg:C1-3"]);
    expect(await ids("all")).toEqual([
      rootMsg,
      "slack:msg:C1-2",
      "slack:msg:C1-3",
    ]);
    expect(await ids("top")).toEqual([rootMsg, "slack:msg:C1-3"]);
  });
});

describe("case 18: GET /threads/{id} roots, and history never repeats the root", () => {
  it("returns the root for each placement", async () => {
    await seedChannel();
    await ingest(replyChain(), message(rootMsg, "2026-07-11T12:00:01.000Z"));
    expect((await backend.getThread(thread)).root?.id).toBe(rootMsg);

    const forum = "discord:thread:9";
    const forumRoot = "discord:msg:9";
    await ingest(
      ev({
        type: "thread.upserted",
        platform: "discord",
        thread: {
          kind: "named",
          id: forum,
          chatId: chat,
          title: "post",
          visibility: "public",
          archive: { state: "open" },
          locked: false,
          createdAt: T0,
          root: { placement: "thread", messageId: forumRoot, tags: ["bug"] },
        },
      }),
      ev({
        type: "message.created",
        chatId: chat,
        message: {
          kind: "regular",
          id: forumRoot,
          chatId: chat,
          senderId: user,
          text: "post body",
          attachments: [],
          mentions: [],
          sentAt: "2026-07-11T12:00:05.000Z",
          platform: "discord",
          thread: { id: forum, alsoInChannel: false },
        },
      }),
      ev({
        type: "message.created",
        chatId: chat,
        message: {
          kind: "regular",
          id: "discord:msg:10",
          chatId: chat,
          senderId: user,
          text: "reply",
          attachments: [],
          mentions: [],
          sentAt: "2026-07-11T12:00:06.000Z",
          platform: "discord",
          thread: { id: forum, alsoInChannel: false },
        },
      }),
    );
    expect((await backend.getThread(forum)).root?.id).toBe(forumRoot);
    expect(
      (await backend.threadHistory(forum)).messages.map((m) => m.id),
    ).toEqual(["discord:msg:10"]);

    const standalone = "discord:thread:11";
    await ingest(
      ev({
        type: "thread.upserted",
        platform: "discord",
        thread: {
          kind: "named",
          id: standalone,
          chatId: chat,
          title: "alone",
          visibility: "public",
          archive: { state: "open" },
          locked: false,
          createdAt: T0,
          root: { placement: "none" },
        },
      }),
    );
    expect((await backend.getThread(standalone)).root).toBeNull();
  });

  it("does not repeat a reply_chain root in the thread's history", async () => {
    await seedChannel();
    await ingest(
      replyChain(),
      message(rootMsg, "2026-07-11T12:00:01.000Z"),
      message("slack:msg:C1-2", "2026-07-11T12:00:02.000Z", inThread()),
    );
    expect(
      (await backend.threadHistory(thread)).messages.map((m) => m.id),
    ).toEqual(["slack:msg:C1-2"]);
  });
});

describe("case 19: keyset cursor", () => {
  it("returns both messages that share a sent_at across a page boundary", async () => {
    await seedChannel();
    const same = "2026-07-11T12:00:01.000Z";
    await ingest(
      message("slack:msg:a", same),
      message("slack:msg:b", same),
      message("slack:msg:c", same),
    );
    const first = await backend.history(chat, { limit: 2 });
    expect(first.messages.map((m) => m.id)).toEqual([
      "slack:msg:a",
      "slack:msg:b",
    ]);
    const second = await backend.history(chat, {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.messages.map((m) => m.id)).toEqual(["slack:msg:c"]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("still accepts an old ISO-only cursor, strictly after that instant", async () => {
    await seedChannel();
    await ingest(
      message("slack:msg:a", "2026-07-11T12:00:01.000Z"),
      message("slack:msg:b", "2026-07-11T12:00:02.000Z"),
    );
    const page = await backend.history(chat, {
      cursor: "2026-07-11T12:00:01.000Z",
    });
    expect(page.messages.map((m) => m.id)).toEqual(["slack:msg:b"]);
  });

  it("answers a malformed cursor with a ValidationError, not a database error", async () => {
    await seedChannel();
    await expect(
      backend.history(chat, { cursor: "yesterday" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("case 20: message.deleted tombstones", () => {
  async function seedWithAttachmentAndReactions() {
    await seedChannel();
    await ingest(
      replyChain(),
      message(rootMsg, "2026-07-11T12:00:01.000Z", {
        attachments: [
          { id: "slack:att:F1", filename: "a.png", mimeType: "image/png" },
        ],
      }),
      message("slack:msg:C1-2", "2026-07-11T12:00:02.000Z", inThread()),
      ev({
        type: "reaction.added",
        chatId: chat,
        messageId: rootMsg,
        participantId: user,
        reaction: "tada",
        reactedAt: T0,
      }),
      ev({
        type: "receipt.read",
        chatId: chat,
        messageId: rootMsg,
        participantId: user,
        readAt: T0,
      }),
    );
    expect(s3Objects.has("slack:att:F1")).toBe(true);
  }
  const del = () =>
    ev({
      type: "message.deleted",
      chatId: chat,
      messageId: rootMsg,
      deletedAt: "2026-07-11T13:00:00.000Z",
    });

  it("removes attachments, S3 objects, reactions and receipts and keeps a tombstone", async () => {
    await seedWithAttachmentAndReactions();
    await ingest(del());
    expect(s3Objects.size).toBe(0);
    expect(await count("attachments")).toBe(0);
    expect(await count("reactions")).toBe(0);
    expect(await count("receipts")).toBe(0);
    const tombstones = (
      await backend.history(chat, { includeDeleted: true })
    ).messages.filter((m) => m.kind === "deleted");
    expect(tombstones).toEqual([
      {
        kind: "deleted",
        id: rootMsg,
        chatId: chat,
        sentAt: "2026-07-11T12:00:01.000Z",
        platform: "slack",
        deletedAt: "2026-07-11T13:00:00.000Z",
      },
    ]);
  });

  it("is omitted by default history, returned with includeDeleted and as the thread's root, and the replies stay", async () => {
    await seedWithAttachmentAndReactions();
    await ingest(del());
    expect((await backend.history(chat)).messages.map((m) => m.id)).toEqual([
      "slack:msg:C1-2",
    ]);
    expect(
      (await backend.history(chat, { includeDeleted: true })).messages.map(
        (m) => m.id,
      ),
    ).toEqual([rootMsg, "slack:msg:C1-2"]);
    const view = await backend.getThread(thread);
    expect(view.root).toMatchObject({ kind: "deleted", id: rootMsg });
    expect(
      (await backend.threadHistory(thread)).messages.map((m) => m.id),
    ).toEqual(["slack:msg:C1-2"]);
  });

  it("is never a search result, and a redelivered message.created does not resurrect it", async () => {
    await seedWithAttachmentAndReactions();
    await ingest(del());
    expect((await backend.search("text")).messages.map((m) => m.id)).toEqual([
      "slack:msg:C1-2",
    ]);
    await ingest(
      message(rootMsg, "2026-07-11T12:00:01.000Z", {
        attachments: [
          { id: "slack:att:F1", filename: "a.png", mimeType: "image/png" },
        ],
      }),
    );
    expect(await count("attachments")).toBe(0);
    expect(
      (await backend.history(chat, { includeDeleted: true })).messages[0]?.kind,
    ).toBe("deleted");
  });
});

describe("case 21: thread.deleted", () => {
  it("removes the thread's messages and S3 objects and leaves no tombstone", async () => {
    await seedChannel();
    await ingest(
      replyChain(),
      message(rootMsg, "2026-07-11T12:00:01.000Z"),
      message("slack:msg:C1-2", "2026-07-11T12:00:02.000Z", {
        ...inThread(),
        attachments: [
          { id: "slack:att:F2", filename: "b.png", mimeType: "image/png" },
        ],
      }),
    );
    await ingest(
      ev({
        type: "thread.deleted",
        chatId: chat,
        threadId: thread,
        deletedAt: T0,
      }),
    );
    expect(s3Objects.size).toBe(0);
    expect(await count("threads")).toBe(0);
    expect(
      (await backend.history(chat, { includeDeleted: true })).messages.map(
        (m) => m.id,
      ),
    ).toEqual([rootMsg]);
  });
});

describe("case 22: lost access deletes nothing", () => {
  it("channel.changed, workspace.removed and a lost thread access keep every row", async () => {
    await seedChannel();
    await ingest(replyChain(), message(rootMsg, "2026-07-11T12:00:01.000Z"));
    const before = [
      await count("chats"),
      await count("messages"),
      await count("workspaces"),
      await count("threads"),
    ];
    await ingest(
      ev({
        type: "channel.changed",
        chatId: chat,
        changes: { access: { state: "lost", since: T0 } },
      }),
      ev({ type: "workspace.removed", workspaceId: ws, reason: "access_lost" }),
    );
    expect([
      await count("chats"),
      await count("messages"),
      await count("workspaces"),
      await count("threads"),
    ]).toEqual(before);
    const [channel] = await backend.listChats({ kind: "channel" });
    expect(channel).toMatchObject({
      kind: "channel",
      access: { state: "lost" },
    });
    expect((await backend.history(chat)).messages).toHaveLength(1);
    expect(await backend.listWorkspaces()).toHaveLength(1);
  });

  it("chat.deleted only marks the chat", async () => {
    await seedChannel();
    await ingest(
      message(rootMsg, T0),
      ev({ type: "chat.deleted", chatId: chat, deletedAt: T0 }),
    );
    expect(await count("messages")).toBe(1);
    const result = await db.execute(
      sql`select deleted_at from chats where id = ${chat}`,
    );
    expect(result.rows[0]?.deleted_at).not.toBeNull();
  });
});

describe("case 23: unknown deletes are no-ops, reactions.replaced is exact", () => {
  it("creates no row and does not throw for an unknown thread or message", async () => {
    await expect(
      ingest(
        ev({
          type: "thread.deleted",
          chatId: chat,
          threadId: "slack:thread:nope",
          deletedAt: T0,
        }),
        ev({
          type: "message.deleted",
          chatId: chat,
          messageId: "slack:msg:nope",
          deletedAt: T0,
        }),
        ev({ type: "chat.deleted", chatId: "slack:chat:nope", deletedAt: T0 }),
        ev({
          type: "workspace.removed",
          workspaceId: "slack:ws:nope",
          reason: "deleted",
        }),
        ev({
          type: "reaction.cleared",
          chatId: chat,
          messageId: "slack:msg:nope",
          scope: { kind: "all" },
        }),
      ),
    ).resolves.toBeUndefined();
    for (const table of ["chats", "messages", "threads", "workspaces"]) {
      expect(await count(table)).toBe(0);
    }
  });

  it("leaves exactly the given reactions, and retries while the message is unknown", async () => {
    await seedChannel();
    const other = "slack:user:U2";
    const replaced = (reactions: unknown[]) =>
      ev({
        type: "reactions.replaced",
        chatId: chat,
        messageId: rootMsg,
        reactions,
      });
    await expect(ingest(replaced([]))).rejects.toThrow(/unknown message/);

    await ingest(
      message(rootMsg, T0),
      ev({
        type: "reaction.added",
        chatId: chat,
        messageId: rootMsg,
        participantId: user,
        reaction: "old",
        reactedAt: T0,
      }),
    );
    await ingest(
      replaced([
        { participantId: user, reaction: "new" },
        { participantId: other, reaction: "new" },
      ]),
    );
    const rows = await db.execute(
      sql`select participant_id, reaction from reactions order by participant_id`,
    );
    expect(rows.rows).toEqual([
      { participant_id: user, reaction: "new" },
      { participant_id: other, reaction: "new" },
    ]);

    await ingest(
      ev({
        type: "reaction.cleared",
        chatId: chat,
        messageId: rootMsg,
        scope: { kind: "emoji", reaction: "new" },
      }),
    );
    expect(await count("reactions")).toBe(0);
  });
});

describe("workspaces, channels and profiles", () => {
  it("serves a placeholder workspace named by its id until workspace.upserted lands", async () => {
    await ingest(channelUpserted());
    expect(await backend.listWorkspaces()).toEqual([
      { id: ws, platform: "slack", name: ws },
    ]);
    await ingest(workspaceUpserted());
    expect((await backend.listWorkspaces())[0]?.name).toBe("acme");
  });

  it("applies a channel.changed patch, clears topic with null, and filters chats by workspace and kind", async () => {
    await seedChannel();
    await ingest(
      ev({
        type: "channel.changed",
        chatId: chat,
        changes: { topic: "hello", archived: true, name: "renamed" },
      }),
    );
    expect(await backend.listChats({ workspaceId: ws as never })).toMatchObject(
      [{ name: "renamed", topic: "hello", archived: true }],
    );
    await ingest(
      ev({ type: "channel.changed", chatId: chat, changes: { topic: null } }),
    );
    expect(
      (await backend.listChats({ kind: "channel" }))[0],
    ).not.toHaveProperty("topic", "hello");
    expect(await backend.listChats({ kind: "dm" })).toEqual([]);
  });

  it("a re-announced channel keeps its stored optional fields", async () => {
    await seedChannel();
    await ingest(
      ev({ type: "channel.changed", chatId: chat, changes: { topic: "kept" } }),
    );
    await ingest(channelUpserted());
    expect((await backend.listChats())[0]).toMatchObject({ topic: "kept" });
  });

  it("throws into the retry path for a channel.changed on a chat that is not yet a channel", async () => {
    await ingest(message(rootMsg, T0));
    await expect(
      ingest(
        ev({ type: "channel.changed", chatId: chat, changes: { topic: "x" } }),
      ),
    ).rejects.toThrow(/not a known channel/);
  });

  it("stores participant profiles per scope", async () => {
    await ingest(
      ev({
        type: "participant.upserted",
        participant: { id: user, kind: "person", displayName: "Ann" },
        scope: { kind: "platform" },
      }),
      ev({
        type: "participant.upserted",
        participant: { id: user, kind: "person", displayName: "Ann (acme)" },
        scope: { kind: "workspace", workspaceId: ws },
      }),
    );
    const rows = await db.execute(
      sql`select workspace_id, display_name from participant_profiles order by workspace_id`,
    );
    expect(rows.rows).toEqual([
      { workspace_id: "", display_name: "Ann" },
      { workspace_id: ws, display_name: "Ann (acme)" },
    ]);
  });

  it("lists threads most recent reply first, and filters by archive state", async () => {
    await seedChannel();
    const named = (id: string, archive: unknown, createdAt: string) =>
      ev({
        type: "thread.upserted",
        platform: "discord",
        thread: {
          kind: "named",
          id,
          chatId: chat,
          title: id,
          visibility: "public",
          archive,
          locked: false,
          createdAt,
          root: { placement: "none" },
        },
      });
    await ingest(
      named(
        "discord:thread:old",
        { state: "archived", at: T0 },
        "2026-07-01T00:00:00.000Z",
      ),
      named(
        "discord:thread:new",
        { state: "open" },
        "2026-07-10T00:00:00.000Z",
      ),
    );
    expect((await backend.listThreads(chat)).threads.map((t) => t.id)).toEqual([
      "discord:thread:new",
      "discord:thread:old",
    ]);
    expect(
      (await backend.listThreads(chat, { archived: true })).threads.map(
        (t) => t.id,
      ),
    ).toEqual(["discord:thread:old"]);
    expect(
      (await backend.listThreads(chat, { archived: false })).threads.map(
        (t) => t.id,
      ),
    ).toEqual(["discord:thread:new"]);
    const page = await backend.listThreads(chat, { limit: 1 });
    expect(
      (
        await backend.listThreads(chat, { limit: 1, cursor: page.nextCursor })
      ).threads.map((t) => t.id),
    ).toEqual(["discord:thread:old"]);
  });

  it("edits: scope text updates text and editedAt; scope message reconciles attachments", async () => {
    await seedChannel();
    await ingest(
      message(rootMsg, T0, {
        attachments: [
          { id: "slack:att:F1", filename: "a.png", mimeType: "image/png" },
        ],
      }),
    );
    await ingest(
      ev({
        type: "message.edited",
        chatId: chat,
        messageId: rootMsg,
        newText: "edited",
        editedAt: "2026-07-11T12:30:00.000Z",
        content: { scope: "text" },
      }),
    );
    expect((await backend.history(chat)).messages[0]).toMatchObject({
      text: "edited",
      editedAt: "2026-07-11T12:30:00.000Z",
    });
    await ingest(
      ev({
        type: "message.edited",
        chatId: chat,
        messageId: rootMsg,
        newText: "again",
        editedAt: "2026-07-11T12:40:00.000Z",
        content: {
          scope: "message",
          message: {
            kind: "regular",
            id: rootMsg,
            chatId: chat,
            senderId: user,
            text: "again",
            attachments: [],
            mentions: [],
            sentAt: T0,
            platform: "slack",
          },
        },
      }),
    );
    expect(await count("attachments")).toBe(0);
    expect(s3Objects.size).toBe(0);
    expect((await backend.history(chat)).messages[0]).toMatchObject({
      text: "again",
      attachments: [],
    });
  });

  it("stores a system message with its action and no state change", async () => {
    await seedChannel();
    await ingest(
      ev({
        type: "message.created",
        chatId: chat,
        message: {
          kind: "system",
          id: "slack:msg:S1",
          chatId: chat,
          senderId: user,
          text: "Ann joined",
          attachments: [],
          sentAt: T0,
          platform: "slack",
          action: { action: "participant_joined", participantId: user },
        },
      }),
    );
    expect((await backend.history(chat)).messages[0]).toMatchObject({
      kind: "system",
      action: { action: "participant_joined" },
    });
  });
});

describe("CHECK constraints reject invalid rows (the schema's half of case 4)", () => {
  it("rejects a channel row without a workspace and a system row without an action", async () => {
    await expect(
      db.execute(
        sql`insert into chats (id, is_group, kind, name) values ('x:chat:1', true, 'channel', 'n')`,
      ),
    ).rejects.toThrow();
    await seedChannel();
    await expect(
      db.execute(
        sql`insert into messages (id, chat_id, sender_id, text, sent_at, platform, kind) values ('x:msg:1', ${chat}, ${user}, '', now(), 'x', 'system')`,
      ),
    ).rejects.toThrow();
  });
});

describe("case 25: migration of an existing database", () => {
  it("gives every existing chat the right kind and leaves the legacy reads unchanged", async () => {
    const all = migrationStatements();
    const { db: old, client } = await createTestDb({
      migrations: all.length - 1,
    });
    await client.exec(`
      insert into chats (id, name, is_group, last_message_at) values
        ('imessage:chat:1', null, false, '2026-07-01T00:00:00Z'),
        ('imessage:chat:2', 'Group', true, null),
        ('whatsapp:chat:1@s.whatsapp.net', 'Ann', false, null),
        ('whatsapp:chat:2@g.us', 'Team', true, null);
      insert into participants (id) values ('imessage:handle:+1'), ('whatsapp:jid:1@s.whatsapp.net');
      insert into chat_participants (chat_id, participant_id) values ('imessage:chat:2', 'imessage:handle:+1');
      insert into messages (id, chat_id, sender_id, text, reply_to_id, sent_at, platform) values
        ('imessage:msg:a', 'imessage:chat:1', 'imessage:handle:+1', 'hello', null, '2026-07-01T00:00:01Z', 'imessage'),
        ('imessage:msg:b', 'imessage:chat:1', 'imessage:handle:+1', 'quoted', 'imessage:msg:a', '2026-07-01T00:00:02Z', 'imessage');
      insert into attachments (id, message_id, filename, mime_type, size_bytes) values
        ('imessage:att:1', 'imessage:msg:a', 'p.jpg', 'image/jpeg', 12);
    `);
    for (const statement of all[all.length - 1]?.statements ?? []) {
      await client.exec(statement);
    }
    const migrated = new AggregatorBackend({
      db: asDb(old),
      s3: deps.s3,
      routes: [],
    });

    const kinds = await old.execute(
      sql`select id, kind from chats order by id`,
    );
    expect(kinds.rows).toEqual([
      { id: "imessage:chat:1", kind: "dm" },
      { id: "imessage:chat:2", kind: "group" },
      { id: "whatsapp:chat:1@s.whatsapp.net", kind: "dm" },
      { id: "whatsapp:chat:2@g.us", kind: "group" },
    ]);

    const legacyChatKeys = [
      "id",
      "name",
      "isGroup",
      "participantIds",
      "lastMessageAt",
    ];
    const chats = (await migrated.listChats()).map((c) =>
      pick(c, legacyChatKeys),
    );
    expect(chats).toEqual(
      expect.arrayContaining([
        {
          id: "imessage:chat:1",
          isGroup: false,
          participantIds: [],
          lastMessageAt: "2026-07-01T00:00:00.000Z",
        },
        {
          id: "imessage:chat:2",
          name: "Group",
          isGroup: true,
          participantIds: ["imessage:handle:+1"],
        },
      ]),
    );

    const legacyMessageKeys = [
      "id",
      "chatId",
      "senderId",
      "text",
      "replyToId",
      "attachments",
      "sentAt",
      "platform",
    ];
    const history = (await migrated.history("imessage:chat:1")).messages.map(
      (m) => pick(m, legacyMessageKeys),
    );
    expect(history).toEqual([
      {
        id: "imessage:msg:a",
        chatId: "imessage:chat:1",
        senderId: "imessage:handle:+1",
        text: "hello",
        attachments: [
          {
            id: "imessage:att:1",
            filename: "p.jpg",
            mimeType: "image/jpeg",
            sizeBytes: 12,
          },
        ],
        sentAt: "2026-07-01T00:00:01.000Z",
        platform: "imessage",
      },
      {
        id: "imessage:msg:b",
        chatId: "imessage:chat:1",
        senderId: "imessage:handle:+1",
        text: "quoted",
        replyToId: "imessage:msg:a",
        attachments: [],
        sentAt: "2026-07-01T00:00:02.000Z",
        platform: "imessage",
      },
    ]);
  });
});

// What an old client's schema keeps: its own keys, with undefined dropped, as JSON would.
function pick(value: unknown, keys: string[]): unknown {
  const json: Record<string, unknown> = JSON.parse(JSON.stringify(value));
  return Object.fromEntries(
    Object.entries(json).filter(([key]) => keys.includes(key)),
  );
}
