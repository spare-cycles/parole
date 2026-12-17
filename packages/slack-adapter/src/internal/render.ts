export interface TextLookups {
  userName(userId: string): string | undefined;
  channelName(channelId: string): string | undefined;
}

export interface RenderedText {
  text: string;
  /** Slack user ids mentioned, in order of first appearance, without repeats. */
  mentionedUserIds: string[];
}

// Slack wraps every special token in <...>; anything literal is escaped as &amp; &lt; &gt;.
const TOKEN = /<([^<>]+)>/g;

function decodeEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function renderBroadcast(target: string, label: string | undefined): string {
  if (target.startsWith("!subteam^")) {
    return label ?? "@group";
  }
  return label ?? `@${target.slice(1)}`;
}

/** Slack mrkdwn to the contract's readable plain text (contract §4.6). */
export function renderSlackText(
  raw: string,
  lookups: TextLookups,
): RenderedText {
  const mentionedUserIds: string[] = [];
  const replaced = raw.replace(TOKEN, (_whole, body: string) => {
    const [target = "", label] = body.split("|", 2);
    if (target.startsWith("@")) {
      const userId = target.slice(1);
      if (!mentionedUserIds.includes(userId)) {
        mentionedUserIds.push(userId);
      }
      return `@${label ?? lookups.userName(userId) ?? userId}`;
    }
    if (target.startsWith("#")) {
      const channelId = target.slice(1);
      return `#${label ?? lookups.channelName(channelId) ?? channelId}`;
    }
    if (target.startsWith("!")) {
      return renderBroadcast(target, label);
    }
    return label ?? target.replace(/^mailto:/, "");
  });
  return { text: decodeEntities(replaced), mentionedUserIds };
}
