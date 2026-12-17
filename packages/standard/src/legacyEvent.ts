/**
 * Upgrades an event published by an adapter built before the tagged unions (spec §9), so the
 * aggregator can still parse what was in the main, retry or parking queue at deploy time.
 *
 * Outside the schemas on purpose: the generated documents show only the tagged form. Transitional:
 * delete it in the release after the one that introduced `Chat.kind`, `Message.kind` and
 * `message.edited.content`.
 *
 * Fills only what is missing, and only on the three event types that gained a required tag:
 *   - `chat.upserted`: `chat.kind` from `isGroup` ("group" / "dm");
 *   - `message.created`: `message.kind = "regular"`, `message.mentions = []`;
 *   - `message.edited`: `content = { scope: "text" }`.
 * Anything else, including an already-tagged event, is returned unchanged.
 */
export function upgradeLegacyEvent(raw: unknown): unknown {
  if (!isRecord(raw)) {
    return raw;
  }
  switch (raw.type) {
    case "chat.upserted": {
      const chat = raw.chat;
      if (!isRecord(chat) || "kind" in chat) {
        return raw;
      }
      return { ...raw, chat: { ...chat, kind: chat.isGroup ? "group" : "dm" } };
    }
    case "message.created": {
      const message = raw.message;
      if (!isRecord(message) || "kind" in message) {
        return raw;
      }
      return {
        ...raw,
        message: {
          ...message,
          kind: "regular",
          mentions: message.mentions ?? [],
        },
      };
    }
    case "message.edited":
      return "content" in raw ? raw : { ...raw, content: { scope: "text" } };
    default:
      return raw;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
