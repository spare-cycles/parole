import { mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/**
 * Cursor state for one Mattermost server, in `STATE_DIR/mattermost-<serverKey>.json`.
 *
 * This is cursor bookkeeping, not a message store (the adapter rule): per channel, the `update_at`
 * the last confirmed catch-up pass reached, and how far the first-run backfill has walked back;
 * plus the teams the bridge last saw, so a team that disappears while the adapter is down can be
 * reported as `workspace.removed { reason: "access_lost" }` (spec §7.2).
 */
const channelStateSchema = z.object({
  // Needed after a restart to tell a channel (access can be lost) from a D/G chat (it cannot).
  type: z.enum(["O", "P", "D", "G"]),
  // Mattermost `update_at` in ms; the next catch-up asks `posts?since=` this value.
  lastUpdateAt: z.number(),
  // First-run backfill progress, newest-first (spec §7.1). Absent once the backfill is done.
  backfill: z
    .object({
      // The oldest post id already published; the next page asks `before=` it. null = start at
      // the newest post.
      beforePostId: z.string().nullable(),
      // Posts created before this instant (ms) are outside MATTERMOST_BACKFILL_DAYS.
      cutoff: z.number(),
    })
    .optional(),
  // Set once the bridge has reported its access to this channel as lost, so a later pass does
  // not report it again, and a return to the channel heals the gap from `lastUpdateAt`.
  lostAt: z.number().optional(),
});
export type ChannelState = z.infer<typeof channelStateSchema>;

const serverStateSchema = z.object({
  channels: z.record(z.string(), channelStateSchema),
  teams: z.array(z.string()),
});
export type ServerState = z.infer<typeof serverStateSchema>;

export class CorruptStateFileError extends Error {
  constructor(path: string, options?: ErrorOptions) {
    super(
      `${path} exists but cannot be parsed. Refusing to start: guessing would either re-backfill ` +
        "every channel or skip a downtime gap. Fix or delete the file by hand.",
      options,
    );
    this.name = "CorruptStateFileError";
  }
}

export interface StateStore {
  /** null only when the file is absent: a genuine first run for this server. */
  load(): ServerState | null;
  save(state: ServerState): Promise<void>;
}

export function createStateStore(
  stateDir: string,
  serverKey: string,
): StateStore {
  // Creating the directory makes ENOENT below mean "no file yet" and nothing else, the same
  // reasoning as the iMessage adapter's cursor store (SPC-28).
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, `mattermost-${serverKey}.json`);
  const tmpPath = `${path}.tmp`;
  return {
    load() {
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          return null;
        }
        throw error;
      }
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch (cause) {
        throw new CorruptStateFileError(path, { cause });
      }
      const parsed = serverStateSchema.safeParse(json);
      if (!parsed.success) {
        throw new CorruptStateFileError(path, { cause: parsed.error });
      }
      return parsed.data;
    },
    async save(state) {
      // Write-then-rename in the same directory: atomic against a crash.
      await writeFile(tmpPath, JSON.stringify(state), "utf8");
      await rename(tmpPath, path);
    },
  };
}
