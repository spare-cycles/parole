import {
  type AdapterCapabilities,
  type AttachmentPayload,
  NotSupportedError,
  requireAttachmentId,
  ValidationError,
} from "@parole/standard";
import type {
  Backend,
  // biome-ignore lint/style/noRestrictedImports: service.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/backend.js";

const SLACK_ATTACHMENT_PREFIX = "slack:att:";
const READ_FROM_AGGREGATOR =
  "Slack's API is not an interactive store. Read from the aggregator.";
const READ_ONLY_BRIDGE =
  "This bridge is read-only until the aggregator has authentication (contract decision 5).";

/**
 * Request-validation boundary of the Slack adapter. Every operation but `getAttachment` is
 * refused with 501, as the capabilities declare; the refusal lives here, not in the backend,
 * because there is nothing behind it to call.
 */
export class Service {
  constructor(private readonly backend: Backend) {}

  // Refused before the body is parsed: a 501 never depends on what the caller sent.
  async send(_formData: FormData): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `send is not supported. ${READ_ONLY_BRIDGE}`,
    );
  }

  async createThread(): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `createThread is not supported. ${READ_ONLY_BRIDGE}`,
    );
  }

  async listChats(): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `listChats is not supported. ${READ_FROM_AGGREGATOR}`,
    );
  }

  async history(): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `history is not supported. ${READ_FROM_AGGREGATOR}`,
    );
  }

  async search(): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `search is not supported. ${READ_FROM_AGGREGATOR}`,
    );
  }

  async listWorkspaces(): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `listWorkspaces is not supported. ${READ_FROM_AGGREGATOR}`,
    );
  }

  async listThreads(): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `listThreads is not supported. ${READ_FROM_AGGREGATOR}`,
    );
  }

  async getThread(): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `getThread is not supported. ${READ_FROM_AGGREGATOR}`,
    );
  }

  async threadHistory(): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `threadHistory is not supported. ${READ_FROM_AGGREGATOR}`,
    );
  }

  /** PATCH/DELETE /messages/{id}, PUT /messages/{id}/reactions/{reaction}: reserved, phase 2. */
  async reservedMessageOperation(name: string): Promise<never> {
    throw new NotSupportedError(
      "slack",
      `${name} is not supported yet (phase 2).`,
    );
  }

  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    const id = requireAttachmentId(attachmentId, "slack");
    if (!id.startsWith(SLACK_ATTACHMENT_PREFIX)) {
      throw new ValidationError(
        "slack",
        `Not a Slack attachment id: ${attachmentId}`,
      );
    }
    return this.backend.getAttachment(id);
  }

  getCapabilities(): AdapterCapabilities {
    return this.backend.getCapabilities();
  }

  stop(): Promise<void> {
    return this.backend.stop();
  }
}
