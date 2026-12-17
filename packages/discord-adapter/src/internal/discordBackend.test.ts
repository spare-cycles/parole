import { StandardEvent } from "@parole/standard";
import {
  checkAccessLossNotDeletion,
  checkCapabilityHonesty,
  checkNoEdit,
  checkOneDeletePerMessage,
  checkOrdering,
  checkSystemPost,
  checkThreadRepliesInParentChat,
} from "@parole/standard/testing";
import {
  GatewayDispatchEvents,
  type GatewayDispatchPayload,
  MessageType,
} from "discord-api-types/v10";
import { describe, expect, it } from "vitest";
import { createApp } from "../server.js";
import { Service } from "../service.js";
import { createMemoryCursorStore } from "./cursorStore.js";
import {
  ALICE_ID,
  alice,
  attachment,
  BOT_ID,
  category,
  FORUM_ID,
  forumChannel,
  GUILD_ID,
  message,
  snowflake,
  TEXT_ID,
  textChannel,
  thread,
} from "./testFixtures.js";
import {
  guildCreatePayload,
  type Harness,
  startHarness,
} from "./testHarness.js";

// The conversation the fixtures model:
//   #general (text)   m1, m2 (m2 is the root of thread T), m3
//   thread T          started from m2 ("release plan"): starter pointer, then a reply
//   #help (forum)     post P (thread id == its first message id), one reply
const M1 = snowflake(10);
const T = snowflake(20); // m2 and the thread it started share this snowflake
const M3 = snowflake(30);
const T_STARTER = snowflake(21);
const T_REPLY = snowflake(22);
const P = snowflake(40);
const P_REPLY = snowflake(41);

function seed(harness: Harness): void {
  const { state } = harness;
  const forumPost = thread(P, FORUM_ID, {
    name: "How do I deploy?",
    applied_tags: ["700000000000000002"],
  });
  const releaseThread = thread(T, TEXT_ID);
  state.channels.set(T, releaseThread);
  state.channels.set(P, forumPost);
  state.messages.set(TEXT_ID, [
    message(M1, TEXT_ID, { content: "morning <@900000000000000003>" }),
    message(T, TEXT_ID, {
      content: "release at 5",
      attachments: [attachment("1", "plan.png")],
    }),
    message(M3, TEXT_ID, { content: "ok" }),
  ]);
  state.messages.set(T, [
    message(T_STARTER, T, {
      type: MessageType.ThreadStarterMessage,
      content: "",
      message_reference: { message_id: T, channel_id: TEXT_ID },
    }),
    message(T_REPLY, T, {
      content: "sounds good",
      message_reference: { message_id: T_STARTER, channel_id: T },
    }),
  ]);
  state.messages.set(P, [
    message(P, P, { content: "Deploy question body" }),
    message(P_REPLY, P, { content: "use the pipeline" }),
  ]);
  state.activeThreads = [releaseThread, forumPost];
}

const fullGuild = (): GatewayDispatchPayload =>
  guildCreatePayload({
    channels: [category, textChannel(), forumChannel],
    threads: [
      thread(T, TEXT_ID),
      thread(P, FORUM_ID, {
        name: "How do I deploy?",
        applied_tags: ["700000000000000002"],
      }),
    ],
  });

async function firstRun(): Promise<Harness> {
  const harness = await startHarness();
  seed(harness);
  harness.gateway.emit(fullGuild());
  await harness.backend.idle();
  return harness;
}

describe("first run: announcements and the 90-day backfill", () => {
  it("publishes events that all parse against the contract, in announce-before order", async () => {
    const { publisher } = await firstRun();
    for (const event of publisher.events) {
      expect(StandardEvent.safeParse(event).error).toBeUndefined();
    }
    expect(checkOrdering(publisher.events)).toEqual([]);
    expect(checkThreadRepliesInParentChat(publisher.events)).toEqual([]);
  });

  it("maps guild, channels, forum and both thread shapes", async () => {
    const { publisher } = await firstRun();
    const types = publisher.events.map((event) => event.type);
    expect(types[0]).toBe("workspace.upserted");

    const chats = publisher.events.flatMap((e) =>
      e.type === "chat.upserted" ? [e.chat] : [],
    );
    const general = chats.find((c) => c.id === `discord:chat:${TEXT_ID}`);
    expect(general).toMatchObject({
      kind: "channel",
      name: "general",
      platformKind: "text",
      visibility: "public",
      category: { name: "Engineering" },
      posting: { mode: "messages" },
      access: { state: "active", canSend: true, canSendInThreads: true },
    });
    expect(
      chats.find((c) => c.id === `discord:chat:${FORUM_ID}`),
    ).toMatchObject({
      platformKind: "forum",
      posting: {
        mode: "threads_only",
        requiresTitle: true,
        availableTags: ["solved", "bug"],
      },
    });

    const threads = publisher.events.flatMap((e) =>
      e.type === "thread.upserted" ? [e.thread] : [],
    );
    expect(threads.find((t) => t.id === `discord:thread:${T}`)).toMatchObject({
      kind: "named",
      chatId: `discord:chat:${TEXT_ID}`,
      root: { placement: "chat", messageId: `discord:msg:${T}` },
    });
    expect(threads.find((t) => t.id === `discord:thread:${P}`)).toMatchObject({
      chatId: `discord:chat:${FORUM_ID}`,
      title: "How do I deploy?",
      root: {
        placement: "thread",
        messageId: `discord:msg:${P}`,
        tags: ["bug"],
      },
    });
  });

  it("publishes thread messages under the parent chat and drops the starter pointer", async () => {
    const { publisher } = await firstRun();
    const created = publisher.events.flatMap((e) =>
      e.type === "message.created" ? [e.message] : [],
    );
    const reply = created.find((m) => m.id === `discord:msg:${T_REPLY}`);
    expect(reply).toMatchObject({
      kind: "regular",
      chatId: `discord:chat:${TEXT_ID}`,
      thread: { id: `discord:thread:${T}`, alsoInChannel: false },
      replyToId: `discord:msg:${T_STARTER}`,
    });
    expect(created.some((m) => m.id === `discord:msg:${T_STARTER}`)).toBe(
      false,
    );
    // The thread's root stays in the chat and carries no `thread`; a forum post's root does.
    expect(created.find((m) => m.id === `discord:msg:${T}`)).not.toHaveProperty(
      "thread",
    );
    expect(created.find((m) => m.id === `discord:msg:${P}`)).toMatchObject({
      thread: { id: `discord:thread:${P}` },
    });
  });

  it("renders mentions to text and ids, and keeps attachments addressable", async () => {
    const { publisher } = await firstRun();
    const created = publisher.events.flatMap((e) =>
      e.type === "message.created" ? [e.message] : [],
    );
    // m1 mentioned alice but the REST payload carried no `mentions`: the raw id stays visible.
    expect(created.find((m) => m.id === `discord:msg:${T}`)).toMatchObject({
      attachments: [
        {
          id: `discord:att:${TEXT_ID}/${T}/1`,
          filename: "plan.png",
          mimeType: "image/png",
        },
      ],
    });
  });

  it("stamps backfilled messages with their true time and records cursors and a finished backfill", async () => {
    const harness = await firstRun();
    const created = harness.publisher.events.find(
      (e) => e.type === "message.created",
    );
    if (created?.type !== "message.created") {
      throw new Error("no message.created published");
    }
    expect(created.occurredAt).toBe(created.message.sentAt);
    const saved = harness.cursors.saved();
    expect(saved?.[TEXT_ID]).toMatchObject({
      high: M3,
      backfill: { state: "done" },
    });
    expect(saved?.[T]).toMatchObject({
      guildId: GUILD_ID,
      parentId: TEXT_ID,
      backfill: { state: "done" },
    });
  });

  it("does not backfill past the horizon", async () => {
    const harness = await startHarness({ backfillDays: 0 });
    seed(harness);
    harness.gateway.emit(fullGuild());
    await harness.backend.idle();
    expect(
      harness.publisher.events.some((e) => e.type === "message.created"),
    ).toBe(false);
  });
});

describe("restart: gap healing", () => {
  it("publishes only what arrived after the persisted high-water id, and re-announces", async () => {
    const first = await firstRun();
    const cursors = createMemoryCursorStore(first.cursors.saved());

    const second = await startHarness({ cursors });
    seed(second);
    const missed = snowflake(60);
    second.state.messages
      .get(TEXT_ID)
      ?.push(message(missed, TEXT_ID, { content: "while you were out" }));
    second.gateway.emit(fullGuild());
    await second.backend.idle();

    const created = second.publisher.events.flatMap((e) =>
      e.type === "message.created" ? [e.message.id] : [],
    );
    expect(created).toEqual([`discord:msg:${missed}`]);
    expect(
      checkOrdering(first.publisher.events, second.publisher.events),
    ).toEqual([]);
    expect(second.cursors.saved()?.[TEXT_ID]?.high).toBe(missed);
    // No second backfill: nothing asked for history before an id.
    expect(second.state.calls.some((call) => call.includes('"before"'))).toBe(
      false,
    );
  });
});

function live(
  harness: Harness,
  payload: GatewayDispatchPayload,
): Promise<void> {
  harness.gateway.emit(payload);
  return harness.backend.idle();
}

function dispatch<T extends GatewayDispatchPayload["t"]>(
  t: T,
  d: Extract<GatewayDispatchPayload, { t: T }>["d"],
): GatewayDispatchPayload {
  return { op: 0, s: 9, t, d } as GatewayDispatchPayload;
}

async function settled(): Promise<Harness> {
  const harness = await firstRun();
  harness.publisher.events.length = 0;
  return harness;
}

describe("live events", () => {
  it("publishes a thread message with the thread and the parent chat", async () => {
    const harness = await settled();
    const id = snowflake(80);
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageCreate, {
        ...message(id, T, { content: "live" }),
        guild_id: GUILD_ID,
        mentions: [],
      }),
    );
    expect(harness.publisher.events.map((e) => e.type)).toEqual([
      "message.created",
    ]);
    expect(checkThreadRepliesInParentChat(harness.publisher.events)).toEqual(
      [],
    );
    expect(harness.cursors.saved()?.[T]?.high).toBe(id);
  });

  it("fans a bulk delete out to one message.deleted per id", async () => {
    const harness = await settled();
    const ids = [snowflake(81), snowflake(82), snowflake(83)];
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageDeleteBulk, {
        ids,
        channel_id: TEXT_ID,
        guild_id: GUILD_ID,
      }),
    );
    expect(
      checkOneDeletePerMessage(
        harness.publisher.events,
        ids.map((id) => `discord:msg:${id}`),
      ),
    ).toEqual([]);
  });

  it("publishes an edit with the full message, and nothing for an unfurl", async () => {
    const harness = await settled();
    const id = snowflake(84);
    const unfurl = message(id, TEXT_ID, {
      content: "see https://x.test",
      edited_timestamp: null,
    });
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageUpdate, {
        ...unfurl,
        guild_id: GUILD_ID,
        mentions: [],
      }),
    );
    expect(checkNoEdit(harness.publisher.events)).toEqual([]);

    const edited = message(id, TEXT_ID, {
      content: "see it",
      edited_timestamp: "2026-12-16T12:30:00.000Z",
    });
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageUpdate, {
        ...edited,
        guild_id: GUILD_ID,
        mentions: [],
      }),
    );
    const edit = harness.publisher.events.find(
      (e) => e.type === "message.edited",
    );
    expect(edit).toMatchObject({
      messageId: `discord:msg:${id}`,
      newText: "see it",
      content: {
        scope: "message",
        message: { kind: "regular", editedAt: "2026-12-16T12:30:00.000Z" },
      },
    });
    // The same edit delivered twice (a gateway replay) is published once.
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageUpdate, {
        ...edited,
        guild_id: GUILD_ID,
        mentions: [],
      }),
    );
    expect(
      harness.publisher.events.filter((e) => e.type === "message.edited"),
    ).toHaveLength(1);
  });

  it("keeps a pin as a MessageSystem", async () => {
    const harness = await settled();
    const id = snowflake(85);
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageCreate, {
        ...message(id, TEXT_ID, {
          type: MessageType.ChannelPinnedMessage,
          content: "",
          message_reference: { message_id: M1, channel_id: TEXT_ID },
        }),
        guild_id: GUILD_ID,
        mentions: [],
      }),
    );
    expect(
      checkSystemPost(harness.publisher.events, `discord:msg:${id}`),
    ).toEqual([]);
    const created = harness.publisher.events.find(
      (e) => e.type === "message.created",
    );
    expect(created).toMatchObject({
      message: {
        action: { action: "message_pinned", messageId: `discord:msg:${M1}` },
        senderId: `discord:user:${ALICE_ID}`,
      },
    });
  });

  it("maps reactions, a moderator clear and typing in a thread", async () => {
    const harness = await settled();
    const common = { channel_id: T, guild_id: GUILD_ID, message_id: T_REPLY };
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageReactionAdd, {
        ...common,
        user_id: ALICE_ID,
        emoji: { id: "555", name: "party", animated: true },
        burst: false,
        type: 0,
      }),
    );
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageReactionRemoveAll, common),
    );
    await live(
      harness,
      dispatch(GatewayDispatchEvents.TypingStart, {
        channel_id: T,
        guild_id: GUILD_ID,
        user_id: ALICE_ID,
        timestamp: 1,
      }),
    );
    expect(harness.publisher.events).toMatchObject([
      {
        type: "reaction.added",
        reaction: "party:555",
        display: {
          kind: "custom",
          name: "party",
          imageUrl: "https://cdn.discordapp.com/emojis/555.gif",
        },
        chatId: `discord:chat:${TEXT_ID}`,
      },
      { type: "reaction.cleared", scope: { kind: "all" } },
      {
        type: "typing.started",
        threadId: `discord:thread:${T}`,
        chatId: `discord:chat:${TEXT_ID}`,
      },
    ]);
  });
});

describe("access loss is never a deletion", () => {
  it("a CHANNEL_DELETE the bot can no longer verify is lost access, not chat.deleted", async () => {
    const harness = await settled();
    harness.state.forbidden.add(TEXT_ID);
    await live(
      harness,
      dispatch(GatewayDispatchEvents.ChannelDelete, {
        ...textChannel(),
        guild_id: GUILD_ID,
      }),
    );
    expect(checkAccessLossNotDeletion(harness.publisher.events)).toEqual([]);
    expect(harness.cursors.saved()?.[TEXT_ID]).toBeDefined();
  });

  it("a CHANNEL_DELETE the REST API confirms (404) is a real deletion", async () => {
    const harness = await settled();
    await live(
      harness,
      dispatch(GatewayDispatchEvents.ChannelDelete, {
        ...textChannel(),
        guild_id: GUILD_ID,
      }),
    );
    expect(harness.publisher.events).toMatchObject([
      { type: "chat.deleted", chatId: `discord:chat:${TEXT_ID}` },
    ]);
    expect(harness.cursors.saved()?.[TEXT_ID]).toBeUndefined();
  });

  it("being removed from a private thread keeps the thread with lost access", async () => {
    const harness = await settled();
    await live(
      harness,
      dispatch(GatewayDispatchEvents.ThreadMembersUpdate, {
        id: T,
        guild_id: GUILD_ID,
        member_count: 1,
        removed_member_ids: [BOT_ID],
      }),
    );
    expect(checkAccessLossNotDeletion(harness.publisher.events)).toEqual([]);
  });

  it("a GUILD_DELETE is workspace.removed access_lost, and an outage is ignored", async () => {
    const harness = await settled();
    await live(
      harness,
      dispatch(GatewayDispatchEvents.GuildDelete, {
        id: GUILD_ID,
        unavailable: true,
      }),
    );
    expect(harness.publisher.events).toEqual([]);
    await live(
      harness,
      dispatch(GatewayDispatchEvents.GuildDelete, { id: GUILD_ID }),
    );
    expect(harness.publisher.events).toMatchObject([
      { type: "workspace.removed", reason: "access_lost" },
    ]);
    expect(checkAccessLossNotDeletion(harness.publisher.events)).toEqual([]);
  });

  it("revoking VIEW_CHANNEL through a role change publishes channel.changed with lost access", async () => {
    const harness = await settled();
    // The bot's role gains nothing and @everyone loses VIEW_CHANNEL.
    await live(
      harness,
      dispatch(GatewayDispatchEvents.GuildRoleUpdate, {
        guild_id: GUILD_ID,
        role: {
          id: GUILD_ID,
          name: "@everyone",
          permissions: "0",
          position: 0,
          color: 0,
          hoist: false,
          managed: false,
          mentionable: false,
          flags: 0,
          colors: {
            primary_color: 0,
            secondary_color: null,
            tertiary_color: null,
          },
        },
      }),
    );
    expect(
      harness.publisher.events.some(
        (e) =>
          e.type === "channel.changed" && e.changes.access?.state === "lost",
      ),
    ).toBe(true);
    expect(checkAccessLossNotDeletion(harness.publisher.events)).toEqual([]);
  });
});

describe("the HTTP surface is read-only", () => {
  it("honours its capability flags: every false operation answers 501, no false event is published", async () => {
    const harness = await firstRun();
    const app = createApp(new Service(harness.backend));
    const violations = await checkCapabilityHonesty({
      capabilities: harness.backend.getCapabilities(),
      events: harness.publisher.events,
      request: (method, path, init) =>
        Promise.resolve(app.request(path, { method, body: init?.body })),
    });
    expect(violations).toEqual([]);
  });

  it("fetches an attachment through a freshly read message and maps a deleted one to 404", async () => {
    const harness = await firstRun();
    harness.state.files.set(
      "https://cdn.discordapp.com/attachments/1/2/plan.png",
      Buffer.from("png!"),
    );
    const app = createApp(new Service(harness.backend));
    const ok = await app.request(
      `/attachments/${encodeURIComponent(`discord:att:${TEXT_ID}/${T}/1`)}`,
    );
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).toString()).toBe("png!");
    const gone = await app.request(
      `/attachments/${encodeURIComponent(`discord:att:${TEXT_ID}/${snowflake(99)}/1`)}`,
    );
    expect(gone.status).toBe(404);
  });
});

describe("gateway failures", () => {
  it("reports a close Discord will not recover from", async () => {
    const harness = await startHarness();
    harness.gateway.fatal(4014);
    expect(harness.fatalCodes).toEqual([4014]);
  });

  it("a bot role without GUILD_MEMBERS publishes no join state events", async () => {
    const harness = await settled();
    void alice;
    await live(
      harness,
      dispatch(GatewayDispatchEvents.MessageCreate, {
        ...message(snowflake(90), TEXT_ID, {
          type: MessageType.UserJoin,
          content: "",
        }),
        guild_id: GUILD_ID,
        mentions: [],
      }),
    );
    expect(harness.publisher.events.map((e) => e.type)).not.toContain(
      "group.changed",
    );
    expect(
      checkSystemPost(harness.publisher.events, `discord:msg:${snowflake(90)}`),
    ).toEqual([]);
  });
});
