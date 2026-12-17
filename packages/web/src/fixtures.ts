import {
  makeChatId,
  makeMessageId,
  makeParticipantId,
  makeThreadId,
  makeWorkspaceId,
} from "@parole/standard/contract";

export const chatId = makeChatId("slack", "C1");
export const sender = makeParticipantId("slack", "user", "U1");
export const sentAt = "2026-12-17T10:00:00.000Z";

export const capabilitiesBody = {
  platform: "aggregate",
  operations: {
    send: false,
    listChats: true,
    history: true,
    search: true,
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
};

export const dmBody = {
  kind: "dm",
  id: makeChatId("imessage", "d1"),
  isGroup: false,
  participantIds: [makeParticipantId("imessage", "handle", "+33600000001")],
  name: "Ada",
};

export const channelBody = {
  kind: "channel",
  id: chatId,
  isGroup: true,
  participantIds: [],
  name: "general",
  workspaceId: makeWorkspaceId("slack", "T1"),
  platformKind: "public_channel",
  visibility: "public",
  archived: false,
  posting: { mode: "messages" },
  access: { state: "lost", since: sentAt },
};

const base = { chatId, sentAt, platform: "slack" };
export const regularBody = {
  ...base,
  kind: "regular",
  id: makeMessageId("slack", "1"),
  senderId: sender,
  text: "hello",
  attachments: [],
  mentions: [],
};
export const systemBody = {
  ...base,
  kind: "system",
  id: makeMessageId("slack", "2"),
  senderId: sender,
  text: "Ada joined #general",
  attachments: [],
  action: { action: "participant_joined", participantId: sender },
};
export const deletedBody = {
  ...base,
  kind: "deleted",
  id: makeMessageId("slack", "3"),
  deletedAt: sentAt,
};
export const threadBody = {
  kind: "reply_chain",
  id: makeThreadId("slack", "C1-1"),
  chatId,
  rootMessageId: regularBody.id,
  replyCount: 2,
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
