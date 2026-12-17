import type { Chat } from "@parole/standard/contract";
import { chatTitle } from "./ChatView.js";
import { platformOf } from "./ids.js";

export function ChatList({
  chats,
  selectedId,
  onSelect,
}: {
  chats: Chat[];
  selectedId: string | null;
  onSelect: (chat: Chat) => void;
}) {
  if (chats.length === 0) {
    return <p className="notice">No chats yet.</p>;
  }
  return (
    <ul className="chat-list">
      {chats.map((chat) => (
        <li key={chat.id}>
          <button
            type="button"
            aria-current={chat.id === selectedId}
            onClick={() => onSelect(chat)}
          >
            <span className="chat-name">{chatTitle(chat)}</span>
            <span className="muted small">
              {platformOf(chat.id)} · {chat.kind}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
