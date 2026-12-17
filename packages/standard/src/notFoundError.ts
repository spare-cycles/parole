import { MessagingError } from "./errors.js";

/**
 * The id is well formed but names nothing the aggregator stores (a thread never announced, or
 * still a placeholder). Maps to 404 through `httpStatusForError`'s NOT_FOUND code.
 *
 * Its own file only because errors.ts is at biome's eight-classes-per-file limit.
 */
export class NotFoundError extends MessagingError {
  constructor(
    platform: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super("NOT_FOUND", platform, message, options);
  }
}
