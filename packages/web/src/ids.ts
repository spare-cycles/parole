/**
 * The native segment of a Parole id (`<platform>:<kind>:<native>`, the standard's id shape), for
 * display only: `imessage:handle:+33600000001` shows as `+33600000001`.
 */
export function nativePart(id: string): string {
  const second = id.indexOf(":", id.indexOf(":") + 1);
  return second === -1 ? id : id.slice(second + 1);
}

export function platformOf(id: string): string {
  return id.slice(0, Math.max(0, id.indexOf(":")));
}
