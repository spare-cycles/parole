export interface AdapterRoute {
  platform: string;
  baseUrl: string;
}

/**
 * The one place that answers "which adapter owns this platform?".
 *
 * Split out from `resolveAdapterRoute` (SPC-50) because the ingestion path already knows the
 * platform outright — `createFetchAttachmentBytes` is handed one by `upsert.ts` — while the read
 * and send paths only hold a prefixed id. Both need the same lookup; only one of them needs the
 * prefix-stripping. Keeping the `.find` here means a future change to how routes are matched
 * (aliases, a fallback route, case-insensitivity) lands once instead of in two files that have no
 * reason to know about each other.
 */
export function findRouteForPlatform(
  routes: AdapterRoute[],
  platform: string,
): AdapterRoute | undefined {
  return routes.find((route) => route.platform === platform);
}

/**
 * Resolves the owning adapter from any `<platform>:<...>` id.
 *
 * The parameter is deliberately NOT called `chatId` (SPC-50): `AggregatorBackend.getAttachment()`
 * calls this with a *message* id to find the origin adapter for an attachment whose bytes were
 * never uploaded, which read like a type mismatch against the old name even though it is exactly
 * the intended usage. Every branded id in the contract carries the same platform prefix, so the
 * rule is about the prefix, not about chats.
 */
export function resolveAdapterRoute(
  routes: AdapterRoute[],
  platformPrefixedId: string,
): AdapterRoute | undefined {
  // split() always yields at least one element, so [0] is never actually undefined here; the `!`
  // is for noUncheckedIndexedAccess, which cannot know that.
  const platform = platformPrefixedId.split(":")[0]!;
  return findRouteForPlatform(routes, platform);
}
