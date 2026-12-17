import { describe, expect, it } from "vitest";
import { z } from "zod";
import { RateLimiter } from "./rateLimiter.js";
import { MattermostHttpError, RestTransport } from "./restClient.js";

function transport(responses: Response[]) {
  const requests: { url: string; init?: RequestInit }[] = [];
  let t = 0;
  const rest = new RestTransport({
    baseUrl: "https://mm.test",
    token: "tok",
    limiter: new RateLimiter({
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    }),
    fetch: async (url, init) => {
      requests.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error("no response queued");
      return next;
    },
  });
  return { rest, requests, elapsed: () => t };
}

describe("RestTransport", () => {
  it("sends the Bearer token and builds the query string, skipping undefined", async () => {
    const { rest, requests } = transport([Response.json({ a: 1 })]);
    await rest.json(
      {
        path: "/x",
        query: { since: 5, before: undefined, flag: true },
        priority: "live",
      },
      z.object({ a: z.number() }),
    );
    expect(requests[0]?.url).toBe("https://mm.test/api/v4/x?since=5&flag=true");
    expect(requests[0]?.init?.headers).toMatchObject({
      Authorization: "Bearer tok",
    });
  });

  it("retries a 429 after X-Ratelimit-Reset seconds", async () => {
    const { rest, requests, elapsed } = transport([
      new Response("limit exceeded", {
        status: 429,
        headers: { "X-Ratelimit-Reset": "2" },
      }),
      Response.json({ ok: true }),
    ]);
    await expect(
      rest.json(
        { path: "/x", priority: "live" },
        z.object({ ok: z.boolean() }),
      ),
    ).resolves.toEqual({ ok: true });
    expect(requests).toHaveLength(2);
    expect(elapsed()).toBeGreaterThanOrEqual(2000);
  });

  it("gives up on a permanently limited server instead of looping", async () => {
    const limited = () =>
      new Response("limit exceeded", {
        status: 429,
        headers: { "X-Ratelimit-Reset": "1" },
      });
    const { rest } = transport(Array.from({ length: 6 }, limited));
    await expect(
      rest.json({ path: "/x", priority: "live" }, z.unknown()),
    ).rejects.toMatchObject({ status: 429 });
  });

  it("surfaces a non-2xx as MattermostHttpError with the body kept for the log", async () => {
    const { rest } = transport([new Response("nope", { status: 403 })]);
    const error = await rest
      .json({ path: "/x", priority: "live" }, z.unknown())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MattermostHttpError);
    expect(error).toMatchObject({ status: 403, body: "nope" });
  });

  it("rejects a body that does not match the schema", async () => {
    const { rest } = transport([Response.json({ a: "x" })]);
    await expect(
      rest.json({ path: "/x", priority: "live" }, z.object({ a: z.number() })),
    ).rejects.toThrow();
  });
});
