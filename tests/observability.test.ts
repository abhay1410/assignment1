import assert from "node:assert/strict";
import { test } from "node:test";
import { routeOf } from "../app.ts";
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
