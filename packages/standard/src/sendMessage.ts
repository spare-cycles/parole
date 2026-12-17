import { z } from "@hono/zod-openapi";
import { ValidationError } from "./errors.js";
import {
  ChatId,
  MessageId,
  makeMessageId,
  makeParticipantId,
  ThreadId,
} from "./ids.js";
import type { MessageRegular } from "./message.js";

export interface SendAttachment {
  filename: string;
  mimeType: string;
  data: Buffer;
}

/** Where a send goes. Both variants carry `chatId`, so routing by chat never needs a switch. */
export const SendTarget = z
  .discriminatedUnion("in", [
    z
      .strictObject({ in: z.literal("chat"), chatId: ChatId })
      .openapi("SendTargetChat"),
    z
      .strictObject({
        in: z.literal("thread"),
        chatId: ChatId,
        threadId: ThreadId,
        alsoInChannel: z.boolean(),
      })
      .openapi("SendTargetThread"),
  ])
  .openapi("SendTarget");
export type SendTarget = z.infer<typeof SendTarget>;

export interface SendMessageRequest {
  target: SendTarget;
  text?: string;
  attachments: SendAttachment[];
}

// Multipart cannot carry nested objects, so the form stays flat ("chatId", "threadId",
// "alsoInChannel") and the parser builds the SendTarget. Reused by operations.ts's OpenAPI route
// doc AND the parser below. Files are handled outside Zod (see parser).
export const SendMessageMetadata = z
  .object({
    chatId: ChatId,
    threadId: ThreadId.optional(),
    alsoInChannel: z.enum(["true", "false"]).optional(),
    text: z.string().optional(),
  })
  .refine((v) => v.alsoInChannel === undefined || v.threadId !== undefined, {
    message: "alsoInChannel requires threadId",
  });

function toSendTarget(meta: z.infer<typeof SendMessageMetadata>): SendTarget {
  return meta.threadId === undefined
    ? { in: "chat", chatId: meta.chatId }
    : {
        in: "thread",
        chatId: meta.chatId,
        threadId: meta.threadId,
        alsoInChannel: meta.alsoInChannel === "true",
      };
}

function optionalField(formData: FormData, name: string): unknown {
  return formData.get(name) ?? undefined;
}

// A generous, non-configurable ceiling: enough for real photos/videos. This is a LOGICAL
// backstop only — it rejects an oversized request before any bytes are written to disk or
// forwarded — NOT a memory-DoS guard: by the time this runs, c.req.formData() has already
// buffered the whole body. The actual transport-level memory bound is the bodyLimit() middleware
// on each /messages route (see the server steps), set to this same value.
export const MAX_TOTAL_ATTACHMENT_BYTES = 100 * 1024 * 1024;

const DEFAULT_MIME_TYPE = "application/octet-stream";

// The security boundary for outbound sends: the caller supplies BYTES, never a host path.
// There is deliberately no path anywhere in the returned shape — nothing a caller sends can
// name a file on the machine this runs on (SPC-41).
export async function parseSendMessageFormData(
  formData: FormData,
  platform: string,
): Promise<SendMessageRequest> {
  const meta = SendMessageMetadata.safeParse({
    chatId: formData.get("chatId"),
    threadId: optionalField(formData, "threadId"),
    alsoInChannel: optionalField(formData, "alsoInChannel"),
    text: optionalField(formData, "text"),
  });
  if (!meta.success) {
    throw new ValidationError(platform, meta.error.message);
  }
  const attachments = await parseAttachmentParts(formData, platform);
  if (!meta.data.text && attachments.length === 0) {
    throw new ValidationError(
      platform,
      "A message must include text and/or at least one attachment",
    );
  }
  return { target: toSendTarget(meta.data), text: meta.data.text, attachments };
}

// Validate shape and enforce the byte cap in one synchronous pass (File.size needs no await),
// so a malformed or oversized request is rejected before any file bytes are read.
async function parseAttachmentParts(
  formData: FormData,
  platform: string,
): Promise<SendAttachment[]> {
  const files: File[] = [];
  let totalBytes = 0;
  for (const entry of formData.getAll("attachments")) {
    if (!(entry instanceof File)) {
      throw new ValidationError(
        platform,
        "Each 'attachments' part must be an uploaded file",
      );
    }
    totalBytes += entry.size;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new ValidationError(
        platform,
        `Total attachment bytes exceed the ${MAX_TOTAL_ATTACHMENT_BYTES}-byte limit`,
      );
    }
    files.push(entry);
  }

  return Promise.all(
    files.map(async (file) => ({
      filename: file.name,
      mimeType: file.type || DEFAULT_MIME_TYPE,
      data: Buffer.from(await file.arrayBuffer()),
    })),
  );
}

/**
 * Builds the placeholder `Message` an adapter answers a successful `send()` with (SPC-51).
 *
 * For a send whose platform returns no message id (iMessage via `osascript`, Baileys, a Slack file
 * upload). An adapter whose platform returns the created message answers with that instead. Here
 * the platform hands back no persisted row, and the canonical `Message` -- with the platform's own native id -- only reaches
 * consumers later, on the AMQP `message.created` event. So `send()` cannot return the real thing,
 * and a client that needs the authoritative id must read it off that event rather than off this
 * response.
 *
 * Both adapters hand-built the identical seven-field literal, differing only in the two strings
 * this now takes as arguments. Three of the five constant fields are non-obvious and were being
 * re-decided by hand each time:
 *
 *   - **`attachments` is always empty, even when the request carried some.** The uploaded files
 *     have no `AttachmentId` yet -- ids are minted when the platform's own row is read back -- so
 *     there is nothing schema-valid to echo here. Minting one from the filename is the tempting
 *     "fix", and it typechecks: only `sendMessage.test.ts` stands between it and shipping.
 *   - **`id` is a random UUID, not derived from anything.** It is a local placeholder that
 *     deliberately collides with no real message id; it is not a key any consumer can look up.
 *   - **`text` falls back to `""`,** because `Message.text` is required while
 *     `SendMessageRequest.text` is optional (an attachment-only send).
 *
 * `platform` and `participantKind` are two independent plain strings, so a call site can swap them
 * -- or paste the other adapter's pair -- and still compile. Each adapter's own send() test asserts
 * the resulting `platform`/`senderId`, which is the only thing catching that.
 */
export function buildOptimisticSentMessage(options: {
  platform: string;
  /** The platform's own name for its participant-id namespace -- "handle", "jid", ... */
  participantKind: string;
  request: SendMessageRequest;
}): MessageRegular {
  const { platform, participantKind, request } = options;
  const { target } = request;
  return {
    kind: "regular",
    // The Web Crypto global, not node:crypto: this module is part of the browser-safe contract.
    id: makeMessageId(platform, crypto.randomUUID()),
    chatId: target.chatId,
    senderId: makeParticipantId(platform, participantKind, "self"),
    text: request.text ?? "",
    attachments: [],
    mentions: [],
    ...(target.in === "thread"
      ? {
          thread: { id: target.threadId, alsoInChannel: target.alsoInChannel },
        }
      : {}),
    sentAt: new Date().toISOString(),
    platform,
  };
}

// The exact inverse of parseSendMessageFormData: the field names below ("chatId"/"text"/
// "attachments") ARE the multipart wire contract for the aggregator→adapter proxy hop. Keeping
// serialize and parse in one module makes it impossible for the producer (aggregator) and
// consumer (an adapter's parser) to drift out of agreement — a drift would silently 400 the
// proxied send. `fetch(url, { body })` derives the multipart Content-Type + boundary itself.
export function buildSendMessageFormData(
  request: SendMessageRequest,
): FormData {
  const body = new FormData();
  body.set("chatId", request.target.chatId);
  if (request.target.in === "thread") {
    body.set("threadId", request.target.threadId);
    body.set("alsoInChannel", String(request.target.alsoInChannel));
  }
  if (request.text !== undefined) {
    body.set("text", request.text);
  }
  for (const attachment of request.attachments) {
    body.append(
      "attachments",
      new Blob([attachment.data], { type: attachment.mimeType }),
      attachment.filename,
    );
  }
  return body;
}

/** `POST /chats/{chatId}/threads`: open a thread on a message, or post a new root / forum post. */
export const CreateThreadRequest = z
  .discriminatedUnion("from", [
    z
      .strictObject({
        from: z.literal("message"),
        messageId: MessageId,
        title: z.string().optional(),
        text: z.string().optional(),
      })
      .openapi("CreateThreadFromMessage"),
    z
      .strictObject({
        from: z.literal("new"),
        title: z.string().optional(),
        text: z.string().optional(),
        tags: z.array(z.string()),
      })
      .openapi("CreateThreadFromNew"),
  ])
  .openapi("CreateThreadRequest");
export type CreateThreadRequest = z.infer<typeof CreateThreadRequest>;

export interface CreateThreadInput {
  chatId: ChatId;
  request: CreateThreadRequest;
  attachments: SendAttachment[];
}

// The flat multipart form: from, messageId?, title?, text?, tags (repeated), attachments.
export const CreateThreadMetadata = z
  .object({
    from: z.enum(["message", "new"]),
    messageId: MessageId.optional(),
    title: z.string().optional(),
    text: z.string().optional(),
    tags: z.array(z.string()).optional(),
  })
  .refine((v) => (v.from === "message") === (v.messageId !== undefined), {
    message:
      "messageId is required with from=message and refused with from=new",
  })
  .refine((v) => v.from === "new" || v.tags === undefined, {
    message: "tags are only accepted with from=new",
  });

// Raw parts on purpose: a file sent under a text field name is rejected by the schema, not coerced.
function repeatedField(formData: FormData, name: string): unknown {
  const parts = formData.getAll(name);
  return parts.length === 0 ? undefined : parts;
}

export async function parseCreateThreadFormData(
  chatId: ChatId,
  formData: FormData,
  platform: string,
): Promise<CreateThreadInput> {
  const meta = CreateThreadMetadata.safeParse({
    from: formData.get("from"),
    messageId: optionalField(formData, "messageId"),
    title: optionalField(formData, "title"),
    text: optionalField(formData, "text"),
    tags: repeatedField(formData, "tags"),
  });
  if (!meta.success) {
    throw new ValidationError(platform, meta.error.message);
  }
  const { from, messageId, title, text, tags } = meta.data;
  const request: CreateThreadRequest =
    from === "message" && messageId !== undefined
      ? { from, messageId, title, text }
      : { from: "new", title, text, tags: tags ?? [] };
  return {
    chatId,
    request,
    attachments: await parseAttachmentParts(formData, platform),
  };
}

/** The exact inverse of parseCreateThreadFormData, for the aggregator -> adapter proxy hop. */
export function buildCreateThreadFormData(input: CreateThreadInput): FormData {
  const body = new FormData();
  const { request } = input;
  body.set("from", request.from);
  if (request.from === "message") {
    body.set("messageId", request.messageId);
  } else {
    for (const tag of request.tags) {
      body.append("tags", tag);
    }
  }
  if (request.title !== undefined) {
    body.set("title", request.title);
  }
  if (request.text !== undefined) {
    body.set("text", request.text);
  }
  for (const attachment of input.attachments) {
    body.append(
      "attachments",
      new Blob([attachment.data], { type: attachment.mimeType }),
      attachment.filename,
    );
  }
  return body;
}
