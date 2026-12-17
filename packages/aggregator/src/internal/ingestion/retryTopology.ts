import { EVENTS_EXCHANGE, RETRY_EXCHANGE } from "@parole/standard";
import type { ConsumeMessage, XDeath } from "amqplib";

export interface RetryTopology {
  retryExchange: string;
  retryQueue: string;
  deadExchange: string;
  deadQueue: string;
}

// Derives every retry/dead-letter topology name from the main queue's own name, so nothing but
// queueConsumer.ts's existing `options.queueName` needs to be threaded through -- see
// queueConsumer.ts's openSession(). retryExchange is @parole/standard's own RETRY_EXCHANGE, NOT
// derived independently here: it's also the value every INGEST_QUEUE assertQueue call (aggregator
// consumer AND every adapter's publisher) must pass as deadLetterExchange, and AMQP rejects a queue
// redeclare whose arguments don't match what's already there -- see RETRY_EXCHANGE's own comment in
// @parole/standard's amqp.ts (SPC-16). deadExchange and deadQueue stay purely local: nothing outside
// this aggregator ever needs to agree on them.
export function deriveRetryTopology(mainQueueName: string): RetryTopology {
  return {
    retryExchange: RETRY_EXCHANGE,
    retryQueue: `${mainQueueName}.retry`,
    deadExchange: `${EVENTS_EXCHANGE}.dead`,
    deadQueue: `${mainQueueName}.dead`,
  };
}

// How many times this delivery has already been dead-lettered OFF THE MAIN QUEUE specifically
// (reason "rejected") -- NOT the retry queue's own "expired" entry, which increments in lockstep
// but is a distinct {queue, reason} pair. RabbitMQ appends a new x-death array entry, or increments
// an existing one, per distinct (queue, reason) combination a message is dead-lettered through
// (see https://www.rabbitmq.com/docs/dlx#effects) -- so across N retry cycles the array holds (at
// most) two entries, one per queue in the cycle, and this reads the one that means "how many times
// has the main queue given up on this delivery so far".
export function countPriorAttempts(
  headers: ConsumeMessage["properties"]["headers"],
  mainQueueName: string,
): number {
  const entry = headers?.["x-death"]?.find(
    (candidate: XDeath) =>
      candidate.queue === mainQueueName && candidate.reason === "rejected",
  );
  return entry?.count ?? 0;
}
