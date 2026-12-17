import { mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const CURSORS_FILENAME = "discord-cursors.json";
const TMP_SUFFIX = ".tmp";
const SNOWFLAKE = z.string().regex(/^\d+$/);

/**
 * Where the initial backfill of one channel or thread stands. `running.floor` is the oldest message
 * id already published (the next page asks `before` it); `horizonMs` is fixed when the backfill
 * starts, so a restart three days later still stops at the same 90-day line.
 */
const BackfillState = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending"), horizonMs: z.number() }),
  z.object({
    state: z.literal("running"),
    horizonMs: z.number(),
    floor: SNOWFLAKE,
  }),
  z.object({ state: z.literal("done") }),
]);
export type BackfillState = z.infer<typeof BackfillState>;

/**
 * One Discord channel (a bridged channel, a thread or a DM) the adapter has published from. Pure
 * position, never content (the adapter rule): `high` is the newest message id the broker confirmed,
 * `guildId`/`parentId` say what the channel was so a restart can tell "deleted or hidden while we
 * were down" from "never seen", and `threadsScannedAtMs` bounds the archived-threads scan.
 */
const ChannelCursor = z.object({
  guildId: SNOWFLAKE.nullable(),
  parentId: SNOWFLAKE.nullable(),
  high: SNOWFLAKE.nullable(),
  backfill: BackfillState,
  threadsScannedAtMs: z.number().nullable(),
});
export type ChannelCursor = z.infer<typeof ChannelCursor>;

const CursorFile = z.object({
  version: z.literal(1),
  channels: z.record(SNOWFLAKE, ChannelCursor),
});
type CursorFile = z.infer<typeof CursorFile>;

export class CorruptCursorFileError extends Error {
  constructor(path: string, options?: ErrorOptions) {
    super(
      `${path} exists but is not a valid Discord cursor file. Refusing to start: treating it as a first run would re-backfill every channel, and treating it as empty would skip every gap. Delete it to force a fresh 90-day backfill, knowingly.`,
      options,
    );
    this.name = "CorruptCursorFileError";
  }
}

export interface CursorStore {
  /** null only when the file is absent: a genuine first run. */
  load(): Record<string, ChannelCursor> | null;
  save(channels: Record<string, ChannelCursor>): Promise<void>;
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
  // Creating the directory makes an ENOENT below mean "no file yet", never "STATE_DIR is wrong"
  // (the iMessage cursor store's SPC-28 lesson).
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
      const result = CursorFile.safeParse(parsed);
      if (!result.success) {
        throw new CorruptCursorFileError(path, { cause: result.error });
      }
      return result.data.channels;
    },
    async save(channels) {
      const file: CursorFile = { version: 1, channels };
      // Write-then-rename: a crash mid-write leaves the previous file, never a truncated one.
      await writeFile(tmpPath, JSON.stringify(file), "utf8");
      await rename(tmpPath, path);
    },
  };
}

export function createMemoryCursorStore(
  initial: Record<string, ChannelCursor> | null = null,
): CursorStore & { saved: () => Record<string, ChannelCursor> | null } {
  let current = initial ? structuredClone(initial) : null;
  return {
    load: () => (current ? structuredClone(current) : null),
    save: async (channels) => {
      current = structuredClone(channels);
    },
    saved: () => current,
  };
}
