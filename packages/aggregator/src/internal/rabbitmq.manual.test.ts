import {
  EVENTS_EXCHANGE,
  routingKeyFor,
  type StandardEvent,
} from "@parole/standard";
import amqp from "amqplib";
import { describe, expect, it, vi } from "vitest";
import { createQueueConsumer } from "./ingestion/queueConsumer.js";

// Manual integration test, deliberately excluded from `pnpm test`/CI (see vitest.config.ts's
// **/*.manual.test.ts exclusion) — it opens a REAL AMQP connection and can only be verified by
// hand, against the `docker compose up -d` RabbitMQ from Task 14. Publishing is done with a
// small inline amqplib call rather than an adapter's internal AmqpPublisher — importing across
// package `internal/` boundaries is forbidden by noRestrictedImports. Run it directly with:
//   MANUAL_AMQP_URL=amqp://localhost:5672 \
//     pnpm --filter @parole/aggregator exec vitest run src/internal/rabbitmq.manual.test.ts
const AMQP_URL = process.env.MANUAL_AMQP_URL;

describe.skipIf(!AMQP_URL)("RabbitMQ (manual)", () => {
  it("a message published to openmsg.events is received by createQueueConsumer", async () => {
    const received: StandardEvent[] = [];
    const consumer = createQueueConsumer({
      amqpUrl: AMQP_URL as string,
      queueName: "manual-test-queue",
      onEvent: async (event) => {
        received.push(event);
      },
    });
    await consumer.start();

    const connection = await amqp.connect(AMQP_URL as string);
    const channel = await connection.createChannel();
    await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
    const event: StandardEvent = {
      eventId: "manual-1",
      platform: "imessage",
      occurredAt: new Date().toISOString(),
      type: "typing.started",
      chatId: "imessage:chat:manual-test" as never,
      participantId: "imessage:handle:manual" as never,
    };
    channel.publish(
      EVENTS_EXCHANGE,
      routingKeyFor(event),
      Buffer.from(JSON.stringify(event)),
      { persistent: true },
    );
    await channel.close();
    await connection.close();

    await vi.waitFor(() => expect(received).toContainEqual(event), {
      timeout: 5000,
    });
    await consumer.stop();
  });
});
