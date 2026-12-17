import { OpenAPIHono } from "@hono/zod-openapi";
import { AdapterCapabilities } from "./capabilities.js";
import { HTTP_STATUS } from "./errors.js";
import {
  capabilitiesRoute,
  createThreadRoute,
  ErrorResponse,
  getAttachmentRoute,
  getThreadRoute,
  historyRoute,
  listChatsRoute,
  listThreadsRoute,
  listWorkspacesRoute,
  searchRoute,
  sendRoute,
  threadHistoryRoute,
} from "./operations.js";

const DOCS_ONLY_ERROR = {
  code: "NOT_SUPPORTED",
  platform: "n/a",
  message: "docs only",
};

// Every operation is unsupported by this docs-only manifest: it exists solely so
// buildOpenApiDocument() has a valid response to hand back for the /capabilities route.
const DOCS_ONLY_CAPABILITIES = AdapterCapabilities.parse({
  platform: "n/a",
  operations: {
    send: false,
    listChats: false,
    history: false,
    search: false,
    getAttachment: false,
  },
  events: {
    messageCreated: false,
    messageEdited: false,
    messageDeleted: false,
    reactionAdded: false,
    reactionRemoved: false,
    receiptRead: false,
    receiptDelivered: false,
    typing: false,
    presence: false,
    groupChanged: false,
  },
});

function docsOnlyErrorBody(): ErrorResponse {
  return ErrorResponse.parse(DOCS_ONLY_ERROR);
}

type OpenApiDocument = ReturnType<OpenAPIHono["getOpenAPIDocument"]>;

export function buildOpenApiDocument(): OpenApiDocument {
  const app = new OpenAPIHono();
  app.openapi(sendRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(listChatsRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(historyRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(searchRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(getAttachmentRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(listWorkspacesRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(listThreadsRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(getThreadRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(threadHistoryRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(createThreadRoute, (c) =>
    c.json(docsOnlyErrorBody(), HTTP_STATUS.NOT_IMPLEMENTED),
  );
  app.openapi(capabilitiesRoute, (c) => c.json(DOCS_ONLY_CAPABILITIES));

  return app.getOpenAPIDocument({
    openapi: "3.0.0",
    info: { version: "0.1.0", title: "Open Messaging Standard" },
  });
}
