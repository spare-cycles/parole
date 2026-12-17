import { describe, expect, it } from "vitest";
import {
  AuthenticationError,
  ConnectionError,
  DatabaseUnavailableError,
  errorMessage,
  httpStatusForError,
  MessagingError,
  NotSupportedError,
  SendFailedError,
  ValidationError,
} from "./errors.js";
import { NotFoundError } from "./notFoundError.js";

describe("error hierarchy", () => {
  it.each([
    [new AuthenticationError("imessage", "FDA revoked"), 503],
    [new DatabaseUnavailableError("imessage", "chat.db locked"), 503],
    [new SendFailedError("imessage", "osascript failed"), 502],
    [new ConnectionError("whatsapp", "socket closed"), 503],
    [new NotSupportedError("imessage", "typing not supported"), 501],
  ])("%o maps to HTTP %i", (error, expectedStatus) => {
    expect(error).toBeInstanceOf(MessagingError);
    expect(httpStatusForError(error as MessagingError)).toBe(expectedStatus);
  });

  it("ValidationError maps to 400 for caller-fault, 500 for server-fault", () => {
    const callerFault = new ValidationError("imessage", "bad request body");
    const serverFault = new ValidationError(
      "imessage",
      "unexpected chat.db row shape",
      { serverFault: true },
    );
    expect(httpStatusForError(callerFault)).toBe(400);
    expect(httpStatusForError(serverFault)).toBe(500);
  });

  // Used by every adapter's platform seam to embed a caught `unknown` in the wrapping
  // MessagingError's user-facing message -- so `${cause}`'s "Error: " prefix must not leak in.
  it.each([
    [new Error("osascript exited 1"), "osascript exited 1"],
    [new SendFailedError("whatsapp", "socket closed"), "socket closed"],
    ["a bare string throw", "a bare string throw"],
    [undefined, "undefined"],
    [{ statusCode: 410 }, "[object Object]"],
  ])("errorMessage(%o) is %o", (input, expected) => {
    expect(errorMessage(input)).toBe(expected);
  });

  it("carries code and platform", () => {
    const e = new SendFailedError("whatsapp", "sendMessage rejected");
    expect(e.code).toBe("SEND_FAILED");
    expect(e.platform).toBe("whatsapp");
    expect(e.name).toBe("SendFailedError");
  });

  it("maps NotFoundError to 404", () => {
    expect(
      httpStatusForError(new NotFoundError("aggregate", "Unknown thread")),
    ).toBe(404);
  });
});
