import type { Env, Hono } from "hono";
import { cors } from "hono/cors";

export const CORS_ALLOWED_ORIGINS_VARIABLE = "CORS_ALLOWED_ORIGINS";

const PREFLIGHT_MAX_AGE_SECONDS = 600;

/**
 * The origins a browser client may call this server from, read from `CORS_ALLOWED_ORIGINS`: a
 * comma-separated list of bare origins (`https://parole.example.com,http://localhost:5173`).
 * Unset or empty means none, so cross-origin browser access is off by default. A path, a trailing
 * slash or `*` is refused at boot rather than silently never matching.
 */
export function readAllowedOrigins(
  env: Record<string, string | undefined>,
): string[] {
  const raw = env[CORS_ALLOWED_ORIGINS_VARIABLE]?.trim();
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      if (!URL.canParse(entry) || new URL(entry).origin !== entry) {
        throw new Error(
          `${CORS_ALLOWED_ORIGINS_VARIABLE} entries must be bare origins such as https://parole.example.com, got ${JSON.stringify(entry)}`,
        );
      }
      return entry;
    });
}

/**
 * Answers CORS for `origins` on every route registered after this call (register it first). Does
 * nothing for an empty list. Keeps the generic `E` for the same reason as `registerSendRoute`: an
 * `OpenAPIHono` passes without a cast.
 */
export function applyAllowedOrigins<E extends Env>(
  app: Hono<E>,
  origins: readonly string[],
): void {
  if (origins.length === 0) {
    return;
  }
  const handler = cors({
    origin: [...origins],
    allowMethods: ["GET", "HEAD", "POST", "OPTIONS"],
    maxAge: PREFLIGHT_MAX_AGE_SECONDS,
  });
  // A WebSocket handshake is outside CORS; its upgrade response is left exactly as the WS route builds it.
  app.use("*", (c, next) =>
    c.req.header("upgrade") === undefined ? handler(c, next) : next(),
  );
}
