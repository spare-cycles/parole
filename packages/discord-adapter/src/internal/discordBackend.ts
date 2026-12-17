import {
  type AdapterCapabilities,
  type AmqpPublisher,
  type AttachmentId,
  type AttachmentPayload,
  AttachmentUnavailableError,
  AuthenticationError,
  errorMessage,
} from "@parole/standard";
import type { APIMessage } from "discord-api-types/v10";
import type { Backend } from "./backend.js";
import type { CursorStore } from "./cursorStore.js";
import { CursorTracker } from "./cursorTracker.js";
import {
  type DiscordApi,
  isDiscordForbidden,
  isDiscordNotFound,
} from "./discordApi.js";
import { PLATFORM, parseAttachmentId } from "./discordIds.js";
import { EventBridge, type Log } from "./eventBridge.js";
import type { DiscordGateway } from "./gateway.js";
import { GatewayRouter } from "./gatewayRouter.js";
import { GuildDirectory } from "./guildDirectory.js";
import { Synchronizer } from "./sync.js";

const DEFAULT_MIME_TYPE = "application/octet-stream";
const FALLBACK_FILENAME = "attachment";

export function discordCapabilities(options: {
  guildMembers: boolean;
}): AdapterCapabilities {
  return {
    platform: PLATFORM,
    operations: {
      // Read-only bridging (decision Q5); reads belong to the aggregator.
      send: false,
      listChats: false,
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
      presence: false,
      groupChanged: options.guildMembers,
    },
    conversations: {
      operations: {
        listWorkspaces: false,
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
        reactionCleared: true,
        reactionsReplaced: false,
        participantUpserted: true,
        systemMessages: true,
      },
    },
  };
}

export interface DiscordBackendOptions {
  gateway: DiscordGateway;
  api: DiscordApi;
  publisher: AmqpPublisher;
  cursorStore: CursorStore;
  guildMembers: boolean;
  backfillDays: number;
  log: Log;
  /** A gateway close the library will not recover from (bad token, disallowed intents...). */
  onFatal: (code: number) => void;
  now?: () => Date;
}

export class DiscordBackend implements Backend {
  private readonly options: DiscordBackendOptions;
  private readonly tracker: CursorTracker;
  private readonly router: GatewayRouter;
  private readonly sync: Synchronizer;

  constructor(options: DiscordBackendOptions) {
    this.options = options;
    const now = options.now ?? (() => new Date());
    const directory = new GuildDirectory();
    this.tracker = new CursorTracker(options.cursorStore, (error) => {
      options.log("discord-adapter: failed to persist cursors", error);
    });
    if (this.tracker.firstRun) {
      options.log(
        `discord-adapter: no persisted cursors found -- backfilling the last ${options.backfillDays} days`,
      );
    }
    const bridge = new EventBridge({
      publisher: options.publisher,
      api: options.api,
      directory,
      guildMembers: options.guildMembers,
      now,
      log: options.log,
      onPublishedMessage: (channelId, messageId) =>
        this.tracker.observe(channelId, messageId),
    });
    this.sync = new Synchronizer({
      bridge,
      directory,
      api: options.api,
      tracker: this.tracker,
      config: {
        backfillDays: options.backfillDays,
        now: () => now().getTime(),
      },
      log: options.log,
    });
    this.router = new GatewayRouter({
      bridge,
      directory,
      api: options.api,
      tracker: this.tracker,
      sync: this.sync,
      publisher: options.publisher,
      now,
      log: options.log,
    });
  }

  /** Order is load-bearing: listeners first, so the first dispatch after connect is never lost. */
  async start(): Promise<void> {
    this.options.gateway.onDispatch((payload) => {
      void this.router.dispatch(payload);
    });
    this.options.gateway.onFatal((code) => {
      this.options.onFatal(code);
    });
    await this.options.gateway.start();
  }

  /** Resolves once everything received so far has been published (for tests). */
  async idle(): Promise<void> {
    await this.router.idle();
    await this.sync.idle();
    await this.router.idle();
    await this.tracker.flush();
  }

  async getAttachment(attachmentId: AttachmentId): Promise<AttachmentPayload> {
    const locator = parseAttachmentId(attachmentId);
    const { api } = this.options;
    let message: APIMessage;
    try {
      // A fetched payload always carries a freshly signed CDN URL (spec §7).
      message = await api.getMessage(locator.channelId, locator.messageId);
    } catch (error) {
      throw this.attachmentFailure(error, attachmentId);
    }
    const attachment = message.attachments.find(
      (candidate) => candidate.id === locator.attachmentId,
    );
    if (!attachment) {
      throw new AttachmentUnavailableError(
        PLATFORM,
        "The attachment is no longer on the message",
      );
    }
    try {
      const file = await api.download(attachment.url);
      return {
        data: file.data,
        mimeType:
          attachment.content_type ?? file.contentType ?? DEFAULT_MIME_TYPE,
        filename: attachment.filename || FALLBACK_FILENAME,
      };
    } catch (error) {
      throw this.attachmentFailure(error, attachmentId);
    }
  }

  private attachmentFailure(error: unknown, attachmentId: string): Error {
    if (isDiscordNotFound(error)) {
      return new AttachmentUnavailableError(
        PLATFORM,
        "The message holding this attachment was deleted",
        { cause: error },
      );
    }
    if (isDiscordForbidden(error)) {
      return new AuthenticationError(
        PLATFORM,
        "The bot can no longer read the channel holding this attachment",
        { cause: error },
      );
    }
    this.options.log(
      `discord-adapter: fetching ${attachmentId} failed: ${errorMessage(error)}`,
    );
    return error instanceof Error ? error : new Error(errorMessage(error));
  }

  getCapabilities(): AdapterCapabilities {
    return discordCapabilities({ guildMembers: this.options.guildMembers });
  }

  async stop(): Promise<void> {
    await this.options.gateway.stop();
    await this.router.idle();
    await this.sync.stop();
    await this.tracker.flush();
    await this.options.publisher.close();
  }
}
