import { existsSync, mkdirSync, rmSync } from "node:fs";
import process from "node:process";
import { DisconnectReason, makeWASocket, useMultiFileAuthState } from "baileys";
import pino from "pino";

// Pairs a WhatsApp session and writes its credentials to an auth dir, so the *.manual.test.ts
// suites (which all require an already-paired session) have something to run against.
//
// This exists because the adapter itself has NO pairing path: Baileys surfaces a QR string on
// `connection.update`, and nothing in this repo renders it. Rather than add a QR renderer, this
// uses Baileys' requestPairingCode (Socket/index.d.ts:245) — an 8-character code you type into the
// phone, no camera involved.
//
//   WHATSAPP_AUTH_DIR=./.wa-auth WHATSAPP_PHONE_NUMBER=33612345678 \
//     pnpm --filter @parole/whatsapp-adapter run pair
//
// Then, on your phone: WhatsApp -> Settings -> Linked Devices -> Link a device ->
// "Link with phone number instead" -> enter the code it prints.
//
// THE RESTART IS NOT AN ERROR, IT IS THE PROTOCOL. Once the phone accepts the code, Baileys' own
// `pair-success` handler saves the credentials and logs "pairing configured successfully, expect to
// restart the connection..." (Socket/socket.js:731) — and then WhatsApp deliberately tears the
// stream down with restartRequired (515). The client is REQUIRED to discard that socket and open a
// fresh one with the newly-saved creds; the first socket never reaches `connection: open` and never
// will. So this script is a loop, not a single connect: an earlier version of it waited forever on
// a socket the server had already killed, and reported a successful pairing as a hang.

const AUTH_DIR = process.env.WHATSAPP_AUTH_DIR;
// International format, digits only — no '+', no spaces, no dashes. e.g. 33612345678
const PHONE_NUMBER = process.env.WHATSAPP_PHONE_NUMBER;
// Silent by default, but never a dead end: set WHATSAPP_PAIR_LOG_LEVEL=debug to see Baileys' own
// view of the handshake (every node in and out). When a pairing fails for a reason the server does
// not spell out, this is the difference between reading the protocol and guessing at it.
const LOG_LEVEL = process.env.WHATSAPP_PAIR_LOG_LEVEL ?? "silent";

// Baileys must have opened its websocket and started the handshake before it can ask the server for
// a pairing code; requesting immediately after makeWASocket() throws. There's no event for "ready to
// request", so a short settle is the accepted approach (it is what Baileys' own example does).
const PAIRING_REQUEST_DELAY_MS = 3000;
// Generous: this window is a human typing a code into a phone.
const PAIR_TIMEOUT_MS = 180_000;
// The post-pairing reconnect is machine-speed — no human in the loop.
const RESTART_TIMEOUT_MS = 40_000;
// Pair -> restart -> open is two sockets. A third is headroom for one transient blip, not a retry
// storm: if we're still not open by then, something is genuinely wrong and looping won't fix it.
const MAX_ATTEMPTS = 3;
const CREDS_FLUSH_MS = 2000;

const say = (line: string): void => console.log(line);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Baileys wraps disconnects in a Boom, whose statusCode carries the real reason. Read through it
// with guards rather than a cast — production .ts files in this repo may not use `as`
// (biome-plugins/no-as-cast.grit), and this mirrors socket.ts's isReconnectableDisconnect.
function statusCodeOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("output" in error)) {
    return undefined;
  }
  const { output } = error;
  if (typeof output !== "object" || output === null) {
    return undefined;
  }
  if (!("statusCode" in output)) {
    return undefined;
  }
  const { statusCode } = output;
  return typeof statusCode === "number" ? statusCode : undefined;
}

// A server-side rejection arrives as a `failure` node, which Baileys turns into
// `new Boom('Connection Failure', { statusCode: reason, data: node.attrs })` (Socket/socket.js:797).
// `data` is WhatsApp's OWN explanation of the refusal, and it is the only thing that says WHY.
// Printing it is the difference between diagnosing this and guessing at it.
function serverDetailOf(error: unknown): string {
  if (typeof error !== "object" || error === null || !("data" in error)) {
    return "<none — no failure node attached>";
  }
  return JSON.stringify(error.data);
}

function requireEnv(name: string, value: string | undefined): string {
  if (!value) {
    say(`ERROR: ${name} is required.`);
    say("");
    // biome-ignore lint/security/noSecrets: a usage example with a dummy phone number, not a secret.
    say("  WHATSAPP_AUTH_DIR=./.wa-auth WHATSAPP_PHONE_NUMBER=33612345678 \\");
    say("    pnpm --filter @parole/whatsapp-adapter run pair");
    process.exit(1);
  }
  return value;
}

function printPairingCode(code: string): void {
  say("");
  say("=========================================");
  say(`  PAIRING CODE:  ${code}`);
  say("=========================================");
  say("");
  say("On your phone:");
  say("  WhatsApp -> Settings -> Linked Devices -> Link a device");
  say('  -> "Link with phone number instead" -> enter the code above');
  say("");
}

// One socket's lifetime. Resolves "open" when the session is live, or "restart" when the server
// asked us to reconnect (which is what a SUCCESSFUL pairing looks like — see the header).
type Outcome = "open" | "restart";

function awaitOutcome(sock: ReturnType<typeof makeWASocket>): Promise<Outcome> {
  return new Promise<Outcome>((resolve, reject) => {
    sock.ev.on("connection.update", (update) => {
      if (update.isNewLogin === true) {
        say("  device linked — server will now ask us to restart the stream.");
      }
      if (update.connection === "open") {
        resolve("open");
        return;
      }
      if (update.connection !== "close") {
        return;
      }
      const error = update.lastDisconnect?.error;
      const code = statusCodeOf(error);
      if (code === DisconnectReason.restartRequired) {
        resolve("restart");
        return;
      }
      // Always print what the SERVER said. Baileys attaches the raw `failure` node attrs to the
      // Boom; without them a 401 is indistinguishable from any other refusal and we are reduced to
      // guessing at the cause — which is exactly how this script's earlier bugs happened.
      say("");
      say(`  closed by server: statusCode=${String(code)}`);
      say(`  server said     : ${serverDetailOf(error)}`);
      say(`  message         : ${String(error?.message)}`);
      reject(
        new Error(
          code === DisconnectReason.loggedOut
            ? "WhatsApp refused the pairing (401). See 'server said' above."
            : `connection closed (statusCode=${String(code)})`,
        ),
      );
    });
  });
}

async function attempt(authDir: string, phoneNumber: string): Promise<Outcome> {
  // Re-read the auth state each attempt: the previous socket's pair-success wrote new credentials,
  // and this is how the fresh socket picks them up.
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: LOG_LEVEL }),
  });
  sock.ev.on("creds.update", saveCreds);

  const needsCode = !sock.authState.creds.registered;
  const outcome = awaitOutcome(sock);

  if (needsCode) {
    await sleep(PAIRING_REQUEST_DELAY_MS);
    printPairingCode(await sock.requestPairingCode(phoneNumber));
    say(`Waiting up to ${PAIR_TIMEOUT_MS / 1000}s for you to enter it...`);
  } else {
    say("  reconnecting with saved credentials...");
  }

  const timeoutMs = needsCode ? PAIR_TIMEOUT_MS : RESTART_TIMEOUT_MS;
  const timeout = sleep(timeoutMs).then((): Outcome => {
    throw new Error(`timed out after ${timeoutMs / 1000}s`);
  });

  try {
    return await Promise.race([outcome, timeout]);
  } finally {
    // Always tear this socket down. On "restart" it is already dead; on "open" we have what we came
    // for (the creds are on disk) and leaving it open would hold the process alive.
    await sock.end(undefined).catch(() => undefined);
  }
}

// An auth dir holding creds with `registered: false` is the wreckage of a pairing that started and
// never finished: it has a noiseKey and a pairingEphemeralKeyPair that were already spent on a code
// the phone never accepted. Requesting a NEW code against that stale ephemeral key is not a fresh
// start, and WhatsApp refuses it. A half-paired dir is worth nothing — the only safe move is to
// throw it away and begin clean. (A dir with registered: true is a real session; never touch it.)
async function clearStalePairing(authDir: string): Promise<void> {
  if (!existsSync(`${authDir}/creds.json`)) {
    return;
  }
  const { state } = await useMultiFileAuthState(authDir);
  if (state.creds.registered) {
    return;
  }
  say("Found a half-finished pairing in the auth dir (registered: false).");
  say("Its ephemeral key is already spent, so reusing it would be refused.");
  say(`Clearing ${authDir} and starting clean.`);
  say("");
  rmSync(authDir, { recursive: true, force: true });
}

async function main(): Promise<void> {
  const authDir = requireEnv("WHATSAPP_AUTH_DIR", AUTH_DIR);
  const phoneNumber = requireEnv("WHATSAPP_PHONE_NUMBER", PHONE_NUMBER);

  await clearStalePairing(authDir);

  if (!existsSync(authDir)) {
    mkdirSync(authDir, { recursive: true });
  }

  for (let i = 1; i <= MAX_ATTEMPTS; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential by definition — each socket exists only because the previous one was torn down by the server.
    const outcome = await attempt(authDir, phoneNumber);
    if (outcome === "open") {
      // The creds.update from this session may still be in flight to disk.
      await sleep(CREDS_FLUSH_MS);
      say("");
      say(`PAIRED. Credentials written to ${authDir}`);
      say("");
      say("Now run the SPC-28 offline-queue experiment:");
      say(`  WHATSAPP_MANUAL_AUTH_DIR=${authDir} \\`);
      say(
        "    pnpm --filter @parole/whatsapp-adapter run test:manual src/internal/offlineQueue.manual.test.ts",
      );
      process.exit(0);
    }
    say(`  restart requested (attempt ${i}/${MAX_ATTEMPTS}) — reconnecting.`);
  }

  say("");
  say(
    `FAILED: still not open after ${MAX_ATTEMPTS} attempts. Delete ${authDir} and try again.`,
  );
  process.exit(1);
}

await main();
