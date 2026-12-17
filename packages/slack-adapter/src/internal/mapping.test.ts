import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyMessage,
  mapChannel,
  mapReactions,
  mapRegular,
  mapSystem,
  reactionDisplay,
} from "./mapping.js";
import { SlackIds } from "./slackIds.js";
import { createSlackState } from "./state.js";

const state = createSlackState(mkdtempSync(join(tmpdir(), "slack-mapping-")));
const ids = new SlackIds(state);
const ctx = {
  ids,
  userName: (id: string) => ({ U1: "Alice" })[id],
  channelName: () => undefined,
};

describe("mapRegular", () => {
  it("maps a bot post with a per-message name to a bot sender and senderDisplay", () => {
    const message = mapRegular(
      "C1",
      {
        subtype: "bot_message",
        bot_id: "B1",
        username: "deploybot",
        icons: { image_48: "https://i/48.png" },
        text: "deployed",
        ts: "1765900000.000100",
      },
      ctx,
    );
    expect(message.senderId).toBe("slack:bot:B1");
    expect(message.senderDisplay).toEqual({
      name: "deploybot",
      avatarUrl: "https://i/48.png",
    });
  });

  it("gives a root no thread, a reply a thread, and a broadcast alsoInChannel", () => {
    const root = mapRegular(
      "C1",
      {
        user: "U1",
        text: "r",
        ts: "10.000100",
        thread_ts: "10.000100",
        reply_count: 1,
      },
      ctx,
    );
    expect(root.thread).toBeUndefined();
    const broadcast = mapRegular(
      "C1",
      {
        user: "U1",
        text: "b",
        ts: "11.000100",
        thread_ts: "10.000100",
        subtype: "thread_broadcast",
      },
      ctx,
    );
    expect(broadcast.thread).toEqual({
      id: "slack:thread:C1-10.000100",
      alsoInChannel: true,
    });
    expect(broadcast.replyToId).toBeUndefined();
  });

  it("keeps millisecond precision of ts in sentAt", () => {
    const message = mapRegular(
      "C1",
      { user: "U1", text: "x", ts: "1765900000.123456" },
      ctx,
    );
    expect(message.sentAt).toBe("2025-12-16T15:46:40.123Z");
  });
});

describe("mapSystem", () => {
  it("renders a pin as message_pinned pointing at the pinned message", () => {
    const message = mapSystem(
      "C1",
      {
        subtype: "pinned_item",
        user: "U1",
        text: "<@U1> pinned a message",
        ts: "5.000100",
        item: { ts: "4.000100" },
      },
      ctx,
    );
    expect(message).toMatchObject({
      kind: "system",
      text: "@Alice pinned a message",
      action: { action: "message_pinned", messageId: "slack:msg:C1-4.000100" },
    });
  });

  it("falls back to action other for a subtype the contract does not name", () => {
    expect(
      mapSystem(
        "C1",
        {
          subtype: "channel_convert_to_private",
          user: "U1",
          text: "t",
          ts: "6.000100",
        },
        ctx,
      ),
    ).toMatchObject({
      action: { action: "other", platformType: "channel_convert_to_private" },
    });
  });
});

describe("classifyMessage", () => {
  it("separates timeline messages from edit, delete and tombstone records", () => {
    expect(classifyMessage({ ts: "1" })).toBe("regular");
    expect(classifyMessage({ ts: "1", subtype: "file_share" })).toBe("regular");
    expect(classifyMessage({ ts: "1", subtype: "channel_join" })).toBe(
      "system",
    );
    expect(classifyMessage({ ts: "1", subtype: "message_changed" })).toBe(
      "meta",
    );
    expect(classifyMessage({ ts: "1", subtype: "tombstone" })).toBe(
      "tombstone",
    );
  });
});

describe("mapChannel", () => {
  const base = { ids, teamId: "T1", memberUserIds: [] as string[] };

  it("maps a group DM to a ChatGroup with its workspace, and a DM to a ChatDm", () => {
    expect(
      mapChannel(
        { id: "M1", name: "mpdm-a--b-1", is_mpim: true },
        { ...base, memberUserIds: ["U1", "U2"] },
      ),
    ).toMatchObject({
      kind: "group",
      platformKind: "mpim",
      workspaceId: "slack:ws:T1",
      participantIds: ["slack:user:U1", "slack:user:U2"],
    });
    expect(
      mapChannel(
        { id: "D1", is_im: true, user: "U1" },
        { ...base, memberUserIds: ["U1"] },
      ),
    ).toMatchObject({
      kind: "dm",
      isGroup: false,
      workspaceId: "slack:ws:T1",
    });
  });

  it("maps a legacy private group (G id) to a private channel, archived flag included", () => {
    expect(
      mapChannel(
        { id: "G1", name: "old", is_group: true, is_archived: true },
        base,
      ),
    ).toMatchObject({
      kind: "channel",
      platformKind: "private_channel",
      visibility: "private",
      archived: true,
    });
  });
});

describe("reactions", () => {
  it("returns null when Slack truncated a reactor list, so no partial set is published as full", () => {
    expect(
      mapReactions(
        { ts: "1", reactions: [{ name: "+1", count: 5, users: ["U1"] }] },
        {},
      ),
    ).toBeNull();
    expect(
      mapReactions(
        { ts: "1", reactions: [{ name: "+1", count: 1, users: ["U1"] }] },
        {},
      ),
    ).toHaveLength(1);
  });

  it("follows emoji aliases, keeps the skin-tone key, and falls back to a shortcode", () => {
    const custom = { party: "https://e/party.png", celebrate: "alias:party" };
    expect(reactionDisplay("celebrate", custom)).toEqual({
      kind: "custom",
      name: "celebrate",
      imageUrl: "https://e/party.png",
    });
    expect(reactionDisplay("+1::skin-tone-2", custom)).toEqual({
      kind: "shortcode",
      name: "+1::skin-tone-2",
    });
  });
});
