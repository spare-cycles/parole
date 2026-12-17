import {
  type AdapterCapabilities,
  type AttachmentPayload,
  NotSupportedError,
  requireAttachmentId,
} from "@parole/standard";
import type {
  Backend,
  // biome-ignore lint/style/noRestrictedImports: service.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/backend.js";

const PLATFORM = "discord";

export class Service {
  private readonly backend: Backend;
  constructor(backend: Backend) {
    this.backend = backend;
  }

  /**
   * Every operation this adapter does not serve: reads belong to the aggregator (the adapter rule),
   * and sending is off while the aggregator has no authentication (decision Q5), so a client sees
   * the same 501 the capability flags promise.
   */
  unsupported(operation: string): never {
    throw new NotSupportedError(
      PLATFORM,
      `${operation} is not served by the Discord adapter`,
    );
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
