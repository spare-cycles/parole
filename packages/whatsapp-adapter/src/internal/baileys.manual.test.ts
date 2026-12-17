import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createBaileysSocketFactory,
  createWhatsAppConnection,
} from "./socket.js";

// Manual integration test, deliberately excluded from `pnpm test`/CI (see vitest.config.ts's
// **/*.manual.test.ts exclusion) — it opens a REAL Baileys socket against WhatsApp's servers and
// can only be verified by hand, against an auth directory that's already been paired once.
//
// Pair one first (the adapter itself has no pairing path — Baileys surfaces a `qr` string on
// connection.update and nothing here renders it, so there is no QR to scan):
//   WHATSAPP_AUTH_DIR=./.wa-auth WHATSAPP_PHONE_NUMBER=<intl digits> \
//     pnpm --filter @parole/whatsapp-adapter run pair
//
// Then run this with:
//   WHATSAPP_MANUAL_AUTH_DIR=./.wa-auth \
//     pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/baileys.manual.test.ts
const AUTH_DIR = process.env.WHATSAPP_MANUAL_AUTH_DIR;
const CONNECT_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = CONNECT_TIMEOUT_MS + 5_000;

function isConnectionOpenPayload(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "connection" in payload &&
    payload.connection === "open"
  );
}

describe.skipIf(!AUTH_DIR || !existsSync(AUTH_DIR))(
  "WhatsApp connection against a real, paired Baileys session",
  () => {
    it(
      "connects and reaches connection: open",
      async () => {
        const authDir = AUTH_DIR;
        if (!authDir) throw new Error("unreachable: guarded by skipIf above");

        const connection = createWhatsAppConnection(
          createBaileysSocketFactory(authDir),
        );
        let reachedOpen = false;
        const opened = new Promise<void>((resolvePromise) => {
          connection.onEvent("connection.update", (payload) => {
            if (isConnectionOpenPayload(payload)) {
              reachedOpen = true;
              resolvePromise();
            }
          });
        });
        const timeout = new Promise<void>((_resolvePromise, reject) => {
          setTimeout(
            () => reject(new Error("timed out waiting for connection: open")),
            CONNECT_TIMEOUT_MS,
          );
        });

        await connection.start();
        await Promise.race([opened, timeout]);
        expect(reachedOpen).toBe(true);
        await connection.stop();
      },
      TEST_TIMEOUT_MS,
    );
  },
);
