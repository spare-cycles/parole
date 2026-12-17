import { z } from "@hono/zod-openapi";

export const AdapterCapabilities = z.object({
  platform: z.string(),
  operations: z.object({
    send: z.boolean(),
    listChats: z.boolean(),
    history: z.boolean(),
    search: z.boolean(),
    getAttachment: z.boolean(),
  }),
  events: z.object({
    messageCreated: z.boolean(),
    messageEdited: z.boolean(),
    messageDeleted: z.boolean(),
    reactionAdded: z.boolean(),
    reactionRemoved: z.boolean(),
    receiptRead: z.boolean(),
    receiptDelivered: z.boolean(),
    typing: z.boolean(),
    presence: z.boolean(),
    groupChanged: z.boolean(),
  }),
  // Workspaces, channels and threads. Absent means every flag is false, so iMessage and WhatsApp
  // report nothing new.
  conversations: z
    .object({
      operations: z.object({
        listWorkspaces: z.boolean(),
        listThreads: z.boolean(),
        threadHistory: z.boolean(),
        sendToThread: z.boolean(),
        createThread: z.boolean(),
        alsoInChannel: z.boolean(),
        // Outbound, phase 2: the routes are reserved and every adapter reports false.
        editMessage: z.boolean(),
        deleteMessage: z.boolean(),
        react: z.boolean(),
      }),
      events: z.object({
        workspaceUpserted: z.boolean(),
        channelChanged: z.boolean(),
        chatDeleted: z.boolean(),
        threadUpserted: z.boolean(),
        threadDeleted: z.boolean(),
        reactionCleared: z.boolean(),
        reactionsReplaced: z.boolean(),
        participantUpserted: z.boolean(),
        systemMessages: z.boolean(),
      }),
    })
    .optional(),
});
export type AdapterCapabilities = z.infer<typeof AdapterCapabilities>;
