import type {
  MessageView,
  MessageViewRegular,
  Thread,
} from "@parole/standard/contract";
import type { z } from "zod";
import { nativePart } from "./ids.js";

type RegularMessage = z.infer<typeof MessageViewRegular>;

function time(iso: string): string {
  return new Date(iso).toLocaleString();
}

function repliesLabel(count: number): string {
  return `${count} ${count === 1 ? "reply" : "replies"}`;
}

function Replies({
  count,
  thread,
  onOpenThread,
}: {
  count: number | undefined;
  thread?: Thread;
  onOpenThread?: (thread: Thread) => void;
}) {
  if (thread && onOpenThread) {
    return (
      <button
        type="button"
        className="link"
        onClick={() => onOpenThread(thread)}
      >
        {count === undefined ? "Open thread" : repliesLabel(count)}
      </button>
    );
  }
  return count === undefined ? null : (
    <small className="muted">{repliesLabel(count)}</small>
  );
}

function RegularItem({
  message,
  thread,
  onOpenThread,
}: {
  message: RegularMessage;
  thread?: Thread;
  onOpenThread?: (thread: Thread) => void;
}) {
  return (
    <li className="message">
      <header>
        <strong title={message.senderId}>
          {message.senderDisplay?.name ?? nativePart(message.senderId)}
        </strong>{" "}
        <time>{time(message.sentAt)}</time>
        {message.editedAt ? <span className="muted"> (edited)</span> : null}
      </header>
      <p>{message.text}</p>
      {message.attachments.length > 0 ? (
        <ul className="attachments">
          {message.attachments.map((attachment) => (
            <li key={attachment.id}>
              Attachment: {attachment.filename} ({attachment.mimeType})
            </li>
          ))}
        </ul>
      ) : null}
      <Replies
        count={message.replies?.count ?? thread?.replyCount}
        thread={thread}
        onOpenThread={onOpenThread}
      />
    </li>
  );
}

export function MessageItem({
  message,
  thread,
  onOpenThread,
}: {
  message: MessageView;
  /** The thread this message roots, when the server reported it. */
  thread?: Thread;
  onOpenThread?: (thread: Thread) => void;
}) {
  switch (message.kind) {
    case "deleted":
      return (
        <li className="message deleted">
          <em>Message deleted</em> <time>{time(message.deletedAt)}</time>
        </li>
      );
    case "system":
      return (
        <li className="message system">
          {message.text} <time>{time(message.sentAt)}</time>
        </li>
      );
    case "regular":
      return (
        <RegularItem
          message={message}
          thread={thread}
          onOpenThread={onOpenThread}
        />
      );
  }
}
