import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { hashApiKey } from "../api-keys.ts";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";

/** A clock the test moves by hand. */
export function testClock(start = Date.parse("2030-01-01T09:00:00.000Z")) {
  let time = start;
  return { now: () => time, advance: (ms: number) => { time += ms; } };
}

/** Starts the app on an in-memory database, with a way to sign people in. */
export async function startApiServer(t: TestContext, now = testClock().now) {
  const sqlite = openTaskDatabase(":memory:");
  const server = createTaskServer(useSqliteDatabase(sqlite), undefined, false, { now });
  t.after(async () => {
    server.closeTaskSockets();
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  function signIn(email: string) {
    const userId = Number(sqlite.prepare("INSERT INTO users (email, password_hash) VALUES (?, 'x')").run(email).lastInsertRowid);
    const token = randomBytes(32).toString("base64url");
    sqlite.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(createHash("sha256").update(token).digest("hex"), userId, Date.now() + 60_000);
    const cookie = `tracker_session=${token}`;
    const call = (method: string, path: string, body?: object, headers: Record<string, string> = {}) =>
      fetch(baseUrl + path, {
        method,
        headers: { Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body && JSON.stringify(body),
      });
    return {
      userId,
      call,
      async mintKey(input: object = { name: "CLI", scopes: ["tasks:read", "tasks:write"] }) {
        const response = await call("POST", "/api/keys", input);
        assert.equal(response.status, 201);
        return (await response.json()) as { id: number; key: string; key_hint: string; scopes: string[] };
      },
    };
  }

  /** Calls the API as a program would: no cookie, just the key. */
  const withKey = (key: string, method: string, path: string, body?: object) =>
    fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body && JSON.stringify(body),
    });

  return { sqlite, baseUrl, signIn, withKey };
}

/** Every text value in every table, to prove a secret is stored nowhere. */
function everyStoredValue(sqlite: DatabaseSync) {
  const values: string[] = [];
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  for (const { name } of tables) {
    for (const row of sqlite.prepare(`SELECT * FROM "${String(name)}"`).all()) {
      for (const value of Object.values(row)) if (value !== null) values.push(String(value));
    }
  }
  return values;
}

test("Minting a key returns it once; the database keeps only its SHA-256 hash", async (t) => {
  const { sqlite, signIn } = await startApiServer(t);
  const alice = signIn("alice@example.com");

  const response = await alice.call("POST", "/api/keys", { name: "My CLI", scopes: ["tasks:read"], expires_at: "2030-06-01T00:00:00Z" });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const created = await response.json();
  assert.match(created.key, /^tk_live_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual({ ...created, id: 0, key: "" }, {
    id: 0, key: "", name: "My CLI", key_hint: created.key.slice(-4), scopes: ["tasks:read"],
    created_at: "2030-01-01T09:00:00.000Z", expires_at: "2030-06-01T00:00:00.000Z",
    revoked_at: null, last_used_at: null, request_count: 0,
  });

  const stored = everyStoredValue(sqlite);
  assert.ok(!stored.some((value) => value.includes(created.key)), "the raw key is stored nowhere");
  assert.ok(stored.includes(hashApiKey(created.key)), "its hash is");
});

test("The list shows name, scopes, dates and usage, but never the key or its hash", async (t) => {
  const { signIn } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const first = await alice.mintKey({ name: "Laptop", scopes: ["tasks:read"] });
  const second = await alice.mintKey({ name: "Zapier", scopes: ["tasks:read", "tasks:write"] });

  const response = await alice.call("GET", "/api/keys");
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes(first.key) && !text.includes(second.key));
  assert.ok(!text.includes(hashApiKey(first.key)));
  const keys = JSON.parse(text);
  assert.deepEqual(keys.map((key: { name: string }) => key.name), ["Zapier", "Laptop"], "newest first");
  assert.deepEqual(Object.keys(keys[0]).sort(),
    ["created_at", "expires_at", "id", "key_hint", "last_used_at", "name", "request_count", "revoked_at", "scopes"]);
});

test("Only a signed-in person can manage keys: no session, or only an API key, is 401", async (t) => {
  const { baseUrl, signIn, withKey } = await startApiServer(t);
  const { key } = await signIn("alice@example.com").mintKey();

  assert.equal((await fetch(`${baseUrl}/api/keys`)).status, 401);
  for (const [method, path] of [["GET", "/api/keys"], ["POST", "/api/keys"], ["DELETE", "/api/keys/1"]] as const) {
    const response = await withKey(key, method, path, method === "POST" ? { name: "Another", scopes: ["tasks:read"] } : undefined);
    assert.equal(response.status, 401, `${method} ${path} with a key`);
    assert.match((await response.json()).error, /API keys cannot manage keys/);
  }
});

test("Bad input is refused with 422", async (t) => {
  const { signIn } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  for (const input of [
    { name: "", scopes: ["tasks:read"] },
    { name: "No scopes", scopes: [] },
    { name: "Unknown scope", scopes: ["tasks:admin"] },
    { name: "Twice", scopes: ["tasks:read", "tasks:read"] },
    { name: "Bad date", scopes: ["tasks:read"], expires_at: "next week" },
    { name: "Already expired", scopes: ["tasks:read"], expires_at: "2029-12-31T00:00:00Z" },
    { name: "Extra field", scopes: ["tasks:read"], admin: true },
  ]) {
    const response = await alice.call("POST", "/api/keys", input);
    assert.equal(response.status, 422, JSON.stringify(input));
    await response.body?.cancel();
  }
  assert.deepEqual(await (await alice.call("GET", "/api/keys")).json(), []);
});

test("Revoking marks the key revoked; nobody can revoke someone else's key", async (t) => {
  const { signIn } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const bob = signIn("bob@example.com");
  const { id } = await alice.mintKey();

  assert.equal((await bob.call("DELETE", `/api/keys/${id}`)).status, 404, "Bob cannot revoke Alice's key");
  assert.deepEqual(await (await bob.call("GET", "/api/keys")).json(), [], "nor see it");
  assert.equal((await alice.call("GET", "/api/keys").then((r) => r.json()))[0].revoked_at, null);

  assert.equal((await alice.call("DELETE", `/api/keys/${id}`)).status, 204);
  assert.equal((await alice.call("DELETE", `/api/keys/${id}`)).status, 204, "revoking twice is fine");
  const [key] = await (await alice.call("GET", "/api/keys")).json();
  assert.equal(key.revoked_at, "2030-01-01T09:00:00.000Z");
  assert.equal((await alice.call("DELETE", "/api/keys/999")).status, 404);
});
