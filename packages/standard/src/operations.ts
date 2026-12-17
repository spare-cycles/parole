import { createRoute, z } from "@hono/zod-openapi";
import { AdapterCapabilities } from "./capabilities.js";
import { HTTP_STATUS } from "./errors.js";
import { AttachmentId, ChatId, ThreadId, WorkspaceId } from "./ids.js";
import {
  Chat,
  MessageRegular,
  MessageView,
  Thread,
  ThreadView,
  Workspace,
} from "./message.js";
import { CreateThreadMetadata, SendMessageMetadata } from "./sendMessage.js";

export const ErrorResponse = z.object({
  code: z.string(),
  platform: z.string(),
  message: z.string(),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

const errorResponses = {
  [HTTP_STATUS.BAD_REQUEST]: {
    content: { "application/json": { schema: ErrorResponse } },
    description: "Caller request failed validation",
  },
  [HTTP_STATUS.NOT_FOUND]: {
    content: { "application/json": { schema: ErrorResponse } },
    description:
      "The resource does not exist, or is known but its bytes are permanently unavailable",
  },
  [HTTP_STATUS.INTERNAL_ERROR]: {
    content: { "application/json": { schema: ErrorResponse } },
    description: "Unexpected server-side failure",
  },
  [HTTP_STATUS.NOT_IMPLEMENTED]: {
    content: { "application/json": { schema: ErrorResponse } },
    description: "Operation not supported by this adapter/configuration",
  },
  [HTTP_STATUS.BAD_GATEWAY]: {
    content: { "application/json": { schema: ErrorResponse } },
    description: "Upstream send failed",
  },
  [HTTP_STATUS.SERVICE_UNAVAILABLE]: {
    content: { "application/json": { schema: ErrorResponse } },
    description: "Adapter or its platform dependency is unavailable",
  },
};

// The wire half of pagination.ts's `HistoryPage`, written once rather than inline in both the
// history and search routes (SPC-51). Those two 200 bodies ARE the same shape -- and the same
// shape again as the TypeScript interface every backend returns -- so the copies had nothing
// holding them together beyond someone remembering to edit both.
export const HistoryPageResponse = z.object({
  messages: z.array(MessageView),
  nextCursor: z.string().optional(),
});
export type HistoryPageResponse = z.infer<typeof HistoryPageResponse>;

const pageQuery = {
  cursor: z.string().optional(),
  limit: z.string().optional(),
};

// Query strings carry text; a boolean flag is the literal "true" or "false".
const booleanQuery = z.enum(["true", "false"]).optional();

// OpenAPI *documentation* schema for the multipart body. Runtime validation is
// parseSendMessageFormData() (sendMessage.ts) — zod-openapi's form validator calls parseBody()
// without { all: true } and would collapse repeated file fields, so it is not used here.
const binaryParts = z
  .array(z.string().openapi({ format: "binary" }))
  .optional();

const SendMessageForm = SendMessageMetadata.safeExtend({
  attachments: binaryParts,
}).refine((v) => !!v.text || (v.attachments?.length ?? 0) > 0, {
  message: "A message must include text and/or at least one attachment",
});

export const sendRoute = createRoute({
  method: "post",
  path: "/messages",
  request: {
    body: {
      content: { "multipart/form-data": { schema: SendMessageForm } },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: MessageRegular } },
      description: "The sent message",
    },
    ...errorResponses,
  },
});

export const ChatListResponse = z.object({ chats: z.array(Chat) });
export type ChatListResponse = z.infer<typeof ChatListResponse>;
export const WorkspaceListResponse = z.object({
  workspaces: z.array(Workspace),
});
export type WorkspaceListResponse = z.infer<typeof WorkspaceListResponse>;

export const listChatsRoute = createRoute({
  method: "get",
  path: "/chats",
  request: {
    query: z.object({
      workspaceId: WorkspaceId.optional(),
      kind: z.enum(["dm", "group", "channel"]).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: ChatListResponse },
      },
      description: "All known chats",
    },
    ...errorResponses,
  },
});

export const historyRoute = createRoute({
  method: "get",
  path: "/chats/{chatId}/history",
  request: {
    params: z.object({ chatId: ChatId }),
    query: z.object({
      ...pageQuery,
      scope: z.enum(["all", "top"]).optional(),
      includeDeleted: booleanQuery,
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: HistoryPageResponse },
      },
      description: "Message history for a chat",
    },
    ...errorResponses,
  },
});

export const searchRoute = createRoute({
  method: "get",
  path: "/search",
  request: {
    query: z.object({
      q: z.string(),
      ...pageQuery,
      workspaceId: WorkspaceId.optional(),
      chatId: ChatId.optional(),
      threadId: ThreadId.optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: HistoryPageResponse },
      },
      description: "Search results",
    },
    ...errorResponses,
  },
});

export const getAttachmentRoute = createRoute({
  method: "get",
  path: "/attachments/{attachmentId}",
  request: { params: z.object({ attachmentId: AttachmentId }) },
  responses: {
    200: {
      content: {
        "application/octet-stream": {
          schema: z.string().openapi({ format: "binary" }),
        },
      },
      description: "Raw attachment bytes",
    },
    ...errorResponses,
  },
});

export const capabilitiesRoute = createRoute({
  method: "get",
  path: "/capabilities",
  responses: {
    200: {
      content: { "application/json": { schema: AdapterCapabilities } },
      description: "The adapter's capability manifest",
    },
  },
});

export const listWorkspacesRoute = createRoute({
  method: "get",
  path: "/workspaces",
  responses: {
    200: {
      content: {
        "application/json": { schema: WorkspaceListResponse },
      },
      description: "All known workspaces",
    },
    ...errorResponses,
  },
});

export const ThreadPageResponse = z.object({
  threads: z.array(Thread),
  nextCursor: z.string().optional(),
});
export type ThreadPageResponse = z.infer<typeof ThreadPageResponse>;

export const listThreadsRoute = createRoute({
  method: "get",
  path: "/chats/{chatId}/threads",
  request: {
    params: z.object({ chatId: ChatId }),
    query: z.object({ ...pageQuery, archived: booleanQuery }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: ThreadPageResponse } },
      description: "The chat's threads, most recent reply first",
    },
    ...errorResponses,
  },
});

export const getThreadRoute = createRoute({
  method: "get",
  path: "/threads/{threadId}",
  request: { params: z.object({ threadId: ThreadId }) },
  responses: {
    200: {
      content: { "application/json": { schema: ThreadView } },
      description: "The thread and its root message",
    },
    ...errorResponses,
  },
});

export const threadHistoryRoute = createRoute({
  method: "get",
  path: "/threads/{threadId}/history",
  request: {
    params: z.object({ threadId: ThreadId }),
    query: z.object(pageQuery),
  },
  responses: {
    200: {
      content: { "application/json": { schema: HistoryPageResponse } },
      description:
        "The thread's replies, oldest first, never the root, tombstones included",
    },
    ...errorResponses,
  },
});

const CreateThreadForm = CreateThreadMetadata.safeExtend({
  attachments: binaryParts,
});

export const CreateThreadResponse = z.object({
  thread: Thread,
  message: MessageRegular.nullable(),
});

export const createThreadRoute = createRoute({
  method: "post",
  path: "/chats/{chatId}/threads",
  request: {
    params: z.object({ chatId: ChatId }),
    body: {
      content: { "multipart/form-data": { schema: CreateThreadForm } },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: CreateThreadResponse } },
      description:
        "The created thread and the message the platform created, if any",
    },
    ...errorResponses,
  },
});
