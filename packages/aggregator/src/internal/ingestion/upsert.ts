import type {
  AttachmentPayload,
  ChannelChanges,
  Chat,
  Message,
  StandardEvent,
  Thread,
  Workspace,
} from "@parole/standard";
import {
  AttachmentUnavailableError,
  makeParticipantId,
} from "@parole/standard";
import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { S3AttachmentStore } from "../s3.js";
import {
  attachments,
  chatParticipants,
  chats,
  messages,
  participantProfiles,
  participants,
  reactions,
  receipts,
  threads,
  workspaces,
} from "../schema.js";

export interface UpsertDeps {
  db: Db;
  s3: S3AttachmentStore;
  fetchAttachmentBytes(
    platform: string,
    attachmentId: string,
  ): Promise<AttachmentPayload>;
}

type ChatInsert = typeof chats.$inferInsert;

// One row shape for the three Chat variants (see schema.ts). Each variant writes exactly the
// columns its CHECK constraints allow, so the switch is exhaustive: a new variant is a compile error.
function toChatRow(chat: Chat): ChatInsert {
  const common = {
    id: chat.id,
    name: chat.name ?? null,
    isGroup: chat.isGroup,
    lastMessageAt: chat.lastMessageAt ? new Date(chat.lastMessageAt) : null,
    kind: chat.kind,
  };
  switch (chat.kind) {
    case "dm":
      return {
        ...common,
        workspaceId: chat.workspaceId ?? null,
        access: chat.access ?? null,
      };
    case "group":
      return {
        ...common,
        platformKind: chat.platformKind ?? null,
        workspaceId: chat.workspaceId ?? null,
        access: chat.access ?? null,
      };
    case "channel":
      return {
        ...common,
        workspaceId: chat.workspaceId,
        platformKind: chat.platformKind,
        visibility: chat.visibility,
        archived: chat.archived,
        topic: chat.topic ?? null,
        memberCount: chat.memberCount ?? null,
        categoryId: chat.category?.id ?? null,
        categoryName: chat.category?.name ?? null,
        posting: chat.posting,
        access: chat.access,
      };
    default:
      return chat satisfies never;
  }
}

export async function upsertChat(db: Db, chat: Chat): Promise<void> {
  if (chat.workspaceId) {
    await ensureWorkspace(db, chat.workspaceId);
  }
  await db
    .insert(chats)
    .values(toChatRow(chat))
    .onConflictDoUpdate({
      target: chats.id,
      set: {
        // coalesce, NOT a bare `excluded.*`, for every optional column: the adapters' announced-chats
        // Set is process-local, so a chat is re-announced after every adapter restart -- and since
        // WhatsApp's history sync is pairing-only and never re-runs, that re-announce carries no
        // name. A bare excluded.name would blank a good chat name on every reboot. The same holds
        // for every optional field a re-announce may leave out (an unknown topic, member count).
        name: sql`coalesce(excluded.name, ${chats.name})`,
        isGroup: sql`excluded.is_group`,
        lastMessageAt: sql`coalesce(excluded.last_message_at, ${chats.lastMessageAt})`,
        kind: sql`excluded.kind`,
        workspaceId: sql`coalesce(excluded.workspace_id, ${chats.workspaceId})`,
        platformKind: sql`coalesce(excluded.platform_kind, ${chats.platformKind})`,
        topic: sql`coalesce(excluded.topic, ${chats.topic})`,
        memberCount: sql`coalesce(excluded.member_count, ${chats.memberCount})`,
        categoryId: sql`coalesce(excluded.category_id, ${chats.categoryId})`,
        categoryName: sql`coalesce(excluded.category_name, ${chats.categoryName})`,
        access: sql`coalesce(excluded.access, ${chats.access})`,
        // The required channel fields are always present on a channel and NULL on every other
        // kind, so excluded is right here: coalescing would keep a stale value the CHECK forbids.
        visibility: sql`excluded.visibility`,
        archived: sql`excluded.archived`,
        posting: sql`excluded.posting`,
      },
    });
  for (const participantId of chat.participantIds) {
    await ensureParticipant(db, participantId);
    await db
      .insert(chatParticipants)
      .values({ chatId: chat.id, participantId })
      .onConflictDoNothing({
        target: [chatParticipants.chatId, chatParticipants.participantId],
      });
  }
}

// Same technique as ensureChat: a chat naming a workspace must not fail because the workspace has
// not been announced yet (chats.workspace_id is an FK). The placeholder is a valid Workspace -- its
// name is its id -- so it is served, and the real workspace.upserted overwrites the name.
async function ensureWorkspace(db: Db, workspaceId: string): Promise<void> {
  await db
    .insert(workspaces)
    .values({
      id: workspaceId,
      platform: workspaceId.split(":")[0] ?? "",
      name: workspaceId,
    })
    .onConflictDoNothing({ target: workspaces.id });
}

async function applyWorkspaceUpserted(
  db: Db,
  workspace: Workspace,
): Promise<void> {
  await db
    .insert(workspaces)
    .values({
      id: workspace.id,
      platform: workspace.platform,
      name: workspace.name,
      url: workspace.url ?? null,
      iconUrl: workspace.iconUrl ?? null,
    })
    .onConflictDoUpdate({
      target: workspaces.id,
      set: {
        platform: sql`excluded.platform`,
        name: sql`excluded.name`,
        url: sql`coalesce(excluded.url, ${workspaces.url})`,
        iconUrl: sql`coalesce(excluded.icon_url, ${workspaces.iconUrl})`,
        // A workspace announced again is a workspace the account can see again.
        removedReason: sql`null`,
        updatedAt: sql`now()`,
      },
    });
}

// Only marks the row: a removed workspace keeps every chat and message (access loss is never a
// deletion). An unknown workspace is a no-op, the UPDATE matching zero rows.
async function applyWorkspaceRemoved(
  db: Db,
  event: Extract<StandardEvent, { type: "workspace.removed" }>,
): Promise<void> {
  await db
    .update(workspaces)
    .set({ removedReason: event.reason, updatedAt: sql`now()` })
    .where(eq(workspaces.id, event.workspaceId));
}

function channelPatchColumns(changes: ChannelChanges): Partial<ChatInsert> {
  return {
    ...(changes.name !== undefined && { name: changes.name }),
    ...(changes.topic !== undefined && { topic: changes.topic }),
    ...(changes.visibility !== undefined && { visibility: changes.visibility }),
    ...(changes.archived !== undefined && { archived: changes.archived }),
    ...(changes.workspaceId !== undefined && {
      workspaceId: changes.workspaceId,
    }),
    ...(changes.platformKind !== undefined && {
      platformKind: changes.platformKind,
    }),
    ...(changes.category !== undefined && {
      categoryId: changes.category?.id ?? null,
      categoryName: changes.category?.name ?? null,
    }),
    ...(changes.posting !== undefined && { posting: changes.posting }),
    ...(changes.access !== undefined && { access: changes.access }),
  };
}

// A patch on a channel: an absent key is unchanged, null clears topic and category. The row must
// already be a channel -- the CHECK constraints forbid channel columns on any other kind, and a
// placeholder row (kind dm) from an early message is not one yet -- so an unknown or not-yet-channel
// chat throws into the queue's bounded retry (SPC-16) until its chat.upserted lands.
async function applyChannelChanged(
  db: Db,
  event: Extract<StandardEvent, { type: "channel.changed" }>,
): Promise<void> {
  const [row] = await db
    .select({ kind: chats.kind })
    .from(chats)
    .where(eq(chats.id, event.chatId))
    .limit(1);
  if (row?.kind !== "channel") {
    throw new Error(
      `${event.type} references ${row ? `a ${row.kind}` : "an unknown chat"} ${event.chatId}, not a known channel`,
    );
  }
  const { changes } = event;
  if (changes.workspaceId) {
    await ensureWorkspace(db, changes.workspaceId);
  }
  const set = channelPatchColumns(changes);
  if (Object.keys(set).length === 0) {
    return;
  }
  await db.update(chats).set(set).where(eq(chats.id, event.chatId));
}

// Marks only: messages stay readable until retention is decided (spec open question 6). Unknown
// chat: the UPDATE matches nothing.
async function applyChatDeleted(
  db: Db,
  event: Extract<StandardEvent, { type: "chat.deleted" }>,
): Promise<void> {
  await db
    .update(chats)
    .set({ deletedAt: new Date(event.deletedAt) })
    .where(eq(chats.id, event.chatId));
}

type ThreadInsert = typeof threads.$inferInsert;

function toThreadRow(thread: Thread): ThreadInsert {
  const common = {
    id: thread.id,
    chatId: thread.chatId,
    kind: thread.kind,
    platformReplyCount: thread.replyCount ?? null,
    lastReplyAt: thread.lastReplyAt ? new Date(thread.lastReplyAt) : null,
  };
  switch (thread.kind) {
    case "reply_chain":
      return { ...common, rootMessageId: thread.rootMessageId };
    case "named":
      return {
        ...common,
        rootMessageId:
          thread.root.placement === "none" ? null : thread.root.messageId,
        title: thread.title,
        root: thread.root,
        visibility: thread.visibility,
        archive: thread.archive,
        locked: thread.locked,
        access: thread.access ?? null,
        createdAt: new Date(thread.createdAt),
      };
    default:
      return thread satisfies never;
  }
}

// Writes the whole variant. Only the optional fields are coalesced: a re-announce after an adapter
// restart carries no counts, and must not blank what a fuller announcement stored.
export async function upsertThread(db: Db, thread: Thread): Promise<void> {
  await ensureChat(db, thread.chatId);
  await db
    .insert(threads)
    .values(toThreadRow(thread))
    .onConflictDoUpdate({
      target: threads.id,
      set: {
        chatId: sql`excluded.chat_id`,
        kind: sql`excluded.kind`,
        rootMessageId: sql`excluded.root_message_id`,
        title: sql`excluded.title`,
        root: sql`excluded.root`,
        visibility: sql`excluded.visibility`,
        archive: sql`excluded.archive`,
        locked: sql`excluded.locked`,
        createdAt: sql`excluded.created_at`,
        access: sql`coalesce(excluded.access, ${threads.access})`,
        platformReplyCount: sql`coalesce(excluded.platform_reply_count, ${threads.platformReplyCount})`,
        lastReplyAt: sql`coalesce(excluded.last_reply_at, ${threads.lastReplyAt})`,
      },
    });
}

// A placeholder (kind null) so a reply that beats its thread.upserted does not stall the queue on
// messages.thread_id's FK. Not a valid Thread, so it is never served: thread lists skip it and
// GET /threads/{id} answers 404 until the real thread.upserted lands.
async function ensureThread(
  db: Db,
  threadId: string,
  chatId: string,
): Promise<void> {
  await db
    .insert(threads)
    .values({ id: threadId, chatId })
    .onConflictDoNothing({ target: threads.id });
}

async function applyParticipantUpserted(
  db: Db,
  event: Extract<StandardEvent, { type: "participant.upserted" }>,
): Promise<void> {
  const { participant, scope } = event;
  await ensureParticipant(db, participant.id);
  await db
    .insert(participantProfiles)
    .values({
      participantId: participant.id,
      workspaceId: scope.kind === "workspace" ? scope.workspaceId : "",
      kind: participant.kind,
      displayName: participant.displayName ?? null,
      avatarUrl: participant.avatarUrl ?? null,
    })
    .onConflictDoUpdate({
      target: [
        participantProfiles.participantId,
        participantProfiles.workspaceId,
      ],
      set: {
        kind: sql`excluded.kind`,
        displayName: sql`coalesce(excluded.display_name, ${participantProfiles.displayName})`,
        avatarUrl: sql`coalesce(excluded.avatar_url, ${participantProfiles.avatarUrl})`,
      },
    });
}

async function ensureParticipant(db: Db, participantId: string): Promise<void> {
  await db
    .insert(participants)
    .values({ id: participantId })
    .onConflictDoNothing({ target: participants.id });
}

// Mirrors ensureParticipant. A message must never fail because its chat hasn't been announced yet:
// messages.chat_id is an FK to chats(id), and the queue consumer turns any throw into a bounded
// retry-then-dead-letter (SPC-16) rather than resolving instantly -- so without this guard, a
// message that lost the ordering race would still cost real time (up to 5 retries, 30s apart)
// before being dead-lettered, not just a theoretical FK violation (SPC-27).
//
// The placeholder is deliberately minimal and deliberately WRONG-but-harmless: is_group defaults to
// false and name to null. The real chat.upserted overwrites is_group from `excluded` and coalesces
// the name, so this self-corrects the moment the announcement lands. An unnamed chat for a few
// seconds beats a dead pipeline forever. Do NOT "fix" this placeholder to guess a real name/isGroup
// -- that would fight the real announcement instead of yielding to it.
async function ensureChat(db: Db, chatId: string): Promise<void> {
  await db
    .insert(chats)
    .values({ id: chatId, isGroup: false })
    .onConflictDoNothing({ target: chats.id });
}

// One attachment's whole life: its metadata row, then its bytes. Split out of upsertMessage
// (SPC-48) because the two halves answer to different masters and always did -- the metadata row is
// an ordinary local write whose failure propagates into the queue consumer's retry/dead-letter path,
// while the fetch+upload talks to a flaky outside world and is deliberately swallowed. Keeping them
// in the same function body meant one `await` chain carried two error-handling philosophies with
// nothing naming the boundary.
//
// Takes the whole Message rather than (messageId, platform): those are two plain strings a call
// site could silently swap, which is exactly the drift SPC-51 flagged on buildOptimisticSentMessage.
async function persistAttachment(
  deps: UpsertDeps,
  message: Message,
  attachment: Message["attachments"][number],
): Promise<void> {
  // The "already uploaded" skip check (SPC-24). A single primary-key lookup, run BEFORE the
  // metadata insert, because a row with a non-null s3_key already carries that metadata -- the
  // insert would be an ON CONFLICT DO NOTHING no-op anyway. `s3_key` is only ever written after
  // s3.upload() has resolved, and the sole path that removes an S3 object (applyMessageDeleted)
  // deletes the row in the same breath, so a non-null s3_key means the bytes are in S3 now, not
  // merely that they once were.
  const [stored] = await deps.db
    .select({ s3Key: attachments.s3Key })
    .from(attachments)
    .where(eq(attachments.id, attachment.id))
    .limit(1);
  if (stored?.s3Key) {
    return;
  }
  await deps.db
    .insert(attachments)
    .values({
      id: attachment.id,
      messageId: message.id,
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes ?? null,
    })
    .onConflictDoNothing({ target: attachments.id });
  // A failed attachment must NOT fail the event. The queue consumer retries-then-dead-letters on
  // any throw (SPC-16) -- but this code path deliberately avoids relying on that for attachment
  // failures (persisting with a NULL s3_key instead). The adapter already treats this as non-fatal (eventBridge.ts's cacheAttachment
  // swallows and logs); the aggregator now agrees.
  //
  // The row survives with a NULL s3_key, which is precisely the "metadata known, bytes not
  // stored" state. getAttachment() already handles a null s3Key, and a future repair job can find
  // these rows with `WHERE s3_key IS NULL`.
  //
  // The try covers the FETCH and the UPLOAD only -- deliberately NOT the UPDATE below it. Those
  // two are the calls that talk to a flaky outside world (an adapter that may be down, media that
  // may have expired), and "attachment unavailable" is an honest description of them failing.
  // The UPDATE is a plain local Postgres write, and Postgres failing is NOT an unavailable
  // attachment: swallowing it here would mislabel the cause in the logs, and would orphan an S3
  // object that we had in fact already uploaded successfully but never recorded a key for. Every
  // other DB failure in this file nacks and is retried; this one now does too.
  let uploaded = false;
  try {
    const { data, mimeType } = await deps.fetchAttachmentBytes(
      message.platform,
      attachment.id,
    );
    await deps.s3.upload(attachment.id, data, mimeType);
    uploaded = true;
  } catch (error) {
    // Two different situations, and the log must not blur them (SPC-57). An
    // AttachmentUnavailableError is the adapter saying the bytes are gone for good -- the OS
    // evicted an old iMessage blob while leaving chat.db's row intact -- so nobody should ever
    // retry it. Anything else may well come back. The row is kept with a NULL s3_key either way;
    // what changes is whether a future repair job (or an operator reading logs) has any reason to
    // look at it again.
    const permanent = error instanceof AttachmentUnavailableError;
    // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- this is the one place a dropped attachment becomes visible.
    console.error(
      permanent
        ? `aggregator: attachment ${attachment.id} is permanently unavailable, persisting message without bytes (do not retry)`
        : `aggregator: attachment ${attachment.id} unavailable, persisting message without bytes`,
      error,
    );
  }
  if (uploaded) {
    await deps.db
      .update(attachments)
      // s3Key literally = attachment.id, and s3UploadedAt is the DB server's clock via now()
      // (NOT `new Date()` in JS) -- preserve exactly, that's how this codebase keys S3 objects.
      .set({ s3Key: attachment.id, s3UploadedAt: sql`now()` })
      .where(eq(attachments.id, attachment.id));
  }
}

type MessageInsert = typeof messages.$inferInsert;

// The columns a published Message writes. A MessageSystem has no replyToId, mentions or edit
// state; its `action` lands in system_action, which the messages CHECK ties to kind = 'system'.
function toMessageRow(message: Message): MessageInsert {
  const common = {
    id: message.id,
    chatId: message.chatId,
    senderId: message.senderId,
    text: message.text,
    sentAt: new Date(message.sentAt),
    platform: message.platform,
    kind: message.kind,
    threadId: message.thread?.id ?? null,
    alsoInChannel: message.thread?.alsoInChannel ?? false,
  };
  switch (message.kind) {
    case "regular":
      return {
        ...common,
        replyToId: message.replyToId ?? null,
        editedAt: message.editedAt ? new Date(message.editedAt) : null,
        senderDisplayName: message.senderDisplay?.name ?? null,
        senderAvatarUrl: message.senderDisplay?.avatarUrl ?? null,
        mentions: message.mentions,
      };
    case "system":
      return { ...common, systemAction: message.action };
    default:
      return message satisfies never;
  }
}

export async function upsertMessage(
  deps: UpsertDeps,
  message: Message,
): Promise<void> {
  // A redelivered message.created must not resurrect a tombstone, or its attachments.
  const [stored] = await deps.db
    .select({ kind: messages.kind })
    .from(messages)
    .where(eq(messages.id, message.id))
    .limit(1);
  if (stored?.kind === "deleted") {
    return;
  }
  await ensureChat(deps.db, message.chatId);
  await ensureParticipant(deps.db, message.senderId);
  if (message.thread) {
    await ensureThread(deps.db, message.thread.id, message.chatId);
  }
  await deps.db
    .insert(messages)
    .values(toMessageRow(message))
    .onConflictDoUpdate({
      // senderId deliberately NOT here -- preserve exactly.
      target: messages.id,
      set: {
        text: sql`excluded.text`,
        replyToId: sql`excluded.reply_to_id`,
        kind: sql`excluded.kind`,
        mentions: sql`excluded.mentions`,
        systemAction: sql`excluded.system_action`,
        // A message never leaves its thread; a redelivery without one keeps the stored thread.
        threadId: sql`coalesce(excluded.thread_id, ${messages.threadId})`,
        alsoInChannel: sql`excluded.also_in_channel`,
        editedAt: sql`coalesce(excluded.edited_at, ${messages.editedAt})`,
        senderDisplayName: sql`excluded.sender_display_name`,
        senderAvatarUrl: sql`excluded.sender_avatar_url`,
      },
    });
  if (message.thread) {
    // Keeps threads.last_reply_at the thread list's sort key without a scan of its messages.
    const sentAt = new Date(message.sentAt);
    await deps.db
      .update(threads)
      .set({ lastReplyAt: sentAt })
      .where(
        and(
          eq(threads.id, message.thread.id),
          or(isNull(threads.lastReplyAt), lt(threads.lastReplyAt, sentAt)),
        ),
      );
  }
  for (const attachment of message.attachments) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential on purpose -- prefetch(1) already serializes the pipeline, and one message's attachments are a handful at most.
    await persistAttachment(deps, message, attachment);
  }
}

// No Postgres transaction wraps this function — a documented, deliberate trade-off, not an
// oversight. A partial apply is therefore always visible: the message row and every
// already-processed attachment's row are committed before the event is done, and a throw anywhere
// after that point hands the whole event back to the queue consumer's bounded
// retry-then-dead-letter (SPC-16), which re-runs upsertMessage from the top. That stays correct
// because every write here is an idempotent upsert.
//
// What it is NOT is free, which is what SPC-24 was about. A fetchAttachmentBytes throw is no
// longer the trigger — persistAttachment swallows that one and persists a NULL s3_key. What can
// still trigger a redelivery mid-message is a local Postgres failure, most narrowly the
// `update ... set s3_key` of a LATER attachment in the same message: attachment #1's bytes are in
// S3 with its key recorded, #2's UPDATE throws, and the redelivery used to re-fetch and re-upload
// #1 unconditionally. persistAttachment's skip check is what closes that, at the cost of one
// primary-key SELECT per attachment.
//
// One window this deliberately does NOT close, because the skip check cannot see it: an UPDATE
// that throws for the attachment it belongs to leaves the bytes in S3 under a key no row records,
// so the redelivery re-fetches (correctly — s3_key is still NULL) and, if the source has expired
// in between, the row keeps its NULL s3_key while an orphaned object sits in S3. Detecting that
// needs an S3 existence probe, not a column read; the `WHERE s3_key IS NULL` repair job this
// file's other comments anticipate is where it belongs.

// `scope: "text"` knows only the new text. `scope: "message"` carries the whole new message, so its
// attachments are reconciled too: new ones are persisted, ones the platform dropped are removed.
async function applyMessageEdited(
  deps: UpsertDeps,
  event: Extract<StandardEvent, { type: "message.edited" }>,
): Promise<void> {
  if (event.content.scope === "message") {
    const { message } = event.content;
    await upsertMessage(deps, {
      ...message,
      editedAt: message.editedAt ?? event.editedAt,
    });
    await removeAttachments(deps, message.id, {
      keep: message.attachments.map((attachment) => attachment.id),
    });
    return;
  }
  await deps.db
    .update(messages)
    .set({ text: event.newText, editedAt: new Date(event.editedAt) })
    .where(and(eq(messages.id, event.messageId), ne(messages.kind, "deleted")));
}

// Deletes the attachment rows of `messageIds` (except `keep`) and returns the S3 keys of the ones
// that had bytes, for the caller to delete AFTER its transaction commits: an S3 object removed
// before a rolled-back delete would leave a row pointing at nothing.
async function deleteAttachmentRows(
  db: Pick<Db, "select" | "delete">,
  messageIds: string[],
  keep: string[] = [],
): Promise<string[]> {
  if (messageIds.length === 0) {
    return [];
  }
  const rows = await db
    .select({ id: attachments.id, s3Key: attachments.s3Key })
    .from(attachments)
    .where(inArray(attachments.messageId, messageIds));
  const doomed = rows.filter((row) => !keep.includes(row.id));
  if (doomed.length > 0) {
    await db.delete(attachments).where(
      inArray(
        attachments.id,
        doomed.map((row) => row.id),
      ),
    );
  }
  return doomed.flatMap((row) => (row.s3Key ? [row.s3Key] : []));
}

async function deleteS3Objects(
  deps: UpsertDeps,
  keys: string[],
): Promise<void> {
  for (const key of keys) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential is fine -- a deletion has at most a handful of attachments.
    await deps.s3.delete(key);
  }
}

async function removeAttachments(
  deps: UpsertDeps,
  messageId: string,
  options: { keep: string[] },
): Promise<void> {
  await deleteS3Objects(
    deps,
    await deleteAttachmentRows(deps.db, [messageId], options.keep),
  );
}

// A delete turns the stored message into a tombstone: text, attachments (rows and S3 objects),
// reactions and receipts go, the row keeps id, chat, thread, sent_at and platform so a thread whose
// root is deleted still has a root to show. Atomic, with S3 deleted after commit. A message never
// stored is a no-op: nothing to tombstone, and no placeholder (spec §7).
async function applyMessageDeleted(
  deps: UpsertDeps,
  event: Extract<StandardEvent, { type: "message.deleted" }>,
): Promise<void> {
  const s3Keys = await deps.db.transaction(async (tx) => {
    const [stored] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.id, event.messageId))
      .limit(1);
    if (!stored) {
      return [];
    }
    const keys = await deleteAttachmentRows(tx, [event.messageId]);
    await tx.delete(reactions).where(eq(reactions.messageId, event.messageId));
    await tx.delete(receipts).where(eq(receipts.messageId, event.messageId));
    await tx
      .update(messages)
      .set({
        kind: "deleted",
        deletedAt: new Date(event.deletedAt),
        text: "",
        replyToId: null,
        editedAt: null,
        senderDisplayName: null,
        senderAvatarUrl: null,
        mentions: [],
        systemAction: null,
      })
      .where(eq(messages.id, event.messageId));
    return keys;
  });
  await deleteS3Objects(deps, s3Keys);
}

// The platform deleted the whole discussion: its messages go outright (no tombstones), then the
// thread row. An unknown thread is a no-op.
async function applyThreadDeleted(
  deps: UpsertDeps,
  event: Extract<StandardEvent, { type: "thread.deleted" }>,
): Promise<void> {
  const s3Keys = await deps.db.transaction(async (tx) => {
    const [stored] = await tx
      .select({ id: threads.id })
      .from(threads)
      .where(eq(threads.id, event.threadId))
      .limit(1);
    if (!stored) {
      return [];
    }
    const messageRows = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.threadId, event.threadId));
    const ids = messageRows.map((row) => row.id);
    const keys = await deleteAttachmentRows(tx, ids);
    if (ids.length > 0) {
      await tx.delete(reactions).where(inArray(reactions.messageId, ids));
      await tx.delete(receipts).where(inArray(receipts.messageId, ids));
      await tx.delete(messages).where(inArray(messages.id, ids));
    }
    await tx.delete(threads).where(eq(threads.id, event.threadId));
    return keys;
  });
  await deleteS3Objects(deps, s3Keys);
}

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
//
// The lookup and the throw live together here rather than at each call site (SPC-48): the
// guard-then-throw was written out identically at the top of applyReactionAdded and applyReceipt,
// and it is exactly the sort of thing a third FK-referencing event type gets added without.
async function assertMessageExists(
  db: Db,
  messageId: string,
  eventType: string,
): Promise<void> {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.id, messageId))
    .limit(1);
  if (rows.length === 0) {
    // Throwing (not dropping) is deliberate -- see the comment above. `eventType` is the event's
    // own `type` field rather than a hand-written label, so the message can never name the wrong
    // event: it is what the queue consumer's give-up log carries when this finally dead-letters,
    // and that log is the operator's only account of what was lost.
    throw new Error(`${eventType} references unknown message ${messageId}`);
  }
}

async function applyReactionAdded(
  db: Db,
  event: Extract<StandardEvent, { type: "reaction.added" }>,
): Promise<void> {
  await assertMessageExists(db, event.messageId, event.type);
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

// Needs neither guard, and that is not an oversight: a DELETE ... WHERE is not an FK-referencing
// write. An unknown message_id/participant_id simply matches zero rows and no constraint is
// consulted, so this cannot violate either FK the way the INSERTs above could.
async function applyReactionRemoved(
  db: Db,
  event: Extract<StandardEvent, { type: "reaction.removed" }>,
): Promise<void> {
  await db
    .delete(reactions)
    .where(
      and(
        eq(reactions.messageId, event.messageId),
        eq(reactions.participantId, event.participantId),
        eq(reactions.reaction, event.reaction),
      ),
    );
}

// Full state of one message's reactions, from a backfill or gap-healing read. Retries (SPC-16)
// while the message is not stored yet, exactly like reaction.added.
async function applyReactionsReplaced(
  db: Db,
  event: Extract<StandardEvent, { type: "reactions.replaced" }>,
): Promise<void> {
  await assertMessageExists(db, event.messageId, event.type);
  for (const reaction of event.reactions) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential on purpose -- prefetch(1) serializes the pipeline already.
    await ensureParticipant(db, reaction.participantId);
  }
  await db.transaction(async (tx) => {
    await tx.delete(reactions).where(eq(reactions.messageId, event.messageId));
    if (event.reactions.length > 0) {
      await tx
        .insert(reactions)
        .values(
          event.reactions.map((reaction) => ({
            messageId: event.messageId,
            participantId: reaction.participantId,
            reaction: reaction.reaction,
            reactedAt: new Date(event.occurredAt),
          })),
        )
        .onConflictDoNothing();
    }
  });
}

// A DELETE ... WHERE, so like reaction.removed it needs no existence guard.
async function applyReactionCleared(
  db: Db,
  event: Extract<StandardEvent, { type: "reaction.cleared" }>,
): Promise<void> {
  await db
    .delete(reactions)
    .where(
      event.scope.kind === "all"
        ? eq(reactions.messageId, event.messageId)
        : and(
            eq(reactions.messageId, event.messageId),
            eq(reactions.reaction, event.scope.reaction),
          ),
    );
}

async function applyReceipt(
  db: Db,
  event:
    | Extract<StandardEvent, { type: "receipt.read" }>
    | Extract<StandardEvent, { type: "receipt.delivered" }>,
): Promise<void> {
  // Both FKs, same split as applyReactionAdded above -- see assertMessageExists()'s comment for why
  // message_id throws (bounded retry, SPC-16) while participant_id is auto-created.
  await assertMessageExists(db, event.messageId, event.type);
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

// group.changed's `details` shape is platform-specific and was verified against BOTH adapters'
// real event-construction code during Phase 3 hardening, not guessed:
//  - whatsapp name_changed: details = the raw groups.update payload (eventBridge.ts's
//    handleGroupsUpdate does `details: update`) → { subject: string, ... }.
//  - imessage name_changed: details = { groupTitle: string | null } (watcher.ts's
//    buildGroupChangeDetails).
//  - whatsapp participant_added/removed/left: details = { participantJid: string (bare native
//    jid, NOT yet branded), authorJid: string } (eventBridge.ts's
//    handleGroupParticipantsUpdate — same shape for all three changeTypes).
//  - imessage participant_added/removed: details = { participantId: ParticipantId } — ALREADY a
//    fully-branded id (watcher.ts's buildGroupChangeDetails calls makeParticipantId itself).
//    imessage participant_left carries NO participant identity at all — watcher.ts's
//    PARTICIPANT_DETAIL_CHANGE_TYPES set deliberately excludes "participant_left" (chat.db's
//    schema has nothing to attribute it to beyond the bare fact someone left), so `details` is
//    always `{}` for that one (changeType, platform) combination — structurally unpersistable,
//    not a bug to fix.
// All other changeTypes (icon/background/phone_number_changed) have no corresponding schema
// column — same treatment as typing/presence: not persisted.
function resolveGroupChangeParticipantId(
  event: Extract<StandardEvent, { type: "group.changed" }>,
): string | null {
  // `details.participantId` (a branded id) is the shape every platform after WhatsApp uses.
  const participantId = event.details.participantId;
  if (typeof participantId === "string") {
    return participantId;
  }
  if (event.platform === "imessage") {
    return null;
  }
  const participantJid = event.details.participantJid;
  return typeof participantJid === "string"
    ? makeParticipantId("whatsapp", "jid", participantJid)
    : null;
}

async function applyGroupChanged(
  db: Db,
  event: Extract<StandardEvent, { type: "group.changed" }>,
): Promise<void> {
  // chat_participants.chat_id is an FK to chats(id) too -- see ensureChat's comment above.
  await ensureChat(db, event.chatId);
  if (event.changeType === "name_changed") {
    const newName =
      event.details.name ??
      (event.platform === "imessage"
        ? event.details.groupTitle
        : event.details.subject);
    if (typeof newName === "string") {
      await db
        .update(chats)
        .set({ name: newName })
        .where(eq(chats.id, event.chatId));
    }
    return;
  }
  if (event.changeType === "participant_added") {
    const participantId = resolveGroupChangeParticipantId(event);
    if (participantId) {
      await ensureParticipant(db, participantId);
      await db
        .insert(chatParticipants)
        .values({ chatId: event.chatId, participantId })
        .onConflictDoNothing({
          target: [chatParticipants.chatId, chatParticipants.participantId],
        });
    }
    return;
  }
  if (
    event.changeType === "participant_removed" ||
    event.changeType === "participant_left"
  ) {
    const participantId = resolveGroupChangeParticipantId(event);
    if (participantId) {
      await db
        .delete(chatParticipants)
        .where(
          and(
            eq(chatParticipants.chatId, event.chatId),
            eq(chatParticipants.participantId, participantId),
          ),
        );
    }
  }
}

export async function applyStandardEvent(
  deps: UpsertDeps,
  event: StandardEvent,
): Promise<void> {
  switch (event.type) {
    case "chat.upserted":
      return upsertChat(deps.db, event.chat);
    case "message.created":
      return upsertMessage(deps, event.message);
    case "message.edited":
      return applyMessageEdited(deps, event);
    case "message.deleted":
      return applyMessageDeleted(deps, event);
    case "reaction.added":
      return applyReactionAdded(deps.db, event);
    case "reaction.removed":
      return applyReactionRemoved(deps.db, event);
    case "receipt.read":
    case "receipt.delivered":
      return applyReceipt(deps.db, event);
    case "group.changed":
      return applyGroupChanged(deps.db, event);
    case "workspace.upserted":
      return applyWorkspaceUpserted(deps.db, event.workspace);
    case "workspace.removed":
      return applyWorkspaceRemoved(deps.db, event);
    case "channel.changed":
      return applyChannelChanged(deps.db, event);
    case "chat.deleted":
      return applyChatDeleted(deps.db, event);
    case "thread.upserted":
      return upsertThread(deps.db, event.thread);
    case "thread.deleted":
      return applyThreadDeleted(deps, event);
    case "reaction.cleared":
      return applyReactionCleared(deps.db, event);
    case "reactions.replaced":
      return applyReactionsReplaced(deps.db, event);
    case "participant.upserted":
      return applyParticipantUpserted(deps.db, event);
    case "typing.started":
    case "typing.stopped":
    case "presence.changed":
    case "connection.status":
      return;
    default:
      event satisfies never;
  }
}
