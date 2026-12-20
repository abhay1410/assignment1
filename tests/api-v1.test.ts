import assert from "node:assert/strict";
import { test } from "node:test";
import { startApiServer, testClock } from "./api-helpers.ts";

type ApiError = { error: { type: string; code?: string; message: string } };

async function expectError(response: Response, status: number, type: string, code?: string) {
  assert.equal(response.status, status);
  const body = (await response.json()) as ApiError;
  assert.equal(body.error.type, type);
  if (code) assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, "string");
  return body;
}

test("A key with both scopes can list, get, create, update and delete its user's tasks", async (t) => {
  const { signIn, withKey } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const { key } = await alice.mintKey();

  const created = await withKey(key, "POST", "/api/v1/tasks", { title: "Call the plumber" });
  assert.equal(created.status, 201);
  assert.match(created.headers.get("request-id") ?? "", /^[0-9a-f-]{36}$/);
  const task = await created.json();
  assert.equal(created.headers.get("location"), `/api/v1/tasks/${task.id}`);

  assert.deepEqual((await (await withKey(key, "GET", "/api/v1/tasks")).json()).map((item: { title: string }) => item.title), ["Call the plumber"]);
  assert.equal((await (await withKey(key, "GET", `/api/v1/tasks/${task.id}`)).json()).title, "Call the plumber");
  assert.equal((await (await withKey(key, "PATCH", `/api/v1/tasks/${task.id}`, { status: "done" })).json()).status, "done");
  const replaced = await withKey(key, "PUT", `/api/v1/tasks/${task.id}`, { title: "Call the plumber again", status: "todo" });
  assert.equal((await replaced.json()).title, "Call the plumber again");
  assert.equal((await withKey(key, "DELETE", `/api/v1/tasks/${task.id}`)).status, 204);
  await expectError(await withKey(key, "GET", `/api/v1/tasks/${task.id}`), 404, "not_found_error");

  // The person sees what the program did, in the normal UI routes.
  const uiTask = await withKey(key, "POST", "/api/v1/tasks", { title: "Made by a script" });
  await uiTask.body?.cancel();
  const list = await alice.call("GET", "/tasks");
  assert.deepEqual((await list.json()).map((item: { title: string }) => item.title), ["Made by a script"]);
});

test("A wrong, garbled or missing key is 401, with WWW-Authenticate and a code to act on", async (t) => {
  const { baseUrl, signIn, withKey } = await startApiServer(t);
  await signIn("alice@example.com").mintKey();

  const lookalike = `tk_live_${"A".repeat(43)}`; // the right shape, but no such key
  await expectError(await withKey(lookalike, "GET", "/api/v1/tasks"), 401, "authentication_error", "invalid_api_key");
  await expectError(await withKey("hunter2", "GET", "/api/v1/tasks"), 401, "authentication_error", "invalid_api_key");
  for (const header of ["Token abc", "Bearer", "Bearer a b", "bearer tk_live_x"]) {
    const response = await fetch(`${baseUrl}/api/v1/tasks`, { headers: { Authorization: header } });
    await expectError(response, 401, "authentication_error", "invalid_authorization_header");
  }
  const none = await fetch(`${baseUrl}/api/v1/tasks`);
  assert.equal(none.headers.get("www-authenticate"), 'Bearer realm="tracker"');
  await expectError(none, 401, "authentication_error", "missing_api_key");
});

test("A revoked key stops working on the very next request", async (t) => {
  const { signIn, withKey } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const { id, key } = await alice.mintKey();
  assert.equal((await withKey(key, "GET", "/api/v1/tasks")).status, 200);

  assert.equal((await alice.call("DELETE", `/api/keys/${id}`)).status, 204);
  await expectError(await withKey(key, "GET", "/api/v1/tasks"), 401, "authentication_error", "api_key_revoked");
});

test("An expired key is 401 from the moment it expires", async (t) => {
  const clock = testClock();
  const { signIn, withKey } = await startApiServer(t, clock.now);
  const { key } = await signIn("alice@example.com").mintKey({ name: "Temp", scopes: ["tasks:read"], expires_at: "2030-01-01T10:00:00Z" });

  clock.advance(60 * 60_000 - 1); // one millisecond before 10:00
  assert.equal((await withKey(key, "GET", "/api/v1/tasks")).status, 200);
  clock.advance(1); // 10:00 exactly
  await expectError(await withKey(key, "GET", "/api/v1/tasks"), 401, "authentication_error", "api_key_expired");
});

test("Scopes are enforced on every route: read-only keys cannot write, write-only keys cannot read", async (t) => {
  const { signIn, withKey } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const { key: full } = await alice.mintKey();
  const { key: readOnly } = await alice.mintKey({ name: "Dashboard", scopes: ["tasks:read"] });
  const { key: writeOnly } = await alice.mintKey({ name: "Inbox", scopes: ["tasks:write"] });
  const task = await (await withKey(full, "POST", "/api/v1/tasks", { title: "Call the plumber" })).json();

  assert.equal((await withKey(readOnly, "GET", "/api/v1/tasks")).status, 200);
  assert.equal((await withKey(readOnly, "GET", `/api/v1/tasks/${task.id}`)).status, 200);
  for (const [method, path, body] of [
    ["POST", "/api/v1/tasks", { title: "Sneaky" }],
    ["PUT", `/api/v1/tasks/${task.id}`, { title: "Sneaky" }],
    ["PATCH", `/api/v1/tasks/${task.id}`, { status: "done" }],
    ["DELETE", `/api/v1/tasks/${task.id}`],
  ] as const) {
    const error = await expectError(await withKey(readOnly, method, path, body), 403, "permission_error", "missing_scope");
    assert.match(error.error.message, /tasks:write/);
  }
  for (const path of ["/api/v1/tasks", `/api/v1/tasks/${task.id}`]) {
    await expectError(await withKey(writeOnly, "GET", path), 403, "permission_error", "missing_scope");
  }
  assert.equal((await withKey(writeOnly, "PATCH", `/api/v1/tasks/${task.id}`, { status: "in_progress" })).status, 200);

  const [unchanged] = await (await withKey(full, "GET", "/api/v1/tasks")).json();
  assert.deepEqual([unchanged.title, unchanged.status], ["Call the plumber", "in_progress"], "only the allowed write happened");
});

test("A key only ever sees its own user's tasks", async (t) => {
  const { signIn, withKey } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const bob = signIn("bob@example.com");
  const { key: aliceKey } = await alice.mintKey();
  const { key: bobKey } = await bob.mintKey();
  const bobsTask = await (await withKey(bobKey, "POST", "/api/v1/tasks", { title: "Bob's secret" })).json();
  await (await withKey(aliceKey, "POST", "/api/v1/tasks", { title: "Alice's task" })).body?.cancel();

  assert.deepEqual((await (await withKey(aliceKey, "GET", "/api/v1/tasks")).json()).map((item: { title: string }) => item.title), ["Alice's task"]);
  for (const [method, body] of [["GET"], ["PATCH", { status: "done" }], ["PUT", { title: "Hacked" }], ["DELETE"]] as const) {
    await expectError(await withKey(aliceKey, method, `/api/v1/tasks/${bobsTask.id}`, body), 404, "not_found_error");
  }
  assert.equal((await (await withKey(bobKey, "GET", `/api/v1/tasks/${bobsTask.id}`)).json()).title, "Bob's secret", "untouched");

  // When a request carries both, the key decides who is calling.
  const both = await alice.call("GET", "/api/v1/tasks", undefined, { Authorization: `Bearer ${bobKey}` });
  assert.deepEqual((await both.json()).map((item: { title: string }) => item.title), ["Bob's secret"]);
});

test("The session cookie works on /api/v1 too, and errors use the public format", async (t) => {
  const { signIn } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  assert.equal((await alice.call("POST", "/api/v1/tasks", { title: "From the browser" })).status, 201);
  assert.equal((await (await alice.call("GET", "/api/v1/tasks")).json()).length, 1);

  const invalid = await expectError(await alice.call("POST", "/api/v1/tasks", { title: "" }), 422, "invalid_request_error");
  assert.match(invalid.error.message, /Title/);
  // This server has no model, so search is there but answers 503, in the public format too.
  await expectError(await alice.call("GET", "/api/v1/tasks/search?q=x"), 503, "api_error");
  await expectError(await alice.call("POST", "/api/v1/tasks/parse", { text: "x" }), 404, "not_found_error");
  await expectError(await alice.call("GET", "/api/v1/users"), 404, "not_found_error");
  // The UI's own routes keep their simple format.
  const { request_id, ...uiError } = await (await alice.call("POST", "/tasks", { title: "" })).json();
  assert.deepEqual(uiError, { error: "Title must be non-empty text" });
  assert.match(request_id, /^[0-9a-f-]{36}$/);
});
