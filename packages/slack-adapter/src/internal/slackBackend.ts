import {
  type AdapterCapabilities,
  type AmqpPublisher,
  type AttachmentPayload,
  AttachmentUnavailableError,
  ConnectionError,
  consoleErrorSink,
  NotSupportedError,
} from "@parole/standard";
import type { Backend } from "./backend.js";
import { SLACK_CAPABILITIES } from "./capabilities.js";
import { SlackIds } from "./slackIds.js";
import { FilesInfoResponse } from "./slackTypes.js";
import { SlackApiError } from "./webClient.js";
import type { Workspace } from "./workspace.js";

const GONE_ERRORS = new Set(["file_not_found", "file_deleted", "http_404"]);

export class SlackBackend implements Backend {
  constructor(
    private readonly workspaces: Workspace[],
    private readonly publisher: AmqpPublisher,
  ) {}

  /** Attachment ids carry no team, so each workspace is asked until one knows the file. */
  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    const fileId = SlackIds.nativeOf(attachmentId);
    if (fileId === undefined) {
      throw new NotSupportedError(
        "slack",
        `Not a Slack attachment id: ${attachmentId}`,
      );
    }
    let reachable = false;
    for (const workspace of this.workspaces) {
      try {
        const { file } = await workspace.client.call(
          "files.info",
          { file: fileId },
          FilesInfoResponse,
        );
        const url = file.url_private_download ?? file.url_private;
        if (!url) {
          continue;
        }
        const { data, mimeType } = await workspace.client.download(url);
        return {
          data,
          mimeType: file.mimetype ?? mimeType ?? "application/octet-stream",
          filename: file.name ?? file.id,
        };
      } catch (cause) {
        if (
          cause instanceof SlackApiError &&
          GONE_ERRORS.has(cause.slackError)
        ) {
          reachable = true;
          continue;
        }
        consoleErrorSink("slack-adapter: attachment fetch failed", cause);
        throw new ConnectionError("slack", "Slack attachment fetch failed", {
          cause,
        });
      }
    }
    // Every workspace answered, and none has the file: it is gone for good.
    throw new AttachmentUnavailableError(
      "slack",
      reachable
        ? "The file was deleted from Slack"
        : "No connected workspace knows this file",
    );
  }

  getCapabilities(): AdapterCapabilities {
    return SLACK_CAPABILITIES;
  }

  async stop(): Promise<void> {
    for (const workspace of this.workspaces) {
      try {
        await workspace.stop();
      } catch (cause) {
        consoleErrorSink(
          "slack-adapter: workspace stop failed during shutdown",
          cause,
        );
      }
    }
    try {
      await this.publisher.close();
    } catch (cause) {
      consoleErrorSink(
        "slack-adapter: publisher close failed during shutdown",
        cause,
      );
    }
  }
}
