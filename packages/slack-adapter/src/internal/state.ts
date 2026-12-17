import { mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const STATE_FILENAME = "slack-state.json";
const TMP_SUFFIX = ".tmp";

// Positions and id bookkeeping only, never message content (the adapter rule in CLAUDE.md).
const channelProgress = z.object({
  // Newest `ts` fully published. Present once the channel's first-run backfill finished.
  cursor: z.string().optional(),
  // A first-run backfill walks newest to oldest, so its newest `ts` cannot be a cursor until the walk
  // ends. `newest` is where the walk started, `resumeBefore` the next page's upper bound.
  backfill: z
    .object({ newest: z.string(), resumeBefore: z.string() })
    .optional(),
  // When the account last lost sight of the channel; cleared when it is visible again.
  lostSince: z.string().optional(),
  // conversations.info `created` and `creator`: how gap healing recognises a channel whose id
  // Slack changed while the adapter was down (slack.md §2).
  created: z.number().optional(),
  creator: z.string().optional(),
});
export type ChannelProgress = z.infer<typeof channelProgress>;

const stateSchema = z.object({
  version: z.literal(1),
  // Slack channel id now in use -> the channel id Parole first published (contract §3).
  aliases: z.record(z.string(), z.string()),
  // `<teamId>/<parole channel id>` -> progress.
  channels: z.record(z.string(), channelProgress),
});
type StateFile = z.infer<typeof stateSchema>;

export class CorruptStateFileError extends Error {
  constructor(path: string, options?: ErrorOptions) {
    super(
      `${path} exists but could not be read as the Slack adapter state file. Refusing to start: treating it as a first run would re-backfill every channel and forget every channel id alias, splitting renamed channels in two. Delete the file to accept that knowingly.`,
      options,
    );
    this.name = "CorruptStateFileError";
  }
}

export interface SlackState {
  /** The id Parole publishes for a channel Slack currently calls `slackId`. */
  paroleChannelId(slackId: string): string;
  /** The id Slack currently uses for a channel Parole published as `paroleId`. */
  slackChannelId(paroleId: string): string;
  recordAlias(newSlackId: string, previousSlackId: string): Promise<void>;
  progress(teamId: string, paroleChannelId: string): ChannelProgress;
  setProgress(
    teamId: string,
    paroleChannelId: string,
    progress: ChannelProgress,
  ): Promise<void>;
  /** Every channel with progress under `teamId`, by Parole channel id. */
  knownChannels(teamId: string): string[];
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function progressKey(teamId: string, paroleChannelId: string): string {
  return `${teamId}/${paroleChannelId}`;
}

export function createSlackState(stateDir: string): SlackState {
  // Same reason as the iMessage cursor store: a missing directory must not read as "first run".
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, STATE_FILENAME);
  const tmpPath = `${path}${TMP_SUFFIX}`;

  let state: StateFile = { version: 1, aliases: {}, channels: {} };
  try {
    const raw = readFileSync(path, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new CorruptStateFileError(path, { cause });
    }
    const result = stateSchema.safeParse(parsed);
    if (!result.success) {
      throw new CorruptStateFileError(path, { cause: result.error });
    }
    state = result.data;
  } catch (error) {
    if (!isFileNotFound(error)) {
      throw error;
    }
  }

  // Saves are serialised: two concurrent write-then-rename pairs would share one tmp path.
  let saving: Promise<void> = Promise.resolve();
  function persist(): Promise<void> {
    const snapshot = JSON.stringify(state);
    const next = saving.then(async () => {
      await writeFile(tmpPath, snapshot, "utf8");
      await rename(tmpPath, path);
    });
    saving = next.catch(() => undefined);
    return next;
  }

  return {
    paroleChannelId(slackId) {
      return state.aliases[slackId] ?? slackId;
    },
    slackChannelId(paroleId) {
      for (const [slackId, original] of Object.entries(state.aliases)) {
        if (original === paroleId) {
          return slackId;
        }
      }
      return paroleId;
    },
    recordAlias(newSlackId, previousSlackId) {
      state.aliases[newSlackId] =
        state.aliases[previousSlackId] ?? previousSlackId;
      return persist();
    },
    progress(teamId, paroleChannelId) {
      return state.channels[progressKey(teamId, paroleChannelId)] ?? {};
    },
    setProgress(teamId, paroleChannelId, progress) {
      state.channels[progressKey(teamId, paroleChannelId)] = progress;
      return persist();
    },
    knownChannels(teamId) {
      const prefix = `${teamId}/`;
      return Object.keys(state.channels)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
    },
  };
}
