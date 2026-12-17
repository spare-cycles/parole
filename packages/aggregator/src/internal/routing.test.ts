import { describe, expect, it } from "vitest";
import { findRouteForPlatform, resolveAdapterRoute } from "./routing.js";

const routes = [
  { platform: "imessage", baseUrl: "http://mac.local:3000" },
  { platform: "whatsapp", baseUrl: "http://localhost:3001" },
];

describe("findRouteForPlatform", () => {
  it("matches a bare platform name, with no id prefix to strip", () => {
    expect(findRouteForPlatform(routes, "whatsapp")).toEqual({
      platform: "whatsapp",
      baseUrl: "http://localhost:3001",
    });
  });

  it("returns undefined for an unconfigured platform", () => {
    expect(findRouteForPlatform(routes, "discord")).toBeUndefined();
  });

  // The prefix belongs to resolveAdapterRoute, not here. If this ever started matching, the two
  // functions would have collapsed back into one and the ingestion path -- which passes an
  // already-extracted platform -- would be silently re-splitting something that has no prefix.
  it("does not accept a prefixed id -- it matches the platform exactly", () => {
    expect(
      findRouteForPlatform(routes, "whatsapp:chat:1@s.whatsapp.net"),
    ).toBeUndefined();
  });

  it("returns undefined against an empty route table", () => {
    expect(findRouteForPlatform([], "whatsapp")).toBeUndefined();
  });
});

describe("resolveAdapterRoute", () => {
  it("resolves by the id's platform prefix", () => {
    expect(
      resolveAdapterRoute(routes, "whatsapp:chat:1@s.whatsapp.net"),
    ).toEqual({
      platform: "whatsapp",
      baseUrl: "http://localhost:3001",
    });
  });

  it("returns undefined for an unconfigured platform", () => {
    expect(resolveAdapterRoute(routes, "discord:chat:1")).toBeUndefined();
  });

  // SPC-50. The parameter is `platformPrefixedId`, not `chatId`, because
  // AggregatorBackend.getAttachment() calls this with a MESSAGE id to find the origin adapter for
  // an attachment whose bytes were never uploaded. Every branded id carries the same prefix, so
  // the rule is about the prefix -- a message id must resolve identically to a chat id.
  it("resolves a message id exactly as it resolves a chat id (SPC-50)", () => {
    expect(resolveAdapterRoute(routes, "imessage:msg:ABC-123")).toEqual(
      resolveAdapterRoute(routes, "imessage:chat:ABC-123"),
    );
    expect(resolveAdapterRoute(routes, "imessage:msg:ABC-123")?.baseUrl).toBe(
      "http://mac.local:3000",
    );
  });

  // No colon at all: split() still yields one element, so this must be a plain miss rather than a
  // crash on an undefined index (noUncheckedIndexedAccess makes that a real possibility here).
  it("returns undefined for an id with no platform prefix", () => {
    expect(resolveAdapterRoute(routes, "no-prefix-at-all")).toBeUndefined();
  });
});
