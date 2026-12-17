import { describe, expect, it } from "vitest";
import { idsForServer } from "./ids.js";
import {
  dmCounterpartId,
  mapSystemPost,
  mentionedUsernames,
  postBodyText,
  renderText,
} from "./mapping.js";
import type { MmChannel, MmPost, MmUser } from "./mmSchemas.js";

const ids = idsForServer("acme");
const user = (
  id: string,
  username: string,
  extra: Partial<MmUser> = {},
): MmUser => ({
  id,
  username,
  nickname: "",
  first_name: "",
  last_name: "",
  is_bot: false,
  delete_at: 0,
  ...extra,
});
const alice = user("u_a", "alice", { first_name: "Alice", last_name: "Lee" });
const lookups = {
  userByUsername: (name: string) => (name === "alice" ? alice : undefined),
  channelDisplayName: (name: string) =>
    name === "town-square" ? "Town Square" : undefined,
};
const post = (overrides: Partial<MmPost>): MmPost => ({
  id: "p",
  create_at: 1,
  update_at: 1,
  edit_at: 0,
  delete_at: 0,
  user_id: "u_x",
  channel_id: "c",
  root_id: "",
  original_id: "",
  message: "",
  type: "",
  props: {},
  file_ids: [],
  metadata: { reactions: [], files: [] },
  ...overrides,
});
const channel = (overrides: Partial<MmChannel> = {}): MmChannel => ({
  id: "c",
  team_id: "t",
  type: "O",
  display_name: "Town",
  name: "town",
  header: "",
  delete_at: 0,
  last_post_at: 0,
  ...overrides,
});

describe("mentions", () => {
  it("finds usernames, skips @channel/@here/@all, e-mail addresses and repeats", () => {
    expect(
      mentionedUsernames("hi @Alice, @here and bob@x.io, @alice again @bob."),
    ).toEqual(["alice", "bob"]);
  });

  it("renders known users by display name and leaves unknown ones literal", () => {
    expect(
      renderText("ping @alice and @ghost, in ~town-square", lookups, ids),
    ).toEqual({
      text: "ping @Alice Lee and @ghost, in #Town Square",
      mentions: ["mattermost:user:acme~u_a"],
    });
  });
});

describe("postBodyText", () => {
  it("adds integration attachment text when the message is empty", () => {
    const body = postBodyText(
      post({
        message: "",
        props: {
          attachments: [
            { title: "Build", text: "passed", fallback: "Build: passed" },
          ],
        },
      }),
    );
    expect(body).toBe("Build\npassed");
  });
  it("falls back to `fallback` when it is all there is", () => {
    expect(
      postBodyText(
        post({ props: { attachments: [{ fallback: "only this" }] } }),
      ),
    ).toBe("only this");
  });
});

describe("dmCounterpartId", () => {
  it("picks the other user, or me for a DM with oneself", () => {
    expect(
      dmCounterpartId(channel({ type: "D", name: "u_a__u_me" }), "u_me"),
    ).toBe("u_a");
    expect(
      dmCounterpartId(channel({ type: "D", name: "u_me__u_a" }), "u_me"),
    ).toBe("u_a");
    expect(
      dmCounterpartId(channel({ type: "D", name: "u_me__u_me" }), "u_me"),
    ).toBe("u_me");
  });
});

describe("mapSystemPost", () => {
  it("maps a remove post to the removed user, not the remover", () => {
    const { message, state } = mapSystemPost(
      post({
        user_id: "u_admin",
        type: "system_remove_from_channel",
        props: { removedUserId: "u_gone" },
      }),
      channel(),
      ids,
    );
    expect(message.action).toEqual({
      action: "participant_removed",
      participantId: "mattermost:user:acme~u_gone",
    });
    expect(message.senderId).toBe("mattermost:user:acme~u_admin");
    expect(state).toMatchObject({
      kind: "group",
      changeType: "participant_removed",
    });
  });

  it("a header change on a channel is a topic patch, clearing it when emptied", () => {
    const { state } = mapSystemPost(
      post({ type: "system_header_change", props: { new_header: "" } }),
      channel(),
      ids,
    );
    expect(state).toEqual({ kind: "channel", changes: { topic: null } });
  });

  it("a rename on a group chat is group.changed, not channel.changed", () => {
    const { state } = mapSystemPost(
      post({
        type: "system_displayname_change",
        props: { new_displayname: "new" },
      }),
      channel({ type: "G" }),
      ids,
    );
    expect(state).toMatchObject({
      kind: "group",
      changeType: "name_changed",
      details: { name: "new" },
    });
  });

  it("an unnamed system type carries its platform type and no state change", () => {
    const { message, state } = mapSystemPost(
      post({ type: "system_purpose_change" }),
      channel(),
      ids,
    );
    expect(message.action).toEqual({
      action: "other",
      platformType: "system_purpose_change",
    });
    expect(state).toBeNull();
  });

  it("archive and restore flip archived", () => {
    expect(
      mapSystemPost(post({ type: "system_channel_deleted" }), channel(), ids)
        .state,
    ).toEqual({ kind: "channel", changes: { archived: true } });
    expect(
      mapSystemPost(post({ type: "system_channel_restored" }), channel(), ids)
        .state,
    ).toEqual({ kind: "channel", changes: { archived: false } });
  });
});
