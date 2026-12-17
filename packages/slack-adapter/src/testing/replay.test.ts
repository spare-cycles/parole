import type { StandardEvent } from "@parole/standard";
import {
  checkAccessLossNotDeletion,
  checkNoEdit,
  checkOneDeletePerMessage,
  checkOrdering,
  checkStableIds,
  checkSystemPost,
  checkThreadRepliesInParentChat,
} from "@parole/standard/testing";
import { describe, expect, it } from "vitest";
import { ALICE, BOB, channels, ME, TS } from "./fixtures.js";
import { FakeSlackApi, startAdapter, startAndSync } from "./harness.js";

const GENERAL = channels.C1.id;
const CHAT_GENERAL = `slack:chat:${GENERAL}`;
// A Slack ts `seconds` after another, written the way Slack writes one (six decimals).
const tsPlus = (ts: string, seconds: number) =>
  `${Math.floor(Number(ts)) + seconds}.000900`;
const msg = (ts: string, channel: string = GENERAL) =>
  `slack:msg:${channel}-${ts}`;

function ofType<T extends StandardEvent["type"]>(
  events: StandardEvent[],
  type: T,
): Extract<StandardEvent, { type: T }>[] {
  return events.flatMap((event) =>
    event.type === type ? [event as Extract<StandardEvent, { type: T }>] : [],
  );
}

describe("first run: backfill", () => {
  it("publishes workspace, chats, threads, messages and reactions in contract order", async () => {
    const api = new FakeSlackApi();
    const adapter = await startAdapter({ api });
    await startAndSync(adapter);
    const { events } = adapter.publisher;

    expect(checkOrdering(events)).toEqual([]);
    expect(checkThreadRepliesInParentChat(events)).toEqual([]);
    expect(checkSystemPost(events, msg(TS.join))).toEqual([]);

    expect(
      events.map((e) => e.type).find((type) => type !== "connection.status"),
    ).toBe("workspace.upserted");
    const chats = ofType(events, "chat.upserted").map((e) => e.chat);
    expect(chats.map((c) => [c.kind, c.id])).toEqual(
      expect.arrayContaining([
        ["channel", CHAT_GENERAL],
        ["channel", `slack:chat:${channels.G1.id}`],
        ["dm", `slack:chat:${channels.D1.id}`],
      ]),
    );
    expect(chats.some((c) => c.id.includes(channels.notMember.id))).toBe(false);

    const general = chats.find((c) => c.id === CHAT_GENERAL);
    expect(general).toMatchObject({
      kind: "channel",
      platformKind: "public_channel",
      visibility: "public",
      workspaceId: "slack:ws:T0001",
      topic: "Company chat",
      memberCount: 12,
      posting: { mode: "messages" },
      participantIds: [],
    });
    expect(chats.find((c) => c.kind === "dm")).toMatchObject({
      workspaceId: "slack:ws:T0001",
      participantIds: [`slack:user:${ME}`, `slack:user:${ALICE}`],
    });

    const created = ofType(events, "message.created").map((e) => e.message);
    const root = created.find((m) => m.id === msg(TS.root));
    expect(root).toMatchObject({
      kind: "regular",
      text: "Release plan for @Bob in #general",
      mentions: [`slack:user:${BOB}`],
    });
    expect(root?.thread).toBeUndefined();
    const reply = created.find((m) => m.id === msg(TS.reply1));
    expect(reply?.thread).toEqual({
      id: `slack:thread:${GENERAL}-${TS.root}`,
      alsoInChannel: false,
    });
    expect(
      created.find((m) => m.id === msg(TS.reply2))?.thread?.alsoInChannel,
    ).toBe(true);
    expect(created.find((m) => m.id === msg(TS.plain))).toMatchObject({
      text: "lunch? & coffee",
      editedAt: expect.any(String),
    });
    const attachment = created.find((m) => m.attachments.length > 0);
    expect(attachment?.attachments[0]).toEqual({
      id: "slack:att:F0001",
      filename: "plan.pdf",
      mimeType: "application/pdf",
      sizeBytes: 2048,
    });

    // The first announcement may be the bare one that precedes a reply; the last carries counts.
    const thread = ofType(events, "thread.upserted")
      .filter((e) => e.thread.id.endsWith(TS.root))
      .pop();
    expect(thread?.thread).toMatchObject({
      kind: "reply_chain",
      chatId: CHAT_GENERAL,
      rootMessageId: msg(TS.root),
      replyCount: 2,
    });

    const reactions = ofType(events, "reactions.replaced");
    expect(reactions).toHaveLength(1);
    expect(reactions[0]?.reactions).toEqual([
      {
        participantId: `slack:user:${BOB}`,
        reaction: "+1",
        display: { kind: "shortcode", name: "+1" },
      },
    ]);

    const topicState = ofType(events, "channel.changed").filter(
      (e) => e.changes.topic !== undefined,
    );
    expect(topicState.length).toBeGreaterThan(0);
    const lastChat = ofType(events, "chat.upserted")
      .filter((e) => e.chatId === CHAT_GENERAL)
      .pop();
    expect(lastChat?.chat).toMatchObject({ topic: "Company chat" });

    const cursor = adapter.state.progress("T0001", GENERAL).cursor;
    expect(cursor).toBe(TS.topic);
    expect(adapter.state.progress("T0001", GENERAL).backfill).toBeUndefined();
  });

  it("resumes a backfill from its page boundary after a crash", async () => {
    const api = new FakeSlackApi();
    api.maxPage = 2;
    const first = await startAdapter({ api });
    await startAndSync(first);
    const firstRun = ofType(first.publisher.events, "message.created").filter(
      (e) => e.chatId === CHAT_GENERAL,
    );
    expect(firstRun.length).toBeGreaterThanOrEqual(5);
    const historyCalls = api
      .callsTo("conversations.history")
      .filter((p) => p.get("channel") === GENERAL);
    // Every page after the first starts below the previous page's oldest message.
    expect(historyCalls.length).toBeGreaterThan(1);
    expect(historyCalls[1]?.get("latest")).toBeTruthy();
  });

  it("persists backfill progress per page and does not re-read finished pages after a crash", async () => {
    const api = new FakeSlackApi();
    api.maxPage = 2;
    const crashing = await startAdapter({ api });
    // 3 announcements (workspace, chat, plus participants) precede the first page's messages.
    crashing.publisher.failAt = 9;
    await startAndSync(crashing);
    expect(crashing.errors.length).toBeGreaterThan(0);
    const saved = crashing.state.progress("T0001", GENERAL);
    expect(saved.cursor).toBeUndefined();
    expect(saved.backfill?.resumeBefore).toBeTruthy();
    const resumeBefore = saved.backfill?.resumeBefore ?? "";
    await crashing.workspace.stop();

    api.calls.length = 0;
    const resumed = await startAdapter({ api, stateDir: crashing.stateDir });
    await startAndSync(resumed);
    const firstHistory = api
      .callsTo("conversations.history")
      .find((p) => p.get("channel") === GENERAL);
    expect(firstHistory?.get("latest")).toBe(resumeBefore);
    expect(resumed.state.progress("T0001", GENERAL).cursor).toBe(TS.topic);
    expect(resumed.state.progress("T0001", GENERAL).backfill).toBeUndefined();
  });

  it("honours the configured horizon", async () => {
    const api = new FakeSlackApi();
    const adapter = await startAdapter({ api, backfillDays: 1 });
    await startAndSync(adapter);
    const ids = ofType(adapter.publisher.events, "message.created").map(
      (e) => e.message.id,
    );
    expect(ids).not.toContain(msg(TS.root));
    expect(ids).toContain(msg(TS.plain));
  });
});

describe("restart: gap healing", () => {
  it("publishes only what happened while down, and re-announces after the restart", async () => {
    const api = new FakeSlackApi();
    const first = await startAdapter({ api });
    await startAndSync(first);
    await first.workspace.stop();

    // While down: a new root, a new reply under the OLD root, an edit of an old message, and the
    // old root gains a reaction.
    const messages = api.messages.get(GENERAL) ?? [];
    messages.push(
      { type: "message", user: ALICE, text: "new while down", ts: TS.gapRoot },
      {
        type: "message",
        user: BOB,
        text: "late reply",
        ts: tsPlus(TS.gapRoot, 1),
        thread_ts: TS.root,
      },
    );
    const root = messages.find((m) => m.ts === TS.root);
    if (root) {
      root.reply_count = 3;
      root.latest_reply = tsPlus(TS.gapRoot, 1);
      root.reactions = [{ name: "+1", count: 2, users: [BOB, ALICE] }];
    }
    const plain = messages.find((m) => m.ts === TS.plain);
    if (plain) {
      plain.text = "lunch? edited";
      plain.edited = { user: BOB, ts: tsPlus(TS.gapRoot, -5) };
    }

    const second = await startAdapter({ api, stateDir: first.stateDir });
    await startAndSync(second);
    const events = second.publisher.events;

    expect(checkOrdering(first.publisher.events, events)).toEqual([]);
    expect(checkThreadRepliesInParentChat(events)).toEqual([]);

    const created = ofType(events, "message.created")
      .filter((e) => e.chatId === CHAT_GENERAL)
      .map((e) => e.message.id);
    expect(created.slice().sort()).toEqual([
      msg(TS.gapRoot),
      msg(tsPlus(TS.gapRoot, 1)),
    ]);

    const edited = ofType(events, "message.edited");
    expect(edited).toHaveLength(1);
    expect(edited[0]).toMatchObject({
      messageId: msg(TS.plain),
      newText: "lunch? edited",
      content: { scope: "message" },
    });
    expect(edited[0]?.previousText).toBeUndefined();

    const replaced = ofType(events, "reactions.replaced").filter(
      (e) => e.messageId === msg(TS.root),
    );
    expect(replaced[0]?.reactions).toHaveLength(2);

    const refreshed = ofType(events, "thread.upserted").find((e) =>
      e.thread.id.endsWith(TS.root),
    );
    expect(refreshed?.thread).toMatchObject({ replyCount: 3 });
    expect(second.state.progress("T0001", GENERAL).cursor).toBe(
      tsPlus(TS.gapRoot, 1),
    );
  });

  it("publishes lost access, never a deletion, for a channel that vanished while down", async () => {
    const api = new FakeSlackApi();
    const first = await startAdapter({ api });
    await startAndSync(first);
    await first.workspace.stop();
    api.listed = api.listed.filter((c) => c.id !== channels.G1.id);

    const second = await startAdapter({ api, stateDir: first.stateDir });
    await startAndSync(second);
    const lost = ofType(second.publisher.events, "channel.changed").filter(
      (e) => e.changes.access?.state === "lost",
    );
    expect(lost.map((e) => e.chatId)).toEqual([`slack:chat:${channels.G1.id}`]);
    expect(checkAccessLossNotDeletion(second.publisher.events)).toEqual([]);

    // Still gone on the next restart: not announced twice.
    await second.workspace.stop();
    const third = await startAdapter({ api, stateDir: first.stateDir });
    await startAndSync(third);
    expect(
      ofType(third.publisher.events, "channel.changed").filter(
        (e) => e.changes.access,
      ),
    ).toEqual([]);

    // And back again: access active, history healed.
    await third.workspace.stop();
    api.listed = [...api.listed, channels.G1];
    const fourth = await startAdapter({ api, stateDir: first.stateDir });
    await startAndSync(fourth);
    expect(
      ofType(fourth.publisher.events, "channel.changed").some(
        (e) => e.changes.access?.state === "active",
      ),
    ).toBe(true);
  });
});

describe("live events", () => {
  async function live() {
    const api = new FakeSlackApi();
    const adapter = await startAdapter({ api });
    await startAndSync(adapter);
    const history = adapter.publisher.events.slice();
    adapter.publisher.events.length = 0;
    return { api, adapter, events: adapter.publisher.events, history };
  }

  it("announces a reply's thread before the reply, once, and acknowledges after publishing", async () => {
    const { adapter, events } = await live();
    const ts = "1799000000.000100";
    events.length = 0;
    const outcome = await adapter.deliver({
      type: "message",
      channel: GENERAL,
      user: BOB,
      text: "hi <@UALICE01>",
      ts,
      thread_ts: TS.root,
    });
    expect(outcome.acked).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["message.created"]);

    // The thread was announced by the first reply; a second one announces nothing more.
    events.length = 0;
    await adapter.deliver({
      type: "message",
      channel: GENERAL,
      user: BOB,
      text: "again",
      ts: "1799000001.000100",
      thread_ts: TS.root,
    });
    expect(events.map((e) => e.type)).toEqual(["message.created"]);
  });

  it("announces workspace, chat and thread before the first live event after a restart", async () => {
    const api = new FakeSlackApi();
    const first = await startAdapter({ api });
    await startAndSync(first);
    await first.workspace.stop();
    const restarted = await startAdapter({ api, stateDir: first.stateDir });
    // Connected, but the sync pass has not run: only live events have been seen.
    await restarted.workspace.start();
    await restarted.workspace.settled();
    expect(
      checkOrdering(first.publisher.events, restarted.publisher.events),
    ).toEqual([]);
  });

  it("does not acknowledge an event the broker refused, and drops a redelivered one", async () => {
    const { adapter, events } = await live();
    adapter.publisher.failNext = true;
    const refused = await adapter.deliver(
      {
        type: "message",
        channel: GENERAL,
        user: BOB,
        text: "x",
        ts: "1799000002.000100",
      },
      "EvRetry",
    );
    expect(refused.acked).toBe(false);
    const retried = await adapter.deliver(
      {
        type: "message",
        channel: GENERAL,
        user: BOB,
        text: "x",
        ts: "1799000002.000100",
      },
      "EvRetry",
    );
    expect(retried.acked).toBe(true);
    await adapter.deliver(
      {
        type: "message",
        channel: GENERAL,
        user: BOB,
        text: "x",
        ts: "1799000002.000100",
      },
      "EvRetry",
    );
    expect(events.filter((e) => e.type === "message.created")).toHaveLength(1);
  });

  it("publishes once when Slack redelivers an event still being handled", async () => {
    const { adapter, events } = await live();
    const event = {
      type: "message",
      channel: GENERAL,
      user: ALICE,
      text: "dup",
      ts: "1799000400.000100",
    };
    await Promise.all([
      adapter.deliver(event, "EvSame"),
      adapter.deliver(event, "EvSame"),
    ]);
    expect(events.filter((e) => e.type === "message.created")).toHaveLength(1);
  });

  it("publishes an edit with the full message, and nothing for an unfurl-only change", async () => {
    const { adapter, events } = await live();
    const base = {
      type: "message",
      subtype: "message_changed",
      channel: GENERAL,
    };
    await adapter.deliver({
      ...base,
      previous_message: {
        type: "message",
        user: BOB,
        text: "old",
        ts: TS.plain,
      },
      message: {
        type: "message",
        user: BOB,
        text: "new",
        ts: TS.plain,
        edited: { user: BOB, ts: "1799000010.000000" },
      },
    });
    const edited = ofType(events, "message.edited");
    expect(edited).toHaveLength(1);
    expect(edited[0]).toMatchObject({ previousText: "old", newText: "new" });
    expect(edited[0]?.content).toMatchObject({ scope: "message" });

    events.length = 0;
    await adapter.deliver({
      ...base,
      previous_message: {
        type: "message",
        user: BOB,
        text: "same",
        ts: TS.plain,
      },
      message: {
        type: "message",
        user: BOB,
        text: "same",
        ts: TS.plain,
        attachments: [{ id: 1 }],
      },
    });
    expect(checkNoEdit(events)).toEqual([]);
  });

  it("publishes one message.deleted per delete, and a tombstoned root as a delete", async () => {
    const { adapter, events } = await live();
    await adapter.deliver({
      type: "message",
      subtype: "message_deleted",
      channel: GENERAL,
      deleted_ts: TS.plain,
      previous_message: { type: "message", ts: TS.plain },
    });
    await adapter.deliver({
      type: "message",
      subtype: "message_changed",
      channel: GENERAL,
      message: {
        type: "message",
        subtype: "tombstone",
        text: "This message was deleted.",
        ts: TS.root,
      },
    });
    expect(
      checkOneDeletePerMessage(events, [msg(TS.plain), msg(TS.root)]),
    ).toEqual([]);
  });

  it("renders join, topic and rename posts as a state event then a MessageSystem", async () => {
    const { adapter, events, history } = await live();
    await adapter.deliver({
      type: "message",
      subtype: "channel_join",
      channel: GENERAL,
      user: ALICE,
      text: "<@UALICE01> has joined the channel",
      ts: "1799000020.000100",
    });
    await adapter.deliver({
      type: "message",
      subtype: "channel_name",
      channel: GENERAL,
      user: ALICE,
      name: "lobby",
      text: "<@UALICE01> renamed the channel from general to lobby",
      ts: "1799000021.000100",
    });
    expect(checkOrdering([...history, ...events])).toEqual([]);
    expect(events.map((e) => e.type)).toEqual([
      "group.changed",
      "message.created",
      "channel.changed",
      "message.created",
    ]);
    const system = ofType(events, "message.created")[0]?.message;
    expect(system).toMatchObject({
      kind: "system",
      text: "@Alice has joined the channel",
      action: {
        action: "participant_joined",
        participantId: `slack:user:${ALICE}`,
      },
    });
    expect(checkSystemPost(events, msg("1799000020.000100"))).toEqual([]);
  });

  it("publishes reactions with a display form, and ignores non-message items", async () => {
    const { adapter, events } = await live();
    await adapter.deliver({
      type: "reaction_added",
      user: BOB,
      reaction: "celebrate",
      item: { type: "message", channel: GENERAL, ts: TS.root },
      event_ts: "1799000030.000100",
    });
    await adapter.deliver({
      type: "reaction_removed",
      user: BOB,
      reaction: "+1",
      item: { type: "file", file: "F1" },
      event_ts: "1799000031.000100",
    });
    expect(events.map((e) => e.type)).toEqual(["reaction.added"]);
    expect(ofType(events, "reaction.added")[0]?.display).toEqual({
      kind: "custom",
      name: "celebrate",
      imageUrl: "https://emoji/party.png",
    });
  });

  it("publishes lost access when the account leaves, never a deletion", async () => {
    const { adapter, events } = await live();
    await adapter.deliver({ type: "channel_left", channel: GENERAL });
    await adapter.deliver({
      type: "member_left_channel",
      user: ME,
      channel: channels.G1.id,
    });
    await adapter.deliver({ type: "app_uninstalled" });
    expect(checkAccessLossNotDeletion(events)).toEqual([]);
    expect(
      ofType(events, "channel.changed").map((e) => e.changes.access?.state),
    ).toEqual(["lost", "lost"]);
    expect(ofType(events, "workspace.removed")[0]?.reason).toBe("access_lost");
  });

  it("publishes chat.deleted only for a channel Slack deleted", async () => {
    const { adapter, events } = await live();
    await adapter.deliver({ type: "channel_deleted", channel: GENERAL });
    expect(ofType(events, "chat.deleted").map((e) => e.chatId)).toEqual([
      CHAT_GENERAL,
    ]);
  });

  it("publishes a workspace-scoped profile on user_change", async () => {
    const { adapter, events } = await live();
    await adapter.deliver({
      type: "user_change",
      user: {
        id: ALICE,
        team_id: "T0001",
        name: "alice",
        profile: { display_name: "Ali" },
      },
    });
    expect(ofType(events, "participant.upserted")[0]).toMatchObject({
      participant: {
        id: `slack:user:${ALICE}`,
        kind: "person",
        displayName: "Ali",
      },
      scope: { kind: "workspace", workspaceId: "slack:ws:T0001" },
    });
  });
});

describe("channel id change", () => {
  it("keeps publishing the original chat, thread and message ids, across a restart and gap healing", async () => {
    const api = new FakeSlackApi();
    const first = await startAdapter({ api });
    await startAndSync(first);
    const published = first.publisher.events;
    const originalChats = new Set(
      ofType(published, "chat.upserted").map((e) => e.chatId),
    );
    const originalThreads = new Set(
      ofType(published, "thread.upserted").map((e) => e.thread.id),
    );
    const originalMessages = new Set(
      ofType(published, "message.created").map((e) => e.message.id),
    );

    const oldId = channels.G1.id;
    const newId = "G2SHARED0";
    // Slack moves the private channel to its new id; the adapter hears it live.
    api.info.set(newId, { ...channels.G1, id: newId });
    api.messages.set(newId, api.messages.get(oldId) ?? []);
    first.publisher.events.length = 0;
    await first.deliver({
      type: "channel_id_changed",
      old_channel_id: oldId,
      new_channel_id: newId,
    });
    await first.deliver({
      type: "message",
      channel: newId,
      user: BOB,
      text: "after the change",
      ts: "1799000100.000100",
    });
    // A reply in a thread that already existed under the old id.
    await first.deliver({
      type: "message",
      channel: newId,
      user: BOB,
      text: "reply",
      ts: "1799000101.000100",
      thread_ts: "1700000000.000100",
    });
    const live = first.publisher.events.slice();

    await first.workspace.stop();
    api.listed = api.listed.map((c) =>
      c.id === oldId ? { ...c, id: newId } : c,
    );
    api.messages.get(newId)?.push({
      type: "message",
      user: ALICE,
      text: "healed",
      ts: "1799000200.000100",
    });
    const second = await startAdapter({ api, stateDir: first.stateDir });
    await startAndSync(second);

    const all = [...live, ...second.publisher.events];
    expect(all.length).toBeGreaterThan(3);
    const g1Chat = `slack:chat:${oldId}`;
    expect(
      checkStableIds(all, {
        chatIds: [...originalChats, g1Chat],
        threadIds: [
          ...originalThreads,
          `slack:thread:${oldId}-1700000000.000100`,
        ],
        messageIds: [
          ...originalMessages,
          msg("1700000000.000100", oldId),
          msg("1799000100.000100", oldId),
          msg("1799000101.000100", oldId),
          msg("1799000200.000100", oldId),
        ],
      }),
    ).toEqual([]);
    expect(
      ofType(second.publisher.events, "message.created").map(
        (e) => e.message.id,
      ),
    ).toEqual([msg("1799000200.000100", oldId)]);
    // No new channel was announced, and the old one was not reported lost.
    expect(
      ofType(second.publisher.events, "channel.changed").filter(
        (e) => e.changes.access,
      ),
    ).toEqual([]);
    expect(
      api
        .callsTo("conversations.history")
        .some((p) => p.get("channel") === newId),
    ).toBe(true);
  });

  it("recognises a vanished private channel as the newly shared one by created and creator", async () => {
    const api = new FakeSlackApi();
    const first = await startAdapter({ api });
    await startAndSync(first);
    await first.workspace.stop();
    const newId = "G3SHARED0";
    api.listed = api.listed.map((c) =>
      c.id === channels.G1.id ? { ...c, id: newId } : c,
    );
    api.info.set(newId, { ...channels.G1, id: newId });
    api.messages.set(newId, []);
    const second = await startAdapter({ api, stateDir: first.stateDir });
    await startAndSync(second);
    expect(second.state.paroleChannelId(newId)).toBe(channels.G1.id);
    expect(
      ofType(second.publisher.events, "chat.upserted").map((e) => e.chatId),
    ).toContain(`slack:chat:${channels.G1.id}`);
    expect(
      ofType(second.publisher.events, "chat.upserted").some((e) =>
        e.chatId.includes(newId),
      ),
    ).toBe(false);
  });
});
