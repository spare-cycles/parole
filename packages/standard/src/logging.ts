// How this codebase writes an error line, in one place. The shape was already the de-facto standard
// -- `createShutdownHandler`'s required `error` config -- but the implementation was copy-pasted
// verbatim into all three services' composition roots, biome-ignores and all.

export type ErrorSink = (message: string, cause?: unknown) => void;

/**
 * The default `ErrorSink`. Two branches rather than `console.error(message, cause)` unconditionally,
 * because passing an explicit `undefined` makes Node print a bare "undefined" after the message.
 */
export const consoleErrorSink: ErrorSink = (message, cause) => {
  if (cause === undefined) {
    // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- this module is the one place allowed to write one.
    console.error(message);
  } else {
    // biome-ignore lint/suspicious/noConsole: deliberate error-visibility sink -- this module is the one place allowed to write one.
    console.error(message, cause);
  }
};
