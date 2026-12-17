// biome-ignore lint/style/noRestrictedImports: testing/index.ts is this package's dedicated re-export seam for external consumers that need its internal/ test fixtures.
export type { SenderDeps } from "../internal/sender.js";
export {
  createFixtureDb,
  insertChat,
  insertChatHandle,
  insertHandle,
  insertMessage,
  // biome-ignore lint/style/noRestrictedImports: testing/index.ts is this package's dedicated re-export seam for external consumers that need its internal/ test fixtures.
} from "../internal/testFixtureDb.js";
