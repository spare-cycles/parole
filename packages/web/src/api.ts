import {
  AdapterCapabilities,
  type ChatId,
  ChatListResponse,
  ErrorResponse,
  HistoryPageResponse,
  type ThreadId,
  ThreadPageResponse,
  ThreadView,
} from "@parole/standard/contract";
import type { z } from "zod";

export type ApiError =
  | { kind: "network"; message: string }
  | { kind: "server"; status: number; code: string; message: string }
  | { kind: "http"; status: number }
  | { kind: "contract"; path: string; detail: string };

/** Thrown by every client call; `error` says which of the four ways it failed. */
export class ApiFailure extends Error {
  constructor(readonly error: ApiError) {
    super(describeApiError(error));
  }
}

export function describeApiError(error: ApiError): string {
  switch (error.kind) {
    case "network":
      return `Cannot reach the server: ${error.message}`;
    case "server":
      return `The server answered ${error.status} ${error.code}: ${error.message}`;
    case "http":
      return `The server answered HTTP ${error.status} with a body that is not a Parole error`;
    case "contract":
      return `The server sent something outside the Parole standard (${error.path}): ${error.detail}`;
  }
}

export interface PageOptions {
  cursor?: string;
  limit?: number;
}

export interface HistoryOptions extends PageOptions {
  scope?: "all" | "top";
  includeDeleted?: boolean;
}

export interface ParoleClient {
  capabilities(): Promise<AdapterCapabilities>;
  chats(): Promise<ChatListResponse["chats"]>;
  history(
    chatId: ChatId,
    options?: HistoryOptions,
  ): Promise<HistoryPageResponse>;
  threads(chatId: ChatId, options?: PageOptions): Promise<ThreadPageResponse>;
  thread(threadId: ThreadId): Promise<ThreadView>;
  threadHistory(
    threadId: ThreadId,
    options?: PageOptions,
  ): Promise<HistoryPageResponse>;
}

function query(
  params: Record<string, string | number | boolean | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

async function send(fetchImpl: FetchImpl, url: string): Promise<Response> {
  try {
    return await fetchImpl(url, { headers: { accept: "application/json" } });
  } catch (cause) {
    throw new ApiFailure({
      kind: "network",
      message: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

async function readJson(response: Response, path: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new ApiFailure(
      response.ok
        ? { kind: "contract", path, detail: "the body is not JSON" }
        : { kind: "http", status: response.status },
    );
  }
}

function serverError(status: number, body: unknown): ApiError {
  const parsed = ErrorResponse.safeParse(body);
  return parsed.success
    ? {
        kind: "server",
        status,
        code: parsed.data.code,
        message: parsed.data.message,
      }
    : { kind: "http", status };
}

function parseBody<S extends z.ZodType>(
  schema: S,
  body: unknown,
  path: string,
): z.infer<S> {
  const parsed = schema.safeParse(body);
  if (parsed.success) {
    return parsed.data;
  }
  const [issue] = parsed.error.issues;
  throw new ApiFailure({
    kind: "contract",
    path,
    detail: issue
      ? `${issue.path.join(".") || "(root)"}: ${issue.message}`
      : "invalid",
  });
}

/** Any rejection as an ApiError; anything but an ApiFailure is reported as a network failure. */
export function toApiError(cause: unknown): ApiError {
  return cause instanceof ApiFailure
    ? cause.error
    : { kind: "network", message: String(cause) };
}

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export function createClient(
  baseUrl: string,
  fetchImpl: FetchImpl = (url, init) => fetch(url, init),
): ParoleClient {
  async function get<S extends z.ZodType>(
    path: string,
    schema: S,
  ): Promise<z.infer<S>> {
    const response = await send(fetchImpl, `${baseUrl}${path}`);
    const body = await readJson(response, path);
    if (!response.ok) {
      throw new ApiFailure(serverError(response.status, body));
    }
    return parseBody(schema, body, path);
  }

  const segment = encodeURIComponent;
  return {
    capabilities: () => get("/capabilities", AdapterCapabilities),
    chats: async () => (await get("/chats", ChatListResponse)).chats,
    history: (chatId, options = {}) =>
      get(
        `/chats/${segment(chatId)}/history${query({
          cursor: options.cursor,
          limit: options.limit,
          scope: options.scope,
          includeDeleted: options.includeDeleted,
        })}`,
        HistoryPageResponse,
      ),
    threads: (chatId, options = {}) =>
      get(
        `/chats/${segment(chatId)}/threads${query({ cursor: options.cursor, limit: options.limit })}`,
        ThreadPageResponse,
      ),
    thread: (threadId) => get(`/threads/${segment(threadId)}`, ThreadView),
    threadHistory: (threadId, options = {}) =>
      get(
        `/threads/${segment(threadId)}/history${query({ cursor: options.cursor, limit: options.limit })}`,
        HistoryPageResponse,
      ),
  };
}

/** What the server can do, from its capabilities; absent `conversations` means no threads or workspaces. */
export function supports(capabilities: AdapterCapabilities) {
  const operations = capabilities.conversations?.operations;
  return {
    history: capabilities.operations.history,
    listChats: capabilities.operations.listChats,
    threads: operations?.listThreads === true && operations.threadHistory,
    workspaces: operations?.listWorkspaces === true,
  };
}
