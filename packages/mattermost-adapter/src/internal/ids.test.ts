import { ParticipantId, ThreadId } from "@parole/standard";
import { describe, expect, it } from "vitest";
import { idsForServer, parseNativeId } from "./ids.js";

describe("ids", () => {
  const ids = idsForServer("acme");

  it("prefixes every native segment with the server key", () => {
    expect(ids.workspace("t1")).toBe("mattermost:ws:acme~t1");
    expect(ids.chat("c1")).toBe("mattermost:chat:acme~c1");
    expect(ids.thread("p1")).toBe("mattermost:thread:acme~p1");
    expect(ids.message("p1")).toBe("mattermost:msg:acme~p1");
    expect(ids.participant("u1")).toBe("mattermost:user:acme~u1");
    expect(ids.attachment("f1")).toBe("mattermost:att:acme~f1");
  });

  it("a thread id is never a participant id", () => {
    expect(ParticipantId.safeParse(ids.thread("p1")).success).toBe(false);
    expect(ThreadId.safeParse(ids.thread("p1")).success).toBe(true);
  });

  it("splits an id back into server key and native id", () => {
    expect(parseNativeId(ids.attachment("f1"), "att")).toEqual({
      serverKey: "acme",
      id: "f1",
    });
    expect(parseNativeId("whatsapp:att:x", "att")).toBeNull();
    expect(parseNativeId("mattermost:att:nokey", "att")).toBeNull();
    expect(parseNativeId("mattermost:att:acme~", "att")).toBeNull();
  });
});
