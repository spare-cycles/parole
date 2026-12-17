import { describe, expect, it } from "vitest";
import { EVENTS_EXCHANGE, RETRY_EXCHANGE, routingKeyFor } from "./amqp.js";

describe("EVENTS_EXCHANGE", () => {
  it("is a stable, non-empty exchange name", () => {
    expect(EVENTS_EXCHANGE).toBe("openmsg.events");
  });
});

describe("RETRY_EXCHANGE", () => {
  it("is derived from EVENTS_EXCHANGE, so the two can never drift apart", () => {
    expect(RETRY_EXCHANGE).toBe("openmsg.events.retry");
  });
});

describe("routingKeyFor", () => {
  it("joins platform and type with a dot", () => {
    expect(
      routingKeyFor({ platform: "imessage", type: "message.created" }),
    ).toBe("imessage.message.created");
    expect(
      routingKeyFor({ platform: "whatsapp", type: "reaction.added" }),
    ).toBe("whatsapp.reaction.added");
  });
});
