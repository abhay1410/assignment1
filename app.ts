import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { createAccountStore, createLoginRateLimiter, loginInput, signupInput } from "./accounts.ts";
import { runTaskTransaction } from "./database.ts";
import { createSessionStore } from "./sessions.ts";
import {
  createSmartAddDraftStore,
  omitRepeatedDescription,
  parsedTaskBatchSchema,
  parsedTaskSchema,
  smartAddInput,
  type TaskParser,
} from "./smart-add.ts";

const maxBodyBytes = 64 * 1024;
const taskNotFound = { error: "Task not found" };
const invalidStatus = { error: "Status must be todo, in_progress, or done" };
const invalidLogin = { error: "Invalid email or password." };
const loginRequired = { error: "Sign in to continue." };
const frontendFiles = new Map([
  ["/", { file: "index.html", contentType: "text/html; charset=utf-8" }],
  ["/login", { file: "login.html", contentType: "text/html; charset=utf-8" }],
  ["/signup", { file: "signup.html", contentType: "text/html; charset=utf-8" }],
  ["/auth.js", { file: "auth.js", contentType: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", contentType: "text/css; charset=utf-8" }],
  ["/tracker.js", { file: "tracker.js", contentType: "text/javascript; charset=utf-8" }],
]);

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

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.setHeader("Content-Type", "application/json");
  response.statusCode = status;
  response.end(JSON.stringify(body));
}

function sendMethodNotAllowed(response: ServerResponse, allow: string) {
  response.setHeader("Allow", allow);
  sendJson(response, 405, { error: "Method not allowed" });
}

function formatTask({ ai_generated, ...task }: Record<string, unknown>) {
  return ai_generated === 1 ? { ...task, source: "smart_add" } : task;
}

function sendTask(response: ServerResponse, task: Record<string, unknown> | undefined) {
  if (task) {
    sendJson(response, 200, formatTask(task));
  } else {
    sendJson(response, 404, taskNotFound);
  }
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
  const { title, description, status } = body;
  if (title !== undefined && (typeof title !== "string" || title.trim() === "")) {
    sendJson(response, 422, { error: "Title must be non-empty text" });
    return;
  }
  if (description !== undefined && description !== null && typeof description !== "string") {
    sendJson(response, 422, { error: "Description must be text or null" });
    return;
  }
  if (status !== undefined && !isTaskStatus(status)) {
    sendJson(response, 422, invalidStatus);
    return;
  }

  return { title: title?.trim(), description, status };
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
  };
}

async function sendParsedTask(
  request: IncomingMessage,
  response: ServerResponse,
  userId: number,
  multiple: boolean,
  drafts: ReturnType<typeof createSmartAddDraftStore>,
  parseTask?: TaskParser,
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
  console.info(`Smart Add: Groq call took ${duration} ms.`);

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

export function createTaskServer(database: DatabaseSync, parseTask?: TaskParser, secureCookies = false) {
  const accounts = createAccountStore(database);
  const loginRetryAfter = createLoginRateLimiter();
  const sessions = createSessionStore(database, secureCookies);
  const drafts = createSmartAddDraftStore();
  const listTasks = database.prepare(`
    SELECT id, title, description, status, created_at, ai_generated
    FROM tasks
    WHERE user_id = $userId AND ($status IS NULL OR status = $status)
    ORDER BY id
    LIMIT $limit OFFSET $offset
  `);
  const findTask = database.prepare(`
    SELECT id, title, description, status, created_at, ai_generated
    FROM tasks
    WHERE id = ? AND user_id = ?
  `);
  const insertTask = database.prepare(`
    INSERT INTO tasks (user_id, title, description, status, ai_generated)
    VALUES (?, ?, ?, ?, ?)
    RETURNING id, title, description, status, created_at, ai_generated
  `);
  const updateTask = database.prepare(`
    UPDATE tasks
    SET title = ?, description = ?, status = ?
    WHERE id = ? AND user_id = ?
    RETURNING id, title, description, status, created_at, ai_generated
  `);
  const patchTask = database.prepare(`
    UPDATE tasks
    SET title = COALESCE($title, title),
        description = CASE WHEN $setDescription THEN $description ELSE description END,
        status = COALESCE($status, status)
    WHERE id = $id AND user_id = $userId
    RETURNING id, title, description, status, created_at, ai_generated
  `);
  const deleteTask = database.prepare("DELETE FROM tasks WHERE id = ? AND user_id = ?");

  function createTask(userId: number, title: string, description: string | null, status: string, aiGenerated = false) {
    const task = insertTask.get(userId, title, description, status, Number(aiGenerated));
    if (!task) {
      throw new Error("SQLite did not return the created task.");
    }
    return formatTask(task);
  }

  return createServer(async (request, response) => {
    try {
      const target = request.url ?? "";
      const path = target.split("?", 1)[0];
      if (path === "/healthz") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }
        sendJson(response, 200, { ok: true });
        return;
      }
      if (path === "/auth/signup" || path === "/auth/login") {
        response.setHeader("Cache-Control", "no-store");
        if (request.method !== "POST") {
          sendMethodNotAllowed(response, "POST");
          return;
        }
        if (path === "/auth/login") {
          const retryAfter = loginRetryAfter(request.socket.remoteAddress ?? "unknown");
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
          sessions.start(request, response, user.id);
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
        const user = sessions.currentUser(request);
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
        if (!sessions.end(request, response)) {
          sendJson(response, 401, loginRequired);
          return;
        }
        response.statusCode = 204;
        response.end();
        return;
      }
      const frontend = frontendFiles.get(path);
      if (frontend) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }

        if (path === "/" || path === "/login" || path === "/signup") {
          response.setHeader("Cache-Control", "no-store");
          const signedIn = Boolean(sessions.currentUser(request));
          if (path === "/" ? !signedIn : signedIn) {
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

      if (path !== "/tasks" && !path.startsWith("/tasks/")) {
        sendJson(response, 404, { error: "Route not found" });
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      const user = sessions.currentUser(request);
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

        const limit = readPageNumber(query.get("limit"), -1, 1); // SQLite uses -1 for no limit.
        const offset = readPageNumber(query.get("offset"), 0, 0);
        if (limit === null || offset === null) {
          sendJson(response, 422, { error: "Limit must be a positive integer and offset must be a nonnegative integer" });
          return;
        }

        const tasks = listTasks.all({ $userId: userId, $status: status, $limit: limit, $offset: offset });
        sendJson(response, 200, tasks.map(formatTask));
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
          const suggestions = drafts.get(userId, smartAddToken);
          if (!suggestions) {
            sendJson(response, 409, { error: "Smart Add suggestion is unavailable. Request a new suggestion." });
            return;
          }
          const tasks = runTaskTransaction(database, () =>
            suggestions.map((task) => createTask(userId, task.title, task.description, "todo", true)),
          );
          drafts.remove(smartAddToken);
          if (tasks.length === 1) {
            response.setHeader("Location", `/tasks/${tasks[0].id}`);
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

        const task = createTask(userId, input.title, input.description, input.status);
        response.setHeader("Location", `/tasks/${task.id}`);
        sendJson(response, 201, task);
        return;
      }
      if (path === "/tasks") {
        sendMethodNotAllowed(response, "GET, HEAD, POST");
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
        await sendParsedTask(request, response, userId, multiple === "true", drafts, parseTask);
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
        case "GET":
          sendTask(response, findTask.get(id, userId));
          return;
        case "PUT": {
          const body = await readJsonObject(request, response);
          if (!body) {
            return;
          }
          const input = readTaskReplacement(body, response);
          if (input) {
            const task = updateTask.get(input.title, input.description, input.status, id, userId);
            sendTask(response, task);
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
          const { title, description, status } = changes;
          if (title === undefined && description === undefined && status === undefined) {
            sendJson(response, 422, { error: "Provide at least one of title, description, or status" });
            return;
          }

          const task = patchTask.get({
            $id: id,
            $userId: userId,
            $title: title ?? null,
            $description: description ?? null,
            $setDescription: description === undefined ? 0 : 1,
            $status: status ?? null,
          });
          sendTask(response, task);
          return;
        }
        case "DELETE":
          if (deleteTask.run(id, userId).changes === 0) {
            sendJson(response, 404, taskNotFound);
            return;
          }
          response.statusCode = 204;
          response.end();
          return;
        default:
          sendMethodNotAllowed(response, "GET, HEAD, PUT, PATCH, DELETE");
      }
    } catch (error) {
      if (!response.destroyed) {
        console.error("Could not handle request.", error);
        sendJson(response, 500, { error: "Could not handle request" });
      }
    }
  });
}
