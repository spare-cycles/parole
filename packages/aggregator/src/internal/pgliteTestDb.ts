import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

const MIGRATIONS_DIR = fileURLToPath(
  new URL("../../drizzle/", import.meta.url),
);

/** The migration folders in apply order, each as its statements (drizzle splits on this marker). */
export function migrationStatements(): {
  name: string;
  statements: string[];
}[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => !name.includes("."))
    .sort()
    .map((name) => ({
      name,
      statements: readFileSync(`${MIGRATIONS_DIR}${name}/migration.sql`, "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean),
    }));
}

export interface TestDb {
  /**
   * A real Postgres (PGlite, in-process): foreign keys, CHECK constraints and jsonb all bite,
   * which the unit tests with a mocked `pg` cannot show. Its drizzle driver has a different
   * query-result type than the node-postgres `Db` production code takes, with the same builder
   * surface: a test file bridges the two with one cast (production code may not use `as`).
   */
  db: ReturnType<typeof drizzle>;
  client: PGlite;
}

/** A Postgres with the first `migrations` migrations applied (all of them by default). */
export async function createTestDb(options?: {
  migrations?: number;
}): Promise<TestDb> {
  const client = new PGlite();
  for (const migration of migrationStatements().slice(0, options?.migrations)) {
    for (const statement of migration.statements) {
      // biome-ignore lint/performance/noAwaitInLoops: migrations are order-dependent.
      await client.exec(statement);
    }
  }
  return { db: drizzle({ client }), client };
}
