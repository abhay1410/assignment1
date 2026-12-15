import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createMemoryActivityStore, type ActivityStore } from "../activity.ts";
import { createTaskServer, routeOf } from "../app.ts";
import type { TaskDatabase } from "../database.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { errorRecorder, errorsPerMinute, purgeErrorEvents } from "../error-log.ts";
import { createMetrics, latencyBucketsMs, statusClass } from "../metrics.ts";
import { createLogger, redact, requestIdFrom } from "../log.ts";
import { startApiServer, testClock } from "./api-helpers.ts";

/** A logger that keeps its lines, so a test can read exactly what would have been written. */
function collectingLogger() {
  const lines: string[] = [];
  return { lines, log: createLogger({ process: "test" }, { write: (line) => lines.push(line), level: "debug" }) };
}

/** The request lines are written when a response closes, just after the client has it. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

test("Every response has an X-Request-Id; a caller's own id is reused, an unsafe one is replaced", async (t) => {
  const { baseUrl } = await startApiServer(t);

  const minted = await fetch(`${baseUrl}/healthz`);
  assert.match(minted.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);

  const reused = await fetch(`${baseUrl}/healthz`, { headers: { "X-Request-Id": "checkout-7f3a.2" } });
  assert.equal(reused.headers.get("x-request-id"), "checkout-7f3a.2");

  for (const unsafe of ["has spaces", "x".repeat(129), "quote\"d"]) {
    const replaced = await fetch(`${baseUrl}/healthz`, { headers: { "X-Request-Id": unsafe } });
    assert.match(replaced.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/, unsafe);
  }
});

test("Error bodies carry the same request id as the header, in both error formats", async (t) => {
  const { baseUrl, withKey } = await startApiServer(t);

  const ui = await fetch(`${baseUrl}/tasks`, { headers: { "X-Request-Id": "ui-404" } });
  assert.equal(ui.status, 401);
  assert.equal((await ui.json()).request_id, "ui-404");

  const api = await withKey("tk_live_not-a-real-key", "GET", "/api/v1/tasks", undefined, { "X-Request-Id": "api-401" });
  assert.equal(api.status, 401);
  assert.equal(api.headers.get("request-id"), "api-401", "the API's Day 11 header has the same value");
  const body = await api.json();
  assert.equal(body.request_id, "api-401");
  assert.equal(body.error.code, "invalid_api_key");

  const fine = await fetch(`${baseUrl}/healthz`);
  assert.deepEqual(await fine.json(), { ok: true }, "successful answers are unchanged");
});

test("One JSON log line per request, with route, status, duration, user and key, and no secrets", async (t) => {
  const { lines, log } = collectingLogger();
  const { signIn, withKey } = await startApiServer(t, testClock().now, undefined, { log });
  const alice = signIn("alice@example.com");
  const { key, id: keyId } = await alice.mintKey();
  const cookie = "tracker_session=";

  const created = await withKey(key, "POST", "/api/v1/tasks", { title: "Pay rent", description: "password hunter2" },
    { "X-Request-Id": "create-1" });
  assert.equal(created.status, 201);
  const { id: taskId } = await created.json();
  await withKey(key, "GET", `/api/v1/tasks/${taskId}`, undefined, { "X-Request-Id": "read-1" });
  await settle();

  const parsed = lines.map((line) => JSON.parse(line)); // throws if any line is not JSON
  for (const entry of parsed) {
    assert.equal(typeof entry.level, "string");
    assert.ok(!Number.isNaN(Date.parse(entry.time)), "time is a date");
  }
  const create = parsed.find((entry) => entry.message === "request" && entry.request_id === "create-1");
  assert.ok(create, "the create request was logged");
  assert.equal(create.method, "POST");
  assert.equal(create.route, "/api/v1/tasks");
  assert.equal(create.status, 201);
  assert.equal(typeof create.duration_ms, "number");
  assert.equal(create.user_id, alice.userId);
  assert.equal(create.key_id, keyId);
  const read = parsed.find((entry) => entry.request_id === "read-1");
  assert.equal(read?.route, "/api/v1/tasks/:id", "the route, not the raw path");

  const everything = lines.join("\n");
  assert.ok(!everything.includes(key), "the API key is never logged");
  assert.ok(!everything.includes(key.slice("tk_live_".length, 20)), "not even part of it");
  assert.ok(!everything.includes(cookie), "cookies are never logged");
  assert.ok(!everything.includes("hunter2"), "request bodies are never logged");
});

test("The logger removes secrets by field name and by shape, and keeps an error's stack", () => {
  const error = new Error("Bad header: Bearer tk_live_abcdefghijklmnop");
  const safe = redact({
    password: "hunter2", authorization: "Bearer abc", cookie: "tracker_session=xyz", api_key: "k", body: { title: "x" },
    note: "sent tk_live_abcdefghijklmnop and tracker_session=xyz", error, user_id: 2,
  }) as Record<string, unknown>;
  assert.equal(safe.password, "[redacted]");
  assert.equal(safe.authorization, "[redacted]");
  assert.equal(safe.cookie, "[redacted]");
  assert.equal(safe.api_key, "[redacted]");
  assert.equal(safe.body, "[redacted]");
  assert.equal(safe.note, "sent tk_live_[redacted] and tracker_session=[redacted]");
  assert.equal(safe.user_id, 2);
  const loggedError = safe.error as { message: string; stack: string };
  assert.equal(loggedError.message, "Bad header: Bearer [redacted]");
  assert.match(loggedError.stack, /at /, "the stack is kept");
  assert.ok(!loggedError.stack.includes("abcdefghijklmnop"));
});

test("Route names group paths, and unknown paths share one name", () => {
  assert.equal(routeOf("/tasks/42"), "/tasks/:id");
  assert.equal(routeOf("/api/keys/3/rotate"), "/api/keys/:id/rotate");
  assert.equal(routeOf("/api/v1/tasks"), "/api/v1/tasks");
  assert.equal(routeOf("/wp-admin/install.php"), "unmatched");
  assert.equal(routeOf("/tasks/0"), "unmatched");
  assert.equal(requestIdFrom(["first", "second"], () => "new"), "first");
  assert.equal(requestIdFrom(undefined, () => "new"), "new");
});

// ---- Error capture --------------------------------------------------------------------------

test("An unhandled route error answers a clean 500 with the request id, and its stack is stored", async (t) => {
  const { sqlite, signIn, withKey } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const { key, id: keyId } = await alice.mintKey();
  sqlite.exec(`CREATE TEMP TRIGGER explode BEFORE INSERT ON tasks
    BEGIN SELECT RAISE(ABORT, 'Simulated bug near tk_live_secretsecretsecret'); END`);

  const failed = await withKey(key, "POST", "/api/v1/tasks", { title: "Boom" }, { "X-Request-Id": "boom-1" });
  assert.equal(failed.status, 500);
  const body = await failed.json();
  assert.deepEqual(body, { error: { type: "api_error", message: "Could not handle request" }, request_id: "boom-1" },
    "no stack or database text reaches the caller");
  await settle();

  const [row] = sqlite.prepare("SELECT * FROM error_events WHERE request_id = 'boom-1'").all();
  assert.ok(row, "the error was stored");
  assert.equal(row.message, "Unhandled error in a route");
  assert.equal(row.route, "/api/v1/tasks");
  assert.equal(row.method, "POST");
  assert.equal(row.user_id, alice.userId);
  assert.equal(row.key_id, keyId);
  assert.match(String(row.stack), /Simulated bug/);
  assert.ok(!JSON.stringify(row).includes("secretsecret"), "secrets are redacted before they are stored");
});

test("GET /admin/errors: absent without ADMIN_TOKEN, needs the token, and finds errors by request, user and time", async (t) => {
  const hidden = await startApiServer(t);
  assert.equal((await fetch(`${hidden.baseUrl}/admin/errors`)).status, 404, "no token configured: no endpoint");

  // The real clock: error rows are stamped with the time of the log line.
  const { baseUrl, sqlite, signIn, withKey } = await startApiServer(t, Date.now, undefined, { adminToken: "admin-secret" });
  const asAdmin = (query = "", token = "admin-secret") =>
    fetch(`${baseUrl}/admin/errors${query}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await fetch(`${baseUrl}/admin/errors`)).status, 401);
  assert.equal((await asAdmin("", "wrong")).status, 401);

  const alice = signIn("alice@example.com");
  const bob = signIn("bob@example.com");
  const aliceKey = (await alice.mintKey()).key;
  const bobKey = (await bob.mintKey()).key;
  sqlite.exec("CREATE TEMP TRIGGER explode BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'Simulated bug'); END");
  await withKey(aliceKey, "POST", "/api/v1/tasks", { title: "a" }, { "X-Request-Id": "alice-1" });
  await withKey(bobKey, "POST", "/api/v1/tasks", { title: "b" }, { "X-Request-Id": "bob-1" });
  await settle();

  const all = await (await asAdmin()).json();
  assert.equal(all.count, 2);
  assert.deepEqual(all.errors.map((error: { request_id: string }) => error.request_id).sort(), ["alice-1", "bob-1"]);

  const byRequest = await (await asAdmin("?request_id=bob-1")).json();
  assert.equal(byRequest.count, 1);
  assert.equal(byRequest.errors[0].user_id, bob.userId);
  assert.match(byRequest.errors[0].stack, /Simulated bug/);

  const byUser = await (await asAdmin(`?user_id=${alice.userId}`)).json();
  assert.deepEqual(byUser.errors.map((error: { request_id: string }) => error.request_id), ["alice-1"]);

  const later = await (await asAdmin(`?since=${encodeURIComponent(new Date(Date.now() + 3_600_000).toISOString())}`)).json();
  assert.equal(later.count, 0, "since filters by time");
  assert.equal((await asAdmin("?limit=500")).status, 422);
  assert.equal((await asAdmin("?since=yesterday")).status, 422);
});

test("At most 30 errors a minute are stored; the rest are counted in one row", async () => {
  const sqlite = openTaskDatabase(":memory:");
  const database = useSqliteDatabase(sqlite);
  let time = Date.parse("2030-01-01T09:00:10.000Z");
  const record = errorRecorder(database, createLogger({}, { level: "silent" }), () => time);
  const line = (n: number) => ({ time: new Date(time).toISOString(), message: "boom", error: { name: "Error", message: `#${n}` } });

  for (let n = 1; n <= 35; n++) record(line(n));
  await settle();
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM error_events").get()?.total, errorsPerMinute);

  time += 60_000;
  record(line(36));
  await settle();
  const rows = sqlite.prepare("SELECT error_name, error_message, context FROM error_events ORDER BY id DESC LIMIT 2").all();
  assert.equal(rows.length, 2);
  const summary = rows.find((row) => row.error_name === "ErrorLogCap");
  assert.ok(summary, "a row says errors were skipped");
  assert.match(String(summary.error_message), /^5 more errors/);
  assert.equal(JSON.parse(String(summary.context)).skipped, 5);
  sqlite.close();
});

test("Errors older than 30 days are deleted", async () => {
  const sqlite = openTaskDatabase(":memory:");
  const database = useSqliteDatabase(sqlite);
  const now = Date.parse("2030-02-01T00:00:00.000Z");
  for (const at of ["2029-12-01T00:00:00.000Z", "2030-01-15T00:00:00.000Z"]) {
    sqlite.prepare("INSERT INTO error_events (at, message) VALUES (?, 'boom')").run(at);
  }
  assert.equal(await purgeErrorEvents(database, now), 1);
  assert.deepEqual(sqlite.prepare("SELECT at FROM error_events").all().map((row) => row.at), ["2030-01-15T00:00:00.000Z"]);
  sqlite.close();
});

// ---- Metrics --------------------------------------------------------------------------------

/** The value of one line of Prometheus text, by its exact name and labels. */
function metric(text: string, series: string) {
  const line = text.split("\n").find((candidate) => candidate.startsWith(series + " "));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

test("GET /metrics counts requests by route and status class, after they happen", async (t) => {
  const { baseUrl } = await startApiServer(t);
  const read = async () => (await fetch(`${baseUrl}/metrics`)).text();
  const series = 'http_requests_total{method="GET",route="/healthz",status="2xx"}';

  const before = metric(await read(), series) ?? 0;
  await fetch(`${baseUrl}/healthz`);
  await fetch(`${baseUrl}/healthz`);
  await fetch(`${baseUrl}/tasks/5`); // 401: no session
  await settle();
  const after = await read();
  assert.equal(metric(after, series), before + 2);
  assert.equal(metric(after, 'http_requests_total{method="GET",route="/tasks/:id",status="4xx"}'), 1);
  assert.equal(metric(after, "tracker_database_up"), 1);
});

test("The latency histogram has cumulative buckets from 5 ms to 1 s, a +Inf bucket, a sum and a count", async () => {
  const sqlite = openTaskDatabase(":memory:");
  const metrics = createMetrics({ database: useSqliteDatabase(sqlite) });
  for (const ms of [3, 7, 30, 30, 400, 2_500]) metrics.observeRequest("GET", "/tasks", 200, ms);
  const text = await metrics.render();
  const bucket = (le: string) => metric(text, `http_request_duration_seconds_bucket{route="/tasks",le="${le}"}`);
  assert.deepEqual(latencyBucketsMs, [5, 10, 25, 50, 100, 250, 500, 1000]);
  assert.deepEqual(["0.005", "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1", "+Inf"].map(bucket), [1, 2, 2, 4, 4, 4, 5, 5, 6]);
  assert.equal(metric(text, 'http_request_duration_seconds_count{route="/tasks"}'), 6);
  assert.equal(metric(text, 'http_request_duration_seconds_sum{route="/tasks"}'), 2.97);
  assert.equal(statusClass(503), "5xx");
  sqlite.close();
});

test("/metrics reads the system's own numbers: queues, dead and late jobs, outbox, search, cache, totals", async (t) => {
  const { baseUrl, sqlite, signIn } = await startApiServer(t, Date.now);
  const alice = signIn("alice@example.com");
  await alice.call("POST", "/tasks", { title: "Water the plants", remind_at: "2020-01-01T09:00:00Z" });
  await alice.call("POST", "/tasks", { title: "Never indexed" });
  await alice.call("GET", "/tasks");
  await alice.call("GET", "/tasks");
  // One embedding job died: that task can never be found by search.
  sqlite.prepare("UPDATE jobs SET status = 'dead' WHERE type = 'embed_task' AND task_id = (SELECT id FROM tasks WHERE title = 'Never indexed')").run();
  const text = await (await fetch(`${baseUrl}/metrics`)).text();

  assert.equal(metric(text, "tracker_users"), 1);
  assert.equal(metric(text, "tracker_tasks"), 2);
  assert.equal(metric(text, "tracker_tasks_with_reminder"), 1);
  assert.equal(metric(text, 'tracker_jobs{type="task_reminder",status="pending"}'), 1);
  assert.equal(metric(text, 'tracker_jobs{type="embed_task",status="dead"}'), 1);
  assert.equal(metric(text, "tracker_jobs_dead"), 1);
  assert.ok(metric(text, 'tracker_jobs_oldest_due_seconds{type="task_reminder"}')! > 365 * 86_400, "a reminder due in 2020 is very late");
  assert.equal(metric(text, "tracker_search_tasks_not_embedded"), 2);
  assert.equal(metric(text, "tracker_search_index_failed"), 1);
  assert.equal(metric(text, 'tracker_task_list_cache_total{result="hit"}'), 1);
  assert.equal(metric(text, 'tracker_task_list_cache_total{result="miss"}'), 1);
});

test("/metrics still answers when the database does not, with tracker_database_up 0", async () => {
  const broken = { ...useSqliteDatabase(openTaskDatabase(":memory:")), query: async () => { throw new Error("connection refused"); } };
  const metrics = createMetrics({ database: broken });
  metrics.observeRequest("GET", "/healthz", 200, 1);
  const text = await metrics.render();
  assert.equal(metric(text, "tracker_database_up"), 0);
  assert.equal(metric(text, 'http_requests_total{method="GET",route="/healthz",status="2xx"}'), 1);
});

test("With ADMIN_TOKEN set, /metrics needs it", async (t) => {
  const { baseUrl } = await startApiServer(t, Date.now, undefined, { adminToken: "admin-secret" });
  assert.equal((await fetch(`${baseUrl}/metrics`)).status, 401);
  const allowed = await fetch(`${baseUrl}/metrics`, { headers: { Authorization: "Bearer admin-secret" } });
  assert.equal(allowed.status, 200);
  assert.match(allowed.headers.get("content-type") ?? "", /^text\/plain; version=0\.0\.4/);
});

// ---- Liveness and readiness -----------------------------------------------------------------

/** The app on a database that can be switched off and on, like a database server going away. */
async function startSwitchableServer(t: TestContext, { activity }: { activity?: ActivityStore } = {}) {
  const sqlite = openTaskDatabase(":memory:");
  const real = useSqliteDatabase(sqlite);
  const state = { down: false };
  const database: TaskDatabase = {
    ...real,
    query: (sql, values) => state.down ? Promise.reject(new Error("connect ECONNREFUSED")) : real.query(sql, values),
  };
  const server = createTaskServer(database, undefined, false, { activity, maxJobDelaySeconds: 300 });
  t.after(async () => {
    server.closeTaskSockets();
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { sqlite, state, baseUrl: `http://127.0.0.1:${port}` };
}

test("/readyz answers 503 while the database is down and 200 again when it is back; /healthz stays 200", async (t) => {
  const { state, baseUrl } = await startSwitchableServer(t);
  const ready = async () => { const response = await fetch(`${baseUrl}/readyz`); return { status: response.status, body: await response.json() }; };
  const health = async () => (await fetch(`${baseUrl}/healthz`)).status;

  let answer = await ready();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.status, "ready");
  assert.equal(answer.body.checks.database.ok, true);
  assert.equal(await health(), 200);

  state.down = true;
  answer = await ready();
  assert.equal(answer.status, 503);
  assert.equal(answer.body.status, "not_ready");
  assert.deepEqual([answer.body.checks.database.ok, answer.body.checks.database.reason], [false, "error"]);
  assert.ok(!JSON.stringify(answer.body).includes("ECONNREFUSED"), "no error text in the answer");
  assert.equal(await health(), 200, "liveness does not depend on the database");

  state.down = false;
  answer = await ready();
  assert.equal(answer.status, 200, "ready again as soon as the database is back");
  assert.equal(answer.body.status, "ready");
  assert.equal(await health(), 200);
});

test("MongoDB down or a worker behind makes /readyz degraded, but still 200", async (t) => {
  const store = createMemoryActivityStore();
  let mongoUp = true;
  store.ping = async () => { if (!mongoUp) throw new Error("MongoServerSelectionError"); };
  const { sqlite, baseUrl } = await startSwitchableServer(t, { activity: store });
  const ready = async () => { const response = await fetch(`${baseUrl}/readyz`); return { status: response.status, body: await response.json() }; };

  mongoUp = false;
  let answer = await ready();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.status, "degraded");
  assert.equal(answer.body.checks.activity_feed.ok, false);
  mongoUp = true;

  // A reminder that was due 20 minutes ago and is still waiting: the worker is not draining.
  sqlite.prepare("INSERT INTO users (email, password_hash) VALUES ('a@example.com', 'x')").run();
  sqlite.prepare("INSERT INTO tasks (user_id, title, remind_at) VALUES (1, 'Late', ?)").run(new Date(Date.now() - 20 * 60_000).toISOString());
  answer = await ready();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.status, "degraded");
  assert.equal(answer.body.checks.worker.reason, "behind");
  assert.ok(answer.body.checks.worker.oldest_due_seconds >= 20 * 60 - 5);
});
