import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SendAttachment } from "@parole/standard";

export const OUTBOUND_TEMP_PREFIX = "parole-imessage-send-";

// How long an already-sent attachment's temp file is left on disk before it is swept (SPC-59).
//
// The file is handed to Messages.app as a POSIX path, and whether `osascript send` returns only
// once Messages has taken its own copy is UNVERIFIED -- confirming it needs a real outbound
// iMessage to a real recipient on a Mac with Messages configured, which is why SPC-59 exists.
// Deleting the instant osascript returns is only correct under the optimistic answer; if Messages
// copies asynchronously (believed to happen for larger media, where the transfer is deferred past
// the AppleScript reply) the recipient silently gets the text and no attachment, while send()
// still returns its optimistic 200. So the code is written to be correct under EITHER answer, at
// the cost of a temp file living a few minutes longer than it strictly must.
//
// Five minutes is a deliberate over-estimate of any plausible copy, not a measurement. The leak it
// risks is bounded twice over: by MAX_TOTAL_ATTACHMENT_BYTES per send, and by the sweep below.
export const OUTBOUND_RETENTION_MS = 5 * 60 * 1000;

/**
 * Removes this adapter's own outbound temp dirs older than `retentionMs`.
 *
 * Called at construction, which is what makes the deferred cleanup safe to skip on shutdown: a
 * crash, a redeploy, or a `stop()` that cancels a pending timer all leave dirs behind, and this is
 * what collects them on the next boot rather than letting them accumulate for the OS to deal with.
 *
 * Scoped by prefix and by age, so it can never remove a *live* send's directory -- including one
 * belonging to a second adapter process sharing the same tmpdir. Best-effort and never rejects:
 * a failure to tidy a temp file must not take down a boot.
 */
export async function sweepOutboundTempDirs(options?: {
  now?: number;
  retentionMs?: number;
  dir?: string;
}): Promise<string[]> {
  const now = options?.now ?? Date.now();
  const retentionMs = options?.retentionMs ?? OUTBOUND_RETENTION_MS;
  const dir = options?.dir ?? tmpdir();
  const swept: string[] = [];
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return swept;
  }
  for (const entry of entries) {
    if (!entry.startsWith(OUTBOUND_TEMP_PREFIX)) continue;
    const target = join(dir, entry);
    // biome-ignore lint/performance/noAwaitInLoops: a boot-time tidy over a handful of entries; running these concurrently would trade a real ordering-free benefit for a burst of syscalls at exactly the moment the adapter is trying to start.
    const info = await stat(target).catch(() => null);
    if (!info || now - info.mtimeMs < retentionMs) continue;
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    swept.push(target);
  }
  return swept;
}

// The name the recipient sees is this temp file's basename, so preserve the caller's filename —
// but only its basename, never any directory part. Each attachment gets its own numbered
// subdirectory (of a freshly-mkdtemp'd root, so no subdir can pre-exist) so identical filenames
// don't collide. The path handed to osascript is therefore entirely adapter-generated: nothing
// the caller sends can name a pre-existing file on disk.
export async function materializeOutboundAttachments(
  attachments: SendAttachment[],
): Promise<{ paths: string[]; cleanup: () => Promise<void> }> {
  if (attachments.length === 0) {
    return { paths: [], cleanup: async () => {} };
  }
  const root = await mkdtemp(join(tmpdir(), OUTBOUND_TEMP_PREFIX));
  // Best-effort, and deliberately never rejects. It runs in the catch below (where a throwing rm()
  // would mask the real materialize error), in send()'s own catch, and -- on the success path --
  // from a deferred timer nobody awaits at all, where a rejection would be unhandled outright.
  const cleanup = () =>
    rm(root, { recursive: true, force: true }).catch(() => undefined);
  try {
    const paths: string[] = [];
    for (const [index, attachment] of attachments.entries()) {
      const dir = join(root, String(index));
      await mkdir(dir);
      const filePath = join(dir, safeBasename(attachment.filename));
      await writeFile(filePath, attachment.data);
      paths.push(filePath);
    }
    return { paths, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// basename() strips any directory part; stripping ASCII control characters (U+0000-U+001F --
// includes \n/\r/\t) prevents a filename from corrupting the AppleScript POSIX-path literal
// sender.ts builds (it splits on newlines); stripping leading dots additionally neutralizes
// "."/".." (whose basename is itself), which would otherwise resolve to the subdir rather than a
// file.
function safeBasename(filename: string): string {
  const base = basename(filename)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate -- this range IS the set of ASCII control characters (U+0000-U+001F) being stripped, per the comment above.
    .replace(/[\x00-\x1f]/g, "")
    .replace(/^\.+/, "");
  return base.length > 0 ? base : "attachment";
}
