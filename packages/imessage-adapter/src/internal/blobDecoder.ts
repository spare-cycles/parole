import { parseBinary } from "plist";
import { appleTimeToDate } from "./database.js";

export interface EditHistoryEntry {
  text: string | null;
  editedAt: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const TYPEDSTREAM_HEADER_LENGTH = 16;
const STRING_PREAMBLE = Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]);
const CLASS_NAME_CANDIDATES = ["NSMutableString", "NSString"];
const PREAMBLE_SEARCH_WINDOW_BYTES = 32;
const TYPEDSTREAM_LENGTH_MARKER = 0x81;
const LENGTH_MARKER_AND_UINT16_BYTES = 3;
const NS_PER_SECOND = 1_000_000_000;
const REPLACEMENT_CHARACTER = "�";

function extractStringFromTypedStream(buffer: Buffer): string | null {
  let classNameEnd = -1;
  for (const name of CLASS_NAME_CANDIDATES) {
    const idx = buffer.indexOf(name, TYPEDSTREAM_HEADER_LENGTH, "ascii");
    if (idx !== -1) {
      classNameEnd = idx + name.length;
      break;
    }
  }
  if (classNameEnd === -1) {
    return null;
  }

  const searchEnd = Math.min(
    buffer.length - STRING_PREAMBLE.length,
    classNameEnd + PREAMBLE_SEARCH_WINDOW_BYTES,
  );
  let preambleIndex = -1;
  for (let i = classNameEnd; i <= searchEnd; i++) {
    if (
      buffer.subarray(i, i + STRING_PREAMBLE.length).equals(STRING_PREAMBLE)
    ) {
      preambleIndex = i;
      break;
    }
  }
  if (preambleIndex === -1) {
    return null;
  }

  let cursor = preambleIndex + STRING_PREAMBLE.length;
  const marker = buffer.at(cursor);
  if (marker === undefined) {
    return null;
  }

  let length: number;
  if (marker === TYPEDSTREAM_LENGTH_MARKER) {
    if (cursor + LENGTH_MARKER_AND_UINT16_BYTES > buffer.length) {
      return null;
    }
    length = buffer.readUInt16LE(cursor + 1);
    cursor += LENGTH_MARKER_AND_UINT16_BYTES;
  } else {
    length = marker;
    cursor += 1;
  }
  if (cursor + length > buffer.length) {
    return null;
  }

  const text = buffer.subarray(cursor, cursor + length).toString("utf-8");
  if (text.includes(REPLACEMENT_CHARACTER)) {
    return null; // decoded bytes weren't valid UTF-8
  }
  return text;
}

function decodeEditHistoryEvent(event: unknown): EditHistoryEntry | null {
  if (!isRecord(event) || typeof event.d !== "number") {
    return null;
  }
  const tBytes = event.t instanceof Uint8Array ? Buffer.from(event.t) : null;
  const text = tBytes ? extractStringFromTypedStream(tBytes) : null;
  return { text, editedAt: appleTimeToDate(event.d * NS_PER_SECOND) };
}

function decodeEditHistoryBodyPart(events: unknown): EditHistoryEntry[] {
  if (!Array.isArray(events)) {
    return [];
  }
  return events
    .map((event) => decodeEditHistoryEvent(event))
    .filter((entry): entry is EditHistoryEntry => entry !== null);
}

export function decodeEditHistory(blob: Buffer): EditHistoryEntry[] {
  let parsed: unknown;
  try {
    parsed = parseBinary(blob);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.ec)) {
    return [];
  }

  const ec = parsed.ec;
  const bodyPartKeys = Object.keys(ec).sort((a, b) => Number(a) - Number(b));
  return bodyPartKeys.flatMap((key) => decodeEditHistoryBodyPart(ec[key]));
}
