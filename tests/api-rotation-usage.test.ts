import assert from "node:assert/strict";
import { test } from "node:test";
import { hashApiKey } from "../api-keys.ts";
import { startApiServer, testClock } from "./api-helpers.ts";

const hour = 60 * 60 * 1000;

async function status(response: Promise<Response>) {
  const result = await response;
  await result.body?.cancel();
  return result.status;
}

test("Rotating gives a new key with the same name, scopes and expiry; the old one works 24 more hours", async (t) => {
  const clock = testClock();
  const { sqlite, signIn, withKey } = await startApiServer(t, clock.now);
  const alice = signIn("alice@example.com");
  const old = await alice.mintKey({ name: "Laptop CLI", scopes: ["tasks:read"], expires_at: "2031-01-01T00:00:00Z" });

  clock.advance(hour);
  const response = await alice.call("POST", `/api/keys/${old.id}/rotate`);
  assert.equal(response.status, 201);
  const fresh = await response.json();
  assert.equal(response.headers.get("location"), `/api/keys/${fresh.id}`);
  assert.match(fresh.key, /^tk_live_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(fresh.key, old.key);
  assert.deepEqual([fresh.name, fresh.scopes, fresh.expires_at, fresh.created_at],
    ["Laptop CLI", ["tasks:read"], "2031-01-01T00:00:00.000Z", "2030-01-01T10:00:00.000Z"]);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM api_keys WHERE key_hash = ?").get(hashApiKey(fresh.key))?.n, 1, "stored as its hash");

  const [, oldRow] = await (await alice.call("GET", "/api/keys")).json();
  assert.deepEqual([oldRow.id, oldRow.replaced_by, oldRow.expires_at], [old.id, fresh.id, "2030-01-02T10:00:00.000Z"]);

  // Both work during the grace period...
  clock.advance(23 * hour);
  assert.equal(await status(withKey(old.key, "GET", "/api/v1/tasks")), 200);
  assert.equal(await status(withKey(fresh.key, "GET", "/api/v1/tasks")), 200);
  // ...and after 24 hours only the new one does.
  clock.advance(hour);
  const expired = await withKey(old.key, "GET", "/api/v1/tasks");
  assert.equal(expired.status, 401);
  assert.equal((await expired.json()).error.code, "api_key_expired");
  assert.equal(await status(withKey(fresh.key, "GET", "/api/v1/tasks")), 200);
});

test("A key that would expire within 24 hours anyway keeps its earlier expiry when rotated", async (t) => {
  const clock = testClock();
  const { signIn } = await startApiServer(t, clock.now);
  const alice = signIn("alice@example.com");
  const old = await alice.mintKey({ name: "Short", scopes: ["tasks:read"], expires_at: "2030-01-01T12:00:00Z" });
  const fresh = await (await alice.call("POST", `/api/keys/${old.id}/rotate`)).json();
  assert.equal(fresh.expires_at, "2030-01-01T12:00:00.000Z", "the new key does not outlive what the user chose");
  const [, oldRow] = await (await alice.call("GET", "/api/keys")).json();
  assert.equal(oldRow.expires_at, "2030-01-01T12:00:00.000Z", "three hours, not 24");
});

test("Only an active, not-yet-rotated key of your own can be rotated, and only with the session", async (t) => {
  const clock = testClock();
  const { signIn, withKey } = await startApiServer(t, clock.now);
  const alice = signIn("alice@example.com");
  const bob = signIn("bob@example.com");
  const key = await alice.mintKey();

  assert.equal(await status(bob.call("POST", `/api/keys/${key.id}/rotate`)), 404, "Bob cannot rotate Alice's key");
  assert.equal(await status(withKey(key.key, "POST", `/api/keys/${key.id}/rotate`)), 401, "a key cannot rotate itself");
  const wrongMethod = await alice.call("GET", `/api/keys/${key.id}/rotate`);
  assert.deepEqual([wrongMethod.status, wrongMethod.headers.get("allow")], [405, "POST"]);

  assert.equal(await status(alice.call("POST", `/api/keys/${key.id}/rotate`)), 201);
  const twice = await alice.call("POST", `/api/keys/${key.id}/rotate`);
  assert.equal(twice.status, 409, "rotating the old key again would leave two old keys alive");
  assert.match((await twice.json()).error, /already been rotated|active key/);

  const revoked = await alice.mintKey();
  assert.equal(await status(alice.call("DELETE", `/api/keys/${revoked.id}`)), 204);
  assert.equal(await status(alice.call("POST", `/api/keys/${revoked.id}/rotate`)), 409);
});

test("GET /api/v1/usage: requests per key per day for the last 7 days, zeros included", async (t) => {
  const clock = testClock(Date.parse("2030-01-01T23:30:00.000Z"));
  const { signIn, withKey } = await startApiServer(t, clock.now);
  const alice = signIn("alice@example.com");
  const cli = await alice.mintKey({ name: "CLI", scopes: ["tasks:read", "tasks:write"] });
  const reader = await alice.mintKey({ name: "Dashboard", scopes: ["tasks:read"] });
  const bob = signIn("bob@example.com");
  await bob.mintKey({ name: "Bob's script", scopes: ["tasks:read"] });

  for (let n = 0; n < 3; n++) await status(withKey(cli.key, "GET", "/api/v1/tasks")); // Jan 1: 3
  clock.advance(hour); // past midnight UTC: Jan 2
  for (let n = 0; n < 2; n++) await status(withKey(cli.key, "GET", "/api/v1/tasks")); // Jan 2: 2
  clock.advance(2 * 24 * hour); // Jan 4: 1
  await status(withKey(cli.key, "GET", "/api/v1/tasks"));
  clock.advance(5 * 24 * hour); // Jan 9: 1. The week shown is Jan 3 to Jan 9.
  await status(withKey(cli.key, "GET", "/api/v1/tasks"));

  // A read-only key may ask: usage needs no scope. The call itself is counted for that key.
  const response = await withKey(reader.key, "GET", "/api/v1/usage");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-ratelimit-limit"), "10", "usage calls are rate limited like the rest");
  const usage = await response.json();
  assert.deepEqual([usage.object, usage.from, usage.to], ["usage", "2030-01-03", "2030-01-09"]);
  assert.deepEqual(usage.keys.map((key: { name: string }) => key.name), ["Dashboard", "CLI"], "only Alice's keys");
  const [dashboard, cliUsage] = usage.keys;
  assert.deepEqual(cliUsage.days, [
    { date: "2030-01-03", requests: 0 },
    { date: "2030-01-04", requests: 1 },
    { date: "2030-01-05", requests: 0 },
    { date: "2030-01-06", requests: 0 },
    { date: "2030-01-07", requests: 0 },
    { date: "2030-01-08", requests: 0 },
    { date: "2030-01-09", requests: 1 },
  ]);
  assert.deepEqual([cliUsage.id, cliUsage.key_hint, cliUsage.total], [cli.id, cli.key_hint, 2], "Jan 1 and 2 are outside the week");
  assert.deepEqual([dashboard.total, dashboard.days.at(-1)], [1, { date: "2030-01-09", requests: 1 }], "this very call");

  // The person in the browser can ask too; writing to it makes no sense.
  assert.equal(await status(alice.call("GET", "/api/v1/usage")), 200);
  const post = await withKey(cli.key, "POST", "/api/v1/usage", {});
  assert.deepEqual([post.status, post.headers.get("allow")], [405, "GET, HEAD"]);
});
