import assert from "node:assert/strict";
import { test } from "node:test";
import { openTaskDatabase, useSqliteDatabase, type TaskDatabase } from "../database.ts";
import { openPostgresDatabase } from "../postgres.ts";
import type { IncomingMessage } from "node:http";
import { chargeAddress, chargeApiKey, clientAddress, purgeRateLimitRows, rateLimitPolicy, rateLimitPolicyFromEnv, takeToken } from "../rate-limit.ts";
import { startApiServer, testClock } from "./api-helpers.ts";
import { createScratchPostgres } from "./scratch-postgres.ts";

/** Error bodies name their request; check it is there, then compare the rest. */
function withoutRequestId(body: Record<string, unknown>) {
  assert.match(String(body.request_id), /^[0-9a-f-]{36}$/, "error body has a request_id");
  const { request_id: _, ...rest } = body;
  return rest;
}


const postgresUrl = process.env.TEST_DATABASE_URL;

function limitHeaders(response: Response) {
  return {
    status: response.status,
    limit: response.headers.get("x-ratelimit-limit"),
    remaining: response.headers.get("x-ratelimit-remaining"),
    reset: response.headers.get("x-ratelimit-reset"),
    retryAfter: response.headers.get("retry-after"),
  };
}

test("The bucket arithmetic: a full bucket of 10, one token back per second, never more than 10", () => {
  let state = { tokens: null as number | null, at: null as number | null };
  const take = (now: number) => {
    const { tokens, result } = takeToken(state.tokens, state.at, now);
    state = { tokens, at: now };
    return result;
  };
  for (let n = 1; n <= 10; n++) assert.equal(take(0).remaining, 10 - n);
  assert.deepEqual(take(0), { allowed: false, remaining: 0, resetSeconds: 10, retryAfterSeconds: 1 });
  assert.deepEqual(take(500), { allowed: false, remaining: 0, resetSeconds: 10, retryAfterSeconds: 1 }, "half a token is not enough");
  assert.equal(take(1_000).allowed, true, "one second later, one token");
  assert.equal(take(1_000).allowed, false);
  assert.equal(take(3_600_000).remaining, 9, "an hour of rest still only fills the bucket to 10");
});

test("A burst of 10 goes through, the 11th is 429 with Retry-After, and the bucket refills with time", async (t) => {
  const clock = testClock();
  const { signIn, withKey } = await startApiServer(t, clock.now);
  const { key } = await signIn("alice@example.com").mintKey();

  for (let n = 1; n <= 10; n++) {
    const response = await withKey(key, "GET", "/api/v1/tasks");
    await response.body?.cancel();
    assert.deepEqual(limitHeaders(response), { status: 200, limit: "10", remaining: String(10 - n), reset: String(n), retryAfter: null });
  }
  const refused = await withKey(key, "GET", "/api/v1/tasks");
  assert.deepEqual(limitHeaders(refused), { status: 429, limit: "10", remaining: "0", reset: "10", retryAfter: "1" });
  assert.deepEqual(withoutRequestId(await refused.json()), {
    error: { type: "rate_limit_error", code: "rate_limited", message: "Too many requests with this API key. Try again in 1 s." },
  });

  clock.advance(1_000);
  const oneBack = await withKey(key, "GET", "/api/v1/tasks");
  await oneBack.body?.cancel();
  assert.equal(oneBack.status, 200, "one second later, one more request");
  assert.equal((await withKey(key, "GET", "/api/v1/tasks")).status, 429);

  clock.advance(60_000);
  for (let n = 1; n <= 10; n++) {
    const response = await withKey(key, "GET", "/api/v1/tasks");
    await response.body?.cancel();
    assert.equal(response.status, 200, `request ${n} after a minute of rest`);
  }
  assert.equal((await withKey(key, "GET", "/api/v1/tasks")).status, 429, "still a burst of 10, not 60");
});

test("The limit survives a restart: it lives in the database, not in memory", async (t) => {
  const clock = testClock();
  const first = await startApiServer(t, clock.now);
  const { key } = await first.signIn("alice@example.com").mintKey();
  for (let n = 1; n <= 10; n++) await (await first.withKey(key, "GET", "/api/v1/tasks")).body?.cancel();

  // A new server process on the same database.
  const restarted = await startApiServer(t, clock.now, first.sqlite);
  const response = await restarted.withKey(key, "GET", "/api/v1/tasks");
  await response.body?.cancel();
  assert.equal(response.status, 429);
});

test("Each key has its own bucket, and the session cookie has none", async (t) => {
  const { signIn, withKey } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const { key: busy } = await alice.mintKey({ name: "Busy script", scopes: ["tasks:read"] });
  const { key: quiet } = await alice.mintKey({ name: "Quiet script", scopes: ["tasks:read"] });
  for (let n = 1; n <= 11; n++) await (await withKey(busy, "GET", "/api/v1/tasks")).body?.cancel();
  assert.equal((await withKey(busy, "GET", "/api/v1/tasks")).status, 429);

  const other = await withKey(quiet, "GET", "/api/v1/tasks");
  assert.deepEqual([other.status, other.headers.get("x-ratelimit-remaining")], [200, "9"]);
  const browser = await alice.call("GET", "/api/v1/tasks");
  assert.deepEqual([browser.status, browser.headers.get("x-ratelimit-limit")], [200, null]);
});

test("Every call is metered: request_count and last_used_at, refused calls included", async (t) => {
  const clock = testClock();
  const { signIn, withKey } = await startApiServer(t, clock.now);
  const alice = signIn("alice@example.com");
  const { key } = await alice.mintKey();
  const before = (await (await alice.call("GET", "/api/keys")).json())[0];
  assert.deepEqual([before.request_count, before.last_used_at], [0, null]);

  for (let n = 1; n <= 3; n++) {
    clock.advance(5_000);
    await (await withKey(key, "GET", "/api/v1/tasks")).body?.cancel();
  }
  await (await withKey(key, "POST", "/api/v1/tasks", { title: "" })).body?.cancel(); // a 422 is still a call
  const after = (await (await alice.call("GET", "/api/keys")).json())[0];
  assert.deepEqual([after.request_count, after.last_used_at], [4, "2030-01-01T09:00:15.000Z"]);
});

test("Requests at the same moment cannot share the last token (SQLite, and PostgreSQL with row locks)", async (t) => {
  async function check(database: TaskDatabase) {
    const [user] = await database.query("INSERT INTO users (email, password_hash) VALUES ('race@example.com', 'x') RETURNING id");
    const [key] = await database.query(
      `INSERT INTO api_keys (user_id, name, key_hash, key_hint, scopes, created_at)
        VALUES ($1, 'Race', 'hash', 'hint', 'tasks:read', '2030-01-01T00:00:00Z') RETURNING id`, [user.id]);
    const results = await Promise.all(Array.from({ length: 25 }, () => chargeApiKey(database, Number(key.id), 1_000)));
    assert.equal(results.filter((result) => result.allowed).length, 10);
    const [row] = await database.query("SELECT request_count FROM api_keys WHERE id = $1", [key.id]);
    assert.equal(Number(row.request_count), 25);
    // The address bucket's row does not exist yet when these arrive together: still exactly 20.
    const byAddress = await Promise.all(Array.from({ length: 30 }, () => chargeAddress(database, "203.0.113.50", 1_000)));
    assert.equal(byAddress.filter((result) => result.allowed).length, 20);
  }

  const sqlite = useSqliteDatabase(openTaskDatabase(":memory:"));
  try {
    await check(sqlite);
  } finally {
    sqlite.close();
  }
  if (!postgresUrl) return t.diagnostic("set TEST_DATABASE_URL to also check PostgreSQL");
  const scratch = await createScratchPostgres(postgresUrl);
  const postgres = await openPostgresDatabase(scratch.url);
  try {
    await check(postgres);
  } finally {
    await postgres.close();
    await scratch.drop();
  }
});

// ---- The second limit, per address ----

function fakeRequest(remoteAddress: string, forwardedFor?: string) {
  return { socket: { remoteAddress }, headers: forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor } } as unknown as IncomingMessage;
}

test("The caller's address: X-Forwarded-For only counts the entries our own proxies added", () => {
  assert.equal(clientAddress(fakeRequest("10.0.0.1", "203.0.113.9"), 0), "10.0.0.1", "with no proxy, the header is ignored");
  assert.equal(clientAddress(fakeRequest("10.0.0.1", "203.0.113.9"), 1), "203.0.113.9");
  // A client can put anything in the header; the proxy appends the real address at the end.
  assert.equal(clientAddress(fakeRequest("10.0.0.1", "1.1.1.1, 203.0.113.9"), 1), "203.0.113.9", "a spoofed first entry is ignored");
  assert.equal(clientAddress(fakeRequest("10.0.0.1", "203.0.113.9, 10.0.0.7"), 2), "203.0.113.9", "two proxies");
  assert.equal(clientAddress(fakeRequest("10.0.0.1"), 1), "10.0.0.1", "no header at all: the socket");
});

test("One address gets 20 quick requests, bad keys included; another address is unaffected", async (t) => {
  const clock = testClock();
  const { withKey } = await startApiServer(t, clock.now, undefined, { trustProxyHops: 1 });
  const madeUp = "tk_live_" + "x".repeat(43);
  const from = (address: string) => ({ "X-Forwarded-For": address });

  for (let n = 1; n <= 20; n++) {
    const response = await withKey(madeUp, "GET", "/api/v1/tasks", undefined, from("203.0.113.9"));
    await response.body?.cancel();
    assert.equal(response.status, 401, `guess ${n} is let through to be refused`);
  }
  const blocked = await withKey(madeUp, "GET", "/api/v1/tasks", undefined, from("203.0.113.9"));
  assert.deepEqual([blocked.status, blocked.headers.get("retry-after")], [429, "1"]);
  assert.deepEqual((await blocked.json()).error, {
    type: "rate_limit_error", code: "ip_rate_limited", message: "Too many requests from your network address. Try again in 1 s.",
  });
  const spoofed = await withKey(madeUp, "GET", "/api/v1/tasks", undefined, from("198.51.100.1, 203.0.113.9"));
  await spoofed.body?.cancel();
  assert.equal(spoofed.status, 429, "putting another address first does not help");

  const elsewhere = await withKey(madeUp, "GET", "/api/v1/tasks", undefined, from("198.51.100.1"));
  await elsewhere.body?.cancel();
  assert.equal(elsewhere.status, 401, "a different address has its own bucket");

  clock.advance(1_000); // 2 tokens a second
  for (const expected of [401, 401, 429]) {
    const response = await withKey(madeUp, "GET", "/api/v1/tasks", undefined, from("203.0.113.9"));
    await response.body?.cancel();
    assert.equal(response.status, expected);
  }
});

test("Minting more keys does not get around the limit: three keys from one machine still get 20, not 30", async (t) => {
  const { signIn, withKey } = await startApiServer(t);
  const alice = signIn("alice@example.com");
  const keys = [await alice.mintKey(), await alice.mintKey(), await alice.mintKey()];
  const statuses: number[] = [];
  for (const { key } of keys) {
    for (let n = 0; n < 10; n++) {
      const response = await withKey(key, "GET", "/api/v1/tasks");
      await response.body?.cancel();
      statuses.push(response.status);
    }
  }
  assert.deepEqual(statuses, [...Array(20).fill(200), ...Array(10).fill(429)]);
});

test("The address table stores a hash, never the address, and old rows are purged", async () => {
  const database = useSqliteDatabase(openTaskDatabase(":memory:"));
  try {
    await chargeAddress(database, "203.0.113.9", 0);
    await chargeAddress(database, "198.51.100.1", 9_000);
    const names = (await database.query("SELECT name FROM rate_limit_buckets")).map((row) => String(row.name));
    assert.equal(names.length, 2);
    for (const name of names) assert.match(name, /^ip:[0-9a-f]{64}$/);

    // 20 tokens at 2 a second: a bucket untouched for 10 s is full again, so its row can go.
    assert.deepEqual(await purgeRateLimitRows(database, 10_000), { buckets: 1, usageDays: 0 });
    assert.equal((await database.query("SELECT count(*) AS n FROM rate_limit_buckets"))[0].n, 1);
  } finally {
    database.close();
  }
});

test("Behind a proxy, login attempts are limited per caller, not for everyone at once", async (t) => {
  const { baseUrl } = await startApiServer(t, undefined, undefined, { trustProxyHops: 1 });
  const login = (forwardedFor: string) => fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
    body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
  }).then(async (response) => { await response.body?.cancel(); return response.status; });

  for (let n = 1; n <= 5; n++) assert.equal(await login("203.0.113.9"), 401, `attempt ${n}`);
  assert.equal(await login("203.0.113.9"), 429, "the sixth try from the same caller waits");
  assert.equal(await login("198.51.100.1, 203.0.113.9"), 429, "a made-up first entry does not help");
  // Before this fix every caller shared the proxy's address, so this person was blocked too.
  assert.equal(await login("198.51.100.1"), 401, "someone else can still sign in");
});

test("The key list shows what is left of each bucket right now, and looking does not use it up", async (t) => {
  const clock = testClock();
  const { signIn, withKey } = await startApiServer(t, clock.now);
  const alice = signIn("alice@example.com");
  const { key } = await alice.mintKey();
  const remaining = async () => (await (await alice.call("GET", "/api/keys")).json())[0].rate_limit;

  assert.deepEqual(await remaining(), { limit: 10, remaining: 10, reset_seconds: 0 }, "a new key: full");
  for (let n = 0; n < 4; n++) await (await withKey(key, "GET", "/api/v1/tasks")).body?.cancel();
  assert.deepEqual(await remaining(), { limit: 10, remaining: 6, reset_seconds: 4 });
  assert.deepEqual(await remaining(), { limit: 10, remaining: 6, reset_seconds: 4 }, "the page looking twice takes nothing");

  clock.advance(2_500);
  assert.deepEqual(await remaining(), { limit: 10, remaining: 8, reset_seconds: 2 }, "refilled 2.5 tokens: 8 whole ones");
  const next = await withKey(key, "GET", "/api/v1/tasks");
  await next.body?.cancel();
  assert.equal(next.headers.get("x-ratelimit-remaining"), "7", "the next request agrees with what the page showed");

  clock.advance(60_000);
  assert.deepEqual(await remaining(), { limit: 10, remaining: 10, reset_seconds: 0 }, "full again, never more");
});

test("A local load test can raise the limits through the environment, and a typo fails loudly", () => {
  assert.equal(rateLimitPolicyFromEnv(undefined, rateLimitPolicy), rateLimitPolicy, "unset: the published limits");
  assert.equal(rateLimitPolicyFromEnv("  ", rateLimitPolicy), rateLimitPolicy);
  assert.deepEqual(rateLimitPolicyFromEnv("1000, 500", rateLimitPolicy), { capacity: 1000, refillPerSecond: 500 });
  for (const bad of ["lots", "0,1", "10,0", "10"]) {
    assert.throws(() => rateLimitPolicyFromEnv(bad, rateLimitPolicy), /burst,perSecond/, bad);
  }
});
