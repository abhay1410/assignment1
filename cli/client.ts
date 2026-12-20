// The typed client for /api/v1. The only module that knows the base URL, the auth header and
// what the API's answers look like; the commands call methods and get typed values or an error.

import { randomUUID } from "node:crypto";
import { readRetryAfter, realTiming, withRetries, type Retry, type Timing } from "./retry.ts";

/** What both kinds of failure can say once the retries are over. */
class RequestError extends Error {
  /** How many times the request was sent. */
  attempts = 1;
  /** True when any attempt may have reached the server and been carried out, although no success came back. */
  mayHaveLanded = false;
}

/** The API answered, and the answer was an error. */
export class ApiError extends RequestError {
  readonly status: number;
  /** The API's stable code, such as "api_key_revoked"; not every error has one. */
  readonly code: string | undefined;
  /** Finds this exact request in the server's logs. */
  readonly requestId: string | undefined;
  /** How long the server asked us to wait, when it did. */
  readonly retryAfterMs: number | undefined;

  constructor(status: number, message: string, code?: string, requestId?: string, retryAfterMs?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfterMs = retryAfterMs;
  }
}

/** No usable answer arrived: no connection, it dropped, or it took too long. */
export class NetworkError extends RequestError {
  /** True when no connection was made, so the server cannot have seen the request. */
  readonly neverConnected: boolean;

  constructor(message: string, cause: unknown, neverConnected: boolean) {
    super(message, { cause });
    this.name = "NetworkError";
    this.neverConnected = neverConnected;
  }
}

export const taskStatuses = ["todo", "in_progress", "done"] as const;
export type TaskStatus = (typeof taskStatuses)[number];

export interface Task {
  id: number;
  title: string;
  description: string | null;
  status: TaskStatus;
  created_at: string;
  remind_at?: string;
  source?: "smart_add";
}

export interface SearchResults {
  query: string;
  /** Best match first. */
  results: (Pick<Task, "id" | "title" | "description" | "status"> & { score: number })[];
  /** Tasks the search could not consider yet, because they are still being indexed. */
  not_embedded: number;
  /** How many of those failed to index and are waiting to be tried again. */
  index_failed: number;
}

export interface KeyUsage {
  id: number;
  name: string;
  key_hint: string;
  total: number;
  days: { date: string; requests: number }[];
}

export interface Usage {
  object: "usage";
  from: string;
  to: string;
  keys: KeyUsage[];
}

export interface ClientOptions {
  /** The site, without a path: https://example.com */
  baseUrl: string;
  key: string;
  /** Generous by default: a sleeping free Render instance takes tens of seconds to answer. */
  timeoutMs?: number;
  timing?: Timing;
  /** Called before each wait, so a program can say why nothing seems to happen. */
  onRetry?: (retry: Retry) => void;
}

export type Client = ReturnType<typeof createClient>;

export function createClient({ baseUrl, key, timeoutMs = 90_000, timing = realTiming, onRetry }: ClientOptions) {
  const request = <T>(method: string, path: string, body?: object, idempotencyKey?: string) =>
    withRetries<T>((mayHaveLanded) => send(method, path, body, idempotencyKey, mayHaveLanded),
      { repeatable: method !== "POST" || idempotencyKey !== undefined, timing, onRetry });

  /** One attempt. */
  async function send<T>(method: string, path: string, body: object | undefined, idempotencyKey: string | undefined, mayHaveLanded: boolean): Promise<T> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${baseUrl}/api/v1${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body: body && JSON.stringify(body),
        redirect: "manual", // the API never redirects, so a redirect means the URL is wrong
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      throw new NetworkError(describeNetworkError(error, baseUrl, timeoutMs), error, connectFailures.has(networkCode(error) ?? ""));
    }
    // A DELETE whose answer was lost finds nothing the second time, because the first one worked.
    if (method === "DELETE" && mayHaveLanded && response.status === 404) return undefined as T;
    if (!response.ok) throw toApiError(response, text, timing.now());
    if (response.status === 204) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError(response.status, `${baseUrl} did not answer with JSON. Is it the tracker's address?`);
    }
  }

  return {
    /** Needs no scope, so it works for any valid key. */
    usage: () => request<Usage>("GET", "/usage"),
    listTasks: (status?: TaskStatus) => request<Task[]>("GET", `/tasks${status ? `?status=${status}` : ""}`),
    /** One key per call, the same on every retry of it: the server adds the task once. */
    addTask: (task: { title: string; description?: string }) => request<Task>("POST", "/tasks", task, randomUUID()),
    updateTask: (id: number, changes: Partial<Pick<Task, "title" | "description" | "status">>) =>
      request<Task>("PATCH", `/tasks/${id}`, changes),
    deleteTask: (id: number) => request<void>("DELETE", `/tasks/${id}`),
    searchTasks: (query: string) => request<SearchResults>("GET", `/tasks/search?${new URLSearchParams({ q: query })}`),
  };
}

/** Reads the API's error body, or makes do when a proxy in front of it answered with a web page. */
function toApiError(response: Response, text: string, now: number) {
  let message = `The server answered ${response.status}.`;
  let code: string | undefined;
  try {
    const { error } = JSON.parse(text);
    if (typeof error?.message === "string") message = error.message;
    if (typeof error?.code === "string") code = error.code;
  } catch { /* not the API's own error: keep the status */ }
  return new ApiError(response.status, message, code, response.headers.get("x-request-id") ?? undefined,
    readRetryAfter(response.headers.get("retry-after"), now));
}

/** Failures from before there was a connection. Any other may have come after the request was read. */
const connectFailures = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);

/** fetch says only "fetch failed"; the useful part (ECONNREFUSED, ENOTFOUND) is in its cause. */
const networkCode = (error: unknown) => ((error as Error)?.cause as { code?: string } | undefined)?.code;

function describeNetworkError(error: unknown, baseUrl: string, timeoutMs: number) {
  if (error instanceof Error && error.name === "TimeoutError") return `${baseUrl} did not answer within ${timeoutMs / 1000} s.`;
  const code = networkCode(error);
  return `Could not reach ${baseUrl}${code ? ` (${code})` : ""}.`;
}
