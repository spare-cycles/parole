import process from "node:process";
import { configDefaults, defineConfig } from "vitest/config";

// *.manual.test.ts files run against a real Discord bot and are excluded from `pnpm test`/CI. A
// config `exclude` beats a CLI filename filter, so `test:manual` sets VITEST_MANUAL=1 to drop the
// glob (see CLAUDE.md, "*.manual.test.ts files are real integration tests").
const includeManual = process.env.VITEST_MANUAL === "1";

export default defineConfig({
  test: {
    exclude: includeManual
      ? [...configDefaults.exclude]
      : [...configDefaults.exclude, "**/*.manual.test.ts"],
  },
});
