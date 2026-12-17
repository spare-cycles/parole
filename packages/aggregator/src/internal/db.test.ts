import { describe, expect, it, vi } from "vitest";

const { mockPool, PoolCtor } = vi.hoisted(() => {
  const mockPool = {
    query: vi.fn(async (_query: unknown, _params?: unknown[]) => ({
      rows: [],
    })),
    end: vi.fn(async () => undefined),
  };
  return { mockPool, PoolCtor: vi.fn(() => mockPool) };
});
// drizzle-orm's node-postgres driver does `import pg from "pg"` then `new pg.Pool(...)` (a
// default import, not the named import the old raw-pg code used) -- the mock factory needs a
// `default` key too, or that default-import binding falls through to the real `pg` package.
vi.mock("pg", () => ({ Pool: PoolCtor, default: { Pool: PoolCtor } }));

const { migrate } = vi.hoisted(() => ({
  migrate: vi.fn(async () => undefined),
}));
vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate }));

const { createDb, runMigrations } = await import("./db.js");

describe("createDb", () => {
  it("$client.end() ends the underlying pool", async () => {
    const db = createDb("postgres://localhost/test");
    await db.$client.end();
    expect(mockPool.end).toHaveBeenCalled();
  });
});

describe("runMigrations", () => {
  it("delegates to drizzle-orm's migrate() with the given folder", async () => {
    const db = createDb("postgres://localhost/test");
    await runMigrations(db, "/abs/path/to/drizzle");
    expect(migrate).toHaveBeenCalledWith(db, {
      migrationsFolder: "/abs/path/to/drizzle",
    });
  });
});
