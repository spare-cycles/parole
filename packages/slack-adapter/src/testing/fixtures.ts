// Slack payloads for the replay harness, written to the shapes Slack documents (docs.slack.dev:
// conversations.history, conversations.replies, conversations.list, Events API `message` and the
// channel events). They are NOT recordings of a live workspace: no token was available when this
// adapter was built. `[verify]` items in docs/specs/2026-12-16-channels-threads-slack.md are
// exactly the places where a real recording may differ.

export const TEAM = "T0001";
export const ME = "UME00001";
export const ALICE = "UALICE01";
export const BOB = "UBOB00001";

// 2026-12-17T10:00:00Z, inside the 90-day horizon of every ts below.
export const NOW = new Date("2026-12-17T10:00:00.000Z");
const T = (secondsAgo: number, micro = "000100") =>
  `${Math.floor(NOW.getTime() / 1000) - secondsAgo}.${micro}`;

export const TS = {
  join: T(86_400 * 3, "000200"),
  root: T(86_400 * 2, "000100"),
  reply1: T(86_400 * 2 - 600, "000300"),
  reply2: T(86_400 * 2 - 1200, "000400"),
  plain: T(86_400, "000500"),
  topic: T(3_600 * 20, "000600"),
  dm: T(3_600 * 5, "000700"),
  gapRoot: T(60, "000800"),
};

export const users: Record<string, Record<string, unknown>> = {
  [ME]: {
    id: ME,
    team_id: TEAM,
    name: "me",
    profile: { display_name: "Sam" },
  },
  [ALICE]: {
    id: ALICE,
    team_id: TEAM,
    name: "alice",
    profile: { display_name: "Alice" },
  },
  [BOB]: {
    id: BOB,
    team_id: TEAM,
    name: "bob",
    profile: { display_name: "Bob" },
  },
};

export const channels = {
  C1: {
    id: "C1GENERAL",
    name: "general",
    is_channel: true,
    is_private: false,
    is_member: true,
    created: 1_700_000_000,
    creator: ALICE,
    topic: { value: "Company chat" },
    num_members: 12,
  },
  G1: {
    id: "G1SECRET0",
    name: "secret",
    is_group: true,
    is_private: true,
    is_member: true,
    created: 1_700_000_100,
    creator: ME,
    num_members: 3,
  },
  D1: {
    id: "D1ALICE00",
    is_im: true,
    user: ALICE,
    is_member: true,
    created: 1_700_000_200,
  },
  notMember: {
    id: "C9OTHER00",
    name: "random",
    is_channel: true,
    is_private: false,
    is_member: false,
    created: 1_700_000_300,
  },
};

export const generalMessages = {
  join: {
    type: "message",
    subtype: "channel_join",
    user: BOB,
    text: "<@UBOB00001> has joined the channel",
    ts: TS.join,
  },
  root: {
    type: "message",
    user: ALICE,
    // biome-ignore lint/security/noSecrets: Slack mrkdwn fixture text, not a credential.
    text: "Release plan for <@UBOB00001> in <#C1GENERAL|general>",
    ts: TS.root,
    thread_ts: TS.root,
    reply_count: 2,
    latest_reply: TS.reply2,
    reactions: [{ name: "+1", count: 1, users: [BOB] }],
  },
  reply1: {
    type: "message",
    user: BOB,
    text: "looks good",
    ts: TS.reply1,
    thread_ts: TS.root,
  },
  reply2: {
    type: "message",
    user: ALICE,
    text: "also here",
    subtype: "thread_broadcast",
    ts: TS.reply2,
    thread_ts: TS.root,
  },
  plain: {
    type: "message",
    user: BOB,
    text: "lunch? &amp; coffee",
    ts: TS.plain,
    edited: { user: BOB, ts: T(86_400 - 30, "000000") },
  },
  topic: {
    type: "message",
    subtype: "channel_topic",
    user: ALICE,
    text: "<@UALICE01> set the channel topic: Shipping",
    topic: "Shipping",
    ts: TS.topic,
  },
};

export const dmMessage = {
  type: "message",
  user: ALICE,
  text: "ping",
  ts: TS.dm,
  files: [
    {
      id: "F0001",
      name: "plan.pdf",
      mimetype: "application/pdf",
      size: 2048,
      url_private_download: "https://files.slack.test/F0001/plan.pdf",
    },
  ],
};
