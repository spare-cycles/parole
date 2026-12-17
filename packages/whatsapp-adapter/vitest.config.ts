import process from "node:process";
import { configDefaults, defineConfig } from "vitest/config";

// *.manual.test.ts files are real integration tests meant to be run by hand against a real,
// already-paired WhatsApp session — see baileys.manual.test.ts. `pnpm test`/CI must not run them,
// hence the exclude glob below.
//
// But it MUST be switchable off, and previously wasn't: a config `exclude` beats a CLI filename
// filter (and CLI `--exclude` appends rather than replaces), so `vitest run <path>.manual.test.ts`
// matched zero test files and ran nothing at all. `pnpm --filter @parole/whatsapp-adapter run
// test:manual` sets VITEST_MANUAL=1 and drops the glob.
const includeManual = process.env.VITEST_MANUAL === "1";

export default defineConfig({
  test: {
    exclude: includeManual
      ? [...configDefaults.exclude]
      : [...configDefaults.exclude, "**/*.manual.test.ts"],
  },
});
