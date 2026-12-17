import {
  type AdapterCapabilities,
  type AttachmentPayload,
  type Chat,
  type ChatHistoryOptions,
  type CreateThreadResult,
  type HistoryOptions,
  type HistoryPage,
  type MessageRegular,
  type MessageView,
  parseCreateThreadFormData,
  parseSendMessageFormData,
  requireAttachmentId,
  requireChatId,
  requireThreadId,
  type SearchOptions,
  type StandardEvent,
  type ThreadListOptions,
  type ThreadView,
  type Workspace,
} from "@parole/standard";
import type {
  Backend,
  ListChatsOptions,
  ThreadPage,
  // biome-ignore lint/style/noRestrictedImports: service.ts is the one file in this package allowed to reach into its own internal/ — see the rule's message.
} from "./internal/backend.js";

export class Service {
  private readonly backend: Backend;
  constructor(backend: Backend) {
    this.backend = backend;
  }

  async send(formData: FormData): Promise<MessageRegular> {
    const parsed = await parseSendMessageFormData(formData, "aggregate");
    return this.backend.send(parsed);
  }

  // Nothing to validate — there is no caller input — so this is a bare pass-through. It exists so
  // /capabilities enters the backend the same way every other route does (SPC-50), not because it
  // has work to do.
  getCapabilities(): Promise<AdapterCapabilities> {
    return this.backend.getCapabilities();
  }

  listWorkspaces(): Promise<Workspace[]> {
    return this.backend.listWorkspaces();
  }

  listChats(options?: ListChatsOptions): Promise<Chat[]> {
    return this.backend.listChats(options);
  }

  // async, so a rejected id is a REJECTION rather than a synchronous throw from a
  // Promise-returning method -- `service.history(x).catch(...)` must not blow up in the caller's
  // face before it ever gets a promise to attach to.
  async history(
    chatId: string,
    options?: ChatHistoryOptions,
  ): Promise<HistoryPage<MessageView>> {
    return this.backend.history(requireChatId(chatId, "aggregate"), options);
  }

  search(
    query: string,
    options?: SearchOptions,
  ): Promise<HistoryPage<MessageView>> {
    return this.backend.search(query, options);
  }

  async listThreads(
    chatId: string,
    options?: ThreadListOptions,
  ): Promise<ThreadPage> {
    return this.backend.listThreads(
      requireChatId(chatId, "aggregate"),
      options,
    );
  }

  async getThread(threadId: string): Promise<ThreadView> {
    return this.backend.getThread(requireThreadId(threadId, "aggregate"));
  }

  async threadHistory(
    threadId: string,
    options?: HistoryOptions,
  ): Promise<HistoryPage<MessageView>> {
    return this.backend.threadHistory(
      requireThreadId(threadId, "aggregate"),
      options,
    );
  }

  async createThread(
    chatId: string,
    formData: FormData,
  ): Promise<CreateThreadResult> {
    const parsed = await parseCreateThreadFormData(
      requireChatId(chatId, "aggregate"),
      formData,
      "aggregate",
    );
    return this.backend.createThread(parsed);
  }

  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    return this.backend.getAttachment(
      requireAttachmentId(attachmentId, "aggregate"),
    );
  }

  subscribe(onEvent: (event: StandardEvent) => void): () => void {
    return this.backend.watch(onEvent);
  }

  stop(): Promise<void> {
    return this.backend.stop();
  }
}
