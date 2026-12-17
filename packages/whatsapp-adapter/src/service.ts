import {
  type AdapterCapabilities,
  type AttachmentPayload,
  type Chat,
  type HistoryOptions,
  type HistoryPage,
  type MessageRegular,
  NotSupportedError,
  parseSendMessageFormData,
  requireAttachmentId,
  requireChatId,
} from "@parole/standard";
import type {
  Backend,
  // biome-ignore lint/style/noRestrictedImports: service.ts is this package's own designated entry point into its own internal/ directory, per the rule's own message.
} from "./internal/backend.js";

export class Service {
  private readonly backend: Backend;
  constructor(backend: Backend) {
    this.backend = backend;
  }

  async send(formData: FormData): Promise<MessageRegular> {
    const parsed = await parseSendMessageFormData(formData, "whatsapp");
    // conversations.operations.sendToThread is absent (false) for this platform: no threads.
    if (parsed.target.in === "thread") {
      throw new NotSupportedError("whatsapp", "This platform has no threads");
    }
    return this.backend.send(parsed);
  }

  listChats(): Promise<Chat[]> {
    return this.backend.listChats();
  }

  // async, so a rejected id is a REJECTION rather than a synchronous throw from a
  // Promise-returning method -- `service.history(x).catch(...)` must not blow up in the caller's
  // face before it ever gets a promise to attach to.
  async history(
    chatId: string,
    options?: HistoryOptions,
  ): Promise<HistoryPage> {
    return this.backend.history(requireChatId(chatId, "whatsapp"), options);
  }

  search(query: string, options?: HistoryOptions): Promise<HistoryPage> {
    return this.backend.search(query, options);
  }

  async getAttachment(attachmentId: string): Promise<AttachmentPayload> {
    return this.backend.getAttachment(
      requireAttachmentId(attachmentId, "whatsapp"),
    );
  }

  // Nothing to validate — it takes no input. It is here so /capabilities does not have to reach
  // past this class (the process's declared request boundary) the way it did before SPC-52, and so
  // the literal has exactly one owner: WhatsAppBackend.
  getCapabilities(): AdapterCapabilities {
    return this.backend.getCapabilities();
  }

  stop(): Promise<void> {
    return this.backend.stop();
  }
}
