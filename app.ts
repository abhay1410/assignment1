import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

const maxBodyBytes = 64 * 1024;
const taskNotFound = { error: "Task not found" };
const invalidStatus = { error: "Status must be todo, in_progress, or done" };
const frontendFiles = new Map([
  ["/", { file: "index.html", contentType: "text/html; charset=utf-8" }],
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

function sendTask(response: ServerResponse, task: Record<string, unknown> | undefined) {
  if (task) {
    sendJson(response, 200, task);
  } else {
    sendJson(response, 404, taskNotFound);
  }
}

async function readTaskChanges(request: IncomingMessage, response: ServerResponse) {
  const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    sendJson(response, 415, { error: "Send the task as application/json" });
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
    sendJson(response, 413, { error: "Task data exceeds 64 KiB" });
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
    sendJson(response, 422, { error: "Task must be a JSON object" });
    return;
  }

  const { title, description, status } = body as Record<string, unknown>;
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

async function readTaskReplacement(request: IncomingMessage, response: ServerResponse) {
  const changes = await readTaskChanges(request, response);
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

export function createTaskServer(database: DatabaseSync) {
  const listTasks = database.prepare(`
    SELECT id, title, description, status, created_at
    FROM tasks
    WHERE ($status IS NULL OR status = $status)
    ORDER BY id
    LIMIT $limit OFFSET $offset
  `);
  const findTask = database.prepare(`
    SELECT id, title, description, status, created_at
    FROM tasks
    WHERE id = ?
  `);
  const insertTask = database.prepare(`
    INSERT INTO tasks (title, description, status)
    VALUES (?, ?, ?)
    RETURNING id, title, description, status, created_at
  `);
  const updateTask = database.prepare(`
    UPDATE tasks
    SET title = ?, description = ?, status = ?
    WHERE id = ?
    RETURNING id, title, description, status, created_at
  `);
  const patchTask = database.prepare(`
    UPDATE tasks
    SET title = COALESCE($title, title),
        description = CASE WHEN $setDescription THEN $description ELSE description END,
        status = COALESCE($status, status)
    WHERE id = $id
    RETURNING id, title, description, status, created_at
  `);
  const deleteTask = database.prepare("DELETE FROM tasks WHERE id = ?");

  return createServer(async (request, response) => {
    try {
      const target = request.url ?? "";
      const path = target.split("?", 1)[0];
      const frontend = frontendFiles.get(path);
      if (frontend) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendMethodNotAllowed(response, "GET, HEAD");
          return;
        }

        const content = await readFile(new URL(`./public/${frontend.file}`, import.meta.url));
        response.setHeader("Content-Type", frontend.contentType);
        response.setHeader("Content-Length", content.length);
        response.end(request.method === "HEAD" ? undefined : content);
        return;
      }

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

        const tasks = listTasks.all({ $status: status, $limit: limit, $offset: offset });
        sendJson(response, 200, tasks);
        return;
      }
      if (request.method === "POST" && path === "/tasks") {
        const input = await readTaskReplacement(request, response);
        if (!input) {
          return;
        }

        const task = insertTask.get(input.title, input.description, input.status);
        if (!task) {
          throw new Error("SQLite did not return the created task.");
        }
        response.setHeader("Location", `/tasks/${task.id}`);
        sendJson(response, 201, task);
        return;
      }
      if (path === "/tasks") {
        sendMethodNotAllowed(response, "GET, HEAD, POST");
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
          sendTask(response, findTask.get(id));
          return;
        case "PUT": {
          const input = await readTaskReplacement(request, response);
          if (input) {
            const task = updateTask.get(input.title, input.description, input.status, id);
            sendTask(response, task);
          }
          return;
        }
        case "PATCH": {
          const changes = await readTaskChanges(request, response);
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
            $title: title ?? null,
            $description: description ?? null,
            $setDescription: description === undefined ? 0 : 1,
            $status: status ?? null,
          });
          sendTask(response, task);
          return;
        }
        case "DELETE":
          if (deleteTask.run(id).changes === 0) {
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
