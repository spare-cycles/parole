import { describe, expect, it } from "vitest";
import {
  capabilitiesRoute,
  ErrorResponse,
  getAttachmentRoute,
  historyRoute,
  listChatsRoute,
  searchRoute,
  sendRoute,
} from "./operations.js";

describe("ErrorResponse", () => {
  it("parses", () => {
    expect(
      ErrorResponse.parse({
        code: "SEND_FAILED",
        platform: "imessage",
        message: "boom",
      }).code,
    ).toBe("SEND_FAILED");
  });
});

describe("routes", () => {
  it("sendRoute is a POST to /messages", () => {
    expect(sendRoute.method).toBe("post");
    expect(sendRoute.path).toBe("/messages");
  });
  it("listChatsRoute is a GET to /chats", () => {
    expect(listChatsRoute.method).toBe("get");
    expect(listChatsRoute.path).toBe("/chats");
  });
  it("historyRoute is a GET to /chats/{chatId}/history", () => {
    expect(historyRoute.method).toBe("get");
    expect(historyRoute.path).toBe("/chats/{chatId}/history");
  });
  it("searchRoute is a GET to /search", () => {
    expect(searchRoute.method).toBe("get");
    expect(searchRoute.path).toBe("/search");
  });
  it("getAttachmentRoute is a GET to /attachments/{attachmentId}", () => {
    expect(getAttachmentRoute.method).toBe("get");
    expect(getAttachmentRoute.path).toBe("/attachments/{attachmentId}");
  });
  it("capabilitiesRoute is a GET to /capabilities", () => {
    expect(capabilitiesRoute.method).toBe("get");
    expect(capabilitiesRoute.path).toBe("/capabilities");
  });
});
