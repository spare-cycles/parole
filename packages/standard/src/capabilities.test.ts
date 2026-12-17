import { describe, expect, it } from "vitest";
import { AdapterCapabilities } from "./capabilities.js";

describe("AdapterCapabilities", () => {
  it("parses a full iMessage-shaped manifest", () => {
    const manifest = AdapterCapabilities.parse({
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
    });
    expect(manifest.events.typing).toBe(false);
  });

  it("rejects a manifest missing a required operation flag", () => {
    expect(() =>
      AdapterCapabilities.parse({
        platform: "imessage",
        operations: {
          send: true,
          listChats: true,
          history: true,
          search: true,
        },
        events: {},
      }),
    ).toThrow();
  });
});
