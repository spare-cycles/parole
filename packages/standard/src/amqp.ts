import type { StandardEvent } from "./events.js";

export const EVENTS_EXCHANGE = "openmsg.events";

// The durable queue the aggregator consumes from, bound to EVENTS_EXCHANGE with "#".
//
// Part of the contract, not an aggregator implementation detail: a topic exchange DISCARDS messages
// that match no binding, so a publisher that starts before any queue is bound loses every event it
// sends, silently. Publishers therefore assert-and-bind this queue themselves (assertQueue and
// bindQueue are idempotent), which makes delivery independent of process startup order.
//
// "Idempotent" holds only because every asserter passes IDENTICAL arguments: AMQP's queue.declare
// rejects a redeclare whose arguments differ from what's already on the queue with a channel-level
// 406 PRECONDITION_FAILED (https://www.rabbitmq.com/docs/queues -- "the existing queue attributes
// are not the same as those in the declaration"). This is why the queue's dead-letter-exchange
// argument (SPC-16, see RETRY_EXCHANGE below) is declared HERE as a shared constant rather than
// being a private detail of the aggregator's own consumer -- if the aggregator's assertQueue and a
// publisher's assertQueue disagreed on it, whichever one runs SECOND on any given boot would crash
// instead of silently agreeing, defeating the startup-order independence this comment describes.
export const INGEST_QUEUE = "aggregator.openmsg.events";

// The dead-letter-exchange every INGEST_QUEUE assert (publisher AND aggregator consumer) must pass
// as `deadLetterExchange`, per INGEST_QUEUE's own comment above. The exchange itself, its bound
// retry queue, and the further dead-letter "parking" exchange/queue past the retry budget are all
// asserted by the aggregator's own consumer only
// (packages/aggregator/src/internal/ingestion/retryTopology.ts) -- a publisher never needs to touch
// them, since RabbitMQ does not require the target of x-dead-letter-exchange to exist at
// queue-declare time, only by the time a message is actually dead-lettered
// (https://www.rabbitmq.com/docs/dlx -- "does not have to be declared when the queue is declared
// but it should exist by the time messages need to be dead-lettered"), and that can only happen
// once the aggregator's consumer -- the only thing that ever nacks a message on this queue -- is
// already running, which means it has already asserted this exchange before it started consuming.
export const RETRY_EXCHANGE = `${EVENTS_EXCHANGE}.retry`;

export function routingKeyFor(
  event: Pick<StandardEvent, "platform" | "type">,
): string {
  return `${event.platform}.${event.type}`;
}
