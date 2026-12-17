import { z } from "@hono/zod-openapi";
import { EVENTS_EXCHANGE } from "./amqp.js";
import { StandardEvent } from "./events.js";

const ASYNCAPI_VERSION = "2.6.0";
const DOCUMENT_VERSION = "0.3.0";

// JSON Schema has no discriminator keyword, so zod renders a discriminated union as a bare
// `oneOf`. AsyncAPI 2.6's Schema Object adds `discriminator` as the property name; this writes it
// next to every `oneOf` that came from a z.discriminatedUnion, so a consumer can dispatch on the
// tag instead of trying every branch.
function addDiscriminator(ctx: {
  zodSchema: z.core.$ZodType;
  jsonSchema: Record<string, unknown>;
}): void {
  const def = ctx.zodSchema._zod.def;
  if (
    def.type === "union" &&
    "discriminator" in def &&
    typeof def.discriminator === "string"
  ) {
    ctx.jsonSchema.discriminator = def.discriminator;
  }
}

export function buildAsyncApiDocument() {
  const eventSchema = z.toJSONSchema(StandardEvent, {
    target: "draft-7",
    override: addDiscriminator,
  });

  return {
    asyncapi: ASYNCAPI_VERSION,
    info: {
      title: "Open Messaging Standard Events",
      version: DOCUMENT_VERSION,
      description:
        "Standard event stream. Adapters publish every event to the openmsg.events AMQP exchange; the aggregator consumes that exchange, persists, and re-serves the same events to clients over WS /events. Adapters do not serve a WS stream.",
    },
    channels: {
      "/events": {
        description:
          'Live event stream served by the AGGREGATOR (not by adapters). Clients may pass last-known cursor state as query params on the WS upgrade request; without one, the stream starts from "now".',
        subscribe: {
          summary: "Receive standard events as they occur",
          message: {
            name: "StandardEvent",
            title: "Standard Event",
            payload: eventSchema,
          },
        },
      },
      [EVENTS_EXCHANGE]: {
        description:
          "Durable event stream over a topic exchange. Routing key is `<platform>.<type>` (see routingKeyFor); bind a queue with `#` for everything or a narrower pattern for a partial subscription. Messages are published persistent (delivery mode 2).",
        bindings: {
          amqp: {
            is: "routingKey",
            exchange: {
              name: EVENTS_EXCHANGE,
              type: "topic",
              durable: true,
            },
          },
        },
        subscribe: {
          summary: "Receive standard events durably via AMQP",
          message: {
            name: "StandardEvent",
            title: "Standard Event",
            payload: eventSchema,
          },
          bindings: {
            amqp: {
              type: "topic",
              // Documentary literal, not a call to routingKeyFor(): its `type` param is typed as
              // one of StandardEvent's real literal union members, so the placeholder string
              // "<type>" isn't assignable there. AsyncAPI 2.6's amqp operation binding has no
              // expression field for the *pattern* anyway, only per-message metadata, so this is
              // a description for a human reader, not machine-enforced — byte-identical output.
              cc: ["<platform>.<type>"],
            },
          },
        },
      },
    },
  };
}
