import { describe, expect, it, vi } from "vitest";
import { ApiFailure, createClient, supports } from "./api.js";
import {
  capabilitiesBody,
  channelBody,
  chatId,
  deletedBody,
  dmBody,
  json,
  regularBody,
  systemBody,
  threadBody,
} from "./fixtures.js";

function clientAnswering(response: Response | Error) {
  const fetchImpl = vi.fn(async (_url: string) => {
    if (response instanceof Error) {
      throw response;
    }
    return response.clone();
  });
  return { client: createClient("http://parole.test", fetchImpl), fetchImpl };
}

async function failureOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (cause) {
    if (cause instanceof ApiFailure) {
      return cause.error;
    }
    throw cause;
  }
  throw new Error("expected an ApiFailure");
}

describe("createClient", () => {
  it("parses every chat kind and every message variant", async () => {
    const chats = clientAnswering(json({ chats: [dmBody, channelBody] }));
    expect((await chats.client.chats()).map((chat) => chat.kind)).toEqual([
      "dm",
      "channel",
    ]);

    const history = clientAnswering(
      json({
        messages: [regularBody, systemBody, deletedBody],
        nextCursor: "c2",
      }),
    );
    const page = await history.client.history(chatId, {
      cursor: "c1",
      limit: 3,
      scope: "top",
      includeDeleted: true,
    });
    expect(page.messages.map((message) => message.kind)).toEqual([
      "regular",
      "system",
      "deleted",
    ]);
    expect(page.nextCursor).toBe("c2");
    const url = new URL(history.fetchImpl.mock.calls[0]?.[0] ?? "");
    expect(url.pathname).toBe(`/chats/${encodeURIComponent(chatId)}/history`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      cursor: "c1",
      limit: "3",
      scope: "top",
      includeDeleted: "true",
    });
  });

  it("parses threads", async () => {
    const { client } = clientAnswering(json({ threads: [threadBody] }));
    expect((await client.threads(chatId)).threads[0]?.kind).toBe("reply_chain");
  });

  it("reports a body outside the standard as a contract error naming the field", async () => {
    const { client } = clientAnswering(
      json({ chats: [{ ...dmBody, isGroup: true }] }),
    );
    const error = await failureOf(client.chats());
    expect(error).toMatchObject({ kind: "contract", path: "/chats" });
    expect(error.kind === "contract" && error.detail).toContain("chats.0");
  });

  it("rejects a variant carrying another variant's field instead of stripping it", async () => {
    const { client } = clientAnswering(
      json({ messages: [{ ...deletedBody, text: "leaked" }] }),
    );
    expect(await failureOf(client.history(chatId))).toMatchObject({
      kind: "contract",
    });
  });

  it("reports a 200 that is not JSON as a contract error", async () => {
    const { client } = clientAnswering(new Response("<html>", { status: 200 }));
    expect(await failureOf(client.capabilities())).toMatchObject({
      kind: "contract",
    });
  });

  it("surfaces the standard's error body, and an HTTP error without one", async () => {
    const standard = clientAnswering(
      json(
        { code: "NOT_SUPPORTED", platform: "aggregate", message: "no" },
        501,
      ),
    );
    expect(await failureOf(standard.client.chats())).toEqual({
      kind: "server",
      status: 501,
      code: "NOT_SUPPORTED",
      message: "no",
    });
    const proxy = clientAnswering(new Response("bad gateway", { status: 502 }));
    expect(await failureOf(proxy.client.chats())).toEqual({
      kind: "http",
      status: 502,
    });
  });

  it("reports an unreachable server", async () => {
    const { client } = clientAnswering(new TypeError("fetch failed"));
    expect(await failureOf(client.capabilities())).toEqual({
      kind: "network",
      message: "fetch failed",
    });
  });
});

describe("supports", () => {
  it("shows no threads or workspaces when the server omits conversations", () => {
    expect(supports(capabilitiesBodyParsed())).toEqual({
      history: true,
      listChats: true,
      threads: false,
      workspaces: false,
    });
  });

  it("needs both listThreads and threadHistory for threads", () => {
    const flags = (listThreads: boolean, threadHistory: boolean) =>
      supports({
        ...capabilitiesBodyParsed(),
        conversations: {
          operations: {
            listWorkspaces: true,
            listThreads,
            threadHistory,
            sendToThread: false,
            createThread: false,
            alsoInChannel: false,
            editMessage: false,
            deleteMessage: false,
            react: false,
          },
          events: {
            workspaceUpserted: false,
            channelChanged: false,
            chatDeleted: false,
            threadUpserted: false,
            threadDeleted: false,
            reactionCleared: false,
            reactionsReplaced: false,
            participantUpserted: false,
            systemMessages: false,
          },
        },
      }).threads;
    expect(flags(true, true)).toBe(true);
    expect(flags(true, false)).toBe(false);
    expect(flags(false, true)).toBe(false);
  });
});

function capabilitiesBodyParsed() {
  return capabilitiesBody;
}

describe("createClient: threads", () => {
  it("parses a thread view whose root is a tombstone", async () => {
    const { client, fetchImpl } = clientAnswering(
      json({ thread: threadBody, root: deletedBody }),
    );
    const view = await client.thread(threadBody.id);
    expect(view.root?.kind).toBe("deleted");
    expect(new URL(fetchImpl.mock.calls[0]?.[0] ?? "").pathname).toBe(
      `/threads/${encodeURIComponent(threadBody.id)}`,
    );
  });
});
