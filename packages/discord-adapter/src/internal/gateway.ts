import type { REST } from "@discordjs/rest";
import { WebSocketManager, WebSocketShardEvents } from "@discordjs/ws";
import {
  GatewayCloseCodes,
  type GatewayDispatchPayload,
  GatewayIntentBits,
} from "discord-api-types/v10";

/**
 * The Discord gateway as the adapter sees it: an ordered stream of dispatches plus a fatal-close
 * signal. `@discordjs/ws` owns heartbeats, identify throttling (`session_start_limit`,
 * `max_concurrency`) and RESUME on `resume_gateway_url`; a resumed session replays the missed
 * dispatches itself, so the adapter only has to heal a gap after a fresh READY (see backfill.ts).
 */
export interface DiscordGateway {
  onDispatch(handler: (payload: GatewayDispatchPayload) => void): void;
  /** A close Discord will not let the library recover from: a bad token, disallowed intents... */
  onFatal(handler: (code: number) => void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

// The library destroys the shard WITHOUT recovering on these codes (it emits "error" and stops),
// so without this signal the process would keep serving HTTP with no event source at all.
const FATAL_CLOSE_CODES = new Set<number>([
  GatewayCloseCodes.AuthenticationFailed,
  GatewayCloseCodes.InvalidShard,
  GatewayCloseCodes.ShardingRequired,
  GatewayCloseCodes.InvalidAPIVersion,
  GatewayCloseCodes.InvalidIntents,
  GatewayCloseCodes.DisallowedIntents,
]);

export function isFatalGatewayClose(code: number): boolean {
  return FATAL_CLOSE_CODES.has(code);
}

/**
 * The intents the adapter identifies with. `GUILD_MEMBERS` is privileged and opt-in: identifying
 * with an intent the developer portal has not enabled closes the gateway with 4014, so it is only
 * requested when the operator says the portal toggle is on. `MESSAGE_CONTENT` is privileged too,
 * but a bridge without it receives empty messages, so it is always requested.
 */
export function gatewayIntents(options: { guildMembers: boolean }): number {
  let intents =
    GatewayIntentBits.Guilds |
    GatewayIntentBits.GuildMessages |
    GatewayIntentBits.MessageContent |
    GatewayIntentBits.GuildMessageReactions |
    GatewayIntentBits.GuildMessageTyping |
    GatewayIntentBits.DirectMessages |
    GatewayIntentBits.DirectMessageReactions |
    GatewayIntentBits.DirectMessageTyping;
  if (options.guildMembers) {
    intents |= GatewayIntentBits.GuildMembers;
  }
  return intents;
}

export function createDiscordGateway(options: {
  token: string;
  rest: REST;
  intents: number;
  debug?: (message: string) => void;
}): DiscordGateway {
  const manager = new WebSocketManager({
    token: options.token,
    rest: options.rest,
    intents: options.intents,
  });
  if (options.debug) {
    const debug = options.debug;
    manager.on(WebSocketShardEvents.Debug, (message) => {
      debug(message);
    });
  }
  return {
    onDispatch(handler) {
      manager.on(WebSocketShardEvents.Dispatch, (payload) => {
        handler(payload);
      });
    },
    onFatal(handler) {
      manager.on(WebSocketShardEvents.Closed, (code) => {
        if (isFatalGatewayClose(code)) {
          handler(code);
        }
      });
    },
    start: () => manager.connect(),
    stop: async () => {
      await manager.destroy();
    },
  };
}
