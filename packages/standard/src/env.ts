// The one copy. Previously duplicated verbatim in both adapters' server.ts, and hand-rolled worse
// in the aggregator's (which threw a single message naming all five variables, so a missing
// S3_BUCKET and a missing DATABASE_URL produced byte-identical, equally unhelpful output).
//
// Note the falsy check, not a `=== undefined` check: an empty string is what a `VAR=` line in a
// compose file or a half-written .env produces, and it is not a value.
export function requireEnv(
  env: Record<string, string | undefined>,
  name: string,
): string {
  const value = env[name];
  if (!value) {
    throw new Error(`${name} environment variable is required`);
  }
  return value;
}

// PORT is optional, so it cannot go through requireEnv -- but `Number(env.PORT ?? fallback)` (what
// all three servers did before) is wrong in two ways that both bite in a compose file:
//
//   * `??` does not catch the EMPTY STRING. A bare `PORT=` line yields "", Number("") is 0, and
//     listen(0) binds a RANDOM EPHEMERAL PORT -- silently. The service comes up somewhere nobody can
//     find it and nothing errors anywhere.
//   * A typo yields NaN, which throws ERR_SOCKET_BAD_PORT from deep inside serve(), rather than as an
//     env error at the boundary where the mistake actually is.
export function readPort(
  env: Record<string, string | undefined>,
  fallback: number,
): number {
  const raw = env.PORT?.trim();
  if (!raw) {
    return fallback;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `PORT must be an integer between 1 and 65535, got ${JSON.stringify(env.PORT)}`,
    );
  }
  return port;
}
