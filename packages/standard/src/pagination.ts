import type { ChatId, ThreadId, WorkspaceId } from "./ids.js";
import type { Message } from "./message.js";

/** The page size every `history`/`search` implementation falls back to when none is usable. */
export const DEFAULT_HISTORY_LIMIT = 50;

/**
 * What a caller may ask of `history`/`search` -- declared once, here, rather than per package
 * (SPC-51).
 *
 * All three services (`imessage-adapter`, `whatsapp-adapter`, `aggregator`) previously declared
 * this and `HistoryPage` byte-for-byte identically in their own `internal/backend.ts`. Structural
 * typing means nothing ever complained -- a drift in one copy would compile fine right up until
 * the shape reached a route response, which is the wire contract this package exists to own. The
 * two halves also belong beside `resolveLimit` specifically: `limit` below is precisely the input
 * it rejects-or-accepts, and `nextCursor` is the other half of the `limit + 1` trick every
 * implementation uses to detect "more rows exist" without a COUNT query.
 */
export interface HistoryOptions {
  cursor?: string;
  limit?: number;
}

/**
 * `scope: "all"` (the default, today's meaning) returns every message of the chat, thread replies
 * included; `"top"` returns messages outside any thread plus replies sent `alsoInChannel`.
 * Tombstones only come back with `includeDeleted: true`.
 */
export interface ChatHistoryOptions extends HistoryOptions {
  scope?: HistoryScope;
  includeDeleted?: boolean;
}
export type HistoryScope = "all" | "top";

export interface SearchOptions extends HistoryOptions {
  workspaceId?: WorkspaceId;
  chatId?: ChatId;
  threadId?: ThreadId;
}

export interface ThreadListOptions extends HistoryOptions {
  archived?: boolean;
}

/**
 * One page of `history`/`search` results. See `HistoryOptions` for why it lives here. Generic in
 * the element: adapters page `Message`s, the aggregator pages `MessageView`s (with reply summaries
 * and tombstones). `Message` is assignable to `MessageView`, so one route schema serves both.
 */
export interface HistoryPage<T = Message> {
  messages: T[];
  nextCursor?: string;
}

/**
 * Resolves a caller-supplied page size, falling back to `fallback` for anything unusable.
 *
 * This lives once, here, because it was previously three near-copies -- two in imessage-adapter and
 * an inline ternary in the aggregator -- and the copies had already drifted: the aggregator's
 * omitted the integer check, so `?limit=2.5` silently floored to 2 there while the adapters
 * answered with the default (SPC-46).
 *
 * Three inputs must fall back rather than reach a query, and each for its own reason:
 *
 *   - **0** collapses the `limit + 1` "is there another page?" trick every caller here uses: the
 *     page comes back empty, so `nextCursor` is dropped even though rows exist, which reads to a
 *     client as the end of results when it is nothing of the kind.
 *   - **negative** reaches SQLite's LIMIT clause as-is, and SQLite reads a negative limit as
 *     *no limit* -- returning the entire table.
 *   - **non-integer** is simply not a page size; accepting it means each backend picks its own
 *     rounding, which is exactly the drift above.
 */
export function resolveLimit(
  limit: number | undefined,
  fallback: number = DEFAULT_HISTORY_LIMIT,
): number {
  return typeof limit === "number" && Number.isInteger(limit) && limit > 0
    ? limit
    : fallback;
}
