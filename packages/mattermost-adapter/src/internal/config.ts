import { z } from "zod";

/** The platform slug every id and event of this adapter carries, whichever server it came from. */
export const PLATFORM = "mattermost";

const SERVER_KEY = /^[a-z][a-z0-9-]*$/;

export const DEFAULT_BACKFILL_DAYS = 90;

const serverEntrySchema = z.object({
  // Never changes once ids are stored: it is the first part of every native id segment (spec §2).
  key: z.string().regex(SERVER_KEY, "key must match [a-z][a-z0-9-]*"),
  url: z.url({ protocol: /^https?$/ }),
  // The NAME of the environment variable holding this server's token, never the token itself, so
  // MATTERMOST_SERVERS can sit in a compose file or a log line without leaking a credential.
  tokenRef: z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]*$/, "tokenRef names an environment variable"),
});

export interface ServerConfig {
  key: string;
  /** Base URL without a trailing slash: `https://mm.acme.com`. */
  url: string;
  token: string;
}

export interface MattermostConfig {
  servers: ServerConfig[];
  backfillDays: number;
}

/**
 * Reads `MATTERMOST_SERVERS` (JSON `[{ key, url, tokenRef }]`) and resolves each token from the
 * variable its `tokenRef` names. Throws at boot with the offending entry named, never the token.
 */
export function readMattermostConfig(
  env: Record<string, string | undefined>,
): MattermostConfig {
  const raw = env.MATTERMOST_SERVERS;
  if (!raw) {
    throw new Error("MATTERMOST_SERVERS environment variable is required");
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (cause) {
    throw new Error(
      "MATTERMOST_SERVERS must be a JSON array of { key, url, tokenRef }",
      {
        cause,
      },
    );
  }
  const parsed = z.array(serverEntrySchema).min(1).safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `MATTERMOST_SERVERS is invalid: ${z.prettifyError(parsed.error)}`,
    );
  }
  const seen = new Set<string>();
  const servers = parsed.data.map((entry) => {
    if (seen.has(entry.key)) {
      throw new Error(
        `MATTERMOST_SERVERS lists server key "${entry.key}" twice`,
      );
    }
    seen.add(entry.key);
    const token = env[entry.tokenRef];
    if (!token) {
      throw new Error(
        `server "${entry.key}": its tokenRef names ${entry.tokenRef}, which is not set`,
      );
    }
    return { key: entry.key, url: entry.url.replace(/\/+$/, ""), token };
  });
  return { servers, backfillDays: readBackfillDays(env) };
}

function readBackfillDays(env: Record<string, string | undefined>): number {
  const raw = env.MATTERMOST_BACKFILL_DAYS?.trim();
  if (!raw) {
    return DEFAULT_BACKFILL_DAYS;
  }
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 0) {
    throw new Error(
      `MATTERMOST_BACKFILL_DAYS must be a non-negative integer, got ${JSON.stringify(raw)}`,
    );
  }
  return days;
}
