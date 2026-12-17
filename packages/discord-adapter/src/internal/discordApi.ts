import { API } from "@discordjs/core/http-only";
import { DiscordAPIError, REST } from "@discordjs/rest";
import type {
  APIChannel,
  APIGuildMember,
  APIMessage,
  APIThreadChannel,
} from "discord-api-types/v10";

export const DISCORD_HISTORY_PAGE_SIZE = 100;

export interface ArchivedThreadsPage {
  threads: APIThreadChannel[];
  hasMore: boolean;
}

export interface DownloadedFile {
  data: Buffer;
  contentType: string | null;
}

/**
 * Every Discord REST call the adapter makes, and nothing else. Tests replace it with a recorded
 * fake; production wraps `@discordjs/rest`, which reads each response's `X-RateLimit-*` headers
 * into per-route buckets, honours 429 `retry_after` and the global limit, and never hard-codes a
 * route's numbers (Discord's own instruction).
 */
export interface DiscordApi {
  getChannel(channelId: string): Promise<APIChannel>;
  getGuildMember(guildId: string, userId: string): Promise<APIGuildMember>;
  /** Newest first, as Discord returns it, whatever the bound. */
  getMessages(
    channelId: string,
    bound: { before?: string; after?: string },
  ): Promise<APIMessage[]>;
  getMessage(channelId: string, messageId: string): Promise<APIMessage>;
  getActiveThreads(guildId: string): Promise<APIThreadChannel[]>;
  getPublicArchivedThreads(
    channelId: string,
    before?: string,
  ): Promise<ArchivedThreadsPage>;
  /** Private threads the bot is a member of: the least-privilege listing (no MANAGE_THREADS). */
  getJoinedPrivateArchivedThreads(
    channelId: string,
    before?: string,
  ): Promise<ArchivedThreadsPage>;
  /** A signed CDN URL; the CDN is outside the REST rate-limit buckets. */
  download(url: string): Promise<DownloadedFile>;
}

function isThreadChannel(channel: APIChannel): channel is APIThreadChannel {
  return "thread_metadata" in channel;
}

export function createRest(token: string): REST {
  return new REST({ version: "10" }).setToken(token);
}

export function createDiscordApi(rest: REST): DiscordApi {
  const api = new API(rest);
  return {
    getChannel: (channelId) => api.channels.get(channelId),
    getGuildMember: (guildId, userId) => api.guilds.getMember(guildId, userId),
    getMessages: (channelId, bound) =>
      api.channels.getMessages(channelId, {
        ...bound,
        limit: DISCORD_HISTORY_PAGE_SIZE,
      }),
    getMessage: (channelId, messageId) =>
      api.channels.getMessage(channelId, messageId),
    getActiveThreads: async (guildId) => {
      const list = await api.guilds.getActiveThreads(guildId);
      return list.threads.filter(isThreadChannel);
    },
    getPublicArchivedThreads: async (channelId, before) => {
      const page = await api.channels.getArchivedThreads(channelId, "public", {
        before,
      });
      return {
        threads: page.threads.filter(isThreadChannel),
        hasMore: page.has_more ?? false,
      };
    },
    getJoinedPrivateArchivedThreads: async (channelId, before) => {
      const page = await api.channels.getJoinedPrivateArchivedThreads(
        channelId,
        { before },
      );
      return {
        threads: page.threads.filter(isThreadChannel),
        hasMore: page.has_more ?? false,
      };
    },
    download: async (url) => {
      const response = await fetch(url);
      if (!response.ok) {
        throw new CdnDownloadError(url, response.status);
      }
      return {
        data: Buffer.from(await response.arrayBuffer()),
        contentType: response.headers.get("content-type"),
      };
    },
  };
}

export class CdnDownloadError extends Error {
  readonly status: number;
  constructor(url: string, status: number) {
    // The query string is the signature; it is a bearer credential for the file, so keep it out.
    super(`Discord CDN answered ${status} for ${url.split("?")[0]}`);
    this.name = "CdnDownloadError";
    this.status = status;
  }
}

const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

/** Discord refused because the bot may not see or read the target (50001 Missing Access, 50013). */
export function isDiscordForbidden(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.status === HTTP_FORBIDDEN;
}

/** The target does not exist any more (10003 Unknown Channel, 10008 Unknown Message, ...). */
export function isDiscordNotFound(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.status === HTTP_NOT_FOUND;
}
