import type { Context, Env, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTP_STATUS, ValidationError } from "./errors.js";
import { ChatId } from "./ids.js";
import type { MessageRegular, Thread } from "./message.js";
import { MAX_TOTAL_ATTACHMENT_BYTES } from "./sendMessage.js";

// Not in HTTP_STATUS: 413 is not something httpStatusForError can ever return, and adding it to
// ErrorHttpStatus would widen the union that keeps `c.json(body, status)` cast-free for every
// mapped MessagingError. It is answered only here, by bodyLimit's own onError, which never sees a
// MessagingError at all -- the body is refused before any handler runs.
const HTTP_PAYLOAD_TOO_LARGE = 413;

/**
 * Wraps the send handler so a caller can gate admission before the body is buffered.
 *
 * Generic in the handler's return type rather than fixed to `Response`, so an implementation is
 * free to be a plain pass-through (`(_c, run) => run()`) without asserting anything about what it
 * is wrapping. The aggregator's byte budget (SPC-58) is the only implementation today.
 */
export type SendAdmissionGate = <T>(
  c: Context,
  run: () => Promise<T>,
) => Promise<T>;

export interface SendRouteOptions {
  /** The platform name embedded in this route's error bodies. */
  platform: string;
  /** Usually a `Service`'s bound `send` — the request-validation boundary, not a backend. */
  send: (formData: FormData) => Promise<MessageRegular>;
  /**
   * Optional admission control, applied around body parsing and the send itself.
   *
   * Placement is the whole point and is why this is a wrapper rather than a `before` callback:
   * `c.req.formData()` is the call that buffers the entire body into memory, so a gate that runs
   * after it is measuring memory already spent. A request still waiting in the gate has read
   * nothing — its bytes are in the socket, held back by TCP.
   */
  admit?: SendAdmissionGate;
}

/**
 * Registers `POST /messages`, the one multipart route in this contract, on `app`.
 *
 * Shared rather than inlined per server: this handler was copy-pasted near-verbatim into all three
 * `server.ts` files (SPC-60), differing only by the platform literal, each with its own
 * `HTTP_PAYLOAD_TOO_LARGE` const. Three separate places had to agree on the 413 body shape, the
 * malformed-body error message, and the `bodyLimit` wiring — and nothing made them.
 *
 * Deliberately `app.post`, not `app.openapi(sendRoute, ...)`: zod-openapi's form validator calls
 * `parseBody()` without `{ all: true }`, which collapses repeated file fields. `sendRoute` in
 * operations.ts documents this endpoint; `parseSendMessageFormData` validates it at runtime.
 */
// Generic in `E`, and NOT typed as `Hono` (whose default env is `BlankEnv`): every caller passes an
// `OpenAPIHono`, whose default env is hono's `Env`, and `Hono<BlankEnv>` is not a supertype of it —
// `fetch`'s `Env` parameter makes the two mutually unassignable. Widening here rather than at the
// three call sites is what keeps this cast-free (the repo bans `as` in production code); narrowing
// the parameter to `OpenAPIHono` instead would work too, but would couple this module to
// @hono/zod-openapi for a route that deliberately does not use it.
export function registerSendRoute<E extends Env>(
  app: Hono<E>,
  options: SendRouteOptions,
): void {
  const { platform, send, admit } = options;

  app.post("/messages", multipartBodyLimit(platform), async (c) => {
    const handle = async () =>
      c.json(await send(await readFormData(c, platform)), HTTP_STATUS.OK);
    return admit ? await admit(c, handle) : await handle();
  });
}

// Transport-level memory guard: rejects on Content-Length or aborts the stream mid-read, BEFORE
// c.req.formData() buffers the whole body (the parser's byte cap is only a logical backstop -- see
// MAX_TOTAL_ATTACHMENT_BYTES's comment in sendMessage.ts).
function multipartBodyLimit(platform: string) {
  return bodyLimit({
    maxSize: MAX_TOTAL_ATTACHMENT_BYTES,
    onError: (c) =>
      c.json(
        {
          code: "VALIDATION_ERROR",
          platform,
          message: "Request body too large",
        },
        HTTP_PAYLOAD_TOO_LARGE,
      ),
  });
}

async function readFormData(c: Context, platform: string): Promise<FormData> {
  try {
    return await c.req.formData();
  } catch (error) {
    // A ValidationError, not a bare throw: the shared onError maps it to 400 with the standard
    // error body. An unmapped throw here would be an empty-body 500 (SPC-45).
    throw new ValidationError(
      platform,
      "Request body must be multipart/form-data",
      { cause: error },
    );
  }
}

export interface CreateThreadResult {
  thread: Thread;
  /** The root or first message the platform created, or null when it created none. */
  message: MessageRegular | null;
}

export interface CreateThreadRouteOptions {
  platform: string;
  /** Usually a `Service`'s bound `createThread`, which parses the form into a CreateThreadRequest. */
  createThread: (
    chatId: ChatId,
    formData: FormData,
  ) => Promise<CreateThreadResult>;
  admit?: SendAdmissionGate;
}

/**
 * Registers `POST /chats/{chatId}/threads`, multipart for the same reason as `POST /messages`
 * (attachments on the root), with the same body limit and admission placement.
 * `createThreadRoute` in operations.ts documents it.
 */
export function registerCreateThreadRoute<E extends Env>(
  app: Hono<E>,
  options: CreateThreadRouteOptions,
): void {
  const { platform, createThread, admit } = options;

  app.post(
    "/chats/:chatId/threads",
    multipartBodyLimit(platform),
    async (c) => {
      const chatId = ChatId.safeParse(c.req.param("chatId"));
      if (!chatId.success) {
        throw new ValidationError(
          platform,
          `Invalid chatId: ${c.req.param("chatId")}`,
        );
      }
      const handle = async () =>
        c.json(
          await createThread(chatId.data, await readFormData(c, platform)),
          HTTP_STATUS.OK,
        );
      return admit ? await admit(c, handle) : await handle();
    },
  );
}
