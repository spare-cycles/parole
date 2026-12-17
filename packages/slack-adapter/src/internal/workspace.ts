import type { AmqpPublisher, ErrorSink } from "@parole/standard";
import { Directory } from "./directory.js";
import { LiveHandler } from "./live.js";
import { SlackIds } from "./slackIds.js";
import { AppsConnectionsOpenResponse, AuthTestResponse } from "./slackTypes.js";
import {
  createSocketModeClient,
  type SocketLike,
  type SocketModeClient,
} from "./socketMode.js";
import type { SlackState } from "./state.js";
import { DEFAULT_SYNC_CONFIG, type SyncConfig, Syncer } from "./sync.js";
import { createSlackWebClient, type SlackWebClient } from "./webClient.js";
import { WorkspaceContext } from "./workspaceContext.js";

export interface WorkspaceCredentials {
  /** `xapp-…`, scope connections:write: opens the Socket Mode connection. */
  appToken: string;
  /** `xoxp-…` (user token, the decided default) or `xoxb-…`; both read and post with it. */
  token: string;
}

export interface WorkspaceDeps {
  state: SlackState;
  publisher: AmqpPublisher;
  error: ErrorSink;
  sync?: SyncConfig;
  /** Tests pin the clock; production uses the system's. */
  now?: () => Date;
  createSocket: (url: string) => SocketLike;
  /** Tests substitute the Web API clients. */
  createClient?: (token: string) => SlackWebClient;
}

export interface Workspace {
  readonly teamId: string;
  readonly client: SlackWebClient;
  /** Opens the Socket Mode connection; a full sync runs on every (re)connect. */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Runs a sync pass now (a pass already running is followed by exactly one more). */
  sync(): Promise<void>;
  /** Resolves when the pass running now, if any, has finished. */
  settled(): Promise<void>;
}

export async function connectWorkspace(
  credentials: WorkspaceCredentials,
  deps: WorkspaceDeps,
): Promise<Workspace> {
  const createClient =
    deps.createClient ?? ((token: string) => createSlackWebClient({ token }));
  const client = createClient(credentials.token);
  const appClient = createClient(credentials.appToken);
  const auth = await client.call("auth.test", {}, AuthTestResponse);
  const ids = new SlackIds(deps.state);

  let context: WorkspaceContext | null = null;
  const directory = new Directory(
    client,
    ids,
    auth.team_id,
    async (participant) => {
      context?.queueParticipant(participant);
    },
  );
  const ctx = new WorkspaceContext({
    teamId: auth.team_id,
    selfUserId: auth.user_id,
    client,
    directory,
    ids,
    state: deps.state,
    publisher: deps.publisher,
    error: deps.error,
    now: deps.now,
  });
  context = ctx;

  const syncer = new Syncer(ctx, deps.sync ?? DEFAULT_SYNC_CONFIG);
  let socket: SocketModeClient | null = null;
  let stopped = false;

  const live = new LiveHandler(ctx, {
    onRevoked: async () => {
      stopped = true;
      await socket?.stop();
    },
    onChannelRegained: (slackChannelId) =>
      ctx
        .exclusive(async () => undefined)
        .then(async () => {
          const channels = await syncer.listVisibleChannels();
          const channel = channels.find((c) => c.id === slackChannelId);
          if (channel) {
            await syncer.syncChannel(channel);
          }
        }),
  });

  const publishStatus = (state: "connected" | "disconnected") =>
    ctx
      .exclusive(() =>
        ctx.emit({
          ...ctx.envelope(),
          type: "connection.status",
          state,
          detail: `team ${auth.team_id}`,
        }),
      )
      .catch((cause) =>
        deps.error("slack-adapter: connection.status failed", cause),
      );

  socket = createSocketModeClient({
    openUrl: async () =>
      (
        await appClient.call(
          "apps.connections.open",
          {},
          AppsConnectionsOpenResponse,
        )
      ).url,
    createSocket: deps.createSocket,
    onEventsApi: (payload) => live.handle(payload),
    onState: (state) => {
      if (stopped) {
        return;
      }
      void publishStatus(state);
      if (state === "connected") {
        void syncer.syncAll();
      }
    },
    error: deps.error,
  });

  return {
    teamId: auth.team_id,
    client,
    start: () => socket?.start() ?? Promise.resolve(),
    async stop() {
      stopped = true;
      syncer.stop();
      await socket?.stop();
    },
    sync: () => syncer.syncAll(),
    settled: () => syncer.settled(),
  };
}
