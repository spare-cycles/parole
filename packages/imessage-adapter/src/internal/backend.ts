import type {
  AdapterCapabilities,
  AttachmentPayload,
  Chat,
  HistoryOptions,
  HistoryPage,
  Message,
  MessageRegular,
  SendMessageRequest,
} from "@parole/standard";

export interface Backend {
  send(request: SendMessageRequest): Promise<MessageRegular>;
  listChats(): Promise<Chat[]>;
  history(chatId: string, options?: HistoryOptions): Promise<HistoryPage>;
  search(query: string, options?: HistoryOptions): Promise<HistoryPage>;
  getAttachment(attachmentId: string): Promise<AttachmentPayload>;
  /**
   * Declared here so /capabilities can be served THROUGH Service like every other route (SPC-52).
   * Left off this interface, server.ts had to carry its own fallback literal — a second, unguarded
   * source of truth for exactly what ImessageBackend.getCapabilities() already returns.
   */
  getCapabilities(): AdapterCapabilities;
  /** Full adapter shutdown — called once, on process exit. */
  stop(): Promise<void>;
}
