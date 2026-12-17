import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { consoleErrorSink, SendFailedError } from "@parole/standard";

const execFileAsync = promisify(execFile);

export async function runAppleScript(script: string): Promise<void> {
  await execFileAsync("osascript", ["-e", script]);
}

function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

const NEWLINE_PATTERN = /\r\n|\r|\n/;

// AppleScript double-quoted string literals cannot contain a literal newline.
// Split on any newline variant and rejoin the escaped fragments as separate
// literals concatenated with `& return &`, so the emitted script stays
// syntactically valid regardless of embedded newlines in the input.
function appleScriptStringLiteral(value: string): string {
  return value
    .split(NEWLINE_PATTERN)
    .map((segment) => `"${escapeAppleScriptString(segment)}"`)
    .join(" & return & ");
}

export function buildSendScript(
  nativeChatId: string,
  text: string,
  attachmentPaths: string[],
): string {
  const lines = [
    'tell application "Messages"',
    `set targetChat to chat id ${appleScriptStringLiteral(nativeChatId)}`,
  ];
  if (text.length > 0) {
    lines.push(`send ${appleScriptStringLiteral(text)} to targetChat`);
  }
  for (const path of attachmentPaths) {
    lines.push(
      `send POSIX file ${appleScriptStringLiteral(path)} to targetChat`,
    );
  }
  lines.push("end tell");
  return lines.join("\n");
}

export interface SenderDeps {
  runAppleScript: (script: string) => Promise<void>;
}

export async function sendViaAppleScript(
  nativeChatId: string,
  text: string,
  attachmentPaths: string[],
  deps: SenderDeps = { runAppleScript },
): Promise<void> {
  const script = buildSendScript(nativeChatId, text, attachmentPaths);
  try {
    await deps.runAppleScript(script);
  } catch (cause) {
    // The client-facing message is authored, NOT derived from the cause (SPC-56). A promisified
    // execFile rejection embeds the entire invoked command line, and this command line is built
    // from the AppleScript -- which carries the recipient's native chat guid (a phone number or
    // email), the message text, and every attachment's temp path. server.ts answers a
    // MessagingError by putting `message` straight into the response body, so deriving it from the
    // cause published all of that to whoever called /messages.
    //
    // The detail is not lost, it is redirected: `cause` never reaches the client, and this line is
    // what puts it somewhere an operator can actually see. Deliberate and specific, not the
    // status-based logging SPC-45 rejected -- this is a known-fallible platform seam logging its
    // own failure, the same shape as whatsappBackend's reupload-retry line.
    consoleErrorSink("imessage-adapter: osascript send failed", cause);
    throw new SendFailedError("imessage", "osascript send failed", { cause });
  }
}
