import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

// drizzle()'s real return type is `NodePgDatabase<TRelations> & { $client: Pool }` -- letting TS
// infer it from createDb's own body (rather than hand-typing `Db` as a bare `NodePgDatabase`)
// keeps the `$client` property (used for `.end()`ing the pool) in the type, not just at runtime.
export function createDb(connectionString: string) {
  return drizzle(connectionString);
}

export type Db = ReturnType<typeof createDb>;

export async function runMigrations(
  db: Db,
  migrationsFolder: string,
): Promise<void> {
  await migrate(db, { migrationsFolder });
}
