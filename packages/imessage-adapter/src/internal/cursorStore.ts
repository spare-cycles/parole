import { mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { FiveCursors } from "./database.js";

const CURSORS_FILENAME = "cursors.json";
const TMP_SUFFIX = ".tmp";

// Deliberately z.number() and not z.number().int(): chat.db's Apple-epoch-nanosecond date columns
// exceed Number.MAX_SAFE_INTEGER for any present-day message (~7.9e17 vs ~9.0e15), so these values
// are already imprecise doubles by the time FiveCursors holds them. That is fine and pre-existing --
// JSON round-trips a double exactly -- but it means nothing here should assert integer-ness.
const cursorsSchema = z.object({
  messageRowId: z.number(),
  dateEdited: z.number(),
  dateRetracted: z.number(),
  dateRead: z.number(),
  dateDelivered: z.number(),
});

// Refusing to boot is the whole point: see the note in this task's plan section. A caller that
// catches this and seeds from chat.db's tip has reintroduced SPC-28.
export class CorruptCursorFileError extends Error {
  constructor(path: string, options?: ErrorOptions) {
    super(
      `${path} exists but could not be read as a cursor file. Refusing to start: seeding from chat.db's tip instead would silently skip every message that arrived while this adapter was down. Delete the file to force a fresh tip-seed, accepting that gap knowingly.`,
      options,
    );
    this.name = "CorruptCursorFileError";
  }
}

export interface CursorStore {
  // null ONLY when the file is absent (a genuine first run). Throws CorruptCursorFileError when it
  // exists but cannot be trusted.
  load(): FiveCursors | null;
  save(cursors: FiveCursors): Promise<void>;
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export function createCursorStore(stateDir: string): CursorStore {
  // Load-bearing, not hygiene. requireEnv only checks STATE_DIR is a non-empty string; it never
  // stats the path. Without this, a STATE_DIR pointing at a directory that does not exist makes
  // readFileSync throw ENOENT, which load() would read as "no file yet -> genuine first run" and
  // silently tip-seed -- which is exactly SPC-28, reintroduced, with nothing to tell you. Creating
  // the directory here makes "directory missing" impossible, so an ENOENT below can only ever mean
  // the FILE is missing -- which is what load()'s null actually claims.
  mkdirSync(stateDir, { recursive: true });

  const path = join(stateDir, CURSORS_FILENAME);
  const tmpPath = `${path}${TMP_SUFFIX}`;

  return {
    load() {
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch (error) {
        if (isFileNotFound(error)) {
          return null;
        }
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (cause) {
        throw new CorruptCursorFileError(path, { cause });
      }
      const result = cursorsSchema.safeParse(parsed);
      if (!result.success) {
        throw new CorruptCursorFileError(path, { cause: result.error });
      }
      return result.data;
    },

    async save(cursors) {
      // Write-then-rename, both inside STATE_DIR (same directory => same filesystem). rename(2) is
      // atomic there, so a crash mid-save leaves either the old position or the new one on disk --
      // never half of each. Writing straight to `path` would leave a truncated file.
      //
      // Deliberately NOT fsync'd: this is atomic against a process crash, not against a power loss.
      // A power-loss-torn file lands in load()'s CorruptCursorFileError path, which refuses to boot
      // rather than silently tip-seeding -- which is the correct failure, and one `rm` from
      // recovery. An fsync would buy nothing that path does not already cover.
      await writeFile(tmpPath, JSON.stringify(cursors), "utf8");
      await rename(tmpPath, path);
    },
  };
}
