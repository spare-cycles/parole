import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createSlackWebClient, paginate, SlackApiError } from "./webClient.js";

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), init);
}

function harness(responses: Response[]) {
  const sleeps: number[] = [];
  const calls: { url: string; body: string; auth: string | null }[] = [];
  let clock = 0;
  const client = createSlackWebClient({
    token: "xoxp-test",
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    fetchImpl: async (input, init) => {
      calls.push({
        url: String(input),
        body: String(init?.body),
        auth: new Headers(init?.headers).get("authorization"),
      });
      const next = responses.shift();
      if (!next) {
        throw new Error("no response queued");
      }
      return next;
    },
  });
  return { client, sleeps, calls };
}

const Ok = z.object({ ok: z.literal(true), value: z.number() });

describe("createSlackWebClient", () => {
  it("posts form-encoded params with the bearer token, dropping undefined ones", async () => {
    const { client, calls } = harness([jsonResponse({ ok: true, value: 1 })]);
    await client.call(
      "conversations.info",
      { channel: "C1", cursor: undefined },
      Ok,
    );
    expect(calls[0]).toEqual({
      url: "https://slack.com/api/conversations.info",
      body: "channel=C1",
      auth: "Bearer xoxp-test",
    });
  });

  it("throws the Slack error code when ok is false", async () => {
    const { client } = harness([
      jsonResponse({ ok: false, error: "channel_not_found" }),
    ]);
    await expect(
      client.call("conversations.info", {}, Ok),
    ).rejects.toMatchObject({
      name: "SlackApiError",
      slackError: "channel_not_found",
    });
  });

  it("obeys Retry-After on a 429 and then succeeds", async () => {
    const { client, sleeps, calls } = harness([
      new Response("", { status: 429, headers: { "retry-after": "7" } }),
      jsonResponse({ ok: true, value: 2 }),
    ]);
    const out = await client.call("conversations.history", {}, Ok);
    expect(out.value).toBe(2);
    expect(calls).toHaveLength(2);
    expect(sleeps).toContain(7_000);
  });

  it("spaces two calls of the same method by its tier", async () => {
    const { client, sleeps } = harness([
      jsonResponse({ ok: true, value: 1 }),
      jsonResponse({ ok: true, value: 2 }),
    ]);
    await client.call("conversations.history", {}, Ok);
    await client.call("conversations.history", {}, Ok);
    expect(sleeps).toEqual([1_200]);
  });

  it("gives up after repeated rate limiting", async () => {
    const limited = () =>
      new Response("", { status: 429, headers: { "retry-after": "1" } });
    const { client } = harness(Array.from({ length: 7 }, limited));
    await expect(client.call("x.y", {}, Ok)).rejects.toBeInstanceOf(
      SlackApiError,
    );
  });
});

describe("paginate", () => {
  it("follows next_cursor until it is empty", async () => {
    const Page = z.object({
      ok: z.literal(true),
      items: z.array(z.number()),
      response_metadata: z.object({ next_cursor: z.string() }).optional(),
    });
    const { client, calls } = harness([
      jsonResponse({
        ok: true,
        items: [1],
        response_metadata: { next_cursor: "abc" },
      }),
      jsonResponse({
        ok: true,
        items: [2],
        response_metadata: { next_cursor: "" },
      }),
    ]);
    const seen: number[] = [];
    for await (const page of paginate(
      client,
      "conversations.list",
      {},
      Page,
      (p) => p.response_metadata?.next_cursor,
    )) {
      seen.push(...page.items);
    }
    expect(seen).toEqual([1, 2]);
    expect(calls[1]?.body).toBe("cursor=abc");
  });
});
