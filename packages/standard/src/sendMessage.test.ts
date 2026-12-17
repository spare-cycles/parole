import { describe, expect, it } from "vitest";
import { makeChatId, makeMessageId, makeThreadId } from "./ids.js";
import { Message } from "./message.js";
import {
  buildCreateThreadFormData,
  buildOptimisticSentMessage,
  buildSendMessageFormData,
  MAX_TOTAL_ATTACHMENT_BYTES,
  parseCreateThreadFormData,
  parseSendMessageFormData,
} from "./sendMessage.js";
import { form } from "./testing/index.js";

const chatId = makeChatId("imessage", "1");

describe("parseSendMessageFormData", () => {
  it("parses text only", async () => {
    const parsed = await parseSendMessageFormData(
      form({ chatId, text: "hi" }),
      "imessage",
    );
    expect(parsed.text).toBe("hi");
    expect(parsed.attachments).toEqual([]);
    expect(parsed.target).toEqual({ in: "chat", chatId });
  });

  it("parses a single attachment into filename/mimeType/Buffer bytes", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const parsed = await parseSendMessageFormData(
      form({
        chatId,
        attachments: [{ name: "a.jpg", type: "image/jpeg", bytes }],
      }),
      "imessage",
    );
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]!.filename).toBe("a.jpg");
    expect(parsed.attachments[0]!.mimeType).toBe("image/jpeg");
    expect(parsed.attachments[0]!.data).toBeInstanceOf(Buffer);
    expect([...parsed.attachments[0]!.data]).toEqual([1, 2, 3]);
  });

  it("parses multiple attachments under the repeated 'attachments' field", async () => {
    const parsed = await parseSendMessageFormData(
      form({
        chatId,
        text: "two",
        attachments: [
          { name: "a.txt", type: "text/plain", bytes: new Uint8Array([1]) },
          { name: "b.txt", type: "text/plain", bytes: new Uint8Array([2]) },
        ],
      }),
      "imessage",
    );
    expect(parsed.attachments.map((a) => a.filename)).toEqual([
      "a.txt",
      "b.txt",
    ]);
  });

  it("defaults a missing mime type to application/octet-stream", async () => {
    const parsed = await parseSendMessageFormData(
      form({
        chatId,
        attachments: [{ name: "x", type: "", bytes: new Uint8Array([9]) }],
      }),
      "imessage",
    );
    expect(parsed.attachments[0]!.mimeType).toBe("application/octet-stream");
  });

  it("rejects a missing/invalid chatId", async () => {
    await expect(
      parseSendMessageFormData(form({ text: "hi" }), "imessage"),
    ).rejects.toThrow();
  });

  it("rejects a present-but-invalid chatId", async () => {
    await expect(
      parseSendMessageFormData(
        form({ chatId: "not-a-chat-id", text: "hi" }),
        "imessage",
      ),
    ).rejects.toThrow();
  });

  it("rejects neither text nor attachments", async () => {
    await expect(
      parseSendMessageFormData(form({ chatId }), "imessage"),
    ).rejects.toThrow();
  });

  it("rejects a non-file 'attachments' part", async () => {
    const fd = new FormData();
    fd.set("chatId", chatId);
    fd.append("attachments", "not-a-file");
    await expect(parseSendMessageFormData(fd, "imessage")).rejects.toThrow();
  });

  it("rejects when total attachment size exceeds the cap", async () => {
    const big = new File([new Uint8Array(1)], "big", {
      type: "application/octet-stream",
    });
    Object.defineProperty(big, "size", {
      value: MAX_TOTAL_ATTACHMENT_BYTES + 1,
    });
    const fd = new FormData();
    fd.set("chatId", chatId);
    fd.append("attachments", big);
    await expect(parseSendMessageFormData(fd, "imessage")).rejects.toThrow();
  });
});

// SPC-51. This literal used to be hand-built in both adapters' send(), and neither adapter's suite
// asserted anything about it beyond `message.text` -- so five of its seven fields were produced by
// copy-paste and checked by nothing.
describe("buildOptimisticSentMessage", () => {
  const request = {
    target: { in: "chat" as const, chatId },
    text: "hi",
    attachments: [],
  };

  it("brands both ids with the caller's platform and participant kind", () => {
    const message = buildOptimisticSentMessage({
      platform: "imessage",
      participantKind: "handle",
      request,
    });
    expect(message.id).toMatch(/^imessage:msg:/);
    expect(message.senderId).toBe("imessage:handle:self");
    expect(message.platform).toBe("imessage");
    expect(message.chatId).toBe(chatId);
  });

  // The two arguments are independent, and a call site that swaps or copy-pastes them still
  // compiles -- both are plain strings. Asserting a second, differently-shaped platform is what
  // catches `platform` being written from `participantKind` (or vice versa).
  it("keeps platform and participant kind distinct", () => {
    const message = buildOptimisticSentMessage({
      platform: "whatsapp",
      participantKind: "jid",
      request,
    });
    expect(message.senderId).toBe("whatsapp:jid:self");
    expect(message.platform).toBe("whatsapp");
  });

  it("returns an empty attachments array even when the request carried attachments", () => {
    const message = buildOptimisticSentMessage({
      platform: "imessage",
      participantKind: "handle",
      request: {
        target: { in: "chat", chatId },
        attachments: [
          {
            filename: "a.jpg",
            mimeType: "image/jpeg",
            data: Buffer.from([1, 2, 3]),
          },
        ],
      },
    });
    // The uploaded file has no AttachmentId yet -- ids are minted when the platform's own row is
    // read back -- so there is nothing schema-valid to echo here.
    expect(message.attachments).toEqual([]);
  });

  it("falls back to empty text for an attachment-only send", () => {
    const message = buildOptimisticSentMessage({
      platform: "whatsapp",
      participantKind: "jid",
      request: { target: { in: "chat", chatId }, attachments: [] },
    });
    expect(message.text).toBe("");
  });

  it("mints a fresh id per call, so two sends never collide", () => {
    const first = buildOptimisticSentMessage({
      platform: "imessage",
      participantKind: "handle",
      request,
    });
    const second = buildOptimisticSentMessage({
      platform: "imessage",
      participantKind: "handle",
      request,
    });
    expect(first.id).not.toBe(second.id);
  });

  // The whole point of the helper is that what it returns is a wire-contract Message. Nothing
  // parsed it before: each adapter's send() returned a hand-built literal that only had to satisfy
  // the TYPE, and a branded id is a string as far as the type system is concerned.
  it("returns a value the Message schema accepts", () => {
    const message = buildOptimisticSentMessage({
      platform: "imessage",
      participantKind: "handle",
      request,
    });
    expect(() => Message.parse(message)).not.toThrow();
    expect(message.kind).toBe("regular");
    expect(new Date(message.sentAt).getTime()).not.toBeNaN();
  });
});

describe("buildSendMessageFormData round-trips through the parser", () => {
  it("preserves chatId, text, and each attachment's bytes/filename/mimeType", async () => {
    const original = {
      target: { in: "chat" as const, chatId },
      text: "hi",
      attachments: [
        {
          filename: "a.jpg",
          mimeType: "image/jpeg",
          data: Buffer.from([1, 2, 3]),
        },
      ],
    };
    const reparsed = await parseSendMessageFormData(
      buildSendMessageFormData(original),
      "imessage",
    );
    expect(reparsed.target).toEqual({ in: "chat", chatId });
    expect(reparsed.text).toBe("hi");
    expect(reparsed.attachments[0]!.filename).toBe("a.jpg");
    expect(reparsed.attachments[0]!.mimeType).toBe("image/jpeg");
    expect([...reparsed.attachments[0]!.data]).toEqual([1, 2, 3]);
  });

  it("round-trips a thread target with alsoInChannel", async () => {
    const threadId = makeThreadId("slack", "C1-1.0");
    const reparsed = await parseSendMessageFormData(
      buildSendMessageFormData({
        target: { in: "thread", chatId, threadId, alsoInChannel: true },
        text: "hi",
        attachments: [],
      }),
      "slack",
    );
    expect(reparsed.target).toEqual({
      in: "thread",
      chatId,
      threadId,
      alsoInChannel: true,
    });
  });
});

describe("send form refusals", () => {
  it("rejects alsoInChannel without threadId", async () => {
    const fd = form({ chatId, text: "hi" });
    fd.set("alsoInChannel", "true");
    await expect(parseSendMessageFormData(fd, "slack")).rejects.toThrow(
      /alsoInChannel requires threadId/,
    );
  });

  it("builds a threaded optimistic message carrying its thread", () => {
    const threadId = makeThreadId("slack", "C1-1.0");
    const message = buildOptimisticSentMessage({
      platform: "slack",
      participantKind: "user",
      request: {
        target: { in: "thread", chatId, threadId, alsoInChannel: false },
        text: "hi",
        attachments: [],
      },
    });
    expect(message.thread).toEqual({ id: threadId, alsoInChannel: false });
  });
});

describe("create-thread form", () => {
  it("round-trips from=new with tags and rejects messageId with from=new", async () => {
    const input = await parseCreateThreadFormData(
      chatId,
      buildCreateThreadFormData({
        chatId,
        request: { from: "new", title: "t", text: "x", tags: ["a", "b"] },
        attachments: [],
      }),
      "discord",
    );
    expect(input.request).toEqual({
      from: "new",
      title: "t",
      text: "x",
      tags: ["a", "b"],
    });
    const bad = new FormData();
    bad.set("from", "new");
    bad.set("messageId", makeMessageId("discord", "1"));
    await expect(
      parseCreateThreadFormData(chatId, bad, "discord"),
    ).rejects.toThrow();
  });
});
