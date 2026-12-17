import process from "node:process";
import { configDefaults, defineConfig } from "vitest/config";

// *.manual.test.ts suites need real infrastructure (a live Postgres/RabbitMQ/MinIO here; a real
// chat.db / paired WhatsApp session in the adapters), so `pnpm test` and CI must not run them —
// hence the exclude glob below.
//
// But it MUST be switchable off, and previously wasn't: a config `exclude` beats a CLI filename
// filter, and CLI `--exclude` *appends* rather than replaces. So the command this repo documented,
// `vitest run src/internal/postgres.manual.test.ts`, matched zero test files and exited without
// running a thing. The manual Postgres suite is the aggregator's only defense against the
// foreign-key stall of SPC-27 — the one bug class a mocked `pg` pool structurally cannot catch,
// since it has no FK constraints to violate. A safety net that cannot be run is not a safety net.
//
// `pnpm --filter @parole/aggregator run test:manual` sets VITEST_MANUAL=1 and drops the glob.
const includeManual = process.env.VITEST_MANUAL === "1";

export default defineConfig({
  test: {
    exclude: includeManual
      ? [...configDefaults.exclude]
      : [...configDefaults.exclude, "**/*.manual.test.ts"],
    // Vitest externalizes node_modules packages by default (loaded via native require/import,
    // untransformed) -- drizzle-orm's own CJS build does `require("pg")` internally
    // (node-postgres/driver.cjs), and that call bypasses vi.mock("pg", ...) entirely unless both
    // packages are inlined here. Without this, a mocked pg.Pool silently never gets constructed;
    // tests that look like they're asserting against the mock actually run against a real,
    // merely-unconnected pg.Pool instead, which fails confusingly, not obviously.
    server: {
      deps: {
        inline: ["pg", "drizzle-orm"],
      },
    },
  },
});
