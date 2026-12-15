import assert from "node:assert/strict";
import { test } from "node:test";
import { routeOf } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { errorRecorder, errorsPerMinute, purgeErrorEvents } from "../error-log.ts";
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
