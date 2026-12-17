import {
  EVENTS_EXCHANGE,
  routingKeyFor,
  type StandardEvent,
} from "@parole/standard";
import amqp from "amqplib";
import { describe, expect, it, vi } from "vitest";
import { createQueueConsumer } from "./ingestion/queueConsumer.js";

// Manual integration test, deliberately excluded from `pnpm test`/CI (see vitest.config.ts's
// **/*.manual.test.ts exclusion) -- it opens REAL AMQP connections against the
// `docker compose up -d rabbitmq` broker and drives the actual retry/dead-letter topology (SPC-16),
// which queueConsumer.test.ts can only simulate with hand-constructed x-death headers against a
// mocked channel. What this proves that no unit test can: that RabbitMQ's real
// x-dead-letter-exchange / x-message-ttl queue arguments genuinely produce the x-death header shape
// countPriorAttempts() expects, that a real nack(msg, false, false) really does route through the
// retry queue and back, and that a message which keeps failing really does end up in the parking
// queue after 5 real cycles -- there is no way to fast-forward this by forging x-death on publish
// (see the second test's own comment for why). Uses its own uniquely-named queue (NOT
// INGEST_QUEUE), so it never collides with the queue-argument note in AGENTS.md's
// "Architecture: AMQP event flow". Run it directly with:
//   MANUAL_AMQP_URL=amqp://localhost:5672 \
//     pnpm --filter @parole/aggregator exec vitest run src/internal/rabbitmqDeadLetter.manual.test.ts
const AMQP_URL = process.env.MANUAL_AMQP_URL;
const QUEUE_NAME = "manual-dlx-test-queue";

describe.skipIf(!AMQP_URL)(
  "RabbitMQ dead-letter retry cycle (manual, SPC-16)",
  () => {
    it("a real nack-without-requeue routes through the retry queue and redelivers after the TTL", async () => {
      const received: StandardEvent[] = [];
      let failFirst = true;
      const consumer = createQueueConsumer({
        amqpUrl: AMQP_URL as string,
        queueName: QUEUE_NAME,
        onEvent: async (event) => {
          if (failFirst) {
            failFirst = false;
            throw new Error("manual test: forcing one retry cycle");
          }
          received.push(event);
        },
      });
      await consumer.start();

      const connection = await amqp.connect(AMQP_URL as string);
      const channel = await connection.createChannel();
      await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
      const event: StandardEvent = {
        eventId: "manual-dlx-1",
        platform: "imessage",
        occurredAt: new Date().toISOString(),
        type: "typing.started",
        chatId: "imessage:chat:manual-dlx-test" as never,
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

      // The first delivery throws, forcing a nack-without-requeue -> retry queue -> 30s TTL ->
      // automatic redelivery to the main queue. This wait MUST exceed queueConsumer.ts's real,
      // unexported RETRY_DELAY_MS (30_000ms) -- 35s gives a 5s margin for broker scheduling jitter
      // without inflating this already-slow manual test further.
      await vi.waitFor(() => expect(received).toHaveLength(1), {
        timeout: 35_000,
      });
      expect(received[0]).toEqual(event);

      await consumer.stop();
    }, 40_000);

    it("a message that fails every delivery is dead-lettered to the parking queue after 5 real retry cycles", async () => {
      const consumer = createQueueConsumer({
        amqpUrl: AMQP_URL as string,
        queueName: QUEUE_NAME,
        onEvent: async () => {
          throw new Error("manual test: this message must never succeed");
        },
      });
      await consumer.start();

      const connection = await amqp.connect(AMQP_URL as string);
      const channel = await connection.createChannel();
      await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
      const deadQueue = `${QUEUE_NAME}.dead`;

      const event: StandardEvent = {
        eventId: "manual-dlx-2",
        platform: "imessage",
        occurredAt: new Date().toISOString(),
        type: "typing.started",
        chatId: "imessage:chat:manual-dlx-test2" as never,
        participantId: "imessage:handle:manual" as never,
      };

      const parked = new Promise<Buffer>((resolve) => {
        void channel.consume(deadQueue, (msg) => {
          if (msg) {
            channel.ack(msg);
            resolve(msg.content);
          }
        });
      });

      channel.publish(
        EVENTS_EXCHANGE,
        routingKeyFor(event),
        Buffer.from(JSON.stringify(event)),
        { persistent: true },
      );

      // 5 real retry cycles, 30s apart (queueConsumer.ts's real RETRY_DELAY_MS), before the 6th
      // failure gives up and dead-letters. x-death CANNOT be forged via a client publish -- an
      // earlier version of this test tried exactly that (a hand-crafted x-death header on the
      // published message) and it silently failed: confirmed empirically against a real broker
      // that RabbitMQ replaces a client-supplied "x-death" header's array with an EMPTY one on
      // ingest (it's broker-owned, not client-settable), so countPriorAttempts() correctly saw 0
      // prior attempts regardless of what the test published, and the message just took the
      // normal retry path instead of being dead-lettered. The only way to prove the real give-up
      // path is to actually run a message through all 5 cycles. Slow (~2.5-3 minutes), but that's
      // what makes this a genuine end-to-end proof rather than a simulation.
      const parkedContent = await parked;
      expect(JSON.parse(parkedContent.toString())).toEqual(event);

      await channel.close();
      await connection.close();
      await consumer.stop();
    }, 200_000);
  },
);
