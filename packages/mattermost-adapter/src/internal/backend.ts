import type {
  AdapterCapabilities,
  AttachmentPayload,
  Chat,
  Workspace,
} from "@parole/standard";

export interface Backend {
  listChats: () => Promise<Chat[]>;
  listWorkspaces: () => Promise<Workspace[]>;
  getAttachment: (attachmentId: string) => Promise<AttachmentPayload>;
  getCapabilities: () => AdapterCapabilities;
  stop: () => Promise<void>;
}
