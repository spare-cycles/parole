import type { AdapterCapabilities } from "@parole/standard";
import { describe, expect, it } from "vitest";
import { unionCapabilities } from "./capabilities.js";

const imessageCaps: AdapterCapabilities = {
  platform: "imessage",
  operations: {
    send: true,
    listChats: true,
    history: true,
    search: true,
    getAttachment: true,
  },
  events: {
    messageCreated: true,
    messageEdited: true,
    messageDeleted: true,
    reactionAdded: true,
    reactionRemoved: true,
    receiptRead: true,
    receiptDelivered: true,
    typing: false,
    presence: false,
    groupChanged: true,
  },
};
const whatsappCaps: AdapterCapabilities = {
  platform: "whatsapp",
  operations: {
    send: true,
    listChats: true,
    history: true,
    search: true,
    getAttachment: true,
  },
  events: {
    messageCreated: true,
    messageEdited: true,
    messageDeleted: true,
    reactionAdded: true,
    reactionRemoved: true,
    receiptRead: true,
    receiptDelivered: true,
    typing: true,
    presence: true,
    groupChanged: true,
  },
};

describe("unionCapabilities", () => {
  it("reports true for an operation/event if any input reports it true", () => {
    const union = unionCapabilities([imessageCaps, whatsappCaps]);
    expect(union.platform).toBe("aggregate");
    expect(union.events.typing).toBe(true);
    expect(union.events.presence).toBe(true);
    expect(union.events.messageCreated).toBe(true);
  });

  it("reports false only when every input reports it false", () => {
    const bothFalse: AdapterCapabilities = {
      ...imessageCaps,
      operations: { ...imessageCaps.operations, search: false },
    };
    const union = unionCapabilities([
      bothFalse,
      {
        ...whatsappCaps,
        operations: { ...whatsappCaps.operations, search: false },
      },
    ]);
    expect(union.operations.search).toBe(false);
  });
});
