import type { HistoryPageResponse, Thread } from "@parole/standard/contract";
import { useCallback, useEffect, useState } from "react";
import { type ApiError, toApiError } from "./api.js";
import { ErrorNotice } from "./ErrorNotice.js";
import { MessageItem } from "./MessageItem.js";

/** Oldest-first pages joined into one list; a new `fetchPage` (another chat or thread) starts over. */
export function MessagePager({
  fetchPage,
  threadsByRoot,
  onOpenThread,
}: {
  fetchPage: (cursor: string | undefined) => Promise<HistoryPageResponse>;
  threadsByRoot?: ReadonlyMap<string, Thread>;
  onOpenThread?: (thread: Thread) => void;
}) {
  const [messages, setMessages] = useState<HistoryPageResponse["messages"]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);

  const load = useCallback(
    async (cursor: string | undefined) => {
      setLoading(true);
      setError(null);
      try {
        const page = await fetchPage(cursor);
        setMessages((previous) =>
          cursor === undefined
            ? page.messages
            : [...previous, ...page.messages],
        );
        setNextCursor(page.nextCursor);
      } catch (cause) {
        setError(toApiError(cause));
      } finally {
        setLoading(false);
      }
    },
    [fetchPage],
  );

  useEffect(() => {
    setMessages([]);
    setNextCursor(undefined);
    void load(undefined);
  }, [load]);

  return (
    <div className="messages">
      {!loading && !error && messages.length === 0 ? (
        <p className="notice">No messages.</p>
      ) : null}
      <ul>
        {messages.map((message) => (
          <MessageItem
            key={message.id}
            message={message}
            thread={threadsByRoot?.get(message.id)}
            onOpenThread={onOpenThread}
          />
        ))}
      </ul>
      {error ? <ErrorNotice error={error} /> : null}
      {loading ? <p className="notice">Loading…</p> : null}
      {nextCursor && !loading ? (
        <button type="button" onClick={() => void load(nextCursor)}>
          Load more
        </button>
      ) : null}
    </div>
  );
}
