// The top-level HTTP error handler for every @parole service. Before this module it lived, verbatim
// and three times over, inside each server.ts's createApp() -- and all three copies shared the same
// bug: an unmapped exception was logged NOWHERE. See SPC-45.
//
// Why that was invisible rather than merely untidy: a re-thrown error reaches no other logger.
// Installing ANY onError replaces Hono core's own default handler, which does `console.error(err)`
// (hono-base.js:10-17), and @hono/node-server 2.0.8's fallback is `new Response(null, {status})`
// with no output at all (dist/index.mjs:633). So every unmapped exception -- a bug, an unwrapped
// subprocess failure, a Zod parse failure inside fetchAdapterCapabilities -- surfaced to an operator
// as an opaque empty-body 5xx with zero server-side trace.

import type { Context, ErrorHandler } from "hono";
import { routePath } from "hono/route";
import { httpStatusForError, MessagingError } from "./errors.js";
import { consoleErrorSink, type ErrorSink } from "./logging.js";

export interface HttpErrorHandlerConfig {
  // Prefixes every log line, e.g. "imessage-adapter". Same convention as createShutdownHandler.
  name: string;
  // Injectable so a test can assert on the log without stubbing a global. Defaults to
  // consoleErrorSink -- unlike createShutdownHandler, which requires it: there the sink is one of
  // several wires in a composition root a test drives directly, whereas here defaulting keeps three
  // createApp() call sites free of boilerplate.
  error?: ErrorSink;
}

/**
 * Where the failure happened, as the ROUTE PATTERN (`/attachments/:attachmentId`), never the
 * concrete path.
 *
 * This is a privacy constraint, not a formatting preference. `c.req.path` embeds the branded ids
 * (ids.ts), whose native segment is the platform's own identifier -- for WhatsApp that is the
 * counterparty's phone-number JID, e.g. `/chats/whatsapp:chat:33612345678@s.whatsapp.net/history`.
 * Nothing had ever reached the log from this code path before SPC-45, so writing the concrete path
 * would newly ship phone numbers to stderr and onward to whatever log driver the deployment uses,
 * one line per failure. The pattern answers "which endpoint" just as well.
 *
 * For the same reason the query string is deliberately absent: `/search`'s `q` is user message
 * content. When the input matters for a repro, it is the thrown error's own message and stack --
 * logged alongside this -- that has to carry it.
 *
 * routePath() reads `c.req.routeIndex`, which compose() sets per frame; measured against hono
 * 4.12.29 it resolves to the matched route on every onError re-entry for all six routes here. It
 * returns "" when no route matched, which cannot happen from onError (an unmatched request is the
 * notFound handler's, not this one's) -- the fallback is belt-and-braces.
 */
function describeRoute(c: Context): string {
  return `${c.req.method} ${routePath(c) || "<unmatched>"}`;
}

/**
 * Returns the handler for `app.onError(...)`. Three branches, in order:
 *
 *   1. MessagingError      -> the standard `{code, platform, message}` body at its mapped status.
 *   2. HTTPResponseError   -> its own response, exactly as Hono's stock handler would (hono-base.js
 *                             :11). Installing an onError replaces that handler wholesale, so
 *                             without this branch an HTTPException(429) thrown by any middleware
 *                             (hono's own bodyLimit default, basic-auth, bearer-auth, jwt) would be
 *                             re-thrown and answered as an empty-body 500 -- a deliberate response
 *                             turned into an incident. Verified against hono 4.12.29: the stock
 *                             handler answers 429 "slow down" where a re-throw answers 500 "".
 *   3. anything else       -> LOG, then re-throw unchanged.
 *
 * Only branch 3 logs, and that is a deliberate narrowing of SPC-45's "ideally also log mapped errors
 * at a lower level". Status is not a usable proxy for "server fault" in this codebase, in BOTH
 * directions, which a status-keyed policy gets wrong three ways at once:
 *
 *   * 502 is not always our fault. AggregatorBackend throws SendFailedError -- 502 -- for an
 *     attachment id that simply is not in the table, for an unroutable message platform, and for an
 *     unroutable chatId (aggregatorBackend.ts:248, :267, :292). The aggregator has no auth, so
 *     "log every 5xx" hands any caller an unbounded stderr-spam lever by looping
 *     GET /attachments/<random>. The same condition is a 400 on both adapters, so the same bad
 *     request would be silent on one service and noisy on another.
 *   * 400 is not always the caller's fault. adapterSendError() (aggregatorBackend.ts:70-72) turns a
 *     downstream adapter's 400 into ValidationError("aggregate"), so an SPC-41-class drift in the
 *     aggregator's own multipart re-serialisation -- every send failing -- would be classified as
 *     caller fault and stay silent.
 *   * 501 is not always an advertised refusal. The same function turns an adapter's 501 into
 *     NotSupportedError("aggregate"), which is a delivery failure, not WhatsApp's by-design
 *     listChats/history/search refusal.
 *
 * A mapped error still reaches the caller as a structured body carrying code, platform and message,
 * which is the contract; it is the UNmapped one that reached nobody. Logging mapped errors usefully
 * needs the aggregator's error taxonomy to distinguish locally-raised from proxied failures first --
 * a separate change, tracked rather than guessed at here.
 *
 * The re-throw in branch 3 is deliberate: turning it into a `c.json(...)` would start leaking
 * internal exception text (a SQL error, a filesystem path, a Baileys stack) to unauthenticated
 * callers. The runtime already answers an empty-body 5xx; SPC-45's fix is that it is no longer
 * silent about it.
 */
export function createHttpErrorHandler(
  config: HttpErrorHandlerConfig,
): ErrorHandler {
  const { name, error = consoleErrorSink } = config;

  // One log line per (request, error), and the mechanism is not decoration -- read compose.js before
  // touching it. Hono's compose() wraps every middleware frame in its own try/catch, and each catch
  // calls onError AGAIN as a re-throw unwinds. Measured against hono 4.12.29 + @hono/zod-openapi:
  // GET /attachments/:attachmentId re-enters 3 times, GET /chats/:chatId/history 4, and adding two
  // `app.use("*")` frames to the attachments route makes it 5. (GET /chats and GET /capabilities
  // re-enter only ONCE -- with no validators they take hono-base.js:291's single-handler fast path,
  // which bypasses compose entirely. So a test on those two routes cannot observe this guard at all;
  // httpErrorHandler.test.ts's compose test is what pins it.) Unguarded, one exception writes one
  // identical line per layer and an operator counts five incidents where there was one.
  //
  // Keyed on the (Context, error) PAIR, and each half matters:
  //   * not the error alone -- a handler rejecting with one memoised Error would then log only on
  //     the first request it ever failed.
  //   * not the Context alone -- a second, DIFFERENT error later in the same request (an app.use()
  //     frame that throws after `await next()` returned an error response) is the one that decides
  //     what the client actually gets, and it would be dropped unlogged.
  // Per handler instance rather than module-level, so two handlers that see the same Context (hono's
  // route() runs a mounted sub-app's own errorHandler against the parent's Context, hono-base.js
  // :111-119) cannot silence each other.
  const logged = new WeakMap<Context, Set<unknown>>();

  const logOnce = (c: Context, err: unknown, message: string): void => {
    let errs = logged.get(c);
    if (errs === undefined) {
      errs = new Set();
      logged.set(c, errs);
    }
    if (errs.has(err)) {
      return;
    }
    errs.add(err);
    try {
      error(message, err);
    } catch {
      // A logger that throws must not become the request's outcome. Without this, the sink's own
      // failure (a structured logger hitting EPIPE on a closed stderr, a serialiser throwing)
      // unwinds INSTEAD of `err` -- discarding the real exception entirely and leaving nothing
      // logged either, which is strictly worse than the pre-SPC-45 behaviour it replaced. Nowhere
      // useful to report this; the re-throw below is what still reports the actual failure.
    }
  };

  return (err, c) => {
    if (err instanceof MessagingError) {
      return c.json(
        { code: err.code, platform: err.platform, message: err.message },
        httpStatusForError(err),
      );
    }

    if ("getResponse" in err) {
      const res = err.getResponse();
      return c.newResponse(res.body, res);
    }

    // No status is asserted here on purpose. The runtime picks it, and not always 500:
    // @hono/node-server answers 504 when the error is named "TimeoutError" (dist/index.mjs:633),
    // which @smithy/node-http-handler raises for the S3 socket timeouts behind
    // AggregatorBackend.getAttachment(). A line claiming "responding 500" against a client-observed
    // 504 reads as a different incident -- in the one message added to make this diagnosable.
    logOnce(c, err, `${name}: unhandled error on ${describeRoute(c)}`);
    throw err;
  };
}
