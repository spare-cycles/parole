import { z } from "@hono/zod-openapi";
import {
  type AdapterCapabilities,
  AttachmentId,
  type AttachmentPayload,
  buildCreateThreadFormData,
  buildSendMessageFormData,
  ChannelPosting,
  type Chat,
  ChatAccess,
  type ChatHistoryOptions,
  ChatId,
  ConnectionError,
  type CreateThreadInput,
  CreateThreadResponse,
  type CreateThreadResult,
  ErrorResponse,
  type HistoryOptions,
  type HistoryPage,
  MessageId,
  MessageRegular,
  type MessageView,
  type MessagingError,
  NotFoundError,
  NotSupportedError,
  ParticipantId,
  resolveLimit,
  type SearchOptions,
  SendFailedError,
  type SendMessageRequest,
  type StandardEvent,
  SystemAction,
  type Thread,
  ThreadAccess,
  ThreadArchive,
  ThreadId,
  type ThreadListOptions,
  ThreadRoot,
  type ThreadView,
  ValidationError,
  type Workspace,
  WorkspaceId,
} from "@parole/standard";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  max,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Backend, ListChatsOptions, ThreadPage } from "./backend.js";
import { fetchAdapterCapabilities, unionCapabilities } from "./capabilities.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import type { Db } from "./db.js";
import { applyStandardEvent } from "./ingestion/upsert.js";
import { type AdapterRoute, resolveAdapterRoute } from "./routing.js";
import type { S3AttachmentStore } from "./s3.js";
import {
  attachments,
  chatParticipants,
  chats,
  messages,
  threads,
  workspaces,
} from "./schema.js";

const HTTP_OK = 200;

export interface AggregatorBackendConfig {
  db: Db;
  s3: S3AttachmentStore;
  routes: AdapterRoute[];
}

type ChatRow = typeof chats.$inferSelect;
type MessageRow = typeof messages.$inferSelect;
type ThreadRow = typeof threads.$inferSelect;
type WorkspaceRow = typeof workspaces.$inferSelect;
type AttachmentRow = Pick<
  typeof attachments.$inferSelect,
  "id" | "filename" | "mimeType" | "sizeBytes" | "messageId"
>;

// Drizzle's `mode: "date"` (the default for timestamp({ withTimezone: true })) always returns a
// real JS Date at runtime -- confirmed against drizzle-orm@1.0.0-rc.4's node-postgres codec
// (pg-core/codecs.js: `timestamptz: { normalize: textToDate }`, textToDate = (v) => new Date(v)).
// Message.sentAt/Chat.lastMessageAt/HistoryPage.nextCursor all require a real ISO string
// (z.iso.datetime()), so every timestamptz column read off a Drizzle query still needs this.
function toIsoString(value: Date): string {
  return value.toISOString();
}

// Surface the adapter's OWN failure instead of flattening every non-200 into a 502: a client 400
// stays a 400 (with the adapter's message), a 501 stays a 501, upstream 5xx becomes a 502.
async function adapterSendError(
  response: Response,
  platform: string,
): Promise<MessagingError> {
  const parsed = ErrorResponse.safeParse(
    await response.json().catch(() => null),
  );
  const message = parsed.success
    ? parsed.data.message
    : `${platform} adapter send failed: ${response.status}`;
  switch (response.status) {
    case 400:
      return new ValidationError("aggregate", message);
    case 501:
      return new NotSupportedError("aggregate", message);
    case 503:
      return new ConnectionError("aggregate", message);
    default:
      return new SendFailedError("aggregate", message);
  }
}

const ChatKindColumn = z.enum(["dm", "group", "channel"]);
const MessageKindColumn = z.enum(["regular", "system", "deleted"]);
const ThreadKindColumn = z.enum(["reply_chain", "named"]);
const Visibility = z.enum(["public", "private"]);

function toWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: WorkspaceId.parse(row.id),
    platform: row.platform,
    name: row.name,
    url: row.url ?? undefined,
    iconUrl: row.iconUrl ?? undefined,
  };
}

// Every table that holds a union has one read mapper that switches on `kind` and ends in
// `satisfies never`, so a new variant is a compile error until each mapper handles it.
function toChat(row: ChatRow, participantIds: string[]): Chat {
  const common = {
    id: ChatId.parse(row.id),
    lastMessageAt: row.lastMessageAt
      ? toIsoString(row.lastMessageAt)
      : undefined,
  };
  const workspaceId = row.workspaceId
    ? WorkspaceId.parse(row.workspaceId)
    : undefined;
  const access = row.access ? ChatAccess.parse(row.access) : undefined;
  const kind = ChatKindColumn.parse(row.kind);
  switch (kind) {
    case "dm":
      return {
        ...common,
        kind,
        isGroup: false,
        name: row.name ?? undefined,
        participantIds: participantIds.map((id) => ParticipantId.parse(id)),
        workspaceId,
        access,
      };
    case "group":
      return {
        ...common,
        kind,
        isGroup: true,
        name: row.name ?? undefined,
        participantIds: participantIds.map((id) => ParticipantId.parse(id)),
        platformKind: row.platformKind ?? undefined,
        workspaceId,
        access,
      };
    case "channel":
      return {
        ...common,
        kind,
        isGroup: true,
        participantIds: [],
        name: required(row.name, row, "name"),
        workspaceId: WorkspaceId.parse(
          required(row.workspaceId, row, "workspace_id"),
        ),
        platformKind: required(row.platformKind, row, "platform_kind"),
        visibility: Visibility.parse(
          required(row.visibility, row, "visibility"),
        ),
        archived: required(row.archived, row, "archived"),
        topic: row.topic ?? undefined,
        memberCount: row.memberCount ?? undefined,
        category:
          row.categoryId && row.categoryName
            ? { id: row.categoryId, name: row.categoryName }
            : undefined,
        posting: ChannelPosting.parse(required(row.posting, row, "posting")),
        access: ChatAccess.parse(required(row.access, row, "access")),
      };
    default:
      return kind satisfies never;
  }
}

// A CHECK constraint guarantees these columns for the kind; a null here means the row bypassed it.
function required<T>(value: T | null, row: { id: string }, column: string): T {
  if (value === null) {
    throw new Error(
      `row ${row.id} violates its kind's CHECK: ${column} is null`,
    );
  }
  return value;
}

interface ThreadStats {
  count: number;
}

// A placeholder row (kind null, see ensureThread) is not a valid Thread and is never served.
function toThread(
  row: ThreadRow,
  stats: ThreadStats | undefined,
): Thread | null {
  if (row.kind === null) {
    return null;
  }
  const kind = ThreadKindColumn.parse(row.kind);
  // The aggregator's own count of stored replies wins; the platform's figure covers a backfill
  // that stored only part of the discussion.
  const ownCount = stats?.count ?? 0;
  const replyCount =
    ownCount > 0 ? ownCount : (row.platformReplyCount ?? undefined);
  const common = {
    id: ThreadId.parse(row.id),
    chatId: ChatId.parse(row.chatId),
    replyCount,
    lastReplyAt: row.lastReplyAt ? toIsoString(row.lastReplyAt) : undefined,
  };
  switch (kind) {
    case "reply_chain":
      return {
        ...common,
        kind,
        rootMessageId: MessageId.parse(
          required(row.rootMessageId, row, "root_message_id"),
        ),
      };
    case "named":
      return {
        ...common,
        kind,
        title: required(row.title, row, "title"),
        root: ThreadRoot.parse(required(row.root, row, "root")),
        visibility: Visibility.parse(
          required(row.visibility, row, "visibility"),
        ),
        archive: ThreadArchive.parse(required(row.archive, row, "archive")),
        locked: required(row.locked, row, "locked"),
        createdAt: toIsoString(required(row.createdAt, row, "created_at")),
        access: row.access ? ThreadAccess.parse(row.access) : undefined,
      };
    default:
      return kind satisfies never;
  }
}

interface ReplySummaryRow {
  count: number;
  lastReplyAt: string;
}

function toMessageView(
  row: MessageRow,
  attachmentRows: AttachmentRow[],
  replies: ReplySummaryRow | undefined,
): MessageView {
  const kind = MessageKindColumn.parse(row.kind);
  const common = {
    id: MessageId.parse(row.id),
    chatId: ChatId.parse(row.chatId),
    sentAt: toIsoString(row.sentAt),
    platform: row.platform,
    thread: row.threadId
      ? { id: ThreadId.parse(row.threadId), alsoInChannel: row.alsoInChannel }
      : undefined,
  };
  const legacy = {
    senderId: ParticipantId.parse(row.senderId),
    text: row.text,
    replies,
  };
  switch (kind) {
    case "regular":
      return {
        ...common,
        ...legacy,
        kind,
        replyToId: row.replyToId ? MessageId.parse(row.replyToId) : undefined,
        attachments: attachmentRows.map((attachmentRow) => ({
          id: AttachmentId.parse(attachmentRow.id),
          filename: attachmentRow.filename,
          mimeType: attachmentRow.mimeType,
          sizeBytes: attachmentRow.sizeBytes ?? undefined,
        })),
        mentions: row.mentions.map((id) => ParticipantId.parse(id)),
        editedAt: row.editedAt ? toIsoString(row.editedAt) : undefined,
        senderDisplay: row.senderDisplayName
          ? {
              name: row.senderDisplayName,
              avatarUrl: row.senderAvatarUrl ?? undefined,
            }
          : undefined,
      };
    case "system":
      return {
        ...common,
        ...legacy,
        kind,
        attachments: [],
        action: SystemAction.parse(
          required(row.systemAction, row, "system_action"),
        ),
      };
    case "deleted":
      return {
        ...common,
        kind,
        deletedAt: toIsoString(required(row.deletedAt, row, "deleted_at")),
      };
    default:
      return kind satisfies never;
  }
}

const EPOCH = new Date(0);

// The thread list's sort key and its cursor position: the last reply, else creation, else epoch.
// Must match `threadSortKey` in SQL below.
function threadSortValue(row: ThreadRow): Date {
  return row.lastReplyAt ?? row.createdAt ?? EPOCH;
}

const threadSortKey = sql`coalesce(${threads.lastReplyAt}, ${threads.createdAt}, 'epoch'::timestamptz)`;

export class AggregatorBackend implements Backend {
  private readonly db: Db;
  private readonly s3: S3AttachmentStore;
  private readonly routes: AdapterRoute[];
  private readonly subscribers = new Set<(event: StandardEvent) => void>();

  constructor(config: AggregatorBackendConfig) {
    this.db = config.db;
    this.s3 = config.s3;
    this.routes = config.routes;
  }

  async getCapabilities(): Promise<AdapterCapabilities> {
    const capabilitiesPerRoute = await Promise.all(
      this.routes.map((route) => fetchAdapterCapabilities(route.baseUrl)),
    );
    return unionCapabilities(capabilitiesPerRoute);
  }

  async listWorkspaces(): Promise<Workspace[]> {
    const rows = await this.db.select().from(workspaces);
    return rows.map(toWorkspace);
  }

  async listChats(options?: ListChatsOptions): Promise<Chat[]> {
    const filters = [
      options?.workspaceId
        ? eq(chats.workspaceId, options.workspaceId)
        : undefined,
      options?.kind ? eq(chats.kind, options.kind) : undefined,
    ];
    const rows = await this.db
      .select()
      .from(chats)
      .where(and(...filters));
    // Each chat's participant lookup is independent of every other's -- no ordering requirement,
    // unlike the eager-download loops elsewhere in this codebase -- so this is a genuine
    // Promise.all() opportunity rather than a case to suppress the lint warning on.
    return Promise.all(
      rows.map(async (row) => {
        const participantRows = await this.db
          .select({ participantId: chatParticipants.participantId })
          .from(chatParticipants)
          .where(eq(chatParticipants.chatId, row.id));
        return toChat(
          row,
          participantRows.map((participantRow) => participantRow.participantId),
        );
      }),
    );
  }

  // Oldest-first, cursor resumes strictly after it, on the keyset (sent_at, id): two messages can
  // share a millisecond, and a cursor on sent_at alone skipped the second one at a page boundary.
  // Same direction as imessage-adapter's queryHistory, so a client sees one ordering whether it
  // talks to an adapter or to the aggregator.
  async history(
    chatId: string,
    options?: ChatHistoryOptions,
  ): Promise<HistoryPage<MessageView>> {
    const filters = [
      eq(messages.chatId, chatId),
      options?.includeDeleted ? undefined : ne(messages.kind, "deleted"),
      // `top`: messages outside any thread, plus thread replies also sent to the channel.
      options?.scope === "top"
        ? or(
            sql`${messages.threadId} is null`,
            eq(messages.alsoInChannel, true),
          )
        : undefined,
    ];
    return this.messagePage(filters, "asc", options);
  }

  // Newest-first, cursor resumes strictly before it (imessage-adapter's querySearch convention).
  // Tombstones are never search results.
  async search(
    query: string,
    options?: SearchOptions,
  ): Promise<HistoryPage<MessageView>> {
    const filters = [
      sql`${messages.text} ILIKE ${`%${query}%`}`,
      ne(messages.kind, "deleted"),
      options?.chatId ? eq(messages.chatId, options.chatId) : undefined,
      options?.threadId ? eq(messages.threadId, options.threadId) : undefined,
      options?.workspaceId
        ? inArray(
            messages.chatId,
            this.db
              .select({ id: chats.id })
              .from(chats)
              .where(eq(chats.workspaceId, options.workspaceId)),
          )
        : undefined,
    ];
    return this.messagePage(filters, "desc", options);
  }

  // The replies of one thread, oldest first, tombstones included, never the root.
  async threadHistory(
    threadId: string,
    options?: HistoryOptions,
  ): Promise<HistoryPage<MessageView>> {
    const [thread] = await this.db
      .select()
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    const rootInThread =
      thread?.kind === "named" &&
      ThreadRoot.parse(thread.root).placement === "thread";
    const filters = [
      eq(messages.threadId, threadId),
      rootInThread && thread?.rootMessageId
        ? ne(messages.id, thread.rootMessageId)
        : undefined,
    ];
    if (!thread) {
      throw new NotFoundError("aggregate", `Unknown thread: ${threadId}`);
    }
    return this.messagePage(filters, "asc", options);
  }

  private async messagePage(
    filters: (SQL | undefined)[],
    direction: "asc" | "desc",
    options: HistoryOptions | undefined,
  ): Promise<HistoryPage<MessageView>> {
    const limit = resolveLimit(options?.limit);
    const cursor = decodeCursor(options?.cursor);
    const sentAt =
      direction === "asc" ? asc(messages.sentAt) : desc(messages.sentAt);
    const id = direction === "asc" ? asc(messages.id) : desc(messages.id);
    const after = direction === "asc";
    let position: SQL | undefined;
    if (cursor?.id === undefined && cursor) {
      // An old ISO-only cursor: strictly after (history) or before (search) that instant.
      position = after
        ? sql`${messages.sentAt} > ${cursor.sentAt.toISOString()}::timestamptz`
        : sql`${messages.sentAt} < ${cursor.sentAt.toISOString()}::timestamptz`;
    } else if (cursor) {
      const at = cursor.sentAt.toISOString();
      position = after
        ? sql`(${messages.sentAt}, ${messages.id}) > (${at}::timestamptz, ${cursor.id})`
        : sql`(${messages.sentAt}, ${messages.id}) < (${at}::timestamptz, ${cursor.id})`;
    }
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(...filters, position))
      .orderBy(sentAt, id)
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const lastRow = page[page.length - 1];
    return {
      messages: await this.hydrateMessages(page),
      nextCursor:
        rows.length > limit && lastRow
          ? encodeCursor(lastRow.sentAt, lastRow.id)
          : undefined,
    };
  }

  // Attachments and reply summaries for a whole page at once, not one query per message.
  private async hydrateMessages(rows: MessageRow[]): Promise<MessageView[]> {
    if (rows.length === 0) {
      return [];
    }
    const ids = rows.map((row) => row.id);
    const attachmentRows = await this.db
      .select({
        id: attachments.id,
        filename: attachments.filename,
        mimeType: attachments.mimeType,
        sizeBytes: attachments.sizeBytes,
        messageId: attachments.messageId,
      })
      .from(attachments)
      .where(inArray(attachments.messageId, ids));
    const replies = await this.replySummaries(ids);
    return rows.map((row) =>
      toMessageView(
        row,
        attachmentRows.filter(
          (attachmentRow) => attachmentRow.messageId === row.id,
        ),
        replies.get(row.id),
      ),
    );
  }

  // "12 replies" on a message that roots a thread in its chat: a reply_chain thread, or a named
  // thread started from this message. A forum post (root inside its own thread) roots nothing.
  private async replySummaries(
    messageIds: string[],
  ): Promise<Map<string, ReplySummaryRow>> {
    const result = new Map<string, ReplySummaryRow>();
    const rootRows = await this.db
      .select({ id: threads.id, rootMessageId: threads.rootMessageId })
      .from(threads)
      .where(
        and(
          inArray(threads.rootMessageId, messageIds),
          or(
            eq(threads.kind, "reply_chain"),
            sql`${threads.root}->>'placement' = 'chat'`,
          ),
        ),
      );
    if (rootRows.length === 0) {
      return result;
    }
    const stats = await this.threadStats(rootRows.map((row) => row.id));
    for (const row of rootRows) {
      const stat = stats.get(row.id);
      if (row.rootMessageId && stat && stat.count > 0 && stat.lastReplyAt) {
        result.set(row.rootMessageId, {
          count: stat.count,
          lastReplyAt: toIsoString(stat.lastReplyAt),
        });
      }
    }
    return result;
  }

  // Stored replies per thread; tombstones are not replies.
  private async threadStats(
    threadIds: string[],
  ): Promise<Map<string, { count: number; lastReplyAt: Date | null }>> {
    const result = new Map<
      string,
      { count: number; lastReplyAt: Date | null }
    >();
    if (threadIds.length === 0) {
      return result;
    }
    const rows = await this.db
      .select({
        threadId: messages.threadId,
        count: count(),
        lastReplyAt: max(messages.sentAt),
      })
      .from(messages)
      .where(
        and(
          inArray(messages.threadId, threadIds),
          ne(messages.kind, "deleted"),
        ),
      )
      .groupBy(messages.threadId);
    for (const row of rows) {
      if (row.threadId) {
        result.set(row.threadId, {
          count: Number(row.count),
          lastReplyAt: row.lastReplyAt,
        });
      }
    }
    return result;
  }

  async listThreads(
    chatId: string,
    options?: ThreadListOptions,
  ): Promise<ThreadPage> {
    const limit = resolveLimit(options?.limit);
    const cursor = decodeCursor(options?.cursor);
    const archivedState = sql`coalesce(${threads.archive}->>'state', 'open')`;
    const filters = [
      eq(threads.chatId, chatId),
      sql`${threads.kind} is not null`,
      options?.archived === undefined
        ? undefined
        : options.archived
          ? sql`${archivedState} = 'archived'`
          : sql`${archivedState} <> 'archived'`,
      cursor
        ? cursor.id === undefined
          ? sql`${threadSortKey} < ${cursor.sentAt.toISOString()}::timestamptz`
          : sql`(${threadSortKey}, ${threads.id}) < (${cursor.sentAt.toISOString()}::timestamptz, ${cursor.id})`
        : undefined,
    ];
    const rows = await this.db
      .select()
      .from(threads)
      .where(and(...filters))
      .orderBy(desc(threadSortKey), desc(threads.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const stats = await this.threadStats(page.map((row) => row.id));
    const lastRow = page[page.length - 1];
    return {
      threads: page.flatMap((row) => {
        const thread = toThread(row, stats.get(row.id));
        return thread ? [thread] : [];
      }),
      nextCursor:
        rows.length > limit && lastRow
          ? encodeCursor(threadSortValue(lastRow), lastRow.id)
          : undefined,
    };
  }

  // 404 for an id never announced AND for a placeholder: a placeholder is not a valid Thread yet.
  async getThread(threadId: string): Promise<ThreadView> {
    const [row] = await this.db
      .select()
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    const stats = row
      ? (await this.threadStats([row.id])).get(row.id)
      : undefined;
    const thread = row ? toThread(row, stats) : null;
    if (!row || !thread) {
      throw new NotFoundError("aggregate", `Unknown thread: ${threadId}`);
    }
    // The root wherever it lives; null for a standalone thread or a root never stored.
    const rootId =
      thread.kind === "named" && thread.root.placement === "none"
        ? null
        : row.rootMessageId;
    if (rootId === null) {
      return { thread, root: null };
    }
    const [rootRow] = await this.db
      .select()
      .from(messages)
      .where(eq(messages.id, rootId))
      .limit(1);
    const [root] = rootRow ? await this.hydrateMessages([rootRow]) : [];
    return { thread, root: root ?? null };
  }

  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    const rows = await this.db
      .select({
        id: attachments.id,
        filename: attachments.filename,
        mimeType: attachments.mimeType,
        sizeBytes: attachments.sizeBytes,
        s3Key: attachments.s3Key,
        messageId: attachments.messageId,
      })
      .from(attachments)
      .where(eq(attachments.id, attachmentId));
    const row = rows[0];
    if (!row) {
      throw new SendFailedError(
        "aggregate",
        `Unknown attachment: ${attachmentId}`,
      );
    }
    if (row.s3Key) {
      const object = await this.s3.fetch(row.s3Key);
      if (object) {
        return {
          data: object.data,
          mimeType: object.mimeType,
          filename: row.filename,
        };
      }
    }
    // s3_key still null (attachment not yet uploaded) — fall back to the origin adapter, resolved
    // from the owning message's platform prefix (same routing rule send() uses for chatIds).
    const route = resolveAdapterRoute(this.routes, row.messageId);
    if (!route) {
      throw new SendFailedError(
        "aggregate",
        `No route to fetch attachment: ${attachmentId}`,
      );
    }
    const response = await fetch(
      `${route.baseUrl}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    if (response.status !== HTTP_OK) {
      throw new SendFailedError(
        "aggregate",
        `Origin adapter returned ${response.status} for ${attachmentId}`,
      );
    }
    const data = Buffer.from(await response.arrayBuffer());
    return {
      data,
      mimeType: response.headers.get("content-type") ?? row.mimeType,
      filename: row.filename,
    };
  }

  async send(request: SendMessageRequest): Promise<MessageRegular> {
    const { chatId } = request.target;
    const route = resolveAdapterRoute(this.routes, chatId);
    if (!route) {
      throw new SendFailedError(
        "aggregate",
        `No adapter configured for chatId: ${chatId}`,
      );
    }
    const response = await this.forward(
      route,
      "/messages",
      buildSendMessageFormData(request),
    );
    // Validate rather than trust: this crosses a network boundary to a separate process, and
    // Response.json() is typed Promise<unknown> — an unvalidated cast would both defeat the type
    // system and let a malformed adapter response silently corrupt whatever reads this Message
    // downstream (e.g. Task 13's REST handler returning it directly to an HTTP caller).
    return MessageRegular.parse(await response.json());
  }

  async createThread(input: CreateThreadInput): Promise<CreateThreadResult> {
    const route = resolveAdapterRoute(this.routes, input.chatId);
    if (!route) {
      throw new SendFailedError(
        "aggregate",
        `No adapter configured for chatId: ${input.chatId}`,
      );
    }
    const response = await this.forward(
      route,
      `/chats/${encodeURIComponent(input.chatId)}/threads`,
      buildCreateThreadFormData(input),
    );
    return CreateThreadResponse.parse(await response.json());
  }

  // Rebuild the multipart body with the SAME serializer the adapter's parser inverts, so the proxy
  // hop can't drift on field names. fetch() derives the multipart Content-Type + boundary from the
  // FormData itself — do NOT set content-type manually. The aggregator buffers the attachment bytes
  // in memory to re-forward; true end-to-end streaming is out of scope (SPC-41).
  private async forward(
    route: AdapterRoute,
    path: string,
    body: FormData,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${route.baseUrl}${path}`, {
        method: "POST",
        body,
      });
    } catch (error) {
      // Transport failure (adapter down / connection refused / DNS): a structured 503, not the
      // bare 500 an uncaught fetch rejection would yield.
      throw new ConnectionError(
        "aggregate",
        `${route.platform} adapter unreachable`,
        { cause: error },
      );
    }
    if (response.status !== HTTP_OK) {
      throw await adapterSendError(response, route.platform);
    }
    return response;
  }

  watch(onEvent: (event: StandardEvent) => void): () => void {
    this.subscribers.add(onEvent);
    return () => this.subscribers.delete(onEvent);
  }

  // Called by the queue consumer's onEvent — persists via applyStandardEvent, then rebroadcasts
  // to every local WS subscriber, regardless of whether that event type was persisted (typing/
  // presence flow through here too, live-only, matching the design spec's "optionally
  // re-broadcast" language).
  async ingestEvent(
    deps: Parameters<typeof applyStandardEvent>[0],
    event: StandardEvent,
  ): Promise<void> {
    await applyStandardEvent(deps, event);
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  async stop(): Promise<void> {
    // Connection lifecycle (queue consumer, db pool) is owned by server.ts's bootstrap, not this
    // class — mirrors the existing two adapters' Backend.stop() being the sole owner of *their*
    // platform connection, which this class doesn't have (it has no live platform connection of
    // its own; send() borrows the target adapter's).
  }
}
