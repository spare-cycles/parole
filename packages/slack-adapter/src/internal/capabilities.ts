import type { AdapterCapabilities } from "@parole/standard";

/**
 * What this adapter reports. Everything that reads or writes through a request is `false`:
 * reads belong to the aggregator (the adapter rule), and sending, editing, deleting and reacting
 * are off until the aggregator has authentication (contract decisions 3 to 5). `threadDeleted` and
 * `reactionCleared` are `false` because Slack has no such events (slack.md §7).
 */
export const SLACK_CAPABILITIES: AdapterCapabilities = {
  platform: "slack",
  operations: {
    send: false,
    listChats: false,
    history: false,
    search: false,
    getAttachment: true,
  },
  events: {
    messageCreated: true,
    messageEdited: true,
    messageDeleted: true,
    reactionAdded: true,
    reactionRemoved: true,
    receiptRead: false,
    receiptDelivered: false,
    typing: false,
    presence: false,
    groupChanged: true,
  },
  conversations: {
    operations: {
      listWorkspaces: false,
      listThreads: false,
      threadHistory: false,
      sendToThread: false,
      createThread: false,
      alsoInChannel: false,
      editMessage: false,
      deleteMessage: false,
      react: false,
    },
    events: {
      workspaceUpserted: true,
      channelChanged: true,
      chatDeleted: true,
      threadUpserted: true,
      threadDeleted: false,
      reactionCleared: false,
      reactionsReplaced: true,
      participantUpserted: true,
      systemMessages: true,
    },
  },
};
