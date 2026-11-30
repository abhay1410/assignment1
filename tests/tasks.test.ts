import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { compare } from "bcryptjs";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase } from "../database.ts";
import type { TaskParser } from "../smart-add.ts";

async function startTestServer(t: TestContext, parseTask?: TaskParser, database = openTaskDatabase(":memory:"), secureCookies = false) {
  const server = createTaskServer(database, parseTask, secureCookies);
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

function sendTask(url: string, method: "POST" | "PUT" | "PATCH", body: object, cookie?: string) {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (cookie) {
    headers.set("Cookie", cookie);
  }
  return fetch(url, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

test("POST /auth/signup normalizes email and stores salted bcrypt hashes", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const url = new URL("/auth/signup", tasksUrl).href;
  const password = "test-only-password";
  const response = await sendTask(url, "POST", { email: "  FIRST@example.com ", password });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const user = await response.json();
  assert.deepEqual(Object.keys(user).sort(), ["created_at", "email", "id"]);
  assert.equal(user.email, "first@example.com");
  assert.ok(user.created_at);

  const second = await sendTask(url, "POST", { email: "second@example.com", password });
  assert.equal(second.status, 201);
  await second.json();

  const duplicate = await sendTask(url, "POST", { email: "FIRST@example.com", password: "different-password" });
  assert.equal(duplicate.status, 409);
  await duplicate.json();

  for (const input of [
    { email: "invalid", password },
    { email: "third@example.com", password: "short" },
    { email: "third@example.com", password: "é".repeat(37) },
  ]) {
    const invalid = await sendTask(url, "POST", input);
    assert.equal(invalid.status, 422);
    await invalid.json();
  }

  const hashes = database.prepare("SELECT password_hash FROM users ORDER BY id").all().map((row) => row.password_hash);
  assert.equal(hashes.length, 2);
  assert.notEqual(hashes[0], hashes[1]);
  for (const stored of hashes) {
    assert.equal(typeof stored, "string");
    assert.match(stored, /^\$2b\$12\$/);
    assert.equal(await compare(password, stored), true);
  }
});

test("Login issues a cookie, and /auth/me resolves only an unexpired session", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const signupUrl = new URL("/auth/signup", tasksUrl).href;
  const loginUrl = new URL("/auth/login", tasksUrl).href;
  const meUrl = new URL("/auth/me", tasksUrl);
  const credentials = { email: "first@example.com", password: "test-only-password" };
  const signup = await sendTask(signupUrl, "POST", credentials);
  assert.equal(signup.status, 201);
  const user = await signup.json();

  const beforeLogin = await fetch(meUrl);
  assert.equal(beforeLogin.status, 401);
  await beforeLogin.body?.cancel();

  const login = await sendTask(loginUrl, "POST", { ...credentials, email: " FIRST@example.com " });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), user);
  const setCookie = login.headers.get("set-cookie");
  assert.ok(setCookie);
  assert.match(setCookie, /^tracker_session=[A-Za-z0-9_-]{43};/);
  for (const flag of ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=86400"]) {
    assert.ok(setCookie.split("; ").includes(flag));
  }
  assert.ok(!setCookie.split("; ").includes("Secure"));
  const cookie = setCookie.split(";", 1)[0];
  const id = cookie.slice("tracker_session=".length);
  const stored = database.prepare("SELECT token_hash, user_id, expires_at FROM sessions").get();
  assert.ok(stored);
  assert.equal(stored.token_hash, createHash("sha256").update(id).digest("hex"));
  assert.equal(stored.user_id, user.id);
  assert.ok(typeof stored.expires_at === "number" && stored.expires_at > Date.now());

  const headers = { Cookie: cookie };
  const sessionUser = await fetch(meUrl, { headers });
  assert.equal(sessionUser.status, 200);
  assert.equal(sessionUser.headers.get("cache-control"), "no-store");
  assert.deepEqual(await sessionUser.json(), user);

  database.exec("UPDATE sessions SET expires_at = 0");
  const expired = await fetch(meUrl, { headers });
  assert.equal(expired.status, 401);
  await expired.body?.cancel();
});

test("Login failures match, a fresh login rotates the session, and logout revokes it", async (t) => {
  const { database, tasksUrl } = await startTestServer(t, undefined, openTaskDatabase(":memory:"), true);
  const signupUrl = new URL("/auth/signup", tasksUrl).href;
  const loginUrl = new URL("/auth/login", tasksUrl).href;
  const meUrl = new URL("/auth/me", tasksUrl);
  const logoutUrl = new URL("/auth/logout", tasksUrl);
  const credentials = { email: "first@example.com", password: "test-only-password" };
  const signup = await sendTask(signupUrl, "POST", credentials);
  assert.equal(signup.status, 201);
  const user = await signup.json();

  for (const input of [
    { ...credentials, password: "wrong-password" },
    { ...credentials, email: "unknown@example.com" },
  ]) {
    const failure = await sendTask(loginUrl, "POST", input);
    assert.equal(failure.status, 401);
    assert.equal(failure.headers.get("set-cookie"), null);
    assert.deepEqual(await failure.json(), { error: "Invalid email or password." });
  }

  const login = await sendTask(loginUrl, "POST", credentials);
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), user);
  const setCookie = login.headers.get("set-cookie");
  assert.ok(setCookie);
  assert.ok(setCookie.split("; ").includes("Secure"));
  const firstCookie = setCookie.split(";", 1)[0];

  const secondLogin = await sendTask(loginUrl, "POST", credentials, firstCookie);
  assert.equal(secondLogin.status, 200);
  await secondLogin.json();
  const secondCookie = secondLogin.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(secondCookie && secondCookie !== firstCookie);
  const oldSession = await fetch(meUrl, { headers: { Cookie: firstCookie } });
  assert.equal(oldSession.status, 401);
  await oldSession.body?.cancel();

  const headers = { Cookie: secondCookie };
  const logout = await fetch(logoutUrl, { method: "POST", headers });
  assert.equal(logout.status, 204);
  const cleared = logout.headers.get("set-cookie");
  assert.match(cleared ?? "", /^tracker_session=;/);
  assert.ok(cleared?.split("; ").includes("Max-Age=0"));
  assert.ok(cleared?.split("; ").includes("Secure"));
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sessions").get()?.count, 0);
  const revoked = await fetch(meUrl, { headers });
  assert.equal(revoked.status, 401);
  await revoked.body?.cancel();
});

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

test("POST /tasks/parse rejects invalid AI output before a task can be saved", async (t) => {
  const validReply = { title: "Call the plumber", description: "Ask about the kitchen sink leak." };
  const parseTask = t.mock.fn(async (text: string) => {
    if (text === "bad reply") {
      return { title: "Call the plumber", description: 42 };
    }
    return validReply;
  });
  const { database, tasksUrl } = await startTestServer(t, parseTask);
  const parseUrl = `${tasksUrl}/parse`;
  const count = () => database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total;

  const empty = await sendTask(parseUrl, "POST", { text: "   " });
  assert.equal(empty.status, 422);
  assert.equal(parseTask.mock.callCount(), 0);

  const invalid = await sendTask(parseUrl, "POST", { text: "bad reply" });
  assert.equal(invalid.status, 502);
  assert.equal(invalid.headers.get("smart-add-token"), null);
  assert.deepEqual(await invalid.json(), { error: "The AI returned an invalid task." });
  assert.equal(count(), 0);

  const parsed = await sendTask(parseUrl, "POST", { text: "Call the plumber about the kitchen sink leak" });
  assert.equal(parsed.status, 200);
  const smartAddToken = parsed.headers.get("smart-add-token");
  assert.ok(smartAddToken);
  const task = await parsed.json();
  assert.deepEqual(task, validReply);
  assert.equal(count(), 0);

  const created = await sendTask(tasksUrl, "POST", { smartAddToken });
  assert.equal(created.status, 201);
  assert.equal(count(), 1);
  const saved = await created.json();
  assert.equal(saved.title, validReply.title);
  assert.equal(saved.source, "smart_add");
  assert.equal(created.headers.get("location"), `/tasks/${saved.id}`);

  const fallback = await sendTask(tasksUrl, "POST", { title: "Save my original sentence", description: null });
  assert.equal(fallback.status, 201);
  assert.equal((await fallback.json()).source, undefined);
  assert.equal(count(), 2);
});

test("Smart Add returns timed suggestions and saves multiple tasks together", async (t) => {
  const drafts = [
    { title: "Buy milk", description: null },
    { title: "Call the plumber", description: "Ask about the kitchen sink leak." },
  ];
  const parseTask = t.mock.fn(async (_text: string, _signal: AbortSignal, multiple: boolean) => {
    assert.equal(multiple, true);
    return { tasks: drafts };
  });
  const { database, tasksUrl } = await startTestServer(t, parseTask);
  const parsed = await sendTask(`${tasksUrl}/parse?multiple=true`, "POST", { text: "Buy milk and call the plumber" });
  assert.equal(parsed.status, 200);
  assert.match(parsed.headers.get("server-timing") ?? "", /^groq;dur=\d+$/);
  const smartAddToken = parsed.headers.get("smart-add-token");
  assert.ok(smartAddToken);
  assert.deepEqual(await parsed.json(), { tasks: drafts });
  assert.equal(parseTask.mock.callCount(), 1);

  const forgedSource = await sendTask(tasksUrl, "POST", { title: "Handwritten task", source: "smart_add" });
  assert.equal(forgedSource.status, 422);
  await forgedSource.json();
  const forgedToken = await sendTask(tasksUrl, "POST", { smartAddToken: "not-issued" });
  assert.equal(forgedToken.status, 409);
  await forgedToken.json();
  const replacement = await sendTask(tasksUrl, "POST", { smartAddToken, title: "Handwritten task" });
  assert.equal(replacement.status, 422);
  await replacement.json();
  assert.equal(database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total, 0);

  database.exec(`
    CREATE TEMP TRIGGER fail_second_task
    BEFORE INSERT ON tasks WHEN NEW.title = 'Call the plumber'
    BEGIN SELECT RAISE(ABORT, 'Simulated write failure'); END
  `);
  const logError = t.mock.method(console, "error", () => {});
  const body = { smartAddToken };
  const failed = await sendTask(tasksUrl, "POST", body);
  assert.equal(failed.status, 500);
  assert.equal(logError.mock.callCount(), 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total, 0);
  database.exec("DROP TRIGGER fail_second_task");

  const replies = await Promise.all([
    sendTask(tasksUrl, "POST", body),
    sendTask(tasksUrl, "POST", body),
  ]);
  const created = replies.find((reply) => reply.status === 201);
  const repeated = replies.find((reply) => reply.status === 409);
  assert.ok(created);
  assert.ok(repeated);
  const { tasks } = await created.json();
  assert.equal(tasks.length, 2);
  assert.deepEqual(await (await fetch(tasksUrl)).json(), tasks);
  assert.deepEqual(tasks.map(({ title, source }: { title: string; source: string }) => ({ title, source })), [
    { title: "Buy milk", source: "smart_add" },
    { title: "Call the plumber", source: "smart_add" },
  ]);

  await repeated.json();
  assert.equal(database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total, 2);

  const updated = await sendTask(`${tasksUrl}/${tasks[0].id}`, "PATCH", { status: "done" });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).source, "smart_add");
});

test("Legacy Smart Add tasks keep their data without an unverified badge", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "task-tracker-"));
  const path = join(directory, "tasks.sqlite");
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT,
        status TEXT NOT NULL, created_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual'
      );
      INSERT INTO tasks VALUES (1, 'Existing task', 'Existing details', 'done', '2026-01-01', 'smart_add');
    `);
  } finally {
    legacy.close();
  }

  const { tasksUrl } = await startTestServer(t, undefined, openTaskDatabase(path));
  t.after(async () => {
    await rm(path);
    await rmdir(directory);
  });
  const result = await fetch(`${tasksUrl}/1`);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    id: 1, title: "Existing task", description: "Existing details", status: "done", created_at: "2026-01-01",
  });
});

test("Smart Add keeps model wording and omits a description that repeats the title", async (t) => {
  const drafts = [
    { title: "Buy milk", description: "From Kwality" },
    { title: "Call plumber", description: "About kitchen sink leak" },
    { title: "Buy coffee", description: "buy coffee." },
    { title: "Learn from the best", description: null },
  ];
  const { tasksUrl } = await startTestServer(t, async (_text, _signal, multiple) =>
    multiple ? { tasks: drafts } : drafts[0],
  );

  const example = { text: "A sentence for Smart Add" };
  const single = await sendTask(`${tasksUrl}/parse`, "POST", example);
  assert.equal(single.status, 200);
  assert.deepEqual(await single.json(), { title: "Buy milk", description: "From Kwality" });

  const batch = await sendTask(`${tasksUrl}/parse?multiple=true`, "POST", example);
  assert.equal(batch.status, 200);
  assert.deepEqual(await batch.json(), {
    tasks: [
      { title: "Buy milk", description: "From Kwality" },
      { title: "Call plumber", description: "About kitchen sink leak" },
      { title: "Buy coffee", description: null },
      { title: "Learn from the best", description: null },
    ],
  });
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
