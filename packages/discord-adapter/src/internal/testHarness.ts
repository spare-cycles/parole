import { DiscordAPIError } from "@discordjs/rest";
import type { AmqpPublisher, StandardEvent } from "@parole/standard";
import type {
  APIChannel,
  APIGuildCategoryChannel,
  APIGuildForumChannel,
  APIGuildMember,
  APIMessage,
  APITextChannel,
  APIThreadChannel,
  GatewayDispatchPayload,
} from "discord-api-types/v10";
import { GatewayDispatchEvents, Locale } from "discord-api-types/v10";
import { createMemoryCursorStore } from "./cursorStore.js";
import type {
  ArchivedThreadsPage,
  DiscordApi,
  DownloadedFile,
} from "./discordApi.js";
import { DiscordBackend } from "./discordBackend.js";
import type { DiscordGateway } from "./gateway.js";
import { compareSnowflakes } from "./snowflake.js";
import {
  BOT_ROLE_ID,
  bot,
  category,
  forumChannel,
  GUILD_ID,
  OWNER_ID,
  roles,
  textChannel,
} from "./testFixtures.js";

export interface FakeApiState {
  channels: Map<string, APIChannel>;
  messages: Map<string, APIMessage[]>;
  activeThreads: APIThreadChannel[];
  archivedPublic: Map<string, APIThreadChannel[]>;
  files: Map<string, Buffer>;
  /** Channel ids the bot lost access to: getChannel answers 403 Missing Access. */
  forbidden: Set<string>;
  /** Every REST call, as `<method> <args>`, so a test can assert none was made. */
  calls: string[];
}

export function createFakeApi(): { api: DiscordApi; state: FakeApiState } {
  const state: FakeApiState = {
    channels: new Map(),
    messages: new Map(),
    activeThreads: [],
    archivedPublic: new Map(),
    files: new Map(),
    forbidden: new Set(),
    calls: [],
  };
  const notFound = (what: string): Error =>
    new DiscordAPIError(
      { message: `Unknown ${what}`, code: 10003 },
      10003,
      404,
      "GET",
      `https://discord.com/api/v10/${what}`,
      {},
    );
  const api: DiscordApi = {
    async getChannel(channelId) {
      state.calls.push(`getChannel ${channelId}`);
      if (state.forbidden.has(channelId)) {
        throw new DiscordAPIError(
          { message: "Missing Access", code: 50001 },
          50001,
          403,
          "GET",
          `https://discord.com/api/v10/channels/${channelId}`,
          {},
        );
      }
      const channel = state.channels.get(channelId);
      if (!channel) {
        throw notFound(`channel ${channelId}`);
      }
      return channel;
    },
    async getGuildMember(guildId, userId): Promise<APIGuildMember> {
      state.calls.push(`getGuildMember ${guildId} ${userId}`);
      return {
        user: bot,
        roles: [BOT_ROLE_ID],
        joined_at: "2026-12-01T00:00:00.000Z",
        deaf: false,
        mute: false,
        flags: 0,
      };
    },
    async getMessages(channelId, bound) {
      state.calls.push(`getMessages ${channelId} ${JSON.stringify(bound)}`);
      const all = [...(state.messages.get(channelId) ?? [])].sort((a, b) =>
        compareSnowflakes(b.id, a.id),
      );
      const filtered = all.filter((m) => {
        if (bound.before && compareSnowflakes(m.id, bound.before) >= 0) {
          return false;
        }
        return !(bound.after && compareSnowflakes(m.id, bound.after) <= 0);
      });
      // `after` pages return the 100 OLDEST newer messages (still newest-first), as Discord does.
      return bound.after ? filtered.slice(-100) : filtered.slice(0, 100);
    },
    async getMessage(channelId, messageId) {
      state.calls.push(`getMessage ${channelId} ${messageId}`);
      const found = (state.messages.get(channelId) ?? []).find(
        (m) => m.id === messageId,
      );
      if (!found) {
        throw notFound(`message ${messageId}`);
      }
      return found;
    },
    async getActiveThreads() {
      return state.activeThreads;
    },
    async getPublicArchivedThreads(channelId): Promise<ArchivedThreadsPage> {
      state.calls.push(`getPublicArchivedThreads ${channelId}`);
      return {
        threads: state.archivedPublic.get(channelId) ?? [],
        hasMore: false,
      };
    },
    async getJoinedPrivateArchivedThreads(): Promise<ArchivedThreadsPage> {
      return { threads: [], hasMore: false };
    },
    async download(url): Promise<DownloadedFile> {
      state.calls.push(`download ${url.split("?")[0]}`);
      const data = state.files.get(url.split("?")[0] ?? "");
      if (!data) {
        throw notFound(`file ${url}`);
      }
      return { data, contentType: null };
    },
  };
  return { api, state };
}

export interface FakeGateway extends DiscordGateway {
  emit(payload: GatewayDispatchPayload): void;
  fatal(code: number): void;
  readonly started: boolean;
}

export function createFakeGateway(): FakeGateway {
  const handlers: ((payload: GatewayDispatchPayload) => void)[] = [];
  const fatalHandlers: ((code: number) => void)[] = [];
  let started = false;
  return {
    onDispatch: (handler) => {
      handlers.push(handler);
    },
    onFatal: (handler) => {
      fatalHandlers.push(handler);
    },
    start: async () => {
      started = true;
    },
    stop: async () => {
      started = false;
    },
    emit: (payload) => {
      for (const handler of handlers) {
        handler(payload);
      }
    },
    fatal: (code) => {
      for (const handler of fatalHandlers) {
        handler(code);
      }
    },
    get started() {
      return started;
    },
  };
}

export function createFakePublisher(): AmqpPublisher & {
  events: StandardEvent[];
} {
  const events: StandardEvent[] = [];
  return {
    events,
    publish: async (event) => {
      events.push(event);
    },
    close: async () => {},
  };
}

export function readyPayload(): GatewayDispatchPayload {
  return {
    op: 0,
    s: 1,
    t: GatewayDispatchEvents.Ready,
    d: {
      v: 10,
      user: bot,
      guilds: [],
      session_id: "session",
      resume_gateway_url: "wss://gateway.discord.gg",
      application: { id: bot.id, flags: 0, flags_new: "0" },
    },
  };
}

/** GUILD_CREATE for the fixture guild: one category, a text channel, a forum, `threads` active. */
export function guildCreatePayload(options: {
  channels?: (
    | APIGuildCategoryChannel
    | APITextChannel
    | APIGuildForumChannel
  )[];
  threads?: APIThreadChannel[];
}): GatewayDispatchPayload {
  const channels = options.channels ?? [category, textChannel(), forumChannel];
  return {
    op: 0,
    s: 2,
    t: GatewayDispatchEvents.GuildCreate,
    d: guildData(channels, options.threads ?? []),
  };
}

const AFK_TIMEOUT: 300 = 300;

function guildData(
  channels: (APIGuildCategoryChannel | APITextChannel | APIGuildForumChannel)[],
  threads: APIThreadChannel[],
) {
  return {
    id: GUILD_ID,
    name: "Acme",
    icon: null,
    owner_id: OWNER_ID,
    roles,
    channels,
    threads,
    joined_at: "2026-12-01T00:00:00.000Z",
    large: false,
    member_count: 3,
    voice_states: [],
    members: [],
    presences: [],
    stage_instances: [],
    guild_scheduled_events: [],
    soundboard_sounds: [],
    emojis: [],
    stickers: [],
    features: [],
    splash: null,
    discovery_splash: null,
    afk_channel_id: null,
    afk_timeout: AFK_TIMEOUT,
    verification_level: 0,
    default_message_notifications: 0,
    explicit_content_filter: 0,
    mfa_level: 0,
    application_id: null,
    system_channel_id: null,
    system_channel_flags: 0,
    rules_channel_id: null,
    vanity_url_code: null,
    description: null,
    banner: null,
    premium_tier: 0,
    preferred_locale: Locale.EnglishUS,
    public_updates_channel_id: null,
    nsfw_level: 0,
    premium_progress_bar_enabled: false,
    safety_alerts_channel_id: null,
    hub_type: null,
    max_members: 500000,
    max_stage_video_channel_users: 50,
    max_video_channel_users: 25,
    premium_subscription_count: 0,
    incidents_data: null,
  };
}

export interface Harness {
  backend: DiscordBackend;
  gateway: FakeGateway;
  publisher: AmqpPublisher & { events: StandardEvent[] };
  api: DiscordApi;
  state: FakeApiState;
  cursors: ReturnType<typeof createMemoryCursorStore>;
  fatalCodes: number[];
  logs: string[];
}

export interface HarnessOptions {
  now?: Date;
  backfillDays?: number;
  guildMembers?: boolean;
  cursors?: ReturnType<typeof createMemoryCursorStore>;
}

export async function startHarness(
  options: HarnessOptions = {},
): Promise<Harness> {
  const { api, state } = createFakeApi();
  const gateway = createFakeGateway();
  const publisher = createFakePublisher();
  const cursors = options.cursors ?? createMemoryCursorStore();
  const fatalCodes: number[] = [];
  const logs: string[] = [];
  const now = options.now ?? new Date("2026-12-16T12:00:00.000Z");
  const backend = new DiscordBackend({
    gateway,
    api,
    publisher,
    cursorStore: cursors,
    guildMembers: options.guildMembers ?? false,
    backfillDays: options.backfillDays ?? 90,
    log: (message) => {
      logs.push(message);
    },
    onFatal: (code) => {
      fatalCodes.push(code);
    },
    now: () => now,
  });
  await backend.start();
  gateway.emit(readyPayload());
  await backend.idle();
  return { backend, gateway, publisher, api, state, cursors, fatalCodes, logs };
}
