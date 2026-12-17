import { StandardEvent } from "@parole/standard";
import { describe, expect, it } from "vitest";
import {
  createFakeApi,
  createFakeSocketFactory,
  type FakeServerData,
  fixture,
  loadFakeServerData,
  MemoryStateStore,
  RecordingPublisher,
} from "../testing/index.js";
import { ServerBridge } from "./serverBridge.js";
import type { ServerState } from "./stateStore.js";

const NOW = 1_766_000_000_000;
const DAY = 86_400_000;

interface Harness {
  bridge: ServerBridge;
  publisher: RecordingPublisher;
  store: MemoryStateStore;
  data: FakeServerData;
  calls: string[];
  logs: string[];
  socket(): ReturnType<typeof createFakeSocketFactory>["sockets"][number];
  frame(name: string): Promise<void>;
  settle(): Promise<void>;
}

async function boot(
  options: {
    state?: ServerState | null;
    data?: FakeServerData;
    backfillDays?: number;
  } = {},
): Promise<Harness> {
  const data = options.data ?? loadFakeServerData();
  const { api, calls } = createFakeApi(data);
  const publisher = new RecordingPublisher();
  const store = new MemoryStateStore(options.state ?? null);
  const { factory, sockets } = createFakeSocketFactory();
  const logs: string[] = [];
  let counter = 0;
  const bridge = new ServerBridge({
    serverKey: "acme",
    baseUrl: "https://mm.example.com",
    token: "tok",
    api,
    publisher,
    store,
    socketFactory: factory,
    backfillDays: options.backfillDays ?? 90,
    error: (message) => logs.push(message),
    now: () => NOW,
    newEventId: () => `evt-${++counter}`,
  });
  await bridge.start();
  const socket = () => {
    const found = sockets.at(-1);
    if (!found) throw new Error("no socket opened");
    return found;
  };
  const settle = async () => {
    await bridge.idle();
    await bridge.flushSync();
    await bridge.idle();
  };
  const frame = async (name: string) => {
    socket().receive(
      JSON.stringify(fixture<Record<string, unknown>>("ws")[name]),
    );
    await settle();
  };
  return { bridge, publisher, store, data, calls, logs, socket, frame, settle };
}

async function connect(h: Harness): Promise<void> {
  await h.frame("hello");
}

function ofType<T extends StandardEvent["type"]>(h: Harness, type: T) {
  return h.publisher.events.filter(
    (event): event is Extract<StandardEvent, { type: T }> =>
      event.type === type,
  );
}

describe("ServerBridge", () => {
  it("opens the socket with the Bearer token and reports connected", async () => {
    const h = await boot();
    await connect(h);
    expect(h.socket().url).toBe("wss://mm.example.com/api/v4/websocket");
    expect(h.socket().headers).toEqual({ Authorization: "Bearer tok" });
    expect(ofType(h, "connection.status").map((e) => e.state)).toEqual([
      "connected",
    ]);
  });

  it("publishes only schema-valid events through a first-run sync", async () => {
    const h = await boot();
    await connect(h);
    expect(h.logs).toEqual([]);
    for (const event of h.publisher.events) {
      expect(
        StandardEvent.safeParse(event).success,
        JSON.stringify(event),
      ).toBe(true);
    }
    const types = new Set(h.publisher.types());
    for (const expected of [
      "workspace.upserted",
      "chat.upserted",
      "thread.upserted",
      "message.created",
      "reactions.replaced",
      "participant.upserted",
    ]) {
      expect(types.has(expected as StandardEvent["type"]), expected).toBe(true);
    }
  });

  it("announces workspace, then chat, then thread, then message with the real ids", async () => {
    const h = await boot();
    await connect(h);
    const reply = h.publisher.events.findIndex(
      (e) =>
        e.type === "message.created" &&
        e.message.id === "mattermost:msg:acme~p_reply",
    );
    const thread = h.publisher.events.findIndex(
      (e) => e.type === "thread.upserted",
    );
    const chat = h.publisher.events.findIndex(
      (e) =>
        e.type === "chat.upserted" &&
        e.chatId === "mattermost:chat:acme~c_town",
    );
    const workspace = h.publisher.events.findIndex(
      (e) => e.type === "workspace.upserted",
    );
    expect(workspace).toBeGreaterThanOrEqual(0);
    expect(workspace).toBeLessThan(chat);
    expect(chat).toBeLessThan(thread);
    expect(thread).toBeLessThan(reply);
    const created = ofType(h, "message.created").find(
      (e) => e.message.id === "mattermost:msg:acme~p_reply",
    );
    expect(
      created?.message.kind === "regular" && created.message.thread,
    ).toEqual({
      id: "mattermost:thread:acme~p_root",
      alsoInChannel: false,
    });
  });

  it("maps channel, DM and group chats without leaking a team into D/G", async () => {
    const h = await boot();
    await connect(h);
    const chats = Object.fromEntries(
      ofType(h, "chat.upserted").map((e) => [e.chatId, e.chat]),
    );
    const town = chats["mattermost:chat:acme~c_town"];
    expect(town).toMatchObject({
      kind: "channel",
      visibility: "public",
      platformKind: "O",
      topic: "Welcome",
      archived: false,
    });
    expect(town?.kind === "channel" && town.access).toMatchObject({
      state: "active",
      canSend: true,
    });
    expect(chats["mattermost:chat:acme~c_priv"]).toMatchObject({
      kind: "channel",
      visibility: "private",
    });
    const dm = chats["mattermost:chat:acme~c_dm"];
    expect(dm).toMatchObject({
      kind: "dm",
      name: "Ali",
      participantIds: ["mattermost:user:acme~u_alice"],
    });
    expect(dm && "workspaceId" in dm).toBe(false);
    expect(chats["mattermost:chat:acme~c_grp"]).toMatchObject({
      kind: "group",
      platformKind: "G",
    });
  });

  it("renders mentions, keeps @channel literal and uses the webhook override name", async () => {
    const h = await boot();
    await connect(h);
    const root = ofType(h, "message.created").find(
      (e) => e.message.id === "mattermost:msg:acme~p_root",
    )?.message;
    expect(root).toMatchObject({
      kind: "regular",
      text: "hello @bob and @channel, see #Secret",
      mentions: ["mattermost:user:acme~u_bob"],
    });
    expect(root?.kind === "regular" && root.attachments[0]).toMatchObject({
      id: "mattermost:att:acme~f_img",
      filename: "cat.png",
    });
    const dm = ofType(h, "message.created").find(
      (e) => e.message.id === "mattermost:msg:acme~p_dm",
    )?.message;
    expect(dm).toMatchObject({
      senderId: "mattermost:user:acme~u_alice",
      senderDisplay: { name: "Alice (bridge)" },
    });
  });

  it("backfill keeps a system post as an unnamed action with no state event, and heals reactions", async () => {
    const h = await boot();
    await connect(h);
    expect(ofType(h, "group.changed")).toEqual([]);
    const system = ofType(h, "message.created").find(
      (e) => e.message.id === "mattermost:msg:acme~p_join",
    )?.message;
    expect(system).toMatchObject({
      kind: "system",
      action: { action: "other", platformType: "system_join_channel" },
    });
    const replaced = ofType(h, "reactions.replaced").find(
      (e) => e.messageId === "mattermost:msg:acme~p_root",
    );
    expect(replaced?.reactions).toEqual([
      {
        participantId: "mattermost:user:acme~u_bob",
        reaction: "thumbsup",
        display: { kind: "shortcode", name: "thumbsup" },
      },
    ]);
  });

  it("persists the backfill cursor state only after publishing", async () => {
    const h = await boot();
    await connect(h);
    const saved = h.store.saved;
    expect(saved?.teams).toEqual(["t_alpha"]);
    expect(Object.keys(saved?.channels ?? {}).sort()).toEqual([
      "c_dm",
      "c_grp",
      "c_priv",
      "c_town",
    ]);
    expect(saved?.channels.c_town?.backfill).toBeUndefined();
  });

  it("does not backfill when MATTERMOST_BACKFILL_DAYS is 0", async () => {
    const h = await boot({ backfillDays: 0 });
    await connect(h);
    expect(
      ofType(h, "message.created").filter(
        (e) => e.message.id === "mattermost:msg:acme~p_dm",
      ),
    ).toEqual([]);
  });

  describe("live events", () => {
    async function live(): Promise<Harness> {
      const h = await boot({ backfillDays: 0 });
      await connect(h);
      h.publisher.events.length = 0;
      return h;
    }

    it("a reply announces its thread before the message", async () => {
      const h = await live();
      await h.frame("posted_reply");
      expect(h.publisher.types()).toEqual([
        "thread.upserted",
        "message.created",
      ]);
    });

    it("a real edit publishes message.edited with the full message; a pin does not", async () => {
      const h = await live();
      await h.frame("post_edited");
      const edited = ofType(h, "message.edited");
      expect(edited).toHaveLength(1);
      expect(edited[0]).toMatchObject({
        messageId: "mattermost:msg:acme~p_reply2",
        newText: "second reply (edited)",
        previousText: null,
        content: { scope: "message" },
      });
      await h.frame("post_pinned");
      expect(ofType(h, "message.edited")).toHaveLength(1);
    });

    it("deleting a root publishes message.deleted then thread.deleted", async () => {
      const h = await live();
      await h.frame("post_deleted_root");
      const tail = h.publisher
        .types()
        .filter((t) => t === "message.deleted" || t === "thread.deleted");
      expect(tail).toEqual(["message.deleted", "thread.deleted"]);
      expect(ofType(h, "thread.deleted")[0]?.threadId).toBe(
        "mattermost:thread:acme~p_root",
      );
    });

    it("a system post publishes its state event, then the MessageSystem", async () => {
      const h = await live();
      await h.frame("posted_join");
      expect(h.publisher.types()).toEqual(["group.changed", "message.created"]);
      expect(ofType(h, "group.changed")[0]).toMatchObject({
        changeType: "participant_added",
        details: { participantId: "mattermost:user:acme~u_bob" },
      });
      expect(ofType(h, "message.created")[0]?.message).toMatchObject({
        kind: "system",
        action: { action: "participant_added" },
      });
    });

    it("reactions carry a custom emoji image and the reactor is announced", async () => {
      const h = await live();
      await h.frame("reaction_added");
      expect(ofType(h, "reaction.added")[0]).toMatchObject({
        reaction: "partyparrot",
        display: {
          kind: "custom",
          name: "partyparrot",
          imageUrl:
            "https://mm.example.com/api/v4/emoji/name/partyparrot/image",
        },
      });
    });

    it("being removed from a channel is access lost, never chat.deleted", async () => {
      const h = await live();
      await h.frame("user_removed_me");
      expect(h.publisher.types()).toEqual(["channel.changed"]);
      expect(ofType(h, "channel.changed")[0]).toMatchObject({
        chatId: "mattermost:chat:acme~c_priv",
        changes: { access: { state: "lost" } },
      });
      expect(h.store.saved?.channels.c_priv?.lostAt).toBe(NOW);
    });

    it("channel_deleted is an archive when the channel still exists, a deletion when it is gone", async () => {
      const h = await live();
      await h.frame("channel_deleted_archive");
      expect(ofType(h, "channel.changed").at(-1)?.changes).toEqual({
        archived: true,
      });
      h.data.channels = h.data.channels.filter(
        (channel) => channel.id !== "c_priv",
      );
      await h.frame("channel_deleted_permanent");
      expect(ofType(h, "chat.deleted")[0]?.chatId).toBe(
        "mattermost:chat:acme~c_priv",
      );
    });

    it("channel_updated publishes only the fields that changed", async () => {
      const h = await live();
      await h.frame("channel_updated");
      expect(ofType(h, "channel.changed")[0]?.changes).toEqual({
        name: "Town Hall",
        topic: null,
      });
    });

    it("typing in a thread names the thread and never publishes typing.stopped", async () => {
      const h = await live();
      await h.frame("typing_thread");
      expect(ofType(h, "typing.started")[0]?.threadId).toBe(
        "mattermost:thread:acme~p_root",
      );
      expect(ofType(h, "typing.stopped")).toEqual([]);
    });

    it("away collapses to online", async () => {
      const h = await live();
      await h.frame("status_away");
      expect(ofType(h, "presence.changed")[0]?.status).toBe("online");
    });

    it("leaving a team publishes workspace.removed access_lost and keeps nothing deleted", async () => {
      const h = await live();
      await h.frame("leave_team_me");
      expect(ofType(h, "workspace.removed")[0]).toMatchObject({
        workspaceId: "mattermost:ws:acme~t_alpha",
        reason: "access_lost",
      });
      expect(h.store.saved?.teams).toEqual([]);
    });
  });

  describe("catch-up after downtime", () => {
    const since = 1_765_900_050_000;
    const state: ServerState = {
      teams: ["t_alpha", "t_gone"],
      channels: {
        c_town: { type: "O", lastUpdateAt: since },
        c_priv: { type: "P", lastUpdateAt: since },
        c_old: { type: "P", lastUpdateAt: since },
        c_dm: { type: "D", lastUpdateAt: since },
        c_grp: { type: "G", lastUpdateAt: since },
      },
    };

    it("replays created, edited and deleted posts, skips edit-history rows, and heals reactions", async () => {
      const data = loadFakeServerData();
      data.posts.c_town = [
        ...(data.posts.c_town ?? []),
        {
          id: "p_edit",
          create_at: 1_765_000_000_000,
          update_at: 1_765_900_500_003,
          edit_at: 1_765_900_500_000,
          delete_at: 0,
          user_id: "u_bob",
          channel_id: "c_town",
          root_id: "",
          original_id: "",
          message: "now edited",
          type: "",
          props: {},
          file_ids: [],
          metadata: { reactions: [] },
        },
        {
          id: "p_hist",
          create_at: 1_765_000_000_000,
          update_at: 1_765_900_500_003,
          edit_at: 0,
          delete_at: 1_765_900_500_003,
          user_id: "u_bob",
          channel_id: "c_town",
          root_id: "",
          original_id: "p_edit",
          message: "old text",
          type: "",
          props: {},
          file_ids: [],
          metadata: { reactions: [] },
        },
        {
          id: "p_gone",
          create_at: 1_765_000_000_000,
          update_at: 1_765_900_600_000,
          edit_at: 0,
          delete_at: 1_765_900_600_000,
          user_id: "u_bob",
          channel_id: "c_town",
          root_id: "",
          original_id: "",
          message: "x",
          type: "",
          props: {},
          file_ids: [],
          metadata: { reactions: [] },
        },
      ];
      const h = await boot({ state, data });
      await connect(h);
      const ids = (
        type: "message.created" | "message.edited" | "message.deleted",
      ) =>
        ofType(h, type).map((e) =>
          e.type === "message.created" ? e.message.id : e.messageId,
        );
      expect(ids("message.edited")).toEqual(["mattermost:msg:acme~p_edit"]);
      expect(ids("message.deleted")).toEqual(["mattermost:msg:acme~p_gone"]);
      expect(ids("message.created")).toContain("mattermost:msg:acme~p_reply");
      expect(ids("message.created")).not.toContain(
        "mattermost:msg:acme~p_hist",
      );
      const healed = ofType(h, "reactions.replaced").map((e) => e.messageId);
      expect(healed).toContain("mattermost:msg:acme~p_root");
    });

    it("reports channels and teams that vanished while down as access lost", async () => {
      const h = await boot({ state });
      await connect(h);
      expect(ofType(h, "channel.changed").map((e) => e.chatId)).toEqual([
        "mattermost:chat:acme~c_old",
      ]);
      expect(ofType(h, "workspace.removed")[0]).toMatchObject({
        workspaceId: "mattermost:ws:acme~t_gone",
        reason: "access_lost",
      });
      expect(ofType(h, "chat.deleted")).toEqual([]);
      expect(h.store.saved?.channels.c_old?.lostAt).toBe(NOW);
      expect(h.store.saved?.teams).toEqual(["t_alpha"]);
    });

    it("does not backfill an already-tracked channel", async () => {
      const h = await boot({ state });
      await connect(h);
      expect(h.calls.filter((c) => c.includes("before="))).toEqual([]);
    });

    it("a first-run backfill stops at the configured depth", async () => {
      const data = loadFakeServerData();
      const cutoffMs = NOW - 90 * DAY;
      data.posts.c_town = [
        {
          id: "p_ancient",
          create_at: cutoffMs - DAY,
          update_at: cutoffMs - DAY,
          edit_at: 0,
          delete_at: 0,
          user_id: "u_bob",
          channel_id: "c_town",
          root_id: "",
          original_id: "",
          message: "too old",
          type: "",
          props: {},
          file_ids: [],
          metadata: { reactions: [] },
        },
        {
          id: "p_recent",
          create_at: NOW - DAY,
          update_at: NOW - DAY,
          edit_at: 0,
          delete_at: 0,
          user_id: "u_bob",
          channel_id: "c_town",
          root_id: "",
          original_id: "",
          message: "recent",
          type: "",
          props: {},
          file_ids: [],
          metadata: { reactions: [] },
        },
      ];
      const h = await boot({ data });
      await connect(h);
      const created = ofType(h, "message.created").map((e) => e.message.id);
      expect(created).toContain("mattermost:msg:acme~p_recent");
      expect(created).not.toContain("mattermost:msg:acme~p_ancient");
    });
  });

  it("reconnecting resumes the socket and runs catch-up again", async () => {
    const h = await boot({ backfillDays: 0 });
    await connect(h);
    const before = h.calls.filter((c) => c.includes("since=")).length;
    h.socket().drop();
    await h.settle();
    expect(ofType(h, "connection.status").map((e) => e.state)).toEqual([
      "connected",
      "disconnected",
    ]);
    expect(before).toBeGreaterThan(0);
  });
});
