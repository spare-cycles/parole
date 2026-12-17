import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { StandardEvent } from "./events.js";
import {
  makeChatId,
  makeMessageId,
  makeParticipantId,
  makeThreadId,
  makeWorkspaceId,
  ParticipantId,
  ThreadId,
  WorkspaceId,
} from "./ids.js";
import { upgradeLegacyEvent } from "./legacyEvent.js";
import { Chat, Message, MessageView, Thread } from "./message.js";

const at = "2026-07-11T12:00:00.000Z";
const ws = makeWorkspaceId("slack", "T1");
const chatId = makeChatId("slack", "C1");
const sender = makeParticipantId("slack", "user", "U1");

const activeAccess = {
  state: "active",
  canSend: true,
  canSendInThreads: true,
  canReadHistory: true,
  canCreateThread: true,
};
const channel = {
  kind: "channel",
  id: chatId,
  isGroup: true,
  participantIds: [],
  name: "general",
  workspaceId: ws,
  platformKind: "public_channel",
  visibility: "public",
  archived: false,
  posting: { mode: "messages" },
  access: activeAccess,
};

describe("ids (spec case 1)", () => {
  it("round-trips workspace and thread ids", () => {
    expect(WorkspaceId.parse("discord:ws:81384788765712384")).toBe(
      "discord:ws:81384788765712384",
    );
    expect(
      ThreadId.parse(makeThreadId("slack", "C1-1765900000.000100")),
    ).toContain(":thread:");
  });

  it("does not parse a ThreadId, WorkspaceId, ChatId, MessageId or AttachmentId as a ParticipantId", () => {
    for (const reserved of ["thread", "ws", "chat", "msg", "att"]) {
      expect(ParticipantId.safeParse(`slack:${reserved}:X`).success).toBe(
        false,
      );
    }
    expect(ParticipantId.safeParse("slack:user:U1").success).toBe(true);
  });
});

describe("invalid combinations are rejected (spec case 4)", () => {
  const reject = (schema: z.ZodType, value: unknown) =>
    expect(schema.safeParse(value).success).toBe(false);

  it("rejects a channel without workspaceId, posting or access", () => {
    for (const key of ["workspaceId", "posting", "access"]) {
      const { [key]: _omitted, ...rest } = channel as Record<string, unknown>;
      reject(Chat, rest);
    }
  });

  it("accepts the channel itself, and rejects a DM carrying posting", () => {
    expect(Chat.safeParse(channel).success).toBe(true);
    reject(Chat, {
      kind: "dm",
      id: chatId,
      isGroup: false,
      participantIds: [],
      posting: { mode: "messages" },
    });
  });

  it("rejects lost access carrying canSend", () => {
    reject(Chat, {
      ...channel,
      access: { state: "lost", since: at, canSend: true },
    });
  });

  it("rejects a named thread without title and a reply_chain thread without rootMessageId", () => {
    reject(Thread, {
      kind: "named",
      id: makeThreadId("discord", "1"),
      chatId,
      root: { placement: "none" },
      visibility: "public",
      archive: { state: "open" },
      locked: false,
      createdAt: at,
    });
    reject(Thread, {
      kind: "reply_chain",
      id: makeThreadId("slack", "1"),
      chatId,
    });
  });

  it("rejects a system message without action", () => {
    reject(Message, {
      kind: "system",
      id: makeMessageId("slack", "1"),
      chatId,
      senderId: sender,
      text: "joined",
      attachments: [],
      sentAt: at,
      platform: "slack",
    });
  });
});

describe("old clients still parse (spec case 5)", () => {
  // Today's flat schemas, copied from the pre-union message.ts.
  const LegacyChat = z.object({
    id: z.string(),
    name: z.string().optional(),
    isGroup: z.boolean(),
    participantIds: z.array(z.string()),
    lastMessageAt: z.iso.datetime().optional(),
  });
  const LegacyMessage = z.object({
    id: z.string(),
    chatId: z.string(),
    senderId: z.string(),
    text: z.string(),
    attachments: z.array(
      z.object({ id: z.string(), filename: z.string(), mimeType: z.string() }),
    ),
    replyToId: z.string().optional(),
    sentAt: z.iso.datetime(),
    platform: z.string(),
  });

  it("parses every Chat variant", () => {
    const dm = {
      kind: "dm",
      id: makeChatId("whatsapp", "1@s"),
      isGroup: false,
      participantIds: [],
      name: "Ann",
    };
    const group = {
      kind: "group",
      id: makeChatId("imessage", "7"),
      isGroup: true,
      participantIds: [sender],
    };
    for (const chat of [dm, group, channel]) {
      const parsed = Chat.parse(chat);
      expect(LegacyChat.safeParse(parsed).success).toBe(true);
    }
  });

  it("parses the regular and system MessageView variants", () => {
    const base = {
      id: makeMessageId("slack", "1"),
      chatId,
      senderId: sender,
      text: "hi",
      attachments: [],
      sentAt: at,
      platform: "slack",
    };
    const regular = { ...base, kind: "regular", mentions: [] };
    const system = {
      ...base,
      kind: "system",
      action: { action: "participant_joined", participantId: sender },
    };
    for (const message of [regular, system]) {
      expect(LegacyMessage.safeParse(MessageView.parse(message)).success).toBe(
        true,
      );
    }
  });
});

describe("upgradeLegacyEvent (spec case 24)", () => {
  const envelope = { eventId: "e", platform: "imessage", occurredAt: at };
  const legacyChat = {
    id: makeChatId("imessage", "1"),
    isGroup: false,
    participantIds: [],
  };
  const legacyMessage = {
    id: makeMessageId("imessage", "g"),
    chatId: makeChatId("imessage", "1"),
    senderId: makeParticipantId("imessage", "handle", "+1"),
    text: "hi",
    attachments: [],
    sentAt: at,
    platform: "imessage",
  };

  it("turns an untagged chat, message and edit into valid tagged events", () => {
    const events = [
      {
        ...envelope,
        type: "chat.upserted",
        chatId: legacyChat.id,
        chat: legacyChat,
      },
      {
        ...envelope,
        type: "chat.upserted",
        chatId: legacyChat.id,
        chat: { ...legacyChat, isGroup: true },
      },
      {
        ...envelope,
        type: "message.created",
        chatId: legacyMessage.chatId,
        message: legacyMessage,
      },
      {
        ...envelope,
        type: "message.edited",
        chatId: legacyMessage.chatId,
        messageId: legacyMessage.id,
        newText: "x",
        editedAt: at,
      },
    ];
    const upgraded = events.map((e) =>
      StandardEvent.parse(upgradeLegacyEvent(e)),
    );
    expect(upgraded[0]).toMatchObject({ chat: { kind: "dm" } });
    expect(upgraded[1]).toMatchObject({ chat: { kind: "group" } });
    expect(upgraded[2]).toMatchObject({
      message: { kind: "regular", mentions: [] },
    });
    expect(upgraded[3]).toMatchObject({ content: { scope: "text" } });
  });

  it("leaves a tagged event untouched", () => {
    const tagged = {
      ...envelope,
      type: "message.edited",
      chatId,
      messageId: makeMessageId("slack", "1"),
      newText: "x",
      editedAt: at,
      content: { scope: "text" },
    };
    expect(upgradeLegacyEvent(tagged)).toBe(tagged);
  });
});

describe("generated documents (spec case 3)", () => {
  for (const file of ["openapi.yaml", "asyncapi.yaml"]) {
    it(`${file} has no oneOf without a discriminator`, () => {
      const doc: unknown = parse(
        readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8"),
      );
      const missing: string[] = [];
      const walk = (node: unknown, path: string): void => {
        if (typeof node !== "object" || node === null) return;
        if ("oneOf" in node && !("discriminator" in node)) missing.push(path);
        for (const [key, value] of Object.entries(node))
          walk(value, `${path}/${key}`);
      };
      walk(doc, "");
      expect(missing).toEqual([]);
    });
  }
});
