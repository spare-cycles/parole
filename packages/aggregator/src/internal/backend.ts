import type {
  AdapterCapabilities,
  AttachmentPayload,
  Chat,
  ChatHistoryOptions,
  ChatKind,
  CreateThreadInput,
  CreateThreadResult,
  HistoryOptions,
  HistoryPage,
  MessageRegular,
  MessageView,
  SearchOptions,
  SendMessageRequest,
  StandardEvent,
  Thread,
  ThreadListOptions,
  ThreadView,
  Workspace,
  WorkspaceId,
} from "@parole/standard";

export interface ListChatsOptions {
  workspaceId?: WorkspaceId;
  kind?: ChatKind;
}

export interface ThreadPage {
  threads: Thread[];
  nextCursor?: string;
}

export interface Backend {
  /**
   * The union of what every configured adapter can do.
   *
   * Declared here (SPC-50) so `/capabilities` can be served through `Service` like the other six
   * routes. Before, this was the one operation missing from the contract, which forced `createApp`
   * to take the concrete `AggregatorBackend` alongside the `Service` it is otherwise written
   * against — a second, undocumented server->backend edge that bypassed the validation boundary
   * entirely.
   *
   * Note this is all-or-nothing across adapters on purpose (SPC-49): one unreachable adapter
   * rejects the whole call rather than yielding a partial union that under-reports the fleet.
   */
  getCapabilities(): Promise<AdapterCapabilities>;
  send(request: SendMessageRequest): Promise<MessageRegular>;
  listWorkspaces(): Promise<Workspace[]>;
  listChats(options?: ListChatsOptions): Promise<Chat[]>;
  history(
    chatId: string,
    options?: ChatHistoryOptions,
  ): Promise<HistoryPage<MessageView>>;
  search(
    query: string,
    options?: SearchOptions,
  ): Promise<HistoryPage<MessageView>>;
  listThreads(chatId: string, options?: ThreadListOptions): Promise<ThreadPage>;
  getThread(threadId: string): Promise<ThreadView>;
  threadHistory(
    threadId: string,
    options?: HistoryOptions,
  ): Promise<HistoryPage<MessageView>>;
  createThread(input: CreateThreadInput): Promise<CreateThreadResult>;
  getAttachment(attachmentId: string): Promise<AttachmentPayload>;
  /**
   * Registers a live-event listener; returns a function that unsubscribes just this listener.
   *
   * Live-only, and deliberately takes no resume cursor (SPC-55). It used to accept an
   * `EventCursors` that the sole implementation named `_cursors` and never read, while `/events`
   * parsed and validated the matching query param — so a client handing over a resume token was
   * told its token was accepted and then silently served a live-only stream, losing every event
   * between its cursor and now with nothing to notice. Implementing replay is not a small change:
   * the aggregator persists *state* (chats/messages/reactions/receipts), not an append-only event
   * log, so there is no table to replay a cursor against. Until one exists, `/events` refuses the
   * param outright rather than accepting it as a no-op — see `server.ts`.
   */
  watch(onEvent: (event: StandardEvent) => void): () => void;
  /** Full adapter shutdown — called once, on process exit. */
  stop(): Promise<void>;
}
