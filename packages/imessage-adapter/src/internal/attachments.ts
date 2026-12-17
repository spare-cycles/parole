import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { type AttachmentId, makeAttachmentId } from "@parole/standard";

export class AttachmentStore {
  private readonly sandboxRoot: string;
  private readonly pathById = new Map<string, string>();

  constructor(sandboxRoot: string) {
    this.sandboxRoot = resolve(sandboxRoot);
  }

  register(nativeId: string, absolutePath: string): AttachmentId {
    const resolvedPath = resolve(absolutePath);
    if (!this.isWithinSandbox(resolvedPath)) {
      throw new Error(`Attachment path escapes sandbox root: ${absolutePath}`);
    }
    const id = makeAttachmentId("imessage", nativeId);
    this.pathById.set(id, resolvedPath);
    return id;
  }

  resolve(id: string): string | undefined {
    const path = this.pathById.get(id);
    if (path === undefined) return;
    if (!this.isWithinSandbox(path)) return;
    return this.resolveRealPath(path);
  }

  // A path can pass the lexical (register-time) sandbox check yet point somewhere else on disk
  // if a symlink was swapped in afterward — realpath follows every symlink in the chain, so this
  // is the check that actually matters right before a caller reads file bytes. When the path (or
  // the sandbox root itself) doesn't exist on disk, there's nothing to resolve past the lexical
  // check already done in resolve(); the caller's subsequent read fails on its own in that case.
  private resolveRealPath(path: string): string | undefined {
    let realPath: string;
    try {
      realPath = realpathSync(path);
    } catch {
      return path;
    }
    let realSandboxRoot: string;
    try {
      realSandboxRoot = realpathSync(this.sandboxRoot);
    } catch {
      return path;
    }
    const withinRealSandbox =
      realPath === realSandboxRoot ||
      realPath.startsWith(realSandboxRoot + sep);
    return withinRealSandbox ? realPath : undefined;
  }

  private isWithinSandbox(candidate: string): boolean {
    return (
      candidate === this.sandboxRoot ||
      candidate.startsWith(this.sandboxRoot + sep)
    );
  }
}
