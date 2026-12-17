import {
  type AdapterCapabilities,
  type AttachmentPayload,
  type Chat,
  NotSupportedError,
  requireAttachmentId,
  type Workspace,
} from "@parole/standard";
import type {
  Backend,
  // biome-ignore lint/style/noRestrictedImports: service.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/backend.js";
// biome-ignore lint/style/noRestrictedImports: service.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
import { PLATFORM } from "./internal/config.js";

const READ_ONLY =
  "The Mattermost bridge is read-only until the aggregator authenticates its callers";
const AGGREGATOR_READS =
  "Reads of history, threads and search are served by the aggregator, not this adapter";

/**
 * This process's request boundary. Sends are refused (decision 5) and history/thread reads are not
 * served (Mattermost only pages newest-first, the contract is oldest-first): every one of them is
 * a 501 that matches a `false` flag in `getCapabilities()`.
 */
export class Service {
  private readonly backend: Backend;
  constructor(backend: Backend) {
    this.backend = backend;
  }

  send(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, READ_ONLY));
  }

  createThread(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, READ_ONLY));
  }

  editMessage(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, READ_ONLY));
  }

  deleteMessage(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, READ_ONLY));
  }

  react(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, READ_ONLY));
  }

  history(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, AGGREGATOR_READS));
  }

  search(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, AGGREGATOR_READS));
  }

  listThreads(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, AGGREGATOR_READS));
  }

  threadHistory(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, AGGREGATOR_READS));
  }

  getThread(): Promise<never> {
    return Promise.reject(new NotSupportedError(PLATFORM, AGGREGATOR_READS));
  }

  listChats(): Promise<Chat[]> {
    return this.backend.listChats();
  }

  listWorkspaces(): Promise<Workspace[]> {
    return this.backend.listWorkspaces();
  }

  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    return this.backend.getAttachment(
      requireAttachmentId(attachmentId, PLATFORM),
    );
  }

  getCapabilities(): AdapterCapabilities {
    return this.backend.getCapabilities();
  }

  stop(): Promise<void> {
    return this.backend.stop();
  }
}
