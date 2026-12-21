import { readFile } from "node:fs/promises";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { logger as rootLogger, requestContext, requestIdFrom, type Logger } from "./log.ts";
import { errorRecorder, listErrors } from "./error-log.ts";
import { createMetrics } from "./metrics.ts";
import { checkReadiness } from "./readiness.ts";
import { createAccountStore, createLoginRateLimiter, loginInput, signupInput } from "./accounts.ts";
import {
  addressRateLimitPolicy, chargeAddress, chargeApiKey, chargeShareAddress, chargeShareLink, clientAddress, rateLimitPolicy, type RateLimitPolicy,
} from "./rate-limit.ts";
import {
  createShareLinks, defaultShareSeconds, isShareToken, maxShareSeconds, minShareSeconds, renderSharedTask, sharedPageHeaders,
} from "./share-links.ts";
import { apiScopes, createApiKeyStore, createKeyInput, KeyInputError, type ApiCaller } from "./api-keys.ts";
import { insertOutboxEvent } from "./activity-outbox.ts";
import type { DatabaseRow, SqlValue, TaskDatabase, TaskTransaction } from "./database.ts";
import {
  activityReadTimeoutMs,
  defaultActivityPageSize,
  InvalidCursorError,
  maxActivityPageSize,
  type ActivityInput,
  type ActivityStore,
  type TaskSnapshot,
  withinTimeout,
} from "./activity.ts";
import { EmbeddingUnavailableError, type Embedder } from "./embeddings.ts";
import { createOnce, isIdempotencyKey, type Once } from "./idempotency.ts";
import { searchTasks } from "./semantic-search.ts";
import { createSessionStore } from "./sessions.ts";
import { createTaskListCache, type TaskListQuery } from "./task-list-cache.ts";
import { attachTaskSockets, type TaskChangeAction } from "./task-sockets.ts";
import { maxImportBytes, maxImportTasks, planImport, readImportFile, readJsonUpTo, writeExportFile } from "./task-transfer.ts";
import {
  createSmartAddDraftStore,
  omitRepeatedDescription,
  parsedTaskBatchSchema,
  parsedTaskSchema,
  smartAddInput,
  type TaskParser,
} from "./smart-add.ts";

const maxBodyBytes = 64 * 1024;
const reminderDateTime = z.iso.datetime({ offset: true });
const taskNotFound = { error: "Task not found" };
const invalidStatus = { error: "Status must be todo, in_progress, or done" };
const invalidLogin = { error: "Invalid email or password." };
const loginRequired = { error: "Sign in to continue." };
const maxSearchLength = 500;
const searchUnavailable = {
  error: "Semantic search is unavailable right now because the language model could not be loaded. The rest of the app still works; try again shortly.",
};
const frontendFiles = new Map([
  ["/", { file: "index.html", contentType: "text/html; charset=utf-8" }],
  ["/login", { file: "login.html", contentType: "text/html; charset=utf-8" }],
  ["/signup", { file: "signup.html", contentType: "text/html; charset=utf-8" }],
  ["/api-keys", { file: "keys.html", contentType: "text/html; charset=utf-8" }],
  ["/keys.js", { file: "keys.js", contentType: "text/javascript; charset=utf-8" }],
  ["/auth.js", { file: "auth.js", contentType: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", contentType: "text/css; charset=utf-8" }],
  ["/tracker.js", { file: "tracker.js", contentType: "text/javascript; charset=utf-8" }],
]);

// ---- Route names for logs and metrics ---------------------------------------------------------
// A log line and a metric need the route, not the raw path: "/tasks/:id" rather than one entry
// per task. A path that matches no route is "unmatched", so a scanner trying random URLs cannot
// create an unbounded number of names.
const knownRoutes = new Set([
  ...frontendFiles.keys(), "/ws", "/healthz", "/readyz", "/metrics", "/admin/errors",
  "/auth/signup", "/auth/login", "/auth/me", "/auth/logout", "/activity", "/notifications",
  "/tasks", "/tasks/search", "/tasks/parse", "/tasks/:id", "/tasks/:id/share", "/tasks/shares", "/shared/:token",
  "/tasks/export", "/tasks/import", "/api/v1/tasks/export", "/api/v1/tasks/import",
  "/api/keys", "/api/keys/:id", "/api/keys/:id/rotate", "/api/v1/tasks", "/api/v1/tasks/search", "/api/v1/tasks/:id", "/api/v1/usage",
  "/api/v1/tasks/:id/share", "/api/v1/tasks/shares",
]);

export function routeOf(path: string) {
  // A share link's token is its credential: it must never reach a log line or a metric label.
  if (path.startsWith("/shared/")) return "/shared/:token";
  const route = path.replace(/\/[1-9]\d{0,15}(?=\/|$)/g, "/:id");
  return knownRoutes.has(route) ? route : "unmatched";
}

function isTaskStatus(value: unknown): value is "todo" | "in_progress" | "done" {
  return value === "todo" || value === "in_progress" || value === "done";
}

function readPageNumber(raw: string | null, fallback: number, minimum: number) {
  if (raw === null) {
    return fallback;
  }
  const value = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= minimum ? value : null;
}

// ---- Errors in the public API ---------------------------------------------------------
// The browser UI gets { "error": "text" }. A program needs more: a stable `type` to branch on,
// and a `code` for the cases it can act on (a revoked key, a missing scope). Responses to
// /api/v1 are marked here, and sendJson reshapes their errors, so every task handler shared
// with the UI produces the public format without knowing about it.
const apiResponses = new WeakSet<ServerResponse>();

function apiErrorType(status: number) {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "api_error";
  return "invalid_request_error"; // 400, 405, 409, 413, 415, 422: fix the request and try again
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  if (apiResponses.has(response) && status >= 400 && body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    const { error: message, code } = body as { error: string; code?: string };
    body = { error: { type: apiErrorType(status), ...(code ? { code } : {}), message } };
  }
  // Every error answer names its request, so a person can hand over one string that finds it in
  // the logs (the same id is in the X-Request-Id header of every response).
  const requestId = requestContext.getStore()?.requestId;
  if (status >= 400 && requestId && body && typeof body === "object" && !Array.isArray(body) && "error" in body) {
    body = { ...body, request_id: requestId };
  }
  response.setHeader("Content-Type", "application/json");
  response.statusCode = status;
  response.end(JSON.stringify(body));
}

function sendMethodNotAllowed(response: ServerResponse, allow: string) {
  response.setHeader("Allow", allow);
  sendJson(response, 405, { error: "Method not allowed" });
}

function formatTask({ ai_generated, remind_at, ...task }: Record<string, unknown>) {
  if (typeof remind_at === "string") task.remind_at = remind_at;
  return ai_generated === 1 ? { ...task, source: "smart_add" } : task;
}

/** The copy of a task that goes inside an activity document. */
function taskSnapshot(task: Record<string, unknown>): TaskSnapshot {
  return {
    title: String(task.title),
    description: task.description === null || task.description === undefined ? null : String(task.description),
    status: String(task.status),
    ...(typeof task.remind_at === "string" ? { remind_at: task.remind_at } : {}),
  };
}

/** Which fields a PUT or PATCH asked to change, for the activity feed. */
function changedFields(changes: { title?: unknown; description?: unknown; status?: unknown; remindAt?: unknown }) {
  const fields: string[] = [];
  if (changes.title !== undefined) fields.push("title");
  if (changes.description !== undefined) fields.push("description");
  if (changes.status !== undefined) fields.push("status");
  if (changes.remindAt !== undefined) fields.push("remind_at");
  return fields;
}

function sendTask(response: ServerResponse, task: DatabaseRow | undefined) {
  if (task) {
    sendJson(response, 200, task);
  } else {
    sendJson(response, 404, taskNotFound);
  }
}

function formatCreatedTask(task: DatabaseRow | undefined) {
  if (!task) throw new Error("The database did not return the created task.");
  return formatTask(task);
}

async function readJsonObject(request: IncomingMessage, response: ServerResponse) {
  const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    sendJson(response, 415, { error: "Send the request body as application/json" });
    return;
  }

  const chunks: Buffer[] = [];
  let bodyBytes = 0;
  for await (const chunk of request) {
    bodyBytes += chunk.length;
    if (bodyBytes <= maxBodyBytes) {
      chunks.push(chunk);
    }
  }
  if (bodyBytes > maxBodyBytes) {
    sendJson(response, 413, { error: "Request body exceeds 64 KiB" });
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    sendJson(response, 400, { error: "Request body must be valid JSON" });
    return;
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    sendJson(response, 422, { error: "Request body must be a JSON object" });
    return;
  }

  return body as Record<string, unknown>;
}

function readTaskChanges(body: Record<string, unknown>, response: ServerResponse) {
  const { title, description, status, remind_at } = body;
  if (title !== undefined && (typeof title !== "string" || title.trim() === "")) {
    sendJson(response, 422, { error: "Title must be non-empty text" });
    return;
  }
  if (description !== undefined && description !== null && typeof description !== "string") {
    sendJson(response, 422, { error: "Description must be text or null" });
    return;
  }
  if (title?.includes("\0") || description?.includes("\0")) {
    sendJson(response, 422, { error: "Title and description cannot contain a null character" });
    return;
  }
  if (status !== undefined && !isTaskStatus(status)) {
    sendJson(response, 422, invalidStatus);
    return;
  }

  let remindAt: string | null | undefined;
  if (remind_at === null) {
    remindAt = null;
  } else if (remind_at !== undefined) {
    const parsed = reminderDateTime.safeParse(remind_at);
    const millis = parsed.success ? Date.parse(parsed.data) : NaN;
    const iso = Number.isFinite(millis) ? new Date(millis).toISOString() : "";
    if (!/^\d{4}-/.test(iso)) {
      sendJson(response, 422, { error: "remind_at must be an ISO date and time with a timezone, or null" });
      return;
    }
    remindAt = iso;
  }

  return { title: title?.trim(), description, status, remindAt };
}

function readTaskReplacement(body: Record<string, unknown>, response: ServerResponse) {
  const changes = readTaskChanges(body, response);
  if (!changes) {
    return;
  }
  if (changes.title === undefined) {
    sendJson(response, 422, { error: "Title is required and must be non-empty text" });
    return;
  }

  return {
    title: changes.title,
    description: changes.description ?? null,
    status: changes.status ?? "todo",
    remindAt: changes.remindAt,
  };
}

async function sendParsedTask(
  request: IncomingMessage,
  response: ServerResponse,
  userId: number,
  multiple: boolean,
  drafts: ReturnType<typeof createSmartAddDraftStore>,
  parseTask: TaskParser | undefined,
  log: Logger,
) {
  const body = await readJsonObject(request, response);
  if (!body) {
    return;
  }
  const input = smartAddInput.safeParse(body);
  if (!input.success) {
    sendJson(response, 422, { error: "Provide text between 1 and 2,000 characters." });
    return;
  }
  if (!parseTask) {
    sendJson(response, 503, { error: "Smart Add is missing a Groq API key." });
    return;
  }

  const started = performance.now();
  const signal = AbortSignal.timeout(5000);
  let output: unknown;
  let failed = false;
  try {
    output = await parseTask(input.data.text, signal, multiple);
    signal.throwIfAborted();
  } catch {
    failed = true;
  }
  const duration = Math.round(performance.now() - started);
  response.setHeader("Server-Timing", `groq;dur=${duration}`);
  log.info("Smart Add called Groq", { duration_ms: duration, failed });

  if (failed) {
    if (signal.aborted) {
      sendJson(response, 504, { error: "The AI took too long to respond." });
    } else {
      sendJson(response, 502, { error: "Could not get a response from the AI." });
    }
    return;
  }

  const task = (multiple ? parsedTaskBatchSchema : parsedTaskSchema).safeParse(output);
  if (!task.success) {
    sendJson(response, 502, { error: "The AI returned an invalid task." });
    return;
  }
  const cleaned = "tasks" in task.data
    ? { tasks: task.data.tasks.map(omitRepeatedDescription) }
    : omitRepeatedDescription(task.data);
  const token = drafts.add(userId, "tasks" in cleaned ? cleaned.tasks : [cleaned]);
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Smart-Add-Token", token);
  sendJson(response, 200, cleaned);
}

export function createTaskServer(
  database: TaskDatabase,
  parseTask?: TaskParser,
  secureCookies = false,
  {
    cacheEnabled = true, heartbeatMs, embedder, activity, now = Date.now, trustProxyHops = 0,
    keyRateLimit = rateLimitPolicy, addressRateLimit = addressRateLimitPolicy, log: baseLog = rootLogger, adminToken, maxJobDelaySeconds, publicUrl,
  }: {
    cacheEnabled?: boolean; heartbeatMs?: number; embedder?: Embedder; activity?: ActivityStore;
    /** The clock for API keys (expiry, rate limits). Tests pass their own. */
    now?: () => number;
    /** How many proxies in front of the app append to X-Forwarded-For. 0 (local) ignores the header. */
    trustProxyHops?: number;
    /** The API's rate limits. Only a local load test changes them (see rateLimitPolicyFromEnv). */
    keyRateLimit?: RateLimitPolicy; addressRateLimit?: RateLimitPolicy;
    /** Where logs go. Tests pass one that collects the lines. */
    log?: Logger;
    /** The bearer token for GET /admin/errors. Unset: the endpoint answers 404, as if it did not exist. */
    adminToken?: string;
    /** /readyz reports the worker as behind when a due job has waited longer than this. */
    maxJobDelaySeconds?: number;
    /** The site's address for share links, such as https://example.com. Unset: from the request's Host. */
    publicUrl?: string;
  } = {},
) {
  // This app's errors also go to its database's error_events table (error-log.ts).
  const log = baseLog.child({}, { ownSinks: true });
  const detachErrorLog = log.addErrorSink(errorRecorder(database, log));
  const metrics = createMetrics({ database, activity, now });
  const accounts = createAccountStore(database);
  const apiKeys = createApiKeyStore(database, now, keyRateLimit);
  const shareLinks = createShareLinks(database, now);
  const loginRetryAfter = createLoginRateLimiter();
  const sessions = createSessionStore(database, secureCookies, (sessionHash) => taskSockets.closeSession(sessionHash));
  /** The signed-in user, if any; also noted for this request's log lines. */
  async function currentUser(request: IncomingMessage) {
    const user = await sessions.currentUser(request);
    const context = requestContext.getStore();
    if (context && typeof user?.id === "number") context.userId = user.id;
    return user;
  }
  const drafts = createSmartAddDraftStore();
  const listCache = cacheEnabled ? createTaskListCache() : undefined;
  const taskColumns = "id, title, description, status, created_at, ai_generated, remind_at";
  const listTasks = `
    SELECT ${taskColumns}
    FROM tasks
    WHERE user_id = $1 AND (status = $2 OR CAST($2 AS TEXT) IS NULL)
    ORDER BY id
    LIMIT $3 OFFSET $4
  `;
  const findTask = `
    SELECT ${taskColumns}
    FROM tasks
    WHERE id = CAST($1 AS BIGINT) AND user_id = $2
  `;
  const insertTask = `
    INSERT INTO tasks (user_id, title, description, status, ai_generated, remind_at)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING ${taskColumns}
  `;
  const updateTask = `
    UPDATE tasks
    SET title = $1, description = $2, status = $3,
        remind_at = CASE WHEN $6 = 1 THEN $7 ELSE remind_at END
    WHERE id = CAST($4 AS BIGINT) AND user_id = $5
    RETURNING ${taskColumns}
  `;
  const patchTask = `
    UPDATE tasks
    SET title = COALESCE($1, title),
        description = CASE WHEN $2 = 1 THEN $3 ELSE description END,
        status = COALESCE($4, status),
        remind_at = CASE WHEN $7 = 1 THEN $8 ELSE remind_at END
    WHERE id = CAST($5 AS BIGINT) AND user_id = $6
    RETURNING ${taskColumns}
  `;
  const exportTasks = `SELECT ${taskColumns} FROM tasks WHERE user_id = $1 AND id > $2 ORDER BY id LIMIT $3`;
  /** Rows per INSERT during an import: well inside both databases' limit on parameters. */
  const importBatchSize = 200;
  const deleteTask = `DELETE FROM tasks WHERE id = CAST($1 AS BIGINT) AND user_id = $2 RETURNING ${taskColumns}`;

  function recordTaskChanges(userId: number, action: TaskChangeAction, tasks: DatabaseRow[]) {
    listCache?.invalidate(userId);
    for (const task of tasks) taskSockets.broadcast(userId, action, task);
  }

  /**
   * Puts an activity event in the outbox, inside the task write's own transaction: the task and
   * its event commit together or not at all. The request never talks to MongoDB; the worker
   * copies outbox rows there (activity-relay.ts). Without a configured feed, nothing is queued.
   */
  async function addActivityToOutbox(tx: TaskTransaction, event: ActivityInput) {
    if (!activity) return;
    const { sql, values } = insertOutboxEvent(event, new Date());
    await tx.query(sql, values);
  }

  /** Runs a PUT or PATCH and, if the task was found, queues its "updated" event in the same transaction. */
  function updateWithActivity(userId: number, changes: string[], sql: string, values: SqlValue[]) {
    return database.withTransaction(async (tx) => {
      const [row] = await tx.query(sql, values);
      if (row) await addActivityToOutbox(tx, { action: "updated", userId, taskId: Number(row.id), task: taskSnapshot(formatTask(row)), changes });
      return row;
    });
  }

  /**
   * Who is calling /api/v1. A Bearer key wins when present (a program said exactly who it is);
   * otherwise the session cookie, which means the person themselves, with every scope.
   * Answers 401 itself and returns undefined when neither works.
   */
  async function authenticateApiRequest(request: IncomingMessage, response: ServerResponse): Promise<ApiCaller | undefined> {
    const header = request.headers.authorization;
    let rejection: { error: string; code: string };
    if (header !== undefined) {
      const bearer = /^Bearer ([^\s]+)$/.exec(header);
      const result = bearer ? await apiKeys.authenticate(bearer[1]) : { rejected: "malformed" as const };
      if (!("rejected" in result)) {
        const context = requestContext.getStore();
        if (context) Object.assign(context, { userId: result.userId, keyId: result.keyId });
        return result;
      }
      rejection = {
        malformed: { error: "Send the key as: Authorization: Bearer <your key>.", code: "invalid_authorization_header" },
        invalid: { error: "The API key is not valid.", code: "invalid_api_key" },
        revoked: { error: "This API key has been revoked.", code: "api_key_revoked" },
        expired: { error: "This API key has expired.", code: "api_key_expired" },
      }[result.rejected];
    } else {
      const user = await currentUser(request);
      if (typeof user?.id === "number") return { keyId: undefined, userId: user.id, scopes: apiScopes };
      rejection = { error: "Send an API key: Authorization: Bearer <your key>.", code: "missing_api_key" };
    }
    // The standard way to tell a client which kind of credentials this endpoint wants.
    response.setHeader("WWW-Authenticate", 'Bearer realm="tracker"');
    sendJson(response, 401, rejection);
  }

  /**
   * A one-time hint for setting TRUST_PROXY_HOPS: when the header arrives but is not trusted,
   * log how many entries it had (never the addresses). A request with no X-Forwarded-For of its
   * own gets one entry per proxy in front of the app.
   */
  let forwardedForReported = false;
  function reportForwardedFor(request: IncomingMessage) {
    const header = request.headers["x-forwarded-for"];
    if (forwardedForReported || trustProxyHops > 0 || header === undefined) return;
    forwardedForReported = true;
    const entries = String(header).split(",").filter((part) => part.trim()).length;
    log.info("X-Forwarded-For is ignored. If that request sent none of its own, this is the number of proxies: set TRUST_PROXY_HOPS to it.",
      { forwarded_for_entries: entries });
  }

  // ---- GET /admin/errors: the error table, for the person running the app ----
  // One shared token from the environment (ADMIN_TOKEN), compared in constant time. There are no
  // admin accounts in this app; a token is the smallest thing that keeps the stacks private.
  const adminTokenHash = adminToken ? createHash("sha256").update(adminToken).digest() : undefined;

  function isAdmin(request: IncomingMessage) {
    if (!adminTokenHash) return false;
    const bearer = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
    return timingSafeEqual(createHash("sha256").update(bearer).digest(), adminTokenHash);
  }

  async function sendErrorLog(request: IncomingMessage, response: ServerResponse, target: string) {
    response.setHeader("Cache-Control", "no-store");
    if (!adminTokenHash) {
      sendJson(response, 404, { error: "Route not found" });
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      sendMethodNotAllowed(response, "GET, HEAD");
      return;
    }
    if (!isAdmin(request)) {
      response.setHeader("WWW-Authenticate", 'Bearer realm="tracker-admin"');
      sendJson(response, 401, { error: "Send the admin token: Authorization: Bearer <ADMIN_TOKEN>." });
      return;
    }
    const query = new URLSearchParams(target.split("?")[1] ?? "");
    const nowMs = now();
    const time = (name: string, fallback: number) => {
      const raw = query.get(name);
      if (raw === null) return new Date(fallback).toISOString();
      const parsed = Date.parse(raw);
      return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
    };
    // Default: the last 24 hours. "It broke yesterday" is ?since=<yesterday morning>.
    const since = time("since", nowMs - 86_400_000);
    const until = time("until", nowMs + 60_000);
    const limit = readPageNumber(query.get("limit"), 50, 1);
    const rawUser = query.get("user_id");
    const userId = rawUser === null ? undefined : readPageNumber(rawUser, 0, 1);
    const requestId = query.get("request_id") ?? undefined;
    if (!since || !until || limit === null || limit > 200 || userId === null) {
      sendJson(response, 422, { error: "since and until must be dates, limit 1 to 200, user_id a positive integer." });
      return;
    }
    const errors = await listErrors(database, { since, until, requestId, userId, limit });
    sendJson(response, 200, { since, until, count: errors.length, errors });
  }

  function sendUpdatedTask(response: ServerResponse, userId: number, row: DatabaseRow | undefined) {
    const task = row && formatTask(row);
    if (task) recordTaskChanges(userId, "updated", [task]);
    sendTask(response, task);
  }

  // Every request: an id (the caller's X-Request-Id, or a new one), echoed in the response, and
  // one log line when it is over, with what was asked, the answer and how long it took.
  const server = createServer((request, response) => {
    const context = { requestId: requestIdFrom(request.headers["x-request-id"], randomUUID) };
    response.setHeader("X-Request-Id", context.requestId);
    const started = performance.now();
    const route = routeOf((request.url ?? "").split("?", 1)[0]);
    response.once("close", () => requestContext.run(context, () => {
      const status = response.statusCode;
      metrics.observeRequest(request.method ?? "OTHER", route, status, performance.now() - started);
      log[status >= 500 ? "error" : "info"]("request", {
        method: request.method, route, status, duration_ms: Math.round((performance.now() - started) * 10) / 10,
        ...(response.writableFinished ? {} : { aborted: true }),
      });
    }));
    requestContext.run(context, () => handleRequest(request, response));
  });

  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    try {
      let target = request.url ?? "";
      let path = target.split("?", 1)[0];
      if (path === "/ws") {
        if (request.method !== "GET") {
          sendMethodNotAllowed(response, "GET");
          return;
        }
        response.setHeader("Upgrade", "websocket");
        sendJson(response, 426, { error: "A WebSocket connection is required." });
        return;
      }
      if (path === "/healthz") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        sendJson(response, 200, { ok: true });
        return;
      }
      // Liveness vs readiness: /healthz above says only that this process answers HTTP (restart it
      // if not); /readyz says whether it can do its work (send it traffic or not). See readiness.ts.
      if (path === "/readyz") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        const { httpStatus, ...readiness } = await checkReadiness({ database, activity, now, maxJobDelaySeconds });
        sendJson(response, httpStatus, readiness);
        return;
      }
      if (path === "/metrics") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        // Counts, not people or stacks, but still not for everyone: with ADMIN_TOKEN set (Render),
        // the scraper sends it. Without one (your own machine), /metrics is open.
        if (adminTokenHash && !isAdmin(request)) {
          response.setHeader("WWW-Authenticate", 'Bearer realm="tracker-admin"');
          sendJson(response, 401, { error: "Send the admin token: Authorization: Bearer <ADMIN_TOKEN>." });
          return;
        }
        response.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        response.end(request.method === "HEAD" ? undefined : await metrics.render());
        return;
      }
      if (path === "/admin/errors") {
        await sendErrorLog(request, response, target);
        return;
      }
      if (path.startsWith("/shared/")) {
        await sendSharedTask(request, response, path.slice("/shared/".length));
        return;
      }
      if (path === "/auth/signup" || path === "/auth/login") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "POST") {
          sendMethodNotAllowed(response, "POST");
          return;
        }
        if (path === "/auth/login") {
          // Per caller: behind Render every socket is the proxy's, so use the forwarded address.
          const retryAfter = loginRetryAfter(clientAddress(request, trustProxyHops));
          if (retryAfter > 0) {
            response.setHeader("Retry-After", retryAfter);
            sendJson(response, 429, { error: "Too many login attempts. Try again shortly." });
            return;
          }
        }
        const body = await readJsonObject(request, response);
        if (!body) {
          return;
        }
        if (path === "/auth/login") {
          const input = loginInput.safeParse(body);
          const user = input.success ? await accounts.login(input.data.email, input.data.password) : undefined;
          if (!user) {
            sendJson(response, 401, invalidLogin);
            return;
          }
          await sessions.start(request, response, user.id);
          sendJson(response, 200, user);
          return;
        }

        const input = signupInput.safeParse(body);
        if (!input.success) {
          sendJson(response, 422, { error: "Use a valid email and a password of at least 8 characters and no more than 72 UTF-8 bytes." });
          return;
        }

        const user = await accounts.signup(input.data.email, input.data.password);
        if (!user) {
          sendJson(response, 409, { error: "Email is already registered." });
          return;
        }
        sendJson(response, 201, user);
        return;
      }
      if (path === "/auth/me") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        const user = await currentUser(request);
        if (!user) {
          sendJson(response, 401, loginRequired);
          return;
        }
        sendJson(response, 200, user);
        return;
      }
      if (path === "/auth/logout") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "POST") {
          sendMethodNotAllowed(response, "POST");
          return;
        }
        if (!await sessions.end(request, response)) {
          sendJson(response, 401, loginRequired);
          return;
        }
        response.statusCode = 204;
        response.end();
        return;
      }
      // Managing API keys needs a signed-in person, never another API key: a leaked key
      // must not be able to mint itself fresh ones.
      const keyPath = /^\/api\/keys(?:\/([1-9]\d{0,15})(\/rotate)?)?$/.exec(path);
      if (keyPath) {
        response.setHeader("Cache-Control", "no-store");
        const keyId = keyPath[1] === undefined ? undefined : Number(keyPath[1]);
        const rotating = keyPath[2] !== undefined;
        const allowed = rotating ? "POST" : keyId === undefined ? "GET, HEAD, POST" : "DELETE";
        if (!allowed.split(", ").includes(request.method ?? "")) {
          sendMethodNotAllowed(response, allowed);
          return;
        }
        const user = await currentUser(request);
        if (typeof user?.id !== "number") {
          sendJson(response, 401, { error: "Sign in to manage API keys. API keys cannot manage keys." });
          return;
        }
        if (keyId !== undefined && rotating) {
          const rotated = await apiKeys.rotate(user.id, keyId);
          if (rotated === "not_found") {
            sendJson(response, 404, { error: "API key not found" });
          } else if (rotated === "not_active") {
            sendJson(response, 409, { error: "Only an active key that has not been rotated already can be rotated." });
          } else {
            response.setHeader("Location", `/api/keys/${rotated.id}`);
            sendJson(response, 201, rotated);
          }
          return;
        }
        if (keyId !== undefined) {
          if (!await apiKeys.revoke(user.id, keyId)) {
            sendJson(response, 404, { error: "API key not found" });
            return;
          }
          response.statusCode = 204;
          response.end();
          return;
        }
        if (request.method !== "POST") {
          sendJson(response, 200, await apiKeys.list(user.id));
          return;
        }
        const body = await readJsonObject(request, response);
        if (!body) return;
        const input = createKeyInput.safeParse(body);
        if (!input.success) {
          sendJson(response, 422, {
            error: `Send a name (1 to 100 characters), scopes (one or more of tasks:read, tasks:write) and optionally expires_at (an ISO date and time with a timezone, or null).`,
          });
          return;
        }
        try {
          const created = await apiKeys.create(user.id, input.data);
          response.setHeader("Location", `/api/keys/${created.id}`);
          sendJson(response, 201, created);
        } catch (error) {
          if (!(error instanceof KeyInputError)) throw error;
          sendJson(response, 422, { error: error.message });
        }
        return;
      }

      const frontend = frontendFiles.get(path);
      if (frontend) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }

        if (path === "/" || path === "/api-keys" || path === "/login" || path === "/signup") {
          response.setHeader("Cache-Control", "no-store");
          const signedIn = Boolean(await currentUser(request));
          const forSignedIn = path === "/" || path === "/api-keys";
          if (forSignedIn ? !signedIn : signedIn) {
            response.statusCode = 303;
            response.setHeader("Location", signedIn ? "/" : "/login");
            response.end();
            return;
          }
        }

        const content = await readFile(new URL(`./public/${frontend.file}`, import.meta.url));
        response.setHeader("Content-Type", frontend.contentType);
        response.setHeader("Content-Length", content.length);
        response.end(request.method === "HEAD" ? undefined : content);
        return;
      }

      if (path === "/activity") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        const user = await currentUser(request);
        if (typeof user?.id !== "number") {
          sendJson(response, 401, loginRequired);
          return;
        }
        const query = new URLSearchParams(target.slice(path.length + 1));
        const limit = readPageNumber(query.get("limit"), defaultActivityPageSize, 1);
        if (limit === null) {
          sendJson(response, 422, { error: `limit must be a whole number from 1 to ${maxActivityPageSize}.` });
          return;
        }
        if (!activity) {
          sendJson(response, 503, { error: "The activity feed is not configured on this server." });
          return;
        }
        try {
          // Larger limits are capped at 50 rather than refused.
          // If MongoDB stops answering, say so after a few seconds instead of keeping the page waiting.
          const page = await withinTimeout(
            activity.list(user.id, { before: query.get("before") ?? undefined, limit: Math.min(limit, maxActivityPageSize) }),
            activityReadTimeoutMs,
          );
          sendJson(response, 200, page);
        } catch (error) {
          if (error instanceof InvalidCursorError) {
            sendJson(response, 422, { error: error.message });
            return;
          }
          // MongoDB is unreachable: only the feed is affected.
          log.error("Could not load the activity feed", { error });
          sendJson(response, 503, { error: "The activity feed is unavailable right now. Your tasks are not affected." });
        }
        return;
      }

      if (path === "/notifications") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        const user = await currentUser(request);
        if (typeof user?.id !== "number") {
          sendJson(response, 401, loginRequired);
          return;
        }
        const notifications = await database.query(`
          SELECT job_id AS id, task_id, message, created_at FROM notifications
          WHERE user_id = $1 ORDER BY created_at DESC, job_id DESC`, [user.id]);
        sendJson(response, 200, notifications);
        return;
      }

      // ---- The public API: /api/v1/tasks ----
      // Same tasks, same handlers as the UI's /tasks. What differs is who the caller is (an API
      // key or the session cookie) and what they may do (the key's scopes).
      let apiCaller: ApiCaller | undefined;
      if (path === "/api/v1" || path.startsWith("/api/v1/")) {
        apiResponses.add(response);
        response.setHeader("Cache-Control", "no-store");
        // Day 11's name for it, kept for API clients; same value as X-Request-Id.
        response.setHeader("Request-Id", requestContext.getStore()?.requestId ?? randomUUID());
        const apiPath = path.slice("/api/v1".length);
        if (apiPath !== "/tasks" && apiPath !== "/tasks/search" && apiPath !== "/tasks/shares" && apiPath !== "/usage" &&
          apiPath !== "/tasks/export" && apiPath !== "/tasks/import" &&
          !/^\/tasks\/[1-9]\d*(\/share)?$/.test(apiPath)) {
          sendJson(response, 404, { error: `No such endpoint: ${request.method} ${path}` });
          return;
        }
        // The backstop limit per address, before anything else: it also covers made-up keys.
        reportForwardedFor(request);
        const byAddress = await chargeAddress(database, clientAddress(request, trustProxyHops), now(), addressRateLimit);
        if (!byAddress.allowed) {
          response.setHeader("Retry-After", byAddress.retryAfterSeconds);
          sendJson(response, 429, {
            error: `Too many requests from your network address. Try again in ${byAddress.retryAfterSeconds} s.`,
            code: "ip_rate_limited",
          });
          return;
        }
        apiCaller = await authenticateApiRequest(request, response);
        if (!apiCaller) return;
        // Every request by a key costs a token from that key's bucket, and is counted.
        // (Calls with the session cookie are the person in the browser: no bucket.)
        if (apiCaller.keyId !== undefined) {
          const limit = await chargeApiKey(database, apiCaller.keyId, now(), keyRateLimit);
          response.setHeader("X-RateLimit-Limit", keyRateLimit.capacity);
          response.setHeader("X-RateLimit-Remaining", limit.remaining);
          response.setHeader("X-RateLimit-Reset", limit.resetSeconds);
          if (!limit.allowed) {
            response.setHeader("Retry-After", limit.retryAfterSeconds);
            sendJson(response, 429, {
              error: `Too many requests with this API key. Try again in ${limit.retryAfterSeconds} s.`,
              code: "rate_limited",
            });
            return;
          }
        }
        // Your own usage needs no scope: any working key (or the session) may see its owner's numbers.
        if (apiPath === "/usage") {
          if (request.method !== "GET" && request.method !== "HEAD") {
            sendMethodNotAllowed(response, "GET, HEAD");
            return;
          }
          sendJson(response, 200, await apiKeys.usage(apiCaller.userId));
          return;
        }
        // Least privilege, checked here for every route: reading needs tasks:read, changing needs tasks:write.
        const needed = request.method === "GET" || request.method === "HEAD" ? "tasks:read" : "tasks:write";
        if (!apiCaller.scopes.includes(needed)) {
          sendJson(response, 403, { error: `This API key does not have the ${needed} scope.`, code: "missing_scope" });
          return;
        }
        target = target.slice("/api/v1".length);
        path = apiPath;
      }

      if (path !== "/tasks" && !path.startsWith("/tasks/")) {
        sendJson(response, 404, { error: "Route not found" });
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      const user = apiCaller ? { id: apiCaller.userId } : await currentUser(request);
      if (!user || typeof user.id !== "number") {
        sendJson(response, 401, loginRequired);
        return;
      }
      const userId = user.id;

      if ((request.method === "GET" || request.method === "HEAD") && path === "/tasks") {
        const query = new URLSearchParams(target.slice(path.length + 1));
        const status = query.get("status");
        if (status !== null && !isTaskStatus(status)) {
          sendJson(response, 422, invalidStatus);
          return;
        }

        const limit = readPageNumber(query.get("limit"), Number.MAX_SAFE_INTEGER, 1);
        const offset = readPageNumber(query.get("offset"), 0, 0);
        if (limit === null || offset === null) {
          sendJson(response, 422, { error: "Limit must be a positive integer and offset must be a nonnegative integer" });
          return;
        }

        const parameters: TaskListQuery = [userId, status, limit, offset];
        const load = async () => (await database.query(listTasks, parameters)).map(formatTask);
        const { tasks, cacheStatus } = listCache
          ? await listCache.read(parameters, load)
          : { tasks: await load(), cacheStatus: "MISS" };
        response.setHeader("X-Cache", cacheStatus);
        if (listCache) metrics.observeCache(cacheStatus === "HIT");
        sendJson(response, 200, tasks);
        return;
      }
      if (request.method === "POST" && path === "/tasks") {
        const body = await readJsonObject(request, response);
        if (!body) {
          return;
        }
        if (Object.hasOwn(body, "source")) {
          sendJson(response, 422, { error: "Task source is assigned by the server." });
          return;
        }

        if (Object.hasOwn(body, "smartAddToken")) {
          const { smartAddToken } = body;
          if (typeof smartAddToken !== "string" || Object.keys(body).length !== 1) {
            sendJson(response, 422, { error: "Send only the Smart Add token to save a suggestion." });
            return;
          }
          const tasks = await drafts.save(userId, smartAddToken, async (suggestions) => {
            // All the tasks and ONE event for the whole batch, in one transaction.
            const saved = await database.withTransaction(async (tx) => {
              const created = [];
              for (const task of suggestions) {
                const [row] = await tx.query(insertTask, [userId, task.title, task.description, "todo", 1, null]);
                created.push(formatCreatedTask(row));
              }
              await addActivityToOutbox(tx, {
                action: "smart_add", userId, taskIds: created.map((task) => Number(task.id)), tasks: created.map(taskSnapshot),
              });
              return created;
            });
            recordTaskChanges(userId, "created", saved);
            return saved;
          });
          if (!tasks) {
            sendJson(response, 409, { error: "Smart Add suggestion is unavailable. Request a new suggestion." });
            return;
          }
          if (tasks.length === 1) {
            response.setHeader("Location", `${apiCaller ? "/api/v1" : ""}/tasks/${tasks[0].id}`);
            sendJson(response, 201, tasks[0]);
          } else {
            sendJson(response, 201, { tasks });
          }
          return;
        }

        const input = readTaskReplacement(body, response);
        if (!input) {
          return;
        }

        const idempotencyKey = request.headers["idempotency-key"];
        if (idempotencyKey !== undefined && !(typeof idempotencyKey === "string" && isIdempotencyKey(idempotencyKey))) {
          sendJson(response, 422, { error: "Idempotency-Key must be 1 to 255 visible ASCII characters, such as a UUID.", code: "invalid_idempotency_key" });
          return;
        }

        const result = await database.withTransaction(async (tx): Promise<Once<Record<string, unknown>>> => {
          const create = async () => {
            const [row] = await tx.query(insertTask, [userId, input.title, input.description, input.status, 0, input.remindAt ?? null]);
            const created = formatCreatedTask(row);
            // The event needs the new task's id, which only exists after the INSERT above.
            await addActivityToOutbox(tx, { action: "created", userId, taskId: Number(created.id), task: taskSnapshot(created) });
            return created;
          };
          return idempotencyKey === undefined
            ? { outcome: "created", value: await create() }
            : createOnce(tx, { userId, key: idempotencyKey, request: input, nowMs: now() }, create);
        });
        if (result.outcome === "mismatch") {
          sendJson(response, 422, { error: "This Idempotency-Key was already used for a different request.", code: "idempotency_key_reused" });
          return;
        }
        const task = result.value;
        // A replay changed nothing, so there is nothing to tell the open tabs about.
        if (result.outcome === "created") recordTaskChanges(userId, "created", [task]);
        else response.setHeader("Idempotent-Replayed", "true");
        response.setHeader("Location", `${apiCaller ? "/api/v1" : ""}/tasks/${task.id}`);
        sendJson(response, 201, task);
        return;
      }
      if (path === "/tasks") {
        sendMethodNotAllowed(response, "GET, HEAD, POST");
        return;
      }
      if (path === "/tasks/search") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        const query = new URLSearchParams(target.slice(path.length + 1));
        const text = query.get("q")?.trim() ?? "";
        if (!text || text.length > maxSearchLength) {
          sendJson(response, 422, { error: `q must be between 1 and ${maxSearchLength} characters.` });
          return;
        }
        const limit = readPageNumber(query.get("limit"), 10, 1);
        if (limit === null || limit > 50) {
          sendJson(response, 422, { error: "limit must be a whole number from 1 to 50." });
          return;
        }
        if (!embedder) {
          sendJson(response, 503, searchUnavailable);
          return;
        }
        try {
          sendJson(response, 200, await searchTasks(database, embedder, userId, text, limit));
        } catch (error) {
          if (!(error instanceof EmbeddingUnavailableError)) throw error;
          // The model could not load. Only search is affected; every other route keeps working.
          log.error("Semantic search is unavailable", { error: error.cause ?? error });
          response.setHeader("Retry-After", 30);
          sendJson(response, 503, searchUnavailable);
        }
        return;
      }
      if (path === "/tasks/parse") {
        if (request.method !== "POST") {
          sendMethodNotAllowed(response, "POST");
          return;
        }
        const query = new URLSearchParams(target.slice(path.length + 1));
        const multiple = query.get("multiple");
        if (multiple !== null && multiple !== "true" && multiple !== "false") {
          sendJson(response, 422, { error: "multiple must be true or false." });
          return;
        }
        await sendParsedTask(request, response, userId, multiple === "true", drafts, parseTask, log);
        return;
      }

      if (path === "/tasks/export") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        const query = new URLSearchParams(target.slice(path.length + 1));
        const afterId = readPageNumber(query.get("after_id"), 0, 0);
        if (afterId === null) {
          sendJson(response, 422, { error: "after_id must be a whole number." });
          return;
        }
        // One more row than a file holds, to know whether there is a next file.
        const rows = await database.query(exportTasks, [userId, afterId, maxImportTasks + 1]);
        const exportedAt = new Date(now()).toISOString();
        const file = writeExportFile(rows, exportedAt);
        const name = `tasks-${exportedAt.slice(0, 10)}${afterId ? `-after-${afterId}` : ""}.json`;
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${name}"`,
          "Content-Length": Buffer.byteLength(file.text),
        });
        response.end(request.method === "HEAD" ? undefined : file.text);
        return;
      }
      if (path === "/tasks/import") {
        if (request.method !== "POST") {
          sendMethodNotAllowed(response, "POST");
          return;
        }
        const dryRun = new URLSearchParams(target.slice(path.length + 1)).get("dry_run");
        if (dryRun !== null && dryRun !== "true" && dryRun !== "false") {
          sendJson(response, 422, { error: "dry_run must be true or false." });
          return;
        }
        const upload = await readJsonUpTo(request, maxImportBytes);
        if (!("json" in upload)) {
          if (upload.hangUp) {
            // The client may still be sending. Closing the socket on unread data makes TCP send a
            // reset, and the client can lose this answer. So: answer, then read and throw away
            // whatever still arrives (nothing is kept), and hang up after a few seconds anyway.
            // (Not "Connection: close": Node would close at once, on the unread data.)
            response.once("finish", () => {
              request.resume();
              setTimeout(() => request.destroy(), 5000).unref();
            });
          }
          sendJson(response, upload.status, { error: upload.error, code: upload.code });
          return;
        }
        const file = readImportFile(upload.json, now());
        if ("problem" in file) {
          sendJson(response, file.problem.status, file.problem.body);
          return;
        }
        // All or nothing: the dedupe check and every insert in ONE transaction. If any insert
        // fails, all of them roll back, and the outbox event with them.
        const { plan, created } = await database.withTransaction(async (tx) => {
          // Two imports for one account at once would both see "not there yet" and both insert.
          // Locking the user's row makes the second wait for the first. (SQLite: one writer anyway.)
          if (database.dialect === "postgres") await tx.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
          const plan = planImport(await tx.query("SELECT title, description, created_at FROM tasks WHERE user_id = $1", [userId]), file.tasks);
          const created: Record<string, unknown>[] = [];
          if (dryRun === "true") return { plan, created };
          for (let start = 0; start < plan.toInsert.length; start += importBatchSize) {
            const batch = plan.toInsert.slice(start, start + importBatchSize);
            const values: SqlValue[] = [userId];
            const placeholders = batch.map((task) => {
              const first = values.length + 1;
              values.push(task.title, task.description, task.status, task.ai_generated, task.remind_at, task.created_at);
              return `($1, ${[0, 1, 2, 3, 4, 5].map((offset) => `$${first + offset}`).join(", ")})`;
            });
            const rows = await tx.query(
              `INSERT INTO tasks (user_id, title, description, status, ai_generated, remind_at, created_at)
               VALUES ${placeholders.join(", ")} RETURNING ${taskColumns}`, values);
            created.push(...rows.map(formatTask));
          }
          if (created.length > 0) await addActivityToOutbox(tx, { action: "imported", userId, count: created.length, existing: plan.existing });
          return { plan, created };
        });
        if (created.length > 0) recordTaskChanges(userId, "created", created);
        const counts = { total: file.tasks.length, existing: plan.existing, reminders_dropped: file.remindersDropped };
        sendJson(response, 200, dryRun === "true"
          ? { dry_run: true, ...counts, to_import: plan.toInsert.length }
          : { dry_run: false, ...counts, imported: created.length });
        return;
      }

      if (path === "/tasks/shares") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        sendJson(response, 200, await shareLinks.list(userId));
        return;
      }
      const sharePath = /^\/tasks\/([1-9]\d{0,15})\/share$/.exec(path);
      if (sharePath) {
        await handleShare(request, response, userId, Number(sharePath[1]));
        return;
      }

      const taskPath = /^\/tasks\/([1-9]\d*)$/.exec(path);
      if (!taskPath) {
        sendJson(response, 404, { error: "Route not found" });
        return;
      }

      const id = Number(taskPath[1]);
      if (!Number.isSafeInteger(id)) {
        sendJson(response, 404, taskNotFound);
        return;
      }

      switch (request.method) {
        case "HEAD":
        case "GET": {
          const [task] = await database.query(findTask, [id, userId]);
          sendTask(response, task && formatTask(task));
          return;
        }
        case "PUT": {
          const body = await readJsonObject(request, response);
          if (!body) {
            return;
          }
          const input = readTaskReplacement(body, response);
          if (input) {
            sendUpdatedTask(response, userId, await updateWithActivity(userId, changedFields(input), updateTask, [
              input.title, input.description, input.status, id, userId,
              input.remindAt === undefined ? 0 : 1, input.remindAt ?? null,
            ]));
          }
          return;
        }
        case "PATCH": {
          const body = await readJsonObject(request, response);
          if (!body) {
            return;
          }
          const changes = readTaskChanges(body, response);
          if (!changes) {
            return;
          }
          const { title, description, status, remindAt } = changes;
          if (title === undefined && description === undefined && status === undefined && remindAt === undefined) {
            sendJson(response, 422, { error: "Provide at least one of title, description, status, or remind_at" });
            return;
          }

          sendUpdatedTask(response, userId, await updateWithActivity(userId, changedFields(changes), patchTask, [
            title ?? null,
            description === undefined ? 0 : 1,
            description ?? null,
            status ?? null,
            id,
            userId,
            remindAt === undefined ? 0 : 1,
            remindAt ?? null,
          ]));
          return;
        }
        case "DELETE": {
          const task = await database.withTransaction(async (tx) => {
            const [deleted] = await tx.query(deleteTask, [id, userId]);
            if (!deleted) return;
            const removed = formatTask(deleted);
            // The row is gone after this, so the event keeps a snapshot of what it was.
            await addActivityToOutbox(tx, { action: "deleted", userId, taskId: Number(removed.id), task: taskSnapshot(removed) });
            return removed;
          });
          if (!task) {
            sendJson(response, 404, taskNotFound);
            return;
          }
          recordTaskChanges(userId, "deleted", [task]);
          response.statusCode = 204;
          response.end();
          return;
        }
        default:
          sendMethodNotAllowed(response, "GET, HEAD, PUT, PATCH, DELETE");
      }
    } catch (error) {
      if (!response.destroyed) {
        log.error("Unhandled error in a route", { error, method: request.method, route: routeOf((request.url ?? "").split("?", 1)[0]) });
        sendJson(response, 500, { error: "Could not handle request" });
      }
    }
  }

  // ---- Share links: POST, GET and DELETE /tasks/{id}/share, for the task's owner ----
  async function handleShare(request: IncomingMessage, response: ServerResponse, userId: number, taskId: number) {
    switch (request.method) {
      case "POST": {
        let seconds = defaultShareSeconds;
        // The body is optional: no body means the default expiry.
        const hasBody = Number(request.headers["content-length"] ?? 0) > 0 || request.headers["transfer-encoding"] !== undefined;
        if (hasBody) {
          const body = await readJsonObject(request, response);
          if (!body) return;
          const { expires_in: expiresIn, ...rest } = body;
          if (Object.keys(rest).length > 0 || (expiresIn !== undefined &&
            !(Number.isSafeInteger(expiresIn) && Number(expiresIn) >= minShareSeconds && Number(expiresIn) <= maxShareSeconds))) {
            sendJson(response, 422, { error: `Send only expires_in: whole seconds from ${minShareSeconds} to ${maxShareSeconds} (30 days).` });
            return;
          }
          if (expiresIn !== undefined) seconds = Number(expiresIn);
        }
        const share = await shareLinks.create(userId, taskId, seconds);
        if (!share) {
          sendJson(response, 404, taskNotFound);
          return;
        }
        const { token, ...status } = share;
        // The only time the link exists outside the person's hands: it is not stored, so it cannot be shown again.
        sendJson(response, 201, { url: `${siteAddress(request)}/shared/${token}`, ...status });
        return;
      }
      case "HEAD":
      case "GET": {
        const found = await shareLinks.status(userId, taskId);
        if (!found) sendJson(response, 404, taskNotFound);
        else if (!found.share) sendJson(response, 404, { error: "This task has no live share link.", code: "not_shared" });
        else sendJson(response, 200, found.share);
        return;
      }
      case "DELETE": {
        if (!(await shareLinks.revoke(userId, taskId))) {
          sendJson(response, 404, taskNotFound);
          return;
        }
        response.statusCode = 204;
        response.end();
        return;
      }
      default:
        sendMethodNotAllowed(response, "GET, HEAD, POST, DELETE");
    }
  }

  function siteAddress(request: IncomingMessage) {
    if (publicUrl) return publicUrl.replace(/\/+$/, "");
    // On Render secureCookies is on, and the site is HTTPS; locally it is plain HTTP.
    return `${secureCookies ? "https" : "http"}://${request.headers.host ?? "localhost"}`;
  }

  // ---- GET /shared/{token}: the read-only page, for anyone with the link ----
  // No account and no cookie: the token is the credential. Every failure, from a malformed token
  // to a revoked link, is the same plain 404, so the answer never hints at which tokens exist.
  async function sendSharedTask(request: IncomingMessage, response: ServerResponse, rest: string) {
    const json = rest.endsWith(".json");
    const token = json ? rest.slice(0, -".json".length) : rest;
    const answer = (status: number, body: string, type = "text/plain; charset=utf-8") => {
      for (const [name, value] of Object.entries(sharedPageHeaders)) response.setHeader(name, value);
      response.setHeader("Content-Type", type);
      response.statusCode = status;
      response.end(request.method === "HEAD" ? undefined : body);
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      return answer(405, "Method not allowed\n");
    }
    const tooMany = (retryAfterSeconds: number) => {
      response.setHeader("Retry-After", retryAfterSeconds);
      answer(429, "Too many requests. Try again shortly.\n");
    };
    const byAddress = await chargeShareAddress(database, clientAddress(request, trustProxyHops), now());
    if (!byAddress.allowed) return tooMany(byAddress.retryAfterSeconds);
    const shareId = isShareToken(token) ? await shareLinks.find(token) : undefined;
    if (shareId === undefined) return answer(404, "Not found\n");
    const byLink = await chargeShareLink(database, shareId, now());
    if (!byLink.allowed) return tooMany(byLink.retryAfterSeconds);
    const task = await shareLinks.open(shareId);
    if (!task) return answer(404, "Not found\n");
    if (json) answer(200, JSON.stringify(task), "application/json");
    else answer(200, renderSharedTask(task), "text/html; charset=utf-8");
  }

  server.once("close", detachErrorLog);
  const taskSockets = attachTaskSockets(server, sessions.socketSession, secureCookies, heartbeatMs);
  return Object.assign(server, { closeTaskSockets: taskSockets.closeTaskSockets });
}
