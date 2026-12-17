import { describe, expect, it } from "vitest";
import { renderSlackText } from "./render.js";

const lookups = {
  userName: (id: string) => ({ U1: "Alice", U2: "Bob" })[id],
  channelName: (id: string) => ({ C1: "general" })[id],
};

describe("renderSlackText", () => {
  it("renders user mentions and lists each mentioned user once, in order", () => {
    const out = renderSlackText("hi <@U2> and <@U1>, again <@U2>", lookups);
    expect(out.text).toBe("hi @Bob and @Alice, again @Bob");
    expect(out.mentionedUserIds).toEqual(["U2", "U1"]);
  });

  it("falls back to the id for an unknown user", () => {
    expect(renderSlackText("<@U9>", lookups)).toEqual({
      text: "@U9",
      mentionedUserIds: ["U9"],
    });
  });

  it("renders channel links, broadcasts, links and entities", () => {
    const out = renderSlackText(
      "<#C1|general> <!here> <!subteam^S1|@devs> <https://x.io|site> <https://y.io> 1 &lt; 2 &amp;&amp; ok",
      lookups,
    );
    expect(out.text).toBe("#general @here @devs site https://y.io 1 < 2 && ok");
    expect(out.mentionedUserIds).toEqual([]);
  });

  it("looks a bare channel link up", () => {
    expect(renderSlackText("<#C1>", lookups).text).toBe("#general");
  });
});
