import { describe, expect, it, vi } from "vitest";
import { adapterRoutes, createTeardown, readEnvConfig } from "./server.js";

function fullEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    DATABASE_URL: "postgres://openmsg:openmsg@localhost:5432/openmsg",
    AMQP_URL: "amqp://localhost",
    S3_BUCKET: "attachments",
    ADAPTER_IMESSAGE_URL: "http://localhost:3000",
    ADAPTER_WHATSAPP_URL: "http://localhost:3001",
    ...overrides,
  };
}

describe("readEnvConfig", () => {
  it("reads the required variables and applies the optional defaults", () => {
    expect(readEnvConfig(fullEnv())).toEqual({
      dbUrl: "postgres://openmsg:openmsg@localhost:5432/openmsg",
      amqpUrl: "amqp://localhost",
      s3Bucket: "attachments",
      s3Region: "us-east-1",
      s3Endpoint: undefined,
      s3ForcePathStyle: false,
      imessageBaseUrl: "http://localhost:3000",
      whatsappBaseUrl: "http://localhost:3001",
      optionalAdapters: [],
      allowedOrigins: [],
      port: 3002,
    });
  });

  it("reads the browser origins allowed by CORS_ALLOWED_ORIGINS", () => {
    const env = readEnvConfig(
      fullEnv({
        CORS_ALLOWED_ORIGINS: "http://localhost:5173, https://parole.example",
      }),
    );
    expect(env.allowedOrigins).toEqual([
      "http://localhost:5173",
      "https://parole.example",
    ]);
  });

  it("routes each optional adapter whose URL is set, and only those", () => {
    const env = readEnvConfig(
      fullEnv({ ADAPTER_DISCORD_URL: "http://localhost:3010" }),
    );
    expect(adapterRoutes(env).map((route) => route.platform)).toEqual([
      "imessage",
      "whatsapp",
      "discord",
    ]);
    expect(adapterRoutes(env)[2]?.baseUrl).toBe("http://localhost:3010");
  });

  it("honours the optional S3 overrides used by MinIO in local dev", () => {
    const env = readEnvConfig(
      fullEnv({
        S3_REGION: "eu-west-3",
        S3_ENDPOINT: "http://localhost:9000",
        S3_FORCE_PATH_STYLE: "true",
      }),
    );
    expect(env.s3Region).toBe("eu-west-3");
    expect(env.s3Endpoint).toBe("http://localhost:9000");
    expect(env.s3ForcePathStyle).toBe(true);
  });

  // The old hand-rolled check threw ONE message naming all five variables, so a missing S3_BUCKET
  // and a missing DATABASE_URL produced byte-identical output. requireEnv names the one that is
  // actually absent -- which is the entire difference between a five-second fix and a bisect.
  it.each([
    "DATABASE_URL",
    "AMQP_URL",
    "S3_BUCKET",
    "ADAPTER_IMESSAGE_URL",
    "ADAPTER_WHATSAPP_URL",
  ])("refuses to boot without %s, and says which one", (name) => {
    expect(() => readEnvConfig(fullEnv({ [name]: undefined }))).toThrow(
      new RegExp(name),
    );
  });
});

describe("createTeardown", () => {
  function fakes() {
    const order: string[] = [];
    const terminate = vi.fn(() => {
      order.push("terminate");
    });
    return {
      consumer: { stop: vi.fn(async () => {}) },
      wss: {
        clients: new Set([{ terminate }, { terminate }]),
        close: vi.fn(() => {
          order.push("wss.close");
        }),
      },
      endPool: vi.fn(async () => {}),
      terminate,
      order,
    };
  }

  // Without this, EVERY aggregator shutdown with a live /events subscriber hangs until the forced
  // exit(1), teardown never running. Measured against the real stack: server.close(cb) did not fire
  // within 3000ms with one subscriber attached. terminate() is the ONLY thing that unblocks it --
  // wss.close() alone still hangs (it waits for clients to leave voluntarily), and
  // server.closeAllConnections() still hangs (Node stops tracking a socket once it is upgraded, so
  // it cannot see the WebSocket at all).
  it("beforeDrain terminates every WebSocket client so the drain can finish", () => {
    const f = fakes();

    createTeardown(f).beforeDrain();

    expect(f.terminate).toHaveBeenCalledTimes(2);
    expect(f.wss.close).toHaveBeenCalledTimes(1);
  });

  // Stop accepting, THEN drain -- so a late upgrade cannot re-hang the shutdown we are in the middle
  // of. (ws answers 503 to an upgrade once close() has moved it out of RUNNING.)
  it("beforeDrain closes the WS server before it terminates the clients", () => {
    const f = fakes();

    createTeardown(f).beforeDrain();

    expect(f.order).toEqual(["wss.close", "terminate", "terminate"]);
  });

  it("stop() stops the consumer before it ends the pool", async () => {
    const order: string[] = [];
    const consumer = {
      stop: vi.fn(async () => {
        order.push("consumer");
      }),
    };
    const endPool = vi.fn(async () => {
      order.push("pool");
    });
    const { stop } = createTeardown({
      consumer,
      wss: { clients: new Set(), close: vi.fn() },
      endPool,
    });

    await stop();

    // Consumer first: it is the only thing still writing to the pool. Ending the pool underneath an
    // in-flight ingest would fail the upsert, and the message would be redelivered anyway -- but it
    // would be redelivered after an error, not after a clean stop.
    expect(order).toEqual(["consumer", "pool"]);
  });

  it("ends the pool even when the consumer's stop() rejects", async () => {
    const endPool = vi.fn(async () => {});
    const { stop } = createTeardown({
      consumer: {
        stop: vi.fn(async () => {
          throw new Error("channel already closed");
        }),
      },
      wss: { clients: new Set(), close: vi.fn() },
      endPool,
    });

    // The rejection still propagates -- the shutdown handler logs it and sets exitCode 1 -- but the
    // pool must not be left open by it. A leaked pool holds Postgres connections open until the
    // server times them out, which on a redeploy loop is how you exhaust max_connections.
    await expect(stop()).rejects.toThrow("channel already closed");
    expect(endPool).toHaveBeenCalledTimes(1);
  });

  // A `finally { await endPool() }` would look right and lose information: if the pool ALSO fails,
  // its rejection silently replaces the consumer's, and the shutdown handler logs the wrong cause --
  // on the single path where that log is the whole reason we set exitCode instead of exiting.
  it("surfaces BOTH errors when the consumer and the pool both fail", async () => {
    const { stop } = createTeardown({
      consumer: {
        stop: vi.fn(async () => {
          throw new Error("channel already closed");
        }),
      },
      wss: { clients: new Set(), close: vi.fn() },
      endPool: vi.fn(async () => {
        throw new Error("pool already ended");
      }),
    });

    await expect(stop()).rejects.toThrow(AggregateError);
    await expect(stop()).rejects.toMatchObject({
      errors: [
        expect.objectContaining({ message: "channel already closed" }),
        expect.objectContaining({ message: "pool already ended" }),
      ],
    });
  });
});
