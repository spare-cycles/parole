// The wire contract alone (schemas, ids, routes, error shapes, events), without the server runtime
// (AMQP, hono middleware, shutdown, env). Exported as `@parole/standard/contract` so a browser
// client can bundle it: nothing reachable from here may import a Node built-in or amqplib.
// `contract.test.ts` pins that.
export * from "./capabilities.js";
export * from "./errors.js";
export * from "./events.js";
export * from "./ids.js";
export * from "./message.js";
export * from "./operations.js";
export * from "./pagination.js";
export * from "./sendMessage.js";
