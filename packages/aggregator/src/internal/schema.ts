import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

// A Slack team, Discord guild or Mattermost team. `removed_reason` is set by workspace.removed and
// never deletes anything.
export const workspaces = pgTable("workspaces", {
  id: text("id").primaryKey(),
  platform: text("platform").notNull(),
  name: text("name").notNull(),
  url: text("url"),
  iconUrl: text("icon_url"),
  removedReason: text("removed_reason"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// One table for the three `Chat` variants: `kind` ties each variant's columns to it by CHECK.
// Nested unions (posting, access) are jsonb, parsed by their Zod schema on read.
export const chats = pgTable(
  "chats",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    isGroup: boolean("is_group").notNull(),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    kind: text("kind").notNull().default("dm"),
    workspaceId: text("workspace_id").references(() => workspaces.id),
    platformKind: text("platform_kind"),
    topic: text("topic"),
    visibility: text("visibility"),
    archived: boolean("archived"),
    memberCount: integer("member_count"),
    categoryId: text("category_id"),
    categoryName: text("category_name"),
    posting: jsonb("posting"),
    access: jsonb("access"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    check("chats_kind_check", sql`${table.kind} in ('dm', 'group', 'channel')`),
    check(
      "chats_channel_fields_check",
      sql`${table.kind} <> 'channel' or (${table.workspaceId} is not null and ${table.name} is not null and ${table.platformKind} is not null and ${table.visibility} is not null and ${table.archived} is not null and ${table.posting} is not null and ${table.access} is not null)`,
    ),
    check(
      "chats_non_channel_fields_check",
      sql`${table.kind} = 'channel' or (${table.visibility} is null and ${table.archived} is null and ${table.posting} is null and ${table.topic} is null and ${table.memberCount} is null and ${table.categoryId} is null)`,
    ),
    index("chats_workspace_id_idx").on(table.workspaceId),
  ],
);

// `kind` is null for a placeholder inserted by ensureThread() before the real thread.upserted: a
// placeholder is not a valid Thread, so it is never served.
export const threads = pgTable(
  "threads",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id),
    kind: text("kind"),
    // No FK: a root can arrive after its replies, the same reason messages.reply_to_id has none.
    rootMessageId: text("root_message_id"),
    title: text("title"),
    root: jsonb("root"),
    visibility: text("visibility"),
    archive: jsonb("archive"),
    locked: boolean("locked"),
    access: jsonb("access"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    platformReplyCount: integer("platform_reply_count"),
    lastReplyAt: timestamp("last_reply_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "threads_kind_check",
      sql`${table.kind} is null or ${table.kind} in ('reply_chain', 'named')`,
    ),
    check(
      "threads_reply_chain_fields_check",
      sql`${table.kind} is distinct from 'reply_chain' or ${table.rootMessageId} is not null`,
    ),
    check(
      "threads_named_fields_check",
      sql`${table.kind} is distinct from 'named' or (${table.title} is not null and ${table.root} is not null and ${table.visibility} is not null and ${table.archive} is not null and ${table.locked} is not null and ${table.createdAt} is not null)`,
    ),
    index("threads_chat_id_last_reply_at_idx").on(
      table.chatId,
      table.lastReplyAt.desc(),
    ),
    index("threads_root_message_id_idx").on(table.rootMessageId),
  ],
);

// Just an id. `display_name` was here from the original DDL and was dropped in SPC-48: no writer
// ever set it (every insert in upsert.ts is a bare `{ id }`) and no reader ever selected it, so every
// row's value was NULL and always would be. The contract's `Participant` schema
// (@parole/standard's message.ts) does carry an optional displayName -- but nothing in the contract
// USES `Participant`: no route response, no event payload, no Backend method. Whoever wires one up
// re-adds the column with its own migration, at which point it will have a writer.
export const participants = pgTable("participants", {
  id: text("id").primaryKey(),
});

export const chatParticipants = pgTable(
  "chat_participants",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id),
    participantId: text("participant_id")
      .notNull()
      .references(() => participants.id),
  },
  (table) => [primaryKey({ columns: [table.chatId, table.participantId] })],
);

export const messages = pgTable(
  "messages",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id),
    senderId: text("sender_id")
      .notNull()
      .references(() => participants.id),
    text: text("text").notNull(),
    // No REFERENCES messages(id) in the original DDL -- a reply can be persisted before the
    // message it replies to (out-of-order delivery across adapters). Deliberately not an FK.
    replyToId: text("reply_to_id"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    platform: text("platform").notNull(),
    kind: text("kind").notNull().default("regular"),
    threadId: text("thread_id").references(() => threads.id),
    alsoInChannel: boolean("also_in_channel").notNull().default(false),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    senderDisplayName: text("sender_display_name"),
    senderAvatarUrl: text("sender_avatar_url"),
    mentions: text("mentions").array().notNull().default(sql`'{}'`),
    systemAction: jsonb("system_action"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("messages_chat_id_sent_at_id_idx").on(
      table.chatId,
      table.sentAt,
      table.id,
    ),
    index("messages_thread_id_sent_at_id_idx").on(
      table.threadId,
      table.sentAt,
      table.id,
    ),
    index("messages_platform_idx").on(table.platform),
    check(
      "messages_kind_check",
      sql`${table.kind} in ('regular', 'system', 'deleted')`,
    ),
    check(
      "messages_system_action_check",
      sql`(${table.kind} = 'system') = (${table.systemAction} is not null)`,
    ),
    check(
      "messages_deleted_at_check",
      sql`(${table.kind} = 'deleted') = (${table.deletedAt} is not null)`,
    ),
  ],
);

export const attachments = pgTable("attachments", {
  id: text("id").primaryKey(),
  messageId: text("message_id")
    .notNull()
    .references(() => messages.id),
  filename: text("filename").notNull(),
  mimeType: text("mime_type").notNull(),
  // bigint() requires an explicit mode in rc.4 (confirmed: no default overload exists in
  // pg-core/columns/bigint.d.ts) -- 'number' matches the existing size_bytes: number | null.
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  s3Key: text("s3_key"),
  s3UploadedAt: timestamp("s3_uploaded_at", { withTimezone: true }),
});

export const reactions = pgTable(
  "reactions",
  {
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id),
    participantId: text("participant_id")
      .notNull()
      .references(() => participants.id),
    reaction: text("reaction").notNull(),
    reactedAt: timestamp("reacted_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.messageId, table.participantId, table.reaction],
    }),
  ],
);

export const receipts = pgTable(
  "receipts",
  {
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id),
    participantId: text("participant_id")
      .notNull()
      .references(() => participants.id),
    kind: text("kind").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.messageId, table.participantId, table.kind],
    }),
    check("receipts_kind_check", sql`${table.kind} in ('delivered', 'read')`),
  ],
);

// A profile per participant, platform-wide ('' workspace) or for one workspace.
export const participantProfiles = pgTable(
  "participant_profiles",
  {
    participantId: text("participant_id")
      .notNull()
      .references(() => participants.id),
    workspaceId: text("workspace_id").notNull().default(""),
    kind: text("kind").notNull(),
    displayName: text("display_name"),
    avatarUrl: text("avatar_url"),
  },
  (table) => [
    primaryKey({ columns: [table.participantId, table.workspaceId] }),
  ],
);
