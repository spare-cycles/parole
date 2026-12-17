// biome-ignore-all lint/style/noRestrictedImports: this test exercises the package's own entry points against its own internal/ classes.
import type { StandardEvent } from "@parole/standard";
import {
  checkAccessLossNotDeletion,
  checkCapabilityHonesty,
  checkNoEdit,
  checkOneDeletePerMessage,
  checkOrdering,
  checkStableIds,
  checkSystemPost,
  checkThreadRepliesInParentChat,
} from "@parole/standard/testing";
import { describe, expect, it } from "vitest";
import { MattermostBackend } from "./internal/mattermostBackend.js";
import { ServerBridge } from "./internal/serverBridge.js";
import type { ServerState } from "./internal/stateStore.js";
import { createApp } from "./server.js";
import { Service } from "./service.js";
import {
  createFakeApi,
  createFakeSocketFactory,
  fixture,
  loadFakeServerData,
  MemoryStateStore,
  RecordingPublisher,
} from "./testing/index.js";

const NOW = 1_766_000_000_000;

/** One adapter process lifetime against the recorded fixture, optionally resuming persisted state. */
async function lifetime(frames: string[], state: ServerState | null = null) {
  const data = loadFakeServerData();
  const { api } = createFakeApi(data);
  const publisher = new RecordingPublisher();
  const store = new MemoryStateStore(state);
  const { factory, sockets } = createFakeSocketFactory();
  const bridge = new ServerBridge({
    serverKey: "acme",
    baseUrl: "https://mm.example.com",
    token: "tok",
    api,
    publisher,
    store,
    socketFactory: factory,
    backfillDays: 90,
    error: (message, cause) => {
      throw new Error(`unexpected adapter error: ${message} ${String(cause)}`);
    },
    now: () => NOW,
  });
  await bridge.start();
  const ws = fixture<Record<string, unknown>>("ws");
  for (const name of ["hello", ...frames]) {
    sockets[0]?.receive(JSON.stringify(ws[name]));
    await bridge.idle();
    await bridge.flushSync();
    await bridge.idle();
  }
  return {
    bridge,
    events: publisher.events as StandardEvent[],
    state: store.saved,
    data,
  };
}

const SCENARIO = [
  "posted_reply",
  "post_edited",
  "post_pinned",
  "posted_join",
  "reaction_added",
  "typing_thread",
  "status_away",
  "post_deleted_root",
];

describe("shared conformance suite, run against the recorded fixture", () => {
  it("case 6: announces before use, in both process lifetimes", async () => {
    const first = await lifetime(SCENARIO);
    const second = await lifetime(SCENARIO, first.state);
    expect(checkOrdering(first.events, second.events)).toEqual([]);
  });

  it("case 7: thread replies carry the parent chat", async () => {
    const { events } = await lifetime(SCENARIO);
    expect(checkThreadRepliesInParentChat(events)).toEqual([]);
  });

  it("case 8: ids are the server-keyed originals", async () => {
    const { events } = await lifetime(SCENARIO);
    expect(
      checkStableIds(events, {
        chatIds: ["c_town", "c_priv", "c_dm", "c_grp"].map(
          (id) => `mattermost:chat:acme~${id}`,
        ),
        threadIds: ["mattermost:thread:acme~p_root"],
        messageIds: [
          "p_root",
          "p_reply",
          "p_join",
          "p_dm",
          "p_reply2",
          "p_join2",
        ].map((id) => `mattermost:msg:acme~${id}`),
      }),
    ).toEqual([]);
  });

  it("case 9: one message.deleted per deleted message", async () => {
    const { events } = await lifetime(["post_deleted_root"]);
    expect(
      checkOneDeletePerMessage(events, ["mattermost:msg:acme~p_root"]),
    ).toEqual([]);
  });

  it("case 10: a system post is a MessageSystem, never a regular message", async () => {
    const { events } = await lifetime(["posted_join"]);
    expect(checkSystemPost(events, "mattermost:msg:acme~p_join2")).toEqual([]);
  });

  it("case 11: a pin publishes no message.edited", async () => {
    const { events } = await lifetime(["post_pinned"]);
    expect(checkNoEdit(events)).toEqual([]);
  });

  it("case 12: every capability flag that is false is honoured", async () => {
    const { events, bridge } = await lifetime(SCENARIO);
    const service = new Service(new MattermostBackend([bridge]));
    const app = createApp(service);
    expect(
      await checkCapabilityHonesty({
        capabilities: service.getCapabilities(),
        events,
        request: (method, path, init) =>
          Promise.resolve(app.request(path, { method, body: init?.body })),
      }),
    ).toEqual([]);
  });

  it("case 15: losing a channel or a team is lost access, never a deletion", async () => {
    const { events } = await lifetime(["user_removed_me", "leave_team_me"]);
    const lossOnly = events.filter(
      (event) =>
        event.type === "channel.changed" || event.type === "workspace.removed",
    );
    expect(checkAccessLossNotDeletion(lossOnly)).toEqual([]);
    expect(
      events.filter(
        (event) =>
          event.type === "chat.deleted" || event.type === "thread.deleted",
      ),
    ).toEqual([]);
  });

  it("cases 13 and 14 do not apply: the bridge refuses every send, so there is no thread send to check", async () => {
    const { bridge } = await lifetime([]);
    expect(
      new Service(new MattermostBackend([bridge])).getCapabilities().operations
        .send,
    ).toBe(false);
  });
});
