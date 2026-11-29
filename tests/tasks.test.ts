import assert from "node:assert/strict";
import { once } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase } from "../database.ts";

async function startTestServer(t: TestContext) {
  const database = openTaskDatabase(":memory:");
  const server = createTaskServer(database);
  t.after(async () => {
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
        });
      }
    } finally {
      database.close();
    }
  });

  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { database, tasksUrl: `http://127.0.0.1:${address.port}/tasks` };
}

function addTask(database: DatabaseSync, title: string, status = "todo", description: string | null = null) {
  const { lastInsertRowid } = database
    .prepare("INSERT INTO tasks (title, status, description) VALUES (?, ?, ?)")
    .run(title, status, description);
  return Number(lastInsertRowid);
}

function sendTask(url: string, method: "POST" | "PUT" | "PATCH", body: object) {
  return fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("GET / and its assets serve the task tracker on the API origin", async (t) => {
  const { tasksUrl } = await startTestServer(t);
  const pageUrl = new URL("/", tasksUrl);
  const page = await fetch(pageUrl);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html\b/);
  const html = await page.text();
  assert.match(html, /<form id="task-form"/);

  for (const [asset, type, reference] of [
    ["/styles.css", /^text\/css\b/, /href="\/styles\.css"/],
    ["/tracker.js", /^text\/javascript\b/, /src="\/tracker\.js"/],
  ] as const) {
    assert.match(html, reference);
    const response = await fetch(new URL(asset, pageUrl));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", type);
    assert.ok((await response.text()).length > 0);
  }

  const head = await fetch(pageUrl, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("POST /tasks creates a task and rejects a missing title", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const response = await sendTask(tasksUrl, "POST", { title: "Buy milk" });
  assert.equal(response.status, 201);
  const task = await response.json();
  assert.equal(response.headers.get("location"), `/tasks/${task.id}`);
  assert.equal(task.title, "Buy milk");
  assert.equal(task.description, null);
  assert.equal(task.status, "todo");
  assert.ok(task.created_at);
  assert.equal(database.prepare("SELECT title FROM tasks WHERE id = ?").get(task.id)?.title, "Buy milk");

  const invalid = await sendTask(tasksUrl, "POST", {});
  assert.equal(invalid.status, 422);
  assert.match((await invalid.json()).error, /Title is required/);
  assert.equal(database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total, 1);
});

test("GET /tasks lists tasks, filters by status, and returns pages", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const firstDone = addTask(database, "First finished task", "done");
  const pending = addTask(database, "Unfinished task");
  const secondDone = addTask(database, "Second finished task", "done");

  const all = await fetch(tasksUrl);
  assert.equal(all.status, 200);
  assert.deepEqual((await all.json()).map((task: { id: number }) => task.id), [firstDone, pending, secondDone]);

  const done = await fetch(`${tasksUrl}?status=done`);
  assert.equal(done.status, 200);
  assert.deepEqual((await done.json()).map((task: { id: number }) => task.id), [firstDone, secondDone]);

  const page = await fetch(`${tasksUrl}?status=done&limit=1&offset=1`);
  assert.equal(page.status, 200);
  assert.deepEqual((await page.json()).map((task: { id: number }) => task.id), [secondDone]);

  const pastEnd = await fetch(`${tasksUrl}?offset=3`);
  assert.equal(pastEnd.status, 200);
  assert.deepEqual(await pastEnd.json(), []);

  for (const query of ["status=later", "limit=0", "limit=1.5", "offset=-1"]) {
    const invalid = await fetch(`${tasksUrl}?${query}`);
    assert.equal(invalid.status, 422);
    assert.ok((await invalid.json()).error);
  }
});

test("GET /tasks/{id} finds one task and returns 404 for a missing ID", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const id = addTask(database, "Buy milk");
  const response = await fetch(`${tasksUrl}/${id}`);
  assert.equal(response.status, 200);
  const task = await response.json();
  assert.equal(task.id, id);
  assert.equal(task.title, "Buy milk");

  const missing = await fetch(`${tasksUrl}/${id + 1}`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Task not found" });
});

test("PUT /tasks/{id} saves changes and preserves the task's ID and creation time", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const id = addTask(database, "Buy milk");
  const original = database.prepare("SELECT created_at FROM tasks WHERE id = ?").get(id);
  const update = { title: "Buy oat milk", description: "Two cartons", status: "done" };
  const response = await sendTask(`${tasksUrl}/${id}`, "PUT", update);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id, ...update, created_at: original?.created_at });
  assert.equal(database.prepare("SELECT status FROM tasks WHERE id = ?").get(id)?.status, "done");

  const missing = await sendTask(`${tasksUrl}/${id + 1}`, "PUT", update);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Task not found" });
});

test("PATCH /tasks/{id} changes supplied fields and can clear the description", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const id = addTask(database, "Buy milk", "todo", "Two cartons");
  const original = database.prepare("SELECT created_at FROM tasks WHERE id = ?").get(id);
  const url = `${tasksUrl}/${id}`;
  const response = await sendTask(url, "PATCH", { status: "done" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id,
    title: "Buy milk",
    description: "Two cartons",
    status: "done",
    created_at: original?.created_at,
  });

  const cleared = await sendTask(url, "PATCH", { title: "Buy oat milk", description: null });
  assert.equal(cleared.status, 200);
  const updated = await cleared.json();
  assert.equal(updated.title, "Buy oat milk");
  assert.equal(updated.description, null);
  assert.equal(updated.status, "done");

  for (const input of [{}, { title: " " }, { description: 3 }, { status: "later" }]) {
    const invalid = await sendTask(url, "PATCH", input);
    assert.equal(invalid.status, 422);
    assert.ok((await invalid.json()).error);
  }
  assert.equal(database.prepare("SELECT status FROM tasks WHERE id = ?").get(id)?.status, "done");

  const missing = await sendTask(`${tasksUrl}/${id + 1}`, "PATCH", { status: "done" });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Task not found" });
});

test("DELETE /tasks/{id} removes only the requested task and returns an empty 204", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const id = addTask(database, "Buy milk");
  const otherId = addTask(database, "Read a chapter");
  const response = await fetch(`${tasksUrl}/${id}`, { method: "DELETE" });
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.deepEqual(database.prepare("SELECT id FROM tasks ORDER BY id").all().map((task) => task.id), [otherId]);

  const missing = await fetch(`${tasksUrl}/${id}`, { method: "DELETE" });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Task not found" });
});

test("Task routes support HEAD and return 405 with Allow for unsupported methods", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const id = addTask(database, "Buy milk");
  const taskUrl = `${tasksUrl}/${id}`;

  for (const url of [tasksUrl, taskUrl]) {
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "application/json");
    assert.equal(await head.text(), "");
  }

  const collection = await fetch(tasksUrl, { method: "PUT" });
  assert.equal(collection.status, 405);
  assert.equal(collection.headers.get("allow"), "GET, HEAD, POST");
  assert.deepEqual(await collection.json(), { error: "Method not allowed" });

  const item = await fetch(taskUrl, { method: "POST" });
  assert.equal(item.status, 405);
  assert.equal(item.headers.get("allow"), "GET, HEAD, PUT, PATCH, DELETE");
  assert.deepEqual(await item.json(), { error: "Method not allowed" });

  const unknown = await fetch(new URL("/unknown", tasksUrl), { method: "POST" });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get("allow"), null);
  assert.deepEqual(await unknown.json(), { error: "Route not found" });
});
