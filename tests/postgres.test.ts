import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { createTaskServer } from "../app.ts";
import type { TaskDatabase } from "../database.ts";
import { openPostgresDatabase } from "../postgres.ts";
import { createReminderQueue } from "../reminder-queue.ts";

type Request = (path: string, options?: RequestInit) => Promise<Response>;

async function withServer<T>(connectionString: string, run: (request: Request, database: TaskDatabase) => Promise<T>) {
  const database = await openPostgresDatabase(connectionString);
  const server = createTaskServer(database, async () => ({ tasks: [
    { title: "Call the plumber", description: "About the kitchen sink leak." },
    { title: "Buy milk", description: null },
  ] }));
  try {
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return await run((path, options) => fetch(`http://127.0.0.1:${address.port}${path}`, options), database);
  } finally {
    try {
      if (server.listening) {
        server.closeTaskSockets();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    } finally {
      await database.close();
    }
  }
}

function json(method: string, body: object, cookie?: string) {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (cookie) headers.set("Cookie", cookie);
  return { method, headers, body: JSON.stringify(body) };
}

const connectionString = process.env.TEST_DATABASE_URL;

test("PostgreSQL preserves an account, session, and tasks across app restarts", { skip: !connectionString, timeout: 20_000 }, async () => {
  assert.ok(connectionString);
  const email = `postgres-check-${randomUUID()}@example.com`;
  const credentials = { email, password: "postgres-check-password" };
  let accountCreated = false;

  try {
    const saved = await withServer(connectionString, async (request) => {
      const signup = await request("/auth/signup", json("POST", credentials));
      assert.equal(signup.status, 201);
      accountCreated = true;
      await signup.body?.cancel();

      const login = await request("/auth/login", json("POST", credentials));
      assert.equal(login.status, 200);
      const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
      assert.ok(cookie);
      await login.body?.cancel();

      const created = await request("/tasks", json("POST", {
        title: "Keep this task", description: "Saved to PostgreSQL", remind_at: "2030-01-02T09:00:00Z",
      }, cookie));
      assert.equal(created.status, 201);
      const task = await created.json();
      const updated = await request(`/tasks/${task.id}`, json("PATCH", { status: "done" }, cookie));
      assert.equal(updated.status, 200);
      assert.equal((await updated.json()).description, task.description);

      const parsed = await request("/tasks/parse?multiple=true", json("POST", { text: "Call the plumber and buy milk" }, cookie));
      assert.equal(parsed.status, 200);
      const smartAddToken = parsed.headers.get("smart-add-token");
      assert.ok(smartAddToken);
      await parsed.body?.cancel();
      const saveSuggestions = () => request("/tasks", json("POST", { smartAddToken }, cookie));
      const responses = await Promise.all([saveSuggestions(), saveSuggestions()]);
      assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
      await Promise.all(responses.map((response) => response.body?.cancel()));
      return { cookie, task };
    });

    await withServer(connectionString, async (request, database) => {
      const headers = { Cookie: saved.cookie };
      const owner = await request("/auth/me", { headers });
      assert.equal(owner.status, 200);
      assert.equal((await owner.json()).email, email);

      const allTasks = await request("/tasks", { headers });
      assert.equal(allTasks.status, 200);
      const tasks = await allTasks.json();
      assert.deepEqual(tasks.map((task: { title: string }) => task.title), ["Keep this task", "Call the plumber", "Buy milk"]);
      assert.equal(tasks[1].source, "smart_add");
      assert.equal(tasks[1].description, "About the kitchen sink leak.");

      const finished = await request("/tasks?status=done&limit=1&offset=0", { headers });
      assert.equal(finished.status, 200);
      assert.deepEqual(await finished.json(), [{ ...saved.task, status: "done" }]);

      const socketUrl = new URL("/ws", owner.url);
      socketUrl.protocol = "ws:";
      const socket = new WebSocket(socketUrl, { headers });
      const [baseline] = await Promise.all([once(socket, "message"), once(socket, "open")]);
      assert.deepEqual(JSON.parse(baseline[0].toString()), { type: "task_ready", sequence: 0 });

      const [job] = await database.query("SELECT run_at, status FROM jobs WHERE task_id = $1 AND type = 'task_reminder'", [saved.task.id]);
      assert.deepEqual(job, { run_at: "2030-01-02T09:00:00.000Z", status: "pending" });
      const clock = () => Date.parse("2030-01-02T09:00:00Z");
      const queue = createReminderQueue(database, clock);
      const secondQueue = createReminderQueue(database, clock);
      const claims = (await Promise.all([queue.claim(), secondQueue.claim()])).filter((item) => item !== undefined);
      assert.equal(claims.length, 1);
      assert.equal(claims[0].taskId, saved.task.id);
      assert.equal(await queue.deliver(claims[0]), true);
      await queue.complete(claims[0]);
      const notifications = await request("/notifications", { headers });
      assert.equal(notifications.status, 200);
      assert.deepEqual((await notifications.json()).map((item: { task_id: number }) => item.task_id), [saved.task.id]);
      const change = once(socket, "message");
      const cleared = await request(`/tasks/${saved.task.id}`, json("PATCH", { remind_at: null }, saved.cookie));
      assert.equal(cleared.status, 200);
      const clearedTask = await cleared.json();
      assert.equal(Object.hasOwn(clearedTask, "remind_at"), false);
      assert.deepEqual(JSON.parse((await change)[0].toString()), {
        type: "task_changed", sequence: 1, action: "updated", task: clearedTask,
      });
      assert.deepEqual(await database.query("SELECT status FROM jobs WHERE task_id = $1 AND type = 'task_reminder'", [saved.task.id]), [{ status: "done" }]);

      const scheduled = await request(`/tasks/${saved.task.id}`, json("PATCH", {
        remind_at: "2030-01-02T08:59:00Z",
      }, saved.cookie));
      assert.equal(scheduled.status, 200);
      await scheduled.body?.cancel();
      const retry = await queue.claim();
      assert.ok(retry);
      assert.equal(retry.taskId, saved.task.id);
      assert.deepEqual(await queue.fail(retry, new Error("Test delivery failure")), {
        status: "failed", attempts: 1, retryAt: "2030-01-02T09:00:10.000Z",
      });
      assert.equal(await queue.claim(), undefined);
    });
  } finally {
    if (accountCreated) {
      const database = await openPostgresDatabase(connectionString);
      try {
        await database.query("DELETE FROM users WHERE email = $1", [email]);
      } finally {
        await database.close();
      }
    }
  }
});
