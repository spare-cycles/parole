import { SendFailedError } from "@parole/standard";
import { describe, expect, it, vi } from "vitest";
import { buildSendScript, sendViaAppleScript } from "./sender.js";

describe("buildSendScript", () => {
  it("builds a script sending text to a chat by native id", () => {
    const script = buildSendScript(
      "iMessage;-;+33612345678",
      "hello world",
      [],
    );
    expect(script).toContain('chat id "iMessage;-;+33612345678"');
    expect(script).toContain('send "hello world"');
  });

  it("escapes double quotes and backslashes in text and chat id", () => {
    const script = buildSendScript('weird"chat\\id', 'he said "hi"', []);
    expect(script).toContain('weird\\"chat\\\\id');
    expect(script).toContain('he said \\"hi\\"');
  });

  it("adds one send line per attachment path", () => {
    const script = buildSendScript("chat1", "", ["/tmp/a.jpg", "/tmp/b.png"]);
    expect(script.match(/send POSIX file/g)).toHaveLength(2);
  });

  it("splits multi-line text into segments joined with & return &", () => {
    const script = buildSendScript("chat1", "a\nb", []);
    expect(script).toContain('send "a" & return & "b" to targetChat');
    for (const line of script.split("\n")) {
      const quoted = line.match(/"[^"]*"/g) ?? [];
      for (const segment of quoted) {
        expect(segment).not.toContain("\n");
      }
    }
  });

  it("handles \\r\\n and lone \\r line endings the same way as \\n", () => {
    const crlf = buildSendScript("chat1", "a\r\nb", []);
    const cr = buildSendScript("chat1", "a\rb", []);
    expect(crlf).toContain('send "a" & return & "b" to targetChat');
    expect(cr).toContain('send "a" & return & "b" to targetChat');
  });
});

describe("sendViaAppleScript", () => {
  it("calls the injected runAppleScript with the built script", async () => {
    const runAppleScript = vi.fn(async (_script: string) => {});
    await sendViaAppleScript("chat1", "hi", [], { runAppleScript });
    expect(runAppleScript).toHaveBeenCalledOnce();
    expect(runAppleScript.mock.calls[0]?.[0]).toContain('chat id "chat1"');
  });

  it("wraps a runAppleScript failure in SendFailedError", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const runAppleScript = vi.fn(async () => {
      throw new Error("osascript exited 1");
    });
    await expect(
      sendViaAppleScript("chat1", "hi", [], { runAppleScript }),
    ).rejects.toThrow(SendFailedError);
    errorLog.mockRestore();
  });

  // SPC-56. A promisified execFile rejection embeds the whole invoked command line, and that
  // command line is the AppleScript -- carrying the recipient's native chat guid (a phone number
  // or email), the message text, and every attachment temp path. server.ts copies a
  // MessagingError's `message` straight into the response body, so any of it in there is published
  // to whoever called /messages.
  it("keeps the raw osascript output out of the client-facing message, but not out of the logs", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = new Error(
      'Command failed: osascript -e tell application "Messages" ... iMessage;-;+33612345678',
    );
    const runAppleScript = vi.fn(async () => {
      throw cause;
    });

    const rejection = sendViaAppleScript("chat1", "secret text", [], {
      runAppleScript,
    });

    await expect(rejection).rejects.toThrow("osascript send failed");
    await expect(rejection).rejects.not.toThrow("33612345678");
    // Redirected, not discarded: `cause` never reaches the client, and the log is what puts the
    // detail somewhere an operator can see it.
    await expect(rejection).rejects.toMatchObject({ cause });
    expect(errorLog).toHaveBeenCalledWith(
      "imessage-adapter: osascript send failed",
      cause,
    );
    errorLog.mockRestore();
  });
});
