/**
 * Test-only helpers for the wire contract, published as `@parole/standard/testing`.
 *
 * A separate entry point rather than a re-export from `index.ts`: nothing here belongs in a
 * production bundle, and a subpath keeps that boundary visible at every import site.
 */

export interface SendFormFields {
  chatId?: string;
  text?: string;
  attachments?: { name: string; type: string; bytes: Uint8Array }[];
}

/**
 * Builds a `POST /messages` multipart body.
 *
 * The field names here ("chatId"/"text"/repeated "attachments") ARE the wire contract that
 * `parseSendMessageFormData` reads and `buildSendMessageFormData` writes. This existed as six
 * byte-identical private copies across five packages' test files (SPC-60), so a contract change
 * had six places to reach and no compiler pointing at any of them.
 *
 * `chatId`/`text` are omitted when `undefined` rather than being set to the string "undefined" —
 * that distinction is exactly what the parser's "must include text and/or an attachment" and
 * missing-chatId branches are tested against.
 */
export function form(fields: SendFormFields): FormData {
  const fd = new FormData();
  if (fields.chatId !== undefined) fd.set("chatId", fields.chatId);
  if (fields.text !== undefined) fd.set("text", fields.text);
  for (const a of fields.attachments ?? []) {
    fd.append("attachments", new File([a.bytes], a.name, { type: a.type }));
  }
  return fd;
}
export * from "./conformance.js";
