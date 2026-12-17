import type { z } from "zod";
import type { RateLimiter, RequestPriority } from "./rateLimiter.js";

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

/**
 * A non-2xx answer from a Mattermost server. `status` drives the mapping to the contract's errors
 * (401 → AuthenticationError, 403/404/400 → ValidationError, anything else → platform failure);
 * `body` is the server's raw error text, kept for the log and never put in a client-facing message.
 */
export class MattermostHttpError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(method: string, path: string, status: number, body: string) {
    super(`Mattermost ${method} ${path} answered ${status}`);
    this.name = "MattermostHttpError";
    this.status = status;
    this.body = body;
  }
}

const HTTP_TOO_MANY_REQUESTS = 429;
const MAX_RATE_LIMIT_RETRIES = 5;

export interface RestRequest {
  method?: "GET" | "POST";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  priority: RequestPriority;
}

/**
 * The one HTTP seam to one Mattermost server: Bearer auth, the per-server token bucket, 429 retry
 * after `X-Ratelimit-Reset`, and Zod parsing of every JSON answer at the boundary.
 */
export class RestTransport {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetch: FetchLike;
  private readonly limiter: RateLimiter;

  constructor(options: {
    baseUrl: string;
    token: string;
    fetch: FetchLike;
    limiter: RateLimiter;
  }) {
    this.baseUrl = options.baseUrl;
    this.token = options.token;
    this.fetch = options.fetch;
    this.limiter = options.limiter;
  }

  async json<S extends z.ZodType>(
    request: RestRequest,
    schema: S,
  ): Promise<z.infer<S>> {
    const response = await this.send(request);
    return schema.parse(await response.json());
  }

  async bytes(
    request: RestRequest,
  ): Promise<{ data: Buffer; contentType: string | null }> {
    const response = await this.send(request);
    return {
      data: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type"),
    };
  }

  private async send(request: RestRequest): Promise<Response> {
    const method = request.method ?? "GET";
    const url = this.url(request);
    for (let attempt = 0; ; attempt++) {
      await this.limiter.acquire(request.priority);
      const response = await this.fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(request.body === undefined
            ? {}
            : { "Content-Type": "application/json" }),
        },
        body:
          request.body === undefined ? undefined : JSON.stringify(request.body),
      });
      this.limiter.observe(response.status, response.headers);
      if (
        response.status === HTTP_TOO_MANY_REQUESTS &&
        attempt < MAX_RATE_LIMIT_RETRIES
      ) {
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        throw new MattermostHttpError(
          method,
          request.path,
          response.status,
          await response.text(),
        );
      }
      return response;
    }
  }

  private url(request: RestRequest): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) {
        params.set(key, String(value));
      }
    }
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return `${this.baseUrl}/api/v4${request.path}${query}`;
  }
}
