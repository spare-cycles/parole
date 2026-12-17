import { MessageType, PermissionFlagsBits } from "discord-api-types/v10";
import { describe, expect, it } from "vitest";
import { mapChatAccess, mapMessage, renderText } from "./mapping.js";
import { computeChannelPermissions, everyoneCanView } from "./permissions.js";
import {
  alice,
  BOT_ROLE_ID,
  forumChannel,
  GUILD_ID,
  message,
  OWNER_ID,
  privateOverwrites,
  roles,
  snowflake,
  textChannel,
} from "./testFixtures.js";

const lookups = {
  channelName: (id: string) => (id === "42" ? "random" : undefined),
  roleName: (id: string) => (id === "7" ? "mods" : undefined),
};
const location = { chatChannelId: "100", threadChannelId: null };

describe("renderText", () => {
  it("renders markup to readable text and collects mentioned users once, in order", () => {
    const bob = { ...alice, id: "901", username: "bob", global_name: null };
    const source = message(snowflake(1), "100", {
      content:
        "<@900000000000000003> and <@!901> and <@900000000000000003> in <#42> cc <@&7> <:party:555> <a:wave:556> </deploy:99> <t:0:R> <#43>",
      mentions: [alice, bob],
    });
    const { text, mentions } = renderText(source, lookups);
    expect(text).toBe(
      "@Alice and @bob and @Alice in #random cc @mods :party: :wave: /deploy 1970-01-01T00:00:00.000Z #43",
    );
    expect(mentions).toEqual(["900000000000000003", "901"]);
  });
});

describe("mapMessage", () => {
  it("keeps a webhook's per-message name under one webhook id", () => {
    const hook = { ...alice, id: "555", username: "GitHub", bot: true };
    const mapped = mapMessage(
      message(snowflake(2), "100", {
        author: hook,
        webhook_id: "555",
        content: "pushed",
      }),
      location,
      lookups,
    );
    expect(mapped).toMatchObject({
      kind: "regular",
      senderId: "discord:webhook:555",
      senderDisplay: { name: "GitHub" },
    });
  });

  it("only links a REPLY, not a forward", () => {
    const reply = message(snowflake(3), "100", {
      type: MessageType.Reply,
      message_reference: { message_id: "77", channel_id: "100" },
    });
    expect(mapMessage(reply, location, lookups)).toMatchObject({
      replyToId: "discord:msg:77",
    });
    const forward = message(snowflake(4), "100", {
      message_reference: { message_id: "77", channel_id: "100", type: 1 },
    });
    expect(mapMessage(forward, location, lookups)).not.toHaveProperty(
      "replyToId",
    );
  });

  it("maps an unnamed system type to action `other`, and a thread starter to nothing", () => {
    const boost = message(snowflake(5), "100", {
      type: MessageType.GuildBoost,
      content: "",
    });
    expect(mapMessage(boost, location, lookups)).toMatchObject({
      kind: "system",
      action: { action: "other", platformType: "GuildBoost" },
      attachments: [],
    });
    const starter = message(snowflake(6), "100", {
      type: MessageType.ThreadStarterMessage,
    });
    expect(mapMessage(starter, location, lookups)).toBeNull();
  });
});

describe("permissions", () => {
  const guild = {
    guildId: GUILD_ID,
    ownerId: OWNER_ID,
    roles: new Map(roles.map((role) => [role.id, role])),
    memberId: "bot",
    memberRoleIds: [BOT_ROLE_ID],
  };

  it("lets a role overwrite re-allow what @everyone's overwrite denied", () => {
    const permissions = computeChannelPermissions(guild, privateOverwrites());
    expect(permissions & PermissionFlagsBits.ViewChannel).toBe(
      PermissionFlagsBits.ViewChannel,
    );
    expect(everyoneCanView(GUILD_ID, guild.roles, privateOverwrites())).toBe(
      false,
    );
    expect(everyoneCanView(GUILD_ID, guild.roles, [])).toBe(true);
  });

  it("gives the owner everything and reports lost access without VIEW_CHANNEL", () => {
    expect(
      computeChannelPermissions({ ...guild, memberId: OWNER_ID }, []),
    ).toBe(~0n);
    const noView = computeChannelPermissions(
      {
        ...guild,
        roles: new Map([[GUILD_ID, { ...roles[0]!, permissions: "0" }]]),
        memberRoleIds: [],
      },
      [],
    );
    expect(
      mapChatAccess(textChannel(), noView, "2026-12-16T00:00:00.000Z"),
    ).toEqual({
      state: "lost",
      since: "2026-12-16T00:00:00.000Z",
    });
  });

  it("a forum takes no plain message even where SEND_MESSAGES is granted, but allows a post", () => {
    const everything = ~0n;
    expect(mapChatAccess(forumChannel, everything, "x")).toMatchObject({
      state: "active",
      canSend: false,
      canCreateThread: true,
    });
  });
});
