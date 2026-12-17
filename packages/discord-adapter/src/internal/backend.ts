import type {
  AdapterCapabilities,
  AttachmentId,
  AttachmentPayload,
} from "@parole/standard";

/**
 * What this process serves. Discord is bridged read-only for now (decision §11 Q5: no send until
 * the aggregator has authentication) and every read is the aggregator's job (the adapter rule), so
 * the HTTP surface is attachments and capabilities; everything else is `NotSupportedError` → 501.
 */
export interface Backend {
  getAttachment: (attachmentId: AttachmentId) => Promise<AttachmentPayload>;
  getCapabilities: () => AdapterCapabilities;
  stop: () => Promise<void>;
}
