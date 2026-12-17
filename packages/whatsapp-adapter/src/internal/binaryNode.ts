// Shared helpers for reading Baileys' RAW protocol nodes (the `ws` seam, not the cooked `ev` one).
//
// Lifted out of offlineProbe.ts so eventBridge.ts can use them without importing that module --
// offlineProbe.ts is deliberately outside tsup's entry graph (tsup.config.json builds
// src/server.ts only). Note the reason is NOT bundle size from `baileys`/`pino`: production code
// (via socket.ts) already imports both, and tsup externalizes them rather than bundling them, so
// neither would be "dragged in" by importing offlineProbe.ts either. The real reason is that
// offlineProbe.ts is ~200 lines of probe-only code plus a `console.log`-based `report()` sink that
// has no business shipping in the production server bundle.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Pulls the attrs off a child of an <ib> node: <ib><offline_preview count=".." message=".."/></ib>.
// The numbers live on the CHILD, not on the <ib> itself.
export function childAttrs(
  node: unknown,
  tag: string,
): Record<string, string> | null {
  const content = isRecord(node) ? node.content : undefined;
  if (!Array.isArray(content)) {
    return null;
  }
  for (const entry of content) {
    if (!(isRecord(entry) && entry.tag === tag && isRecord(entry.attrs))) {
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry.attrs)) {
      if (typeof value === "string") {
        attrs[key] = value;
      }
    }
    return attrs;
  }
  return null;
}
