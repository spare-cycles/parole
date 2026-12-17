import { AdapterCapabilities } from "@parole/standard";

const HTTP_OK = 200;

function unionOperations(
  all: AdapterCapabilities[],
): AdapterCapabilities["operations"] {
  return {
    send: all.some((caps) => caps.operations.send),
    listChats: all.some((caps) => caps.operations.listChats),
    history: all.some((caps) => caps.operations.history),
    search: all.some((caps) => caps.operations.search),
    getAttachment: all.some((caps) => caps.operations.getAttachment),
  };
}

function unionEvents(
  all: AdapterCapabilities[],
): AdapterCapabilities["events"] {
  return {
    messageCreated: all.some((caps) => caps.events.messageCreated),
    messageEdited: all.some((caps) => caps.events.messageEdited),
    messageDeleted: all.some((caps) => caps.events.messageDeleted),
    reactionAdded: all.some((caps) => caps.events.reactionAdded),
    reactionRemoved: all.some((caps) => caps.events.reactionRemoved),
    receiptRead: all.some((caps) => caps.events.receiptRead),
    receiptDelivered: all.some((caps) => caps.events.receiptDelivered),
    typing: all.some((caps) => caps.events.typing),
    presence: all.some((caps) => caps.events.presence),
    groupChanged: all.some((caps) => caps.events.groupChanged),
  };
}

type Conversations = NonNullable<AdapterCapabilities["conversations"]>;

// The three read operations are true unconditionally: the aggregator serves them from its own
// store for every platform, whatever its adapters can read. That is why this group is never absent.
function unionConversations(all: AdapterCapabilities[]): Conversations {
  const present = all.flatMap((caps) =>
    caps.conversations ? [caps.conversations] : [],
  );
  const op = (pick: (c: Conversations["operations"]) => boolean) =>
    present.some((c) => pick(c.operations));
  const ev = (pick: (c: Conversations["events"]) => boolean) =>
    present.some((c) => pick(c.events));
  return {
    operations: {
      listWorkspaces: true,
      listThreads: true,
      threadHistory: true,
      sendToThread: op((o) => o.sendToThread),
      createThread: op((o) => o.createThread),
      alsoInChannel: op((o) => o.alsoInChannel),
      editMessage: op((o) => o.editMessage),
      deleteMessage: op((o) => o.deleteMessage),
      react: op((o) => o.react),
    },
    events: {
      workspaceUpserted: ev((e) => e.workspaceUpserted),
      channelChanged: ev((e) => e.channelChanged),
      chatDeleted: ev((e) => e.chatDeleted),
      threadUpserted: ev((e) => e.threadUpserted),
      threadDeleted: ev((e) => e.threadDeleted),
      reactionCleared: ev((e) => e.reactionCleared),
      reactionsReplaced: ev((e) => e.reactionsReplaced),
      participantUpserted: ev((e) => e.participantUpserted),
      systemMessages: ev((e) => e.systemMessages),
    },
  };
}

export function unionCapabilities(
  all: AdapterCapabilities[],
): AdapterCapabilities {
  const conversations = unionConversations(all);
  return {
    platform: "aggregate",
    operations: unionOperations(all),
    events: unionEvents(all),
    conversations,
  };
}

export async function fetchAdapterCapabilities(
  baseUrl: string,
): Promise<AdapterCapabilities> {
  const response = await fetch(`${baseUrl}/capabilities`);
  if (response.status !== HTTP_OK) {
    throw new Error(
      `fetchAdapterCapabilities: ${baseUrl} returned ${response.status}`,
    );
  }
  return AdapterCapabilities.parse(await response.json());
}
