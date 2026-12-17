/**
 * Every HTTP status this contract can answer with, in one place (SPC-54).
 *
 * These numbers were previously spread three ways: two named constants here with the other three
 * embedded as bare literals in the same function, `operations.ts`'s `errorResponses` keyed entirely
 * on bare literals, and `openapi.ts` redeclaring its own `HTTP_NOT_IMPLEMENTED`. Nothing tied them
 * to the mapper that decides which one an error actually gets.
 */
// Annotated with literal types rather than `as const` -- the GritQL plugin bans every `as`
// expression in production code (see AGENTS.md), and a bare object literal would widen every value
// to `number`, which breaks both ErrorHttpStatus below and operations.ts's computed response keys.
export const HTTP_STATUS: {
  readonly OK: 200;
  readonly BAD_REQUEST: 400;
  readonly NOT_FOUND: 404;
  readonly INTERNAL_ERROR: 500;
  readonly NOT_IMPLEMENTED: 501;
  readonly BAD_GATEWAY: 502;
  readonly SERVICE_UNAVAILABLE: 503;
} = {
  OK: 200,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  INTERNAL_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
};

// The complete set of statuses httpStatusForError can return. Declared as a union of literals, not
// `number`, and that is load-bearing: it is what lets `c.json(body, status)` accept the result as
// Hono's literal-typed `ContentfulStatusCode` directly. Widen it to `number` and every call site
// needs either an `as` cast (banned by biome-plugins/no-as-cast.grit) or a hand-maintained
// `isKnownErrorStatus` guard listing these same five values a second time, free to drift from this
// function. Adding a status here is a deliberate act; the compiler will point at the call sites.
export type ErrorHttpStatus = 400 | 404 | 500 | 501 | 502 | 503;

export class MessagingError extends Error {
  readonly code: string;
  readonly platform: string;
  constructor(
    code: string,
    platform: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.code = code;
    this.platform = platform;
    this.name = new.target.name;
  }
}

export class AuthenticationError extends MessagingError {
  constructor(
    platform: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super("AUTHENTICATION_ERROR", platform, message, options);
  }
}
export class DatabaseUnavailableError extends MessagingError {
  constructor(
    platform: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super("DATABASE_UNAVAILABLE", platform, message, options);
  }
}
export class SendFailedError extends MessagingError {
  constructor(
    platform: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super("SEND_FAILED", platform, message, options);
  }
}
export class ConnectionError extends MessagingError {
  constructor(
    platform: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super("CONNECTION_ERROR", platform, message, options);
  }
}
export class ValidationError extends MessagingError {
  readonly serverFault: boolean;
  constructor(
    platform: string,
    message: string,
    options?: { cause?: unknown; serverFault?: boolean },
  ) {
    super("VALIDATION_ERROR", platform, message, options);
    this.serverFault = options?.serverFault ?? false;
  }
}
/**
 * The attachment is known but its bytes are permanently gone (SPC-57).
 *
 * Distinct from every other failure here because it is neither a caller's fault nor a server
 * malfunction, and — crucially — **retrying will never help**. iOS/macOS evicts old attachment
 * blobs from local storage as ordinary space reclamation while leaving `chat.db`'s rows and its
 * on-disk path reference intact, so a years-old message can name a file that simply is not there.
 * SPC-14's full-history backfill turned that from a rarity into something a first run against an
 * established `chat.db` will hit routinely.
 *
 * 404, not a 5xx: the metadata is real and still served, only the bytes are gone. A caller (or a
 * future repair job) can tell "never ask again" from "the adapter was down, try later" — which a
 * generic 500 makes impossible.
 */
export class AttachmentUnavailableError extends MessagingError {
  constructor(
    platform: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super("ATTACHMENT_UNAVAILABLE", platform, message, options);
  }
}

export class NotSupportedError extends MessagingError {
  constructor(
    platform: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super("NOT_SUPPORTED", platform, message, options);
  }
}

/**
 * The message text of an arbitrary thrown value, for embedding in a wrapping `MessagingError`.
 *
 * Lives here rather than being re-declared per package because a caught `unknown` is exactly what
 * every adapter's platform seam produces (a Baileys/@hapi/boom rejection, an `execFile` failure)
 * and `${cause}` is not a substitute: a bare `Error` stringifies as `"Error: real message"`, so the
 * class name would end up inside the user-facing `message` field of the standard error body.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function httpStatusForError(error: MessagingError): ErrorHttpStatus {
  if (error instanceof ValidationError) {
    return error.serverFault
      ? HTTP_STATUS.INTERNAL_ERROR
      : HTTP_STATUS.BAD_REQUEST;
  }
  const statusByCode: Record<string, ErrorHttpStatus> = {
    AUTHENTICATION_ERROR: HTTP_STATUS.SERVICE_UNAVAILABLE,
    DATABASE_UNAVAILABLE: HTTP_STATUS.SERVICE_UNAVAILABLE,
    SEND_FAILED: HTTP_STATUS.BAD_GATEWAY,
    ATTACHMENT_UNAVAILABLE: HTTP_STATUS.NOT_FOUND,
    NOT_FOUND: HTTP_STATUS.NOT_FOUND,
    CONNECTION_ERROR: HTTP_STATUS.SERVICE_UNAVAILABLE,
    NOT_SUPPORTED: HTTP_STATUS.NOT_IMPLEMENTED,
  };
  return statusByCode[error.code] ?? HTTP_STATUS.INTERNAL_ERROR;
}
