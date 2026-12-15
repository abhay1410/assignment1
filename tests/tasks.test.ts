import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { compare } from "bcryptjs";
import { createLoginRateLimiter } from "../accounts.ts";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { createReminderQueue } from "../reminder-queue.ts";
import type { TaskParser } from "../smart-add.ts";

/** Error bodies name their request; check it is there, then compare the rest. */
function withoutRequestId(body: Record<string, unknown>) {
  assert.match(String(body.request_id), /^[0-9a-f-]{36}$/, "error body has a request_id");
  const { request_id: _, ...rest } = body;
  return rest;
}


async function startTestServer(t: TestContext, parseTask?: TaskParser, database = openTaskDatabase(":memory:"), secureCookies = false) {
  const server = createTaskServer(useSqliteDatabase(database), parseTask, secureCookies);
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

function addSession(database: DatabaseSync, email: string) {
  const user = database.prepare("INSERT INTO users (email, password_hash) VALUES (?, ?)").run(email, "unused-test-hash");
  const userId = Number(user.lastInsertRowid);
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(hash, userId, Date.now() + 60000);
  return { userId, cookie: `tracker_session=${token}` };
}

async function startTaskTestServer(t: TestContext, parseTask?: TaskParser, database = openTaskDatabase(":memory:")) {
  const server = await startTestServer(t, parseTask, database);
  const { userId, cookie } = addSession(database, "task-owner@example.com");
  return {
    ...server,
    userId,
    request(url: string | URL, options?: RequestInit) {
      const headers = new Headers(options?.headers);
      headers.set("Cookie", cookie);
      return fetch(url, { ...options, headers });
    },
    send(url: string, method: "POST" | "PUT" | "PATCH", body: object) {
      return sendTask(url, method, body, cookie);
    },
  };
}

function addTask(database: DatabaseSync, userId: number, title: string, status = "todo", description: string | null = null) {
  const { lastInsertRowid } = database
    .prepare("INSERT INTO tasks (user_id, title, status, description) VALUES (?, ?, ?, ?)")
    .run(userId, title, status, description);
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

test("GET /healthz reports readiness without a session", async (t) => {
  const { tasksUrl } = await startTestServer(t);
  const url = new URL("/healthz", tasksUrl);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true });

  const unsupported = await fetch(url, { method: "POST" });
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get("allow"), "GET, HEAD");
  await unsupported.body?.cancel();
});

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
    assert.ok(typeof stored === "string");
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
    assert.deepEqual(withoutRequestId(await failure.json()), { error: "Invalid email or password." });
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

test("The login rate limit is separate for each IP and expires after a minute", () => {
  const retryAfter = createLoginRateLimiter();
  for (let i = 0; i < 5; i++) {
    assert.equal(retryAfter("127.0.0.1", i), 0);
  }
  assert.equal(retryAfter("127.0.0.1", 59_000), 1);
  assert.equal(retryAfter("127.0.0.2", 59_000), 0);
  assert.equal(retryAfter("127.0.0.1", 60_000), 0);
});

test("POST /auth/login returns 429 after five attempts and includes Retry-After", async (t) => {
  const { database, tasksUrl } = await startTestServer(t);
  const loginUrl = new URL("/auth/login", tasksUrl).href;
  const credentials = { email: "learner@example.com", password: "test-only-password" };
  const signup = await sendTask(new URL("/auth/signup", tasksUrl).href, "POST", credentials);
  assert.equal(signup.status, 201);
  await signup.json();

  for (let i = 0; i < 5; i++) {
    const failure = await sendTask(loginUrl, "POST", { ...credentials, password: "wrong-password" });
    assert.equal(failure.status, 401);
    await failure.json();
  }

  const blocked = await fetch(loginUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.1" },
    body: JSON.stringify(credentials),
  });
  assert.equal(blocked.status, 429);
  const retryAfter = Number(blocked.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
  assert.equal(blocked.headers.get("set-cookie"), null);
  assert.match((await blocked.json()).error, /Too many login attempts/);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sessions").get()?.count, 0);
});

test("Browser routes show the sign-in pages or the private tracker based on the session", async (t) => {
  const { tasksUrl, request } = await startTaskTestServer(t);
  const pageUrl = new URL("/", tasksUrl);
  const signedOut = await fetch(pageUrl, { redirect: "manual" });
  assert.equal(signedOut.status, 303);
  assert.equal(signedOut.headers.get("location"), "/login");
  assert.equal(signedOut.headers.get("cache-control"), "no-store");

  for (const route of ["login", "signup"]) {
    const url = new URL(`/${route}`, pageUrl);
    const form = await fetch(url);
    assert.equal(form.status, 200);
    assert.equal(form.headers.get("cache-control"), "no-store");
    const html = await form.text();
    assert.match(html, new RegExp(`action="/auth/${route}"`));
    assert.match(html, /type="password"/);
    assert.match(html, /src="\/auth\.js"/);

    const signedIn = await request(url, { redirect: "manual" });
    assert.equal(signedIn.status, 303);
    assert.equal(signedIn.headers.get("location"), "/");
  }

  const page = await request(pageUrl);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html\b/);
  const html = await page.text();
  assert.match(html, /<form id="task-form"/);
  assert.match(html, /id="account-email"/);
  assert.match(html, /id="sign-out"/);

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

  const authScript = await fetch(new URL("/auth.js", pageUrl));
  assert.equal(authScript.status, 200);
  assert.match(authScript.headers.get("content-type") ?? "", /^text\/javascript\b/);
  assert.ok((await authScript.text()).length > 0);

  const head = await request(pageUrl, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("Every task route rejects requests without a session", async (t) => {
  const { tasksUrl } = await startTestServer(t);
  for (const [method, suffix] of [
    ["GET", ""], ["HEAD", ""], ["POST", ""], ["POST", "/parse"],
    ["GET", "/1"], ["HEAD", "/1"], ["PUT", "/1"], ["PATCH", "/1"], ["DELETE", "/1"],
  ]) {
    const response = await fetch(`${tasksUrl}${suffix}`, { method });
    assert.equal(response.status, 401, `${method} /tasks${suffix}`);
    if (method === "HEAD") {
      assert.equal(await response.text(), "");
    } else {
      assert.deepEqual(withoutRequestId(await response.json()), { error: "Sign in to continue." });
    }
  }
});

test("An account can list its own tasks and cannot read, replace, patch, or delete another account's task", async (t) => {
  const { database, tasksUrl, userId, request, send } = await startTaskTestServer(t);
  const other = addSession(database, "other-task-user@example.com");
  const privateId = addTask(database, other.userId, "Private task", "done");
  const privateUrl = `${tasksUrl}/${privateId}`;

  const created = await send(tasksUrl, "POST", { title: "My task", status: "done", user_id: other.userId });
  assert.equal(created.status, 201);
  const myTask = await created.json();
  assert.equal(myTask.user_id, undefined);
  assert.equal(database.prepare("SELECT user_id FROM tasks WHERE id = ?").get(myTask.id)?.user_id, userId);

  const list = await request(`${tasksUrl}?status=done&limit=1`);
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.deepEqual(await list.json(), [myTask]);
  const nextPage = await request(`${tasksUrl}?status=done&offset=1`);
  assert.equal(nextPage.status, 200);
  assert.deepEqual(await nextPage.json(), []);

  const absent = await request(`${tasksUrl}/${myTask.id + 1}`);
  assert.equal(absent.status, 404);
  const notFound = withoutRequestId(await absent.json());
  for (const response of [
    await request(privateUrl),
    await send(privateUrl, "PUT", { title: "Attempted overwrite" }),
    await send(privateUrl, "PATCH", { status: "todo" }),
    await request(privateUrl, { method: "DELETE" }),
  ]) {
    assert.equal(response.status, 404);
    assert.deepEqual(withoutRequestId(await response.json()), notFound);
  }
  const otherList = await fetch(tasksUrl, { headers: { Cookie: other.cookie } });
  assert.equal(otherList.status, 200);
  const tasks = await otherList.json();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, privateId);
  assert.equal(tasks[0].title, "Private task");
  assert.equal(tasks[0].status, "done");
});

test("POST /tasks creates a task and rejects a missing title", async (t) => {
  const { database, tasksUrl, send } = await startTaskTestServer(t);
  const response = await send(tasksUrl, "POST", { title: "Buy milk" });
  assert.equal(response.status, 201);
  const task = await response.json();
  assert.equal(response.headers.get("location"), `/tasks/${task.id}`);
  assert.equal(task.title, "Buy milk");
  assert.equal(task.description, null);
  assert.equal(task.status, "todo");
  assert.ok(task.created_at);
  assert.equal(database.prepare("SELECT title FROM tasks WHERE id = ?").get(task.id)?.title, "Buy milk");

  const invalid = await send(tasksUrl, "POST", {});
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
  const { database, tasksUrl, send } = await startTaskTestServer(t, parseTask);
  const parseUrl = `${tasksUrl}/parse`;
  const count = () => database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total;

  const empty = await send(parseUrl, "POST", { text: "   " });
  assert.equal(empty.status, 422);
  assert.equal(parseTask.mock.callCount(), 0);

  const invalid = await send(parseUrl, "POST", { text: "bad reply" });
  assert.equal(invalid.status, 502);
  assert.equal(invalid.headers.get("smart-add-token"), null);
  assert.deepEqual(withoutRequestId(await invalid.json()), { error: "The AI returned an invalid task." });
  assert.equal(count(), 0);

  const parsed = await send(parseUrl, "POST", { text: "Call the plumber about the kitchen sink leak" });
  assert.equal(parsed.status, 200);
  const smartAddToken = parsed.headers.get("smart-add-token");
  assert.ok(smartAddToken);
  const task = await parsed.json();
  assert.deepEqual(task, validReply);
  assert.equal(count(), 0);

  const created = await send(tasksUrl, "POST", { smartAddToken });
  assert.equal(created.status, 201);
  assert.equal(count(), 1);
  const saved = await created.json();
  assert.equal(saved.title, validReply.title);
  assert.equal(saved.source, "smart_add");
  assert.equal(created.headers.get("location"), `/tasks/${saved.id}`);

  const fallback = await send(tasksUrl, "POST", { title: "Save my original sentence", description: null });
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
  const { database, tasksUrl, userId, request, send } = await startTaskTestServer(t, parseTask);
  const parsed = await send(`${tasksUrl}/parse?multiple=true`, "POST", { text: "Buy milk and call the plumber" });
  assert.equal(parsed.status, 200);
  assert.match(parsed.headers.get("server-timing") ?? "", /^groq;dur=\d+$/);
  const smartAddToken = parsed.headers.get("smart-add-token");
  assert.ok(smartAddToken);
  assert.deepEqual(await parsed.json(), { tasks: drafts });
  assert.equal(parseTask.mock.callCount(), 1);

  const forgedSource = await send(tasksUrl, "POST", { title: "Handwritten task", source: "smart_add" });
  assert.equal(forgedSource.status, 422);
  await forgedSource.json();
  const forgedToken = await send(tasksUrl, "POST", { smartAddToken: "not-issued" });
  assert.equal(forgedToken.status, 409);
  await forgedToken.json();
  const other = addSession(database, "other-draft-user@example.com");
  const wrongOwner = await sendTask(tasksUrl, "POST", { smartAddToken }, other.cookie);
  assert.equal(wrongOwner.status, 409);
  await wrongOwner.json();

  const replacement = await send(tasksUrl, "POST", { smartAddToken, title: "Handwritten task" });
  assert.equal(replacement.status, 422);
  await replacement.json();
  assert.equal(database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total, 0);
  const empty = await request(tasksUrl);
  assert.deepEqual(await empty.json(), []);

  database.exec(`
    CREATE TEMP TRIGGER fail_second_task
    BEFORE INSERT ON tasks WHEN NEW.title = 'Call the plumber'
    BEGIN SELECT RAISE(ABORT, 'Simulated write failure'); END
  `);
  const body = { smartAddToken };
  const failed = await send(tasksUrl, "POST", body);
  assert.equal(failed.status, 500);
  // The error was stored once, with its stack, under the id the 500 answer gave.
  const { request_id: requestId } = await failed.json();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stored = database.prepare("SELECT route, error_message, stack FROM error_events WHERE request_id = ?").all(requestId);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].route, "/tasks");
  assert.match(String(stored[0].error_message), /Simulated write failure/);
  assert.match(String(stored[0].stack), /at /);
  assert.equal(database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total, 0);
  database.exec("DROP TRIGGER fail_second_task");

  const replies = await Promise.all([
    send(tasksUrl, "POST", body),
    send(tasksUrl, "POST", body),
  ]);
  const created = replies.find((reply) => reply.status === 201);
  const repeated = replies.find((reply) => reply.status === 409);
  assert.ok(created);
  assert.ok(repeated);
  const { tasks } = await created.json();
  assert.equal(tasks.length, 2);
  const refreshed = await request(tasksUrl);
  assert.equal(refreshed.headers.get("x-cache"), "MISS");
  assert.deepEqual(await refreshed.json(), tasks);
  assert.deepEqual(tasks.map(({ title, source }: { title: string; source: string }) => ({ title, source })), [
    { title: "Buy milk", source: "smart_add" },
    { title: "Call the plumber", source: "smart_add" },
  ]);

  await repeated.json();
  assert.equal(database.prepare("SELECT COUNT(*) AS total FROM tasks").get()?.total, 2);
  assert.equal(database.prepare("SELECT COUNT(*) AS total FROM tasks WHERE user_id = ?").get(userId)?.total, 2);

  const updated = await send(`${tasksUrl}/${tasks[0].id}`, "PATCH", { status: "done" });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).source, "smart_add");
});

test("The database migration archives original tasks and gives accounts an empty list", async (t) => {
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

  // Open the database twice to check that the migration can be rerun safely.
  openTaskDatabase(path).close();
  const { database, tasksUrl, request } = await startTaskTestServer(t, undefined, openTaskDatabase(path));
  t.after(async () => {
    await rm(path);
    await rmdir(directory);
  });
  const result = await request(tasksUrl);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), []);
  const archived = database.prepare("SELECT * FROM legacy_tasks WHERE id = 1").get();
  assert.deepEqual({ ...archived }, {
    id: 1, title: "Existing task", description: "Existing details", status: "done", created_at: "2026-01-01", source: "smart_add",
  });
  const legacyTask = await request(`${tasksUrl}/1`);
  assert.equal(legacyTask.status, 404);
  await legacyTask.json();
});

test("Smart Add keeps model wording and omits a description that repeats the title", async (t) => {
  const drafts = [
    { title: "Buy milk", description: "From Kwality" },
    { title: "Call plumber", description: "About kitchen sink leak" },
    { title: "Buy coffee", description: "buy coffee." },
    { title: "Learn from the best", description: null },
  ];
  const { tasksUrl, send } = await startTaskTestServer(t, async (_text, _signal, multiple) =>
    multiple ? { tasks: drafts } : drafts[0],
  );

  const example = { text: "A sentence for Smart Add" };
  const single = await send(`${tasksUrl}/parse`, "POST", example);
  assert.equal(single.status, 200);
  assert.deepEqual(await single.json(), { title: "Buy milk", description: "From Kwality" });

  const batch = await send(`${tasksUrl}/parse?multiple=true`, "POST", example);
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
  const { database, tasksUrl, userId, request } = await startTaskTestServer(t);
  const firstDone = addTask(database, userId, "First finished task", "done");
  const pending = addTask(database, userId, "Unfinished task");
  const secondDone = addTask(database, userId, "Second finished task", "done");

  const all = await request(tasksUrl);
  assert.equal(all.status, 200);
  assert.deepEqual((await all.json()).map((task: { id: number }) => task.id), [firstDone, pending, secondDone]);

  const done = await request(`${tasksUrl}?status=done`);
  assert.equal(done.status, 200);
  assert.deepEqual((await done.json()).map((task: { id: number }) => task.id), [firstDone, secondDone]);

  const page = await request(`${tasksUrl}?status=done&limit=1&offset=1`);
  assert.equal(page.status, 200);
  assert.deepEqual((await page.json()).map((task: { id: number }) => task.id), [secondDone]);

  const pastEnd = await request(`${tasksUrl}?offset=3`);
  assert.equal(pastEnd.status, 200);
  assert.deepEqual(await pastEnd.json(), []);

  for (const query of ["status=later", "limit=0", "limit=1.5", "offset=-1"]) {
    const invalid = await request(`${tasksUrl}?${query}`);
    assert.equal(invalid.status, 422);
    assert.ok((await invalid.json()).error);
  }
});

test("Successful task writes invalidate the owner's cached lists immediately", async (t) => {
  const { database, tasksUrl, userId, request, send } = await startTaskTestServer(t);
  const existing = addTask(database, userId, "Already finished", "done");
  const other = addSession(database, "other-cache-owner@example.com");
  const otherId = addTask(database, other.userId, "Private finished task", "done");
  const donePage = `${tasksUrl}?status=done&limit=10&offset=0`;

  async function checkList(response: Response, cacheStatus: "HIT" | "MISS", ids: number[]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-cache"), cacheStatus);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual((await response.json()).map((task: { id: number }) => task.id), ids);
  }

  await checkList(await request(donePage), "MISS", [existing]);
  await checkList(await request(`${tasksUrl}?offset=00&limit=010&status=done`), "HIT", [existing]);
  await checkList(await request(tasksUrl), "MISS", [existing]);
  const otherList = () => fetch(donePage, { headers: { Cookie: other.cookie } });
  await checkList(await otherList(), "MISS", [otherId]);

  const created = await send(tasksUrl, "POST", { title: "Newly finished", status: "done" });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  await checkList(await request(donePage), "MISS", [existing, id]);
  await checkList(await request(tasksUrl), "MISS", [existing, id]);

  const taskUrl = `${tasksUrl}/${id}`;
  const replaced = await send(taskUrl, "PUT", { title: "Still to do", status: "todo" });
  assert.equal(replaced.status, 200);
  await replaced.json();
  await checkList(await request(donePage), "MISS", [existing]);

  const patched = await send(taskUrl, "PATCH", { status: "done" });
  assert.equal(patched.status, 200);
  await patched.json();
  await checkList(await request(donePage), "MISS", [existing, id]);

  const deleted = await request(taskUrl, { method: "DELETE" });
  assert.equal(deleted.status, 204);
  await checkList(await request(donePage), "MISS", [existing]);
  await checkList(await otherList(), "HIT", [otherId]);
});

test("Saving a task reminder enqueues, reschedules, or cancels its job", async (t) => {
  const { database, tasksUrl, userId, request, send } = await startTaskTestServer(t);
  const jobs = () => database.prepare(
    "SELECT id, type, payload, run_at, status, attempts, last_error FROM jobs WHERE type = 'task_reminder' ORDER BY id",
  ).all();

  for (const remind_at of ["2030-01-02", "2030-02-30T09:00:00Z", "2030-01-02T09:00:00", 123]) {
    const invalid = await send(tasksUrl, "POST", { title: "Invalid time", remind_at });
    assert.equal(invalid.status, 422);
    await invalid.body?.cancel();
  }
  assert.deepEqual(jobs(), []);

  const created = await send(tasksUrl, "POST", { title: "Call the plumber", remind_at: "2030-01-02T09:00:00+05:30" });
  assert.equal(created.status, 201);
  const task = await created.json();
  assert.equal(task.remind_at, "2030-01-02T03:30:00.000Z");
  const [first] = jobs();
  assert.equal(first.type, "task_reminder");
  assert.equal(first.run_at, task.remind_at);
  assert.equal(first.status, "pending");
  assert.equal(first.attempts, 0);
  assert.equal(first.last_error, null);
  assert.ok(typeof first.payload === "string");
  assert.deepEqual(JSON.parse(first.payload), { task_id: task.id, user_id: userId });

  const taskUrl = `${tasksUrl}/${task.id}`;
  const same = await send(taskUrl, "PATCH", { title: "Call again", remind_at: "2030-01-02T03:30:00Z" });
  assert.equal(same.status, 200);
  await same.body?.cancel();
  assert.deepEqual(jobs(), [first]);

  const updated = await send(taskUrl, "PATCH", { remind_at: "2030-01-03T12:00:00Z" });
  assert.equal(updated.status, 200);
  const [replacement] = jobs();
  assert.notEqual(replacement.id, first.id);
  assert.equal(replacement.run_at, "2030-01-03T12:00:00.000Z");
  assert.equal(jobs().length, 1);
  await updated.body?.cancel();

  database.exec(`CREATE TEMP TRIGGER fail_reminder_job BEFORE INSERT ON jobs
    BEGIN SELECT RAISE(ABORT, 'Simulated enqueue failure'); END`);
  t.mock.method(console, "error", () => {});
  const failed = await send(taskUrl, "PATCH", { remind_at: "2030-01-05T12:00:00Z" });
  assert.equal(failed.status, 500);
  await failed.body?.cancel();
  database.exec("DROP TRIGGER fail_reminder_job");
  assert.deepEqual(jobs(), [replacement]);
  assert.equal((await (await request(taskUrl)).json()).remind_at, replacement.run_at);

  const cleared = await send(taskUrl, "PATCH", { remind_at: null });
  assert.equal(cleared.status, 200);
  assert.equal(Object.hasOwn(await cleared.json(), "remind_at"), false);
  assert.deepEqual(jobs(), []);

  const rescheduled = await send(taskUrl, "PATCH", { remind_at: "2030-01-04T12:00:00Z" });
  assert.equal(rescheduled.status, 200);
  await rescheduled.body?.cancel();
  const deleted = await request(taskUrl, { method: "DELETE" });
  assert.equal(deleted.status, 204);
  assert.deepEqual(jobs(), []);
});

test("Creating a task or changing its text queues one embed_task job; other edits do not", async (t) => {
  const { database, tasksUrl, userId, send } = await startTaskTestServer(t);
  const embedJobs = () => database.prepare(
    "SELECT id, task_id, payload, status FROM jobs WHERE type = 'embed_task' ORDER BY id",
  ).all().map((job) => ({ ...job }));

  const created = await send(tasksUrl, "POST", { title: "Call the plumber" });
  assert.equal(created.status, 201);
  const task = await created.json();
  const [first] = embedJobs();
  assert.deepEqual(first, {
    id: first.id, task_id: task.id, payload: JSON.stringify({ task_id: task.id, user_id: userId }), status: "pending",
  });

  // The request only queued work; nothing was embedded yet.
  assert.equal(database.prepare("SELECT embedding FROM tasks WHERE id = ?").get(task.id)?.embedding, null);

  const taskUrl = `${tasksUrl}/${task.id}`;
  for (const body of [{ status: "done" }, { title: "Call the plumber" }]) {
    const unchanged = await send(taskUrl, "PATCH", body);
    assert.equal(unchanged.status, 200);
    await unchanged.body?.cancel();
  }
  assert.deepEqual(embedJobs(), [first], "Same text, so no new job");

  // Pretend the worker already embedded it, then change the description.
  database.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(first.id);
  database.prepare("UPDATE tasks SET embedding = '[1]', embedded_at = 'then' WHERE id = ?").run(task.id);
  const edited = await send(taskUrl, "PATCH", { description: "The kitchen sink is leaking" });
  assert.equal(edited.status, 200);
  await edited.body?.cancel();
  assert.deepEqual(embedJobs().map((job) => job.status), ["done", "pending"]);
  assert.deepEqual({ ...database.prepare("SELECT embedding, embedded_at FROM tasks WHERE id = ?").get(task.id) },
    { embedding: null, embedded_at: null }, "The out-of-date vector is cleared");

  // Several quick edits still leave just one waiting job.
  for (const title of ["Call a plumber", "Call the plumber today"]) {
    const replaced = await send(taskUrl, "PUT", { title, status: "todo" });
    assert.equal(replaced.status, 200);
    await replaced.body?.cancel();
  }
  assert.deepEqual(embedJobs().map((job) => job.status), ["done", "pending"]);
});

test("Workers claim only due jobs, recover an abandoned claim, and deliver one private notification", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "task-tracker-worker-"));
  const path = join(directory, "tasks.sqlite");
  const { database, tasksUrl, request, send } = await startTaskTestServer(t, undefined, openTaskDatabase(path));
  const secondConnection = useSqliteDatabase(openTaskDatabase(path));
  t.after(async () => {
    await secondConnection.close();
    await rm(path);
    await rmdir(directory);
  });
  let now = Date.parse("2030-01-02T09:00:00Z");
  const firstWorker = createReminderQueue(useSqliteDatabase(database), () => now);
  const secondWorker = createReminderQueue(secondConnection, () => now);
  const due = await send(tasksUrl, "POST", { title: "Call the plumber", remind_at: "2030-01-02T09:00:00Z" });
  const future = await send(tasksUrl, "POST", { title: "Buy milk", remind_at: "2030-01-03T09:00:00Z" });
  assert.equal(due.status, 201);
  assert.equal(future.status, 201);
  const dueTask = await due.json();
  const futureTask = await future.json();

  const firstClaims = await Promise.all([firstWorker.claim(), secondWorker.claim()]);
  const [claim, ...duplicates] = firstClaims.filter((item) => item !== undefined);
  assert.ok(claim);
  assert.equal(claim.taskId, dueTask.id);
  assert.deepEqual(duplicates, []);
  assert.equal(await firstWorker.deliver(claim), true);
  assert.equal(await firstWorker.fail(claim, new Error("Delivery was committed before the worker lost its connection")), undefined);

  now += 59_999;
  assert.equal(await secondWorker.claim(), undefined);
  now += 1;
  const recovered = await secondWorker.claim();
  assert.ok(recovered);
  assert.equal(recovered.id, claim.id);
  assert.notEqual(recovered.token, claim.token);
  await firstWorker.complete(claim);
  const status = () => database.prepare("SELECT status FROM jobs WHERE id = ?").get(claim.id)?.status;
  assert.equal(status(), "running");
  assert.equal(await secondWorker.deliver(recovered), false);
  await secondWorker.complete(recovered);
  assert.equal(status(), "done");
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM deliveries").get()?.count, 1);
  assert.equal(database.prepare("SELECT status FROM jobs WHERE task_id = ? AND type = 'task_reminder'").get(futureTask.id)?.status, "pending");

  const url = new URL("/notifications", tasksUrl);
  const owner = await request(url);
  assert.equal(owner.status, 200);
  assert.deepEqual(await owner.json(), [{
    id: claim.id, task_id: dueTask.id, message: "Reminder: Call the plumber", created_at: "2030-01-02T09:00:00.000Z",
  }]);
  const other = addSession(database, "unrelated-notifications@example.com");
  const filtered = await fetch(url, { headers: { Cookie: other.cookie } });
  assert.deepEqual(await filtered.json(), []);
  const unauthorized = await fetch(url);
  assert.equal(unauthorized.status, 401);
  await unauthorized.body?.cancel();
});

test("GET /tasks/{id} finds one task and returns 404 for a missing ID", async (t) => {
  const { database, tasksUrl, userId, request } = await startTaskTestServer(t);
  const id = addTask(database, userId, "Buy milk");
  const response = await request(`${tasksUrl}/${id}`);
  assert.equal(response.status, 200);
  const task = await response.json();
  assert.equal(task.id, id);
  assert.equal(task.title, "Buy milk");

  const missing = await request(`${tasksUrl}/${id + 1}`);
  assert.equal(missing.status, 404);
  assert.deepEqual(withoutRequestId(await missing.json()), { error: "Task not found" });
});

test("PUT /tasks/{id} saves changes and preserves the task's ID and creation time", async (t) => {
  const { database, tasksUrl, userId, send } = await startTaskTestServer(t);
  const id = addTask(database, userId, "Buy milk");
  const original = database.prepare("SELECT created_at FROM tasks WHERE id = ?").get(id);
  const update = { title: "Buy oat milk", description: "Two cartons", status: "done" };
  const response = await send(`${tasksUrl}/${id}`, "PUT", update);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id, ...update, created_at: original?.created_at });
  assert.equal(database.prepare("SELECT status FROM tasks WHERE id = ?").get(id)?.status, "done");

  const missing = await send(`${tasksUrl}/${id + 1}`, "PUT", update);
  assert.equal(missing.status, 404);
  assert.deepEqual(withoutRequestId(await missing.json()), { error: "Task not found" });
});

test("PATCH /tasks/{id} changes supplied fields and can clear the description", async (t) => {
  const { database, tasksUrl, userId, send } = await startTaskTestServer(t);
  const id = addTask(database, userId, "Buy milk", "todo", "Two cartons");
  const original = database.prepare("SELECT created_at FROM tasks WHERE id = ?").get(id);
  const url = `${tasksUrl}/${id}`;
  const response = await send(url, "PATCH", { status: "done" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id,
    title: "Buy milk",
    description: "Two cartons",
    status: "done",
    created_at: original?.created_at,
  });

  const cleared = await send(url, "PATCH", { title: "Buy oat milk", description: null });
  assert.equal(cleared.status, 200);
  const updated = await cleared.json();
  assert.equal(updated.title, "Buy oat milk");
  assert.equal(updated.description, null);
  assert.equal(updated.status, "done");

  for (const input of [{}, { title: " " }, { description: 3 }, { status: "later" }]) {
    const invalid = await send(url, "PATCH", input);
    assert.equal(invalid.status, 422);
    assert.ok((await invalid.json()).error);
  }
  assert.equal(database.prepare("SELECT status FROM tasks WHERE id = ?").get(id)?.status, "done");

  const missing = await send(`${tasksUrl}/${id + 1}`, "PATCH", { status: "done" });
  assert.equal(missing.status, 404);
  assert.deepEqual(withoutRequestId(await missing.json()), { error: "Task not found" });
});

test("DELETE /tasks/{id} removes only the requested task and returns an empty 204", async (t) => {
  const { database, tasksUrl, userId, request } = await startTaskTestServer(t);
  const id = addTask(database, userId, "Buy milk");
  const otherId = addTask(database, userId, "Read a chapter");
  const response = await request(`${tasksUrl}/${id}`, { method: "DELETE" });
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.deepEqual(database.prepare("SELECT id FROM tasks ORDER BY id").all().map((task) => task.id), [otherId]);

  const missing = await request(`${tasksUrl}/${id}`, { method: "DELETE" });
  assert.equal(missing.status, 404);
  assert.deepEqual(withoutRequestId(await missing.json()), { error: "Task not found" });
});

test("Task routes support HEAD and return 405 with Allow for unsupported methods", async (t) => {
  const { database, tasksUrl, userId, request } = await startTaskTestServer(t);
  const id = addTask(database, userId, "Buy milk");
  const taskUrl = `${tasksUrl}/${id}`;

  for (const url of [tasksUrl, taskUrl]) {
    const head = await request(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "application/json");
    assert.equal(await head.text(), "");
  }

  const collection = await request(tasksUrl, { method: "PUT" });
  assert.equal(collection.status, 405);
  assert.equal(collection.headers.get("allow"), "GET, HEAD, POST");
  assert.deepEqual(withoutRequestId(await collection.json()), { error: "Method not allowed" });

  const item = await request(taskUrl, { method: "POST" });
  assert.equal(item.status, 405);
  assert.equal(item.headers.get("allow"), "GET, HEAD, PUT, PATCH, DELETE");
  assert.deepEqual(withoutRequestId(await item.json()), { error: "Method not allowed" });

  const unknown = await fetch(new URL("/unknown", tasksUrl), { method: "POST" });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get("allow"), null);
  assert.deepEqual(withoutRequestId(await unknown.json()), { error: "Route not found" });
});
