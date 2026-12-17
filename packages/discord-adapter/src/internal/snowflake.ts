// Discord ids are 64-bit snowflakes: the top 42 bits are milliseconds since DISCORD_EPOCH_MS. They
// exceed 2^53, so they stay decimal strings everywhere and are compared as BigInt, never as numbers.
const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const TIMESTAMP_SHIFT = 22n;

export function snowflakeToMs(id: string): number {
  return Number((BigInt(id) >> TIMESTAMP_SHIFT) + DISCORD_EPOCH_MS);
}

export function snowflakeToIso(id: string): string {
  return new Date(snowflakeToMs(id)).toISOString();
}

// The smallest snowflake minted at `ms`: valid as a `before`/`after` bound in a history query.
export function msToSnowflake(ms: number): string {
  const sinceEpoch = BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH_MS;
  return (sinceEpoch < 0n ? 0n : sinceEpoch << TIMESTAMP_SHIFT).toString();
}

export function compareSnowflakes(a: string, b: string): number {
  const left = BigInt(a);
  const right = BigInt(b);
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

export function maxSnowflake(
  a: string | null,
  b: string | null,
): string | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return compareSnowflakes(a, b) >= 0 ? a : b;
}
