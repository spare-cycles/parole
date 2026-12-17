import { ValidationError } from "@parole/standard";

/**
 * A keyset position `(sort key, id)`. Two messages can share a millisecond (two Discord messages
 * do), and a cursor on the timestamp alone silently skips the second one at a page boundary.
 *
 * Clients treat the cursor as opaque. `id` is absent only for an old ISO-only cursor, which is
 * still accepted and keeps its old meaning: strictly after (or before) that instant.
 */
export interface KeysetCursor {
  sentAt: Date;
  id: string | undefined;
}

const SEPARATOR = "|";

export function encodeCursor(sentAt: Date, id: string): string {
  return `${sentAt.toISOString()}${SEPARATOR}${id}`;
}

export function decodeCursor(cursor: string | undefined): KeysetCursor | null {
  if (cursor === undefined) {
    return null;
  }
  const split = cursor.indexOf(SEPARATOR);
  const iso = split === -1 ? cursor : cursor.slice(0, split);
  const id = split === -1 ? undefined : cursor.slice(split + 1);
  const sentAt = new Date(iso);
  if (Number.isNaN(sentAt.getTime()) || id === "") {
    throw new ValidationError("aggregate", `Invalid cursor: ${cursor}`);
  }
  return { sentAt, id };
}
