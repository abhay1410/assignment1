import assert from "node:assert/strict";
import { test } from "node:test";
import { openTaskDatabase, useSqliteDatabase, type TaskDatabase } from "../database.ts";
import { openPostgresDatabase } from "../postgres.ts";
import { chargeApiKey, takeToken } from "../rate-limit.ts";
import { startApiServer, testClock } from "./api-helpers.ts";
import { createScratchPostgres } from "./scratch-postgres.ts";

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
  assert.deepEqual(await refused.json(), {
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
