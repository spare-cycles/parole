import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv, { type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildAsyncApiDocument } from "./asyncapi.js";
import { StandardEvent } from "./events.js";
import { makeChatId, makeMessageId, makeParticipantId } from "./ids.js";

function compileEventSchema(): ValidateFunction {
  const doc = buildAsyncApiDocument();
  const ajv = addFormats(new Ajv({ strict: false }));
  return ajv.compile(doc.channels["/events"].subscribe.message.payload);
}

describe("buildAsyncApiDocument", () => {
  it("embeds a message schema generated from StandardEvent", () => {
    const doc = buildAsyncApiDocument();
    expect(doc.channels["/events"].subscribe.message.payload).toBeDefined();
    expect(doc.info.title).toBe("Open Messaging Standard Events");
  });

  it("the generated JSON schema accepts every sample event that the Zod schema accepts", () => {
    const validate = compileEventSchema();

    const chatId = makeChatId("imessage", "42");
    const messageId = makeMessageId("imessage", "guid-1");
    const participantId = makeParticipantId("imessage", "handle", "+1");
    const occurredAt = "2026-07-11T12:00:00.000Z";

    const sample = StandardEvent.parse({
      eventId: "e1",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "connection.status",
      state: "connected",
    });
    expect(validate(sample)).toBe(true);

    const sample2 = StandardEvent.parse({
      eventId: "e2",
      platform: "imessage",
      chatId,
      occurredAt,
      type: "reaction.added",
      messageId,
      participantId,
      reaction: "love",
      reactedAt: occurredAt,
    });
    expect(validate(sample2)).toBe(true);
  });

  it("the generated JSON schema rejects an event with an unknown type", () => {
    const validate = compileEventSchema();

    expect(
      validate({
        eventId: "e3",
        platform: "imessage",
        occurredAt: "2026-07-11T12:00:00.000Z",
        type: "not.a.real.event.type",
      }),
    ).toBe(false);
  });

  it("the committed src/asyncapi.yaml matches the generator's current output", () => {
    const generated = buildAsyncApiDocument();
    const committedPath = fileURLToPath(
      new URL("./asyncapi.yaml", import.meta.url),
    );
    const committed = parse(readFileSync(committedPath, "utf-8"));
    expect(committed).toEqual(generated);
  });
});
