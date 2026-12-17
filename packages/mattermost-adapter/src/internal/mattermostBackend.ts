import {
  type AdapterCapabilities,
  type AttachmentPayload,
  AttachmentUnavailableError,
  AuthenticationError,
  type Chat,
  ConnectionError,
  errorMessage,
  ValidationError,
  type Workspace,
} from "@parole/standard";
import type { Backend } from "./backend.js";
import { PLATFORM } from "./config.js";
import { parseNativeId } from "./ids.js";
import { MattermostHttpError } from "./restClient.js";
import type { ServerBridge } from "./serverBridge.js";

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

/**
 * Reads and attachment bytes for every configured server. Sending is refused one layer up
 * (`Service`): decision 5 makes this a read-only bridge until the aggregator authenticates callers.
 */
export class MattermostBackend implements Backend {
  private readonly bridges: Map<string, ServerBridge>;

  constructor(bridges: ServerBridge[]) {
    this.bridges = new Map(bridges.map((bridge) => [bridge.serverKey, bridge]));
  }

  async listChats(): Promise<Chat[]> {
    const lists = await Promise.all(
      [...this.bridges.values()].map((bridge) => this.chatsOf(bridge)),
    );
    return lists.flat();
  }

  async listWorkspaces(): Promise<Workspace[]> {
    const lists = await Promise.all(
      [...this.bridges.values()].map((bridge) =>
        this.guard(async () =>
          (await bridge.api.myTeams("live")).map((team) =>
            bridge.workspaceFor(team),
          ),
        ),
      ),
    );
    return lists.flat();
  }

  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    const parsed = parseNativeId(attachmentId, "att");
    const bridge = parsed ? this.bridges.get(parsed.serverKey) : undefined;
    if (!parsed || !bridge) {
      throw new ValidationError(
        PLATFORM,
        `Unknown attachment: ${attachmentId}`,
      );
    }
    try {
      const info = await bridge.api.fileInfo(parsed.id, "live");
      const { data } = await bridge.api.fileBytes(parsed.id);
      return { data, mimeType: info.mime_type, filename: info.name };
    } catch (error) {
      if (
        error instanceof MattermostHttpError &&
        (error.status === HTTP_NOT_FOUND || error.status === HTTP_FORBIDDEN)
      ) {
        throw new AttachmentUnavailableError(
          PLATFORM,
          "Attachment is no longer available on the Mattermost server",
          {
            cause: error,
          },
        );
      }
      return this.guard(() => Promise.reject(error));
    }
  }

  getCapabilities(): AdapterCapabilities {
    return {
      platform: PLATFORM,
      operations: {
        send: false,
        listChats: true,
        history: false,
        search: false,
        getAttachment: true,
      },
      events: {
        messageCreated: true,
        messageEdited: true,
        messageDeleted: true,
        reactionAdded: true,
        reactionRemoved: true,
        receiptRead: false,
        receiptDelivered: false,
        typing: true,
        presence: true,
        groupChanged: true,
      },
      conversations: {
        operations: {
          listWorkspaces: true,
          listThreads: false,
          threadHistory: false,
          sendToThread: false,
          createThread: false,
          alsoInChannel: false,
          editMessage: false,
          deleteMessage: false,
          react: false,
        },
        events: {
          workspaceUpserted: true,
          channelChanged: true,
          chatDeleted: true,
          threadUpserted: true,
          threadDeleted: true,
          reactionCleared: false,
          reactionsReplaced: true,
          participantUpserted: true,
          systemMessages: true,
        },
      },
    };
  }

  async stop(): Promise<void> {
    await Promise.all(
      [...this.bridges.values()].map((bridge) => bridge.stop()),
    );
  }

  private chatsOf(bridge: ServerBridge): Promise<Chat[]> {
    return this.guard(async () => {
      const channels = await bridge.api.myChannels("live");
      bridge.cacheChannels(channels);
      return Promise.all(channels.map((channel) => bridge.buildChat(channel)));
    });
  }

  /** Maps a Mattermost failure on a read to the contract's errors, keeping the raw detail in `cause`. */
  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof MattermostHttpError &&
        error.status === HTTP_UNAUTHORIZED
      ) {
        throw new AuthenticationError(
          PLATFORM,
          "Mattermost rejected the bridge's token",
          { cause: error },
        );
      }
      throw new ConnectionError(
        PLATFORM,
        `Mattermost request failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
}
