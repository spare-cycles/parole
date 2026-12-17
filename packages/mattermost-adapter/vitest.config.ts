import process from "node:process";
import { configDefaults, defineConfig } from "vitest/config";

// *.manual.test.ts suites talk to a real Mattermost server (MANUAL_MATTERMOST_URL/TOKEN) and are
// excluded from `pnpm test`/CI. A config `exclude` beats a CLI filename filter, so
// `test:manual` sets VITEST_MANUAL=1 to drop the glob -- see CLAUDE.md's manual-test gotcha.
const includeManual = process.env.VITEST_MANUAL === "1";

export default defineConfig({
  test: {
    exclude: includeManual
      ? [...configDefaults.exclude]
      : [...configDefaults.exclude, "**/*.manual.test.ts"],
  },
});
