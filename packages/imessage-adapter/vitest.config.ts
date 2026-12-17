import process from "node:process";
import { configDefaults, defineConfig } from "vitest/config";

// *.manual.test.ts files are real integration tests meant to be run by hand against a real macOS
// host's chat.db — see chatDb.manual.test.ts. `pnpm test`/CI must not run them, hence the exclude
// glob below. Note it is genuinely load-bearing here, NOT belt-and-braces on top of the suite's own
// guard: chatDb.manual.test.ts is `describe.skipIf`-guarded on the *existence* of
// ~/Library/Messages/chat.db, which is true on any macOS dev box — so without the glob the suite
// runs during a plain `pnpm test` and fails on the sandbox's lack of Full Disk Access.
//
// But it MUST be switchable off, and previously wasn't: a config `exclude` beats a CLI filename
// filter (and CLI `--exclude` appends rather than replaces), so `vitest run <path>.manual.test.ts`
// matched zero test files and ran nothing at all. `pnpm --filter @parole/imessage-adapter run
// test:manual` sets VITEST_MANUAL=1 and drops the glob.
const includeManual = process.env.VITEST_MANUAL === "1";

export default defineConfig({
  test: {
    exclude: includeManual
      ? [...configDefaults.exclude]
      : [...configDefaults.exclude, "**/*.manual.test.ts"],
  },
});
