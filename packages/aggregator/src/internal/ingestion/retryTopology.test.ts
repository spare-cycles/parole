import { describe, expect, it } from "vitest";
import { countPriorAttempts, deriveRetryTopology } from "./retryTopology.js";

describe("deriveRetryTopology", () => {
  it("derives retry/dead exchange and queue names from the main queue name", () => {
    expect(deriveRetryTopology("aggregator.openmsg.events")).toEqual({
      retryExchange: "openmsg.events.retry",
      retryQueue: "aggregator.openmsg.events.retry",
      deadExchange: "openmsg.events.dead",
      deadQueue: "aggregator.openmsg.events.dead",
    });
  });

  it("derives distinct queue names, but the same shared exchange names, for a differently-named queue", () => {
    expect(deriveRetryTopology("manual-test-queue")).toEqual({
      retryExchange: "openmsg.events.retry",
      retryQueue: "manual-test-queue.retry",
      deadExchange: "openmsg.events.dead",
      deadQueue: "manual-test-queue.dead",
    });
  });
});

describe("countPriorAttempts", () => {
  const MAIN_QUEUE = "aggregator.openmsg.events";

  it("returns 0 when there are no headers at all", () => {
    expect(countPriorAttempts(undefined, MAIN_QUEUE)).toBe(0);
  });

  it("returns 0 when headers carry no x-death entry", () => {
    expect(countPriorAttempts({}, MAIN_QUEUE)).toBe(0);
  });

  it("returns 0 when x-death has entries for other queues/reasons only", () => {
    expect(
      countPriorAttempts(
        {
          "x-death": [
            {
              count: 3,
              reason: "expired",
              queue: `${MAIN_QUEUE}.retry`,
              exchange: "openmsg.events",
              time: { "!": "timestamp", value: 0 },
              "routing-keys": ["imessage.typing.started"],
            },
          ],
        },
        MAIN_QUEUE,
      ),
    ).toBe(0);
  });

  it("returns the count from the main queue's own 'rejected' x-death entry, not the retry queue's 'expired' entry", () => {
    expect(
      countPriorAttempts(
        {
          "x-death": [
            {
              count: 2,
              reason: "expired",
              queue: `${MAIN_QUEUE}.retry`,
              exchange: "openmsg.events",
              time: { "!": "timestamp", value: 0 },
              "routing-keys": ["imessage.typing.started"],
            },
            {
              count: 3,
              reason: "rejected",
              queue: MAIN_QUEUE,
              exchange: "openmsg.events",
              time: { "!": "timestamp", value: 0 },
              "routing-keys": ["imessage.typing.started"],
            },
          ],
        },
        MAIN_QUEUE,
      ),
    ).toBe(3);
  });
});
