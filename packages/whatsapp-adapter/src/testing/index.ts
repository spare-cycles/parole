import type { WAMessage } from "baileys";

// biome-ignore lint/style/noRestrictedImports: testing/index.ts is this package's dedicated re-export seam for external consumers that need its internal/ test fixtures.
export type { WhatsAppConnection } from "../internal/socket.js";

export function createFakeWhatsAppConnection() {
  const handlers = new Map<string, ((payload: unknown) => void)[]>();
  const nodeHandlers = new Map<string, ((node: unknown) => void)[]>();
  const connection = {
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    onNode: (event: string, handler: (node: unknown) => void) => {
      const list = nodeHandlers.get(event) ?? [];
      list.push(handler);
      nodeHandlers.set(event, list);
    },
    sendMessage: async (_jid: string, _content: unknown) => {},
    // A fake connection knows nothing about any group's roster; announcing a group chat through it
    // simply lands with no subject and no participants.
    groupMetadata: async (_jid: string) => ({
      subject: undefined,
      participants: [],
    }),
    updateMediaMessage: async (message: WAMessage) => message,
    start: async () => {},
    stop: async () => {},
  };
  return {
    connection,
    emit: (event: string, payload: unknown) => {
      for (const handler of handlers.get(event) ?? []) {
        handler(payload);
      }
    },
    emitNode: (event: string, node: unknown) => {
      for (const handler of nodeHandlers.get(event) ?? []) {
        handler(node);
      }
    },
  };
}
