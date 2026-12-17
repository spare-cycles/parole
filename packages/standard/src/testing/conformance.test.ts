import { describe, expect, it } from "vitest";
import type { StandardEvent } from "../events.js";
import {
  makeChatId,
  makeMessageId,
  makeParticipantId,
  makeThreadId,
  makeWorkspaceId,
} from "../ids.js";
import {
  checkAccessLossNotDeletion,
  checkOneDeletePerMessage,
  checkOrdering,
  checkRefusedLocally,
  checkSystemPost,
  checkThreadRepliesInParentChat,
} from "./conformance.js";

const env = {
  eventId: "e",
  platform: "slack",
  occurredAt: "2026-07-11T12:00:00.000Z",
};
const workspaceId = makeWorkspaceId("slack", "T1");
const chatId = makeChatId("slack", "C1");
const threadId = makeThreadId("slack", "C1-1");
const sender = makeParticipantId("slack", "user", "U1");

const workspaceUpserted = StandardEventOf({
  ...env,
  type: "workspace.upserted",
  workspace: { id: workspaceId, platform: "slack", name: "acme" },
});
const chatUpserted = StandardEventOf({
  ...env,
  type: "chat.upserted",
  chatId,
  chat: {
    kind: "channel",
    id: chatId,
    isGroup: true,
    participantIds: [],
    name: "general",
    workspaceId,
    platformKind: "public_channel",
    visibility: "public",
    archived: false,
    posting: { mode: "messages" },
    access: {
      state: "active",
      canSend: true,
      canSendInThreads: true,
      canReadHistory: true,
      canCreateThread: true,
    },
  },
});
const threadUpserted = StandardEventOf({
  ...env,
  type: "thread.upserted",
  thread: {
    kind: "reply_chain",
    id: threadId,
    chatId,
    rootMessageId: makeMessageId("slack", "C1-1"),
  },
});
function reply(chat = chatId) {
  return StandardEventOf({
    ...env,
    type: "message.created",
    chatId: chat,
    message: {
      kind: "regular",
      id: makeMessageId("slack", "C1-2"),
      chatId: chat,
      senderId: sender,
      text: "r",
      attachments: [],
      mentions: [],
      sentAt: env.occurredAt,
      platform: "slack",
      thread: { id: threadId, alsoInChannel: false },
    },
  });
}
function StandardEventOf(e: unknown): StandardEvent {
  return e as StandardEvent;
}

describe("checkOrdering", () => {
  it("passes a correctly ordered run, twice (restart re-announces)", () => {
    const run = [workspaceUpserted, chatUpserted, threadUpserted, reply()];
    expect(checkOrdering(run, run)).toEqual([]);
  });

  it("names each broken rule, including a run that did not re-announce after restart", () => {
    const violations = checkOrdering(
      [workspaceUpserted, chatUpserted, threadUpserted, reply()],
      [reply()],
    );
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("run 1");
    expect(checkOrdering([chatUpserted])[0]).toContain(
      "before its workspace.upserted",
    );
  });

  it("requires a state event before a membership system message", () => {
    const joined = StandardEventOf({
      ...env,
      type: "message.created",
      chatId,
      message: {
        kind: "system",
        id: makeMessageId("slack", "9"),
        chatId,
        senderId: sender,
        text: "joined",
        attachments: [],
        sentAt: env.occurredAt,
        platform: "slack",
        action: { action: "participant_joined", participantId: sender },
      },
    });
    expect(
      checkOrdering([workspaceUpserted, chatUpserted, joined])[0],
    ).toContain("no state event");
  });
});

describe("other adapter checkers", () => {
  it("flags a reply published under the thread's own platform channel", () => {
    const other = makeChatId("slack", "C9");
    expect(
      checkThreadRepliesInParentChat([threadUpserted, reply(other)]),
    ).not.toEqual([]);
    expect(checkThreadRepliesInParentChat([threadUpserted, reply()])).toEqual(
      [],
    );
  });

  it("requires exactly one message.deleted per id", () => {
    const del = (id: string) =>
      StandardEventOf({
        ...env,
        type: "message.deleted",
        chatId,
        messageId: makeMessageId("slack", id),
        deletedAt: env.occurredAt,
      });
    const ids = [makeMessageId("slack", "1"), makeMessageId("slack", "2")];
    expect(checkOneDeletePerMessage([del("1"), del("2")], ids)).toEqual([]);
    expect(checkOneDeletePerMessage([del("1"), del("1")], ids)).toHaveLength(2);
  });

  it("flags a system post published as a regular message", () => {
    expect(
      checkSystemPost([reply()], makeMessageId("slack", "C1-2"))[0],
    ).toContain('"regular"');
  });

  it("accepts lost access and rejects deletion in its place", () => {
    const lost = StandardEventOf({
      ...env,
      type: "channel.changed",
      chatId,
      changes: { access: { state: "lost", since: env.occurredAt } },
    });
    const deleted = StandardEventOf({
      ...env,
      type: "chat.deleted",
      chatId,
      deletedAt: env.occurredAt,
    });
    expect(checkAccessLossNotDeletion([lost])).toEqual([]);
    expect(checkAccessLossNotDeletion([deleted])).toHaveLength(2);
  });

  it("requires a 400 and zero platform calls for a locally refused send", async () => {
    const ok = new Response(JSON.stringify({ code: "VALIDATION_ERROR" }), {
      status: 400,
    });
    expect(
      await checkRefusedLocally({ response: ok, platformCalls: 0 }),
    ).toEqual([]);
    expect(
      await checkRefusedLocally({
        response: new Response("{}", { status: 502 }),
        platformCalls: 1,
      }),
    ).toHaveLength(2);
  });
});
