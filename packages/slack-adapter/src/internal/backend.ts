import type { AdapterCapabilities, AttachmentPayload } from "@parole/standard";

export interface Backend {
  getAttachment: (attachmentId: string) => Promise<AttachmentPayload>;
  getCapabilities: () => AdapterCapabilities;
  stop: () => Promise<void>;
}
