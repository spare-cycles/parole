import type { Chat, Thread } from "@parole/standard/contract";
import { useCallback, useMemo, useState } from "react";
import type { ParoleClient } from "./api.js";
import { ErrorNotice } from "./ErrorNotice.js";
import { nativePart } from "./ids.js";
import { MessageItem } from "./MessageItem.js";
import { MessagePager } from "./MessagePager.js";
import { useAsync } from "./useAsync.js";

const NO_THREADS: Thread[] = [];

export function chatTitle(chat: Chat): string {
  if (chat.name) {
    return chat.kind === "channel" ? `#${chat.name}` : chat.name;
  }
  return chat.participantIds.map(nativePart).join(", ") || nativePart(chat.id);
}

export function threadTitle(thread: Thread): string {
  return thread.kind === "named" ? thread.title : "Reply thread";
}

function ThreadList({
  threads,
  onOpen,
}: {
  threads: Thread[];
  onOpen: (thread: Thread) => void;
}) {
  // A reply chain opens from its root message; only named threads need a list of their own.
  const named = threads.filter((thread) => thread.kind === "named");
  if (named.length === 0) {
    return null;
  }
  return (
    <section className="threads">
      <h3>Threads</h3>
      <ul>
        {named.map((thread) => (
          <li key={thread.id}>
            <button
              type="button"
              className="link"
              onClick={() => onOpen(thread)}
            >
              {threadTitle(thread)}
              {thread.replyCount === undefined ? "" : ` (${thread.replyCount})`}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ThreadRoot({
  client,
  thread,
}: {
  client: ParoleClient;
  thread: Thread;
}) {
  const load = useCallback(() => client.thread(thread.id), [client, thread.id]);
  const { state } = useAsync(load);
  if (state.status === "error") {
    return <ErrorNotice error={state.error} />;
  }
  if (state.status === "loading" || state.data.root === null) {
    return null;
  }
  return (
    <ul className="thread-root">
      <MessageItem message={state.data.root} />
    </ul>
  );
}

export function ChatView({
  client,
  chat,
  threadsSupported,
}: {
  client: ParoleClient;
  chat: Chat;
  threadsSupported: boolean;
}) {
  const [openThread, setOpenThread] = useState<Thread | null>(null);
  const loadThreads = useCallback(
    async () =>
      threadsSupported ? (await client.threads(chat.id)).threads : NO_THREADS,
    [client, chat.id, threadsSupported],
  );
  const { state: threadsState } = useAsync(loadThreads);
  const threads =
    threadsState.status === "ready" ? threadsState.data : NO_THREADS;
  const threadsByRoot = useMemo(
    () =>
      new Map(
        threads.flatMap((thread): [string, Thread][] => {
          if (thread.kind === "reply_chain") {
            return [[thread.rootMessageId, thread]];
          }
          return thread.root.placement === "chat"
            ? [[thread.root.messageId, thread]]
            : [];
        }),
      ),
    [threads],
  );

  const fetchChat = useCallback(
    (cursor: string | undefined) =>
      client.history(chat.id, {
        cursor,
        scope: threadsSupported ? "top" : undefined,
        includeDeleted: true,
      }),
    [client, chat.id, threadsSupported],
  );
  const openThreadId = openThread?.id;
  const fetchThread = useCallback(
    (cursor: string | undefined) => {
      if (openThreadId === undefined) {
        throw new Error("no thread open");
      }
      return client.threadHistory(openThreadId, { cursor });
    },
    [client, openThreadId],
  );

  return (
    <div className="chat">
      <header className="chat-header">
        <h2>{chatTitle(chat)}</h2>
        {chat.kind === "channel" && chat.topic ? (
          <p className="muted">{chat.topic}</p>
        ) : null}
        {chat.access?.state === "lost" ? (
          <p className="notice">The bridge lost access to this chat.</p>
        ) : null}
      </header>
      {openThread ? (
        <>
          <button
            type="button"
            className="link"
            onClick={() => setOpenThread(null)}
          >
            ← Back to {chatTitle(chat)}
          </button>
          <h3>{threadTitle(openThread)}</h3>
          <ThreadRoot client={client} thread={openThread} />
          <MessagePager key={openThread.id} fetchPage={fetchThread} />
        </>
      ) : (
        <>
          {threadsState.status === "error" ? (
            <ErrorNotice error={threadsState.error} />
          ) : null}
          <ThreadList threads={threads} onOpen={setOpenThread} />
          <MessagePager
            key={chat.id}
            fetchPage={fetchChat}
            threadsByRoot={threadsByRoot}
            onOpenThread={setOpenThread}
          />
        </>
      )}
    </div>
  );
}
