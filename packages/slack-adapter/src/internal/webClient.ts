import type { z } from "zod";

// Minimum spacing between two calls of the same method, from Slack's published tiers
// (Tier 2 ~20/min, Tier 3 ~50/min, Tier 4 ~100/min). A method not listed uses the Tier 3 spacing:
// slower than Tier 4 costs time, faster than Tier 2 costs a 429.
const TIER_2_SPACING_MS = 3_000;
const TIER_3_SPACING_MS = 1_200;
const TIER_4_SPACING_MS = 600;
const METHOD_SPACING_MS: Record<string, number> = {
  "conversations.list": TIER_2_SPACING_MS,
  "users.list": TIER_2_SPACING_MS,
  "conversations.members": TIER_4_SPACING_MS,
  "users.info": TIER_4_SPACING_MS,
  "team.info": TIER_4_SPACING_MS,
  "emoji.list": TIER_2_SPACING_MS,
  "apps.connections.open": TIER_2_SPACING_MS,
};
const MAX_RATE_LIMIT_RETRIES = 5;
const DEFAULT_RETRY_AFTER_S = 30;

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly slackError: string,
  ) {
    super(`Slack ${method} failed: ${slackError}`);
    this.name = "SlackApiError";
  }
}

export interface SlackWebClientOptions {
  token: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  baseUrl?: string;
}

export interface SlackWebClient {
  call<S extends z.ZodType>(
    method: string,
    params: Record<string, string | number | boolean | undefined>,
    schema: S,
  ): Promise<z.output<S>>;
  /** Downloads a private file URL with the token (the URL alone is not public). */
  download(url: string): Promise<{ data: Buffer; mimeType: string | null }>;
}

function formBody(
  params: Record<string, string | number | boolean | undefined>,
): URLSearchParams {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      body.set(key, String(value));
    }
  }
  return body;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createSlackWebClient(
  options: SlackWebClientOptions,
): SlackWebClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const baseUrl = options.baseUrl ?? "https://slack.com/api";

  // One chain per method: calls of a method never overlap, and each starts no sooner than its
  // spacing (or a 429's Retry-After) after the previous one finished.
  const chains = new Map<string, Promise<unknown>>();
  const nextAllowedAt = new Map<string, number>();

  async function waitTurn(method: string): Promise<void> {
    const wait = (nextAllowedAt.get(method) ?? 0) - now();
    if (wait > 0) {
      await sleep(wait);
    }
  }

  function schedule<T>(method: string, run: () => Promise<T>): Promise<T> {
    const previous = chains.get(method) ?? Promise.resolve();
    const result = previous.then(run, run);
    chains.set(
      method,
      result.catch(() => undefined),
    );
    return result;
  }

  async function post(
    method: string,
    params: Record<string, string | number | boolean | undefined>,
  ): Promise<unknown> {
    const body = formBody(params);
    for (let attempt = 0; ; attempt += 1) {
      await waitTurn(method);
      const response = await fetchImpl(`${baseUrl}/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.token}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
      });
      const spacing = METHOD_SPACING_MS[method] ?? TIER_3_SPACING_MS;
      nextAllowedAt.set(method, now() + spacing);
      if (response.status === 429) {
        if (attempt >= MAX_RATE_LIMIT_RETRIES) {
          throw new SlackApiError(method, "ratelimited");
        }
        const retryAfter =
          Number(response.headers.get("retry-after")) || DEFAULT_RETRY_AFTER_S;
        nextAllowedAt.set(method, now() + retryAfter * 1000);
        continue;
      }
      if (!response.ok) {
        throw new SlackApiError(method, `http_${response.status}`);
      }
      return response.json();
    }
  }

  return {
    call(method, params, schema) {
      return schedule(method, async () => {
        const raw = await post(method, params);
        if (
          typeof raw === "object" &&
          raw !== null &&
          "ok" in raw &&
          raw.ok !== true
        ) {
          const code = "error" in raw ? String(raw.error) : "unknown_error";
          throw new SlackApiError(method, code);
        }
        return schema.parse(raw);
      });
    },
    async download(url) {
      const response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${options.token}` },
      });
      if (!response.ok) {
        throw new SlackApiError("files.download", `http_${response.status}`);
      }
      return {
        data: Buffer.from(await response.arrayBuffer()),
        mimeType: response.headers.get("content-type"),
      };
    },
  };
}

/** Walks a cursor-paginated method, yielding each page. */
export async function* paginate<S extends z.ZodType>(
  client: SlackWebClient,
  method: string,
  params: Record<string, string | number | boolean | undefined>,
  schema: S,
  nextCursor: (page: z.output<S>) => string | undefined,
): AsyncGenerator<z.output<S>> {
  let cursor: string | undefined;
  do {
    const page = await client.call(method, { ...params, cursor }, schema);
    yield page;
    cursor = nextCursor(page) || undefined;
  } while (cursor);
}
