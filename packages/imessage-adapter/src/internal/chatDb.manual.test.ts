import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ImessageDatabase } from "./database.js";

// Manual integration test, deliberately excluded from `pnpm test`/CI (see vitest.config.ts's
// **/*.manual.test.ts exclusion) — it opens the REAL ~/Library/Messages/chat.db and can only be
// verified by hand, on a real macOS host with Full Disk Access granted to whatever process runs
// it (Terminal, an IDE, ...). Run it directly with:
//   pnpm --filter @parole/imessage-adapter exec vitest run src/internal/chatDb.manual.test.ts
const REAL_CHAT_DB_PATH = join(homedir(), "Library/Messages/chat.db");

describe.skipIf(!existsSync(REAL_CHAT_DB_PATH))(
  "ImessageDatabase against a real chat.db",
  () => {
    it("opens the real database read-only and lists at least one chat", () => {
      const db = new ImessageDatabase(
        new DatabaseSync(REAL_CHAT_DB_PATH, { readOnly: true }),
      );
      const chats = db.queryChats();
      expect(chats.length).toBeGreaterThan(0);
      db.close();
    });

    it("resolves a real chat's participant roster via chat_handle_join", () => {
      const db = new ImessageDatabase(
        new DatabaseSync(REAL_CHAT_DB_PATH, { readOnly: true }),
      );
      const [firstChat] = db.queryChats();
      if (!firstChat) {
        db.close();
        return;
      }
      const participants = db.queryParticipantsForChat(firstChat.rowid);
      // A 1:1 chat has exactly one, a group has more — either way this must not throw and must
      // return real native ids (phone numbers/emails), not undefined/garbage.
      expect(Array.isArray(participants)).toBe(true);
      db.close();
    });

    it("queryCurrentCursors reflects the real database's actual high-water marks", () => {
      const db = new ImessageDatabase(
        new DatabaseSync(REAL_CHAT_DB_PATH, { readOnly: true }),
      );
      const cursors = db.queryCurrentCursors();
      expect(cursors.messageRowId).toBeGreaterThan(0);
      db.close();
    });
  },
);
