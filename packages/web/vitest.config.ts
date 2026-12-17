import { configDefaults, defineConfig } from "vitest/config";

// *.manual.test.ts needs a running Postgres, AMQP broker and Chromium: `test:manual` sets VITEST_MANUAL=1.
const includeManual = process.env.VITEST_MANUAL === "1";

export default defineConfig({
  test: {
    environment: "jsdom",
    setupFiles: ["./vitest.setup.ts"],
    exclude: includeManual
      ? [...configDefaults.exclude]
      : [...configDefaults.exclude, "**/*.manual.test.ts"],
  },
});
