import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { openPostgresDatabase, schemaVersion, setUpSchema } from "../postgres.ts";
import { createScratchPostgres } from "./scratch-postgres.ts";
import { logger } from "../log.ts";

// Needs a disposable PostgreSQL server:  $env:TEST_DATABASE_URL = 'postgres://postgres:localtest@127.0.0.1:55432/postgres'
const serverUrl = process.env.TEST_DATABASE_URL;
const options = { skip: !serverUrl && "set TEST_DATABASE_URL to run against PostgreSQL", timeout: 60_000 };

type Database = Awaited<ReturnType<typeof openPostgresDatabase>>;

/**
 * The scene of a Render deploy: the database already has the schema (the old instance is
 * running), and the old instance's worker has a connection of its own for claiming jobs.
 */
async function deployScene(t: TestContext) {
  assert.ok(serverUrl);
  const scratch = await createScratchPostgres(serverUrl);
  const databaseName = new URL(scratch.url).pathname.slice(1);
  const oldInstance = await openPostgresDatabase(scratch.url);
  const worker = new pg.Client({ connectionString: scratch.url });
  await worker.connect();
  const opened: Database[] = [];
  t.after(async () => {
    await worker.end();
    for (const database of opened) await database.close();
    await oldInstance.close();
    await scratch.drop();
  });

  const [user] = await oldInstance.query("INSERT INTO users (email, password_hash) VALUES ('deploy@example.com', 'x') RETURNING id");
  await oldInstance.query("INSERT INTO tasks (user_id, title) VALUES ($1, 'Call the plumber')", [user.id]); // queues an embed_task job

  return {
    oldInstance,
    worker,
    /** Starts the new instance without waiting for it. */
    startNewInstance() {
      return openPostgresDatabase(scratch.url).then(
        (database) => { opened.push(database); return "started"; },
        (error: Error) => `failed: ${error.message}`,
      );
    },
    /** Waits until some connection to this database is stuck waiting for a lock. */
    async waitForLockWait() {
      for (let tries = 0; tries < 200; tries++) {
        const [waiting] = await oldInstance.query(
          "SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [databaseName]);
        if (Number(waiting.n) > 0) return;
        await delay(20);
      }
      assert.fail("nothing ever waited for a lock");
    },
    /** The next deploy changes the schema list: the stored fingerprint no longer matches. */
    async pretendSchemaChanged() {
      await oldInstance.query("UPDATE schema_version SET version = 'older-version'");
    },
  };
}

test("A fresh database is set up once, and its fingerprint is stored", options, async () => {
  assert.ok(serverUrl);
  const scratch = await createScratchPostgres(serverUrl);
  const database = await openPostgresDatabase(scratch.url);
  try {
    const [row] = await database.query("SELECT version FROM schema_version");
    assert.equal(row.version, schemaVersion);
    assert.equal(await setUpSchema(database), "current", "the next start has nothing to do");
  } finally {
    await database.close();
    await scratch.drop();
  }
});

test("A deploy with no schema change starts at once while a worker is mid-claim", options, async (t) => {
  const scene = await deployScene(t);
  // The old worker has done both steps of a claim and has not committed yet.
  await scene.worker.query("BEGIN");
  await scene.worker.query("UPDATE jobs SET claim_token = 'old-worker' WHERE id = (SELECT MIN(id) FROM jobs)");
  await scene.worker.query("SELECT title FROM tasks LIMIT 1");

  const started = performance.now();
  assert.equal(await scene.startNewInstance(), "started");
  assert.ok(performance.now() - started < 1_000, "no waiting: setup was skipped");
  await scene.worker.query("COMMIT");
});

test("A deploy that changes the schema survives a deadlock with a worker: setup retries, the claim goes through", options, async (t) => {
  const scene = await deployScene(t);
  await scene.pretendSchemaChanged();
  const logged: string[] = [];
  t.mock.method(logger, "info", (message: string, fields?: object) => logged.push(JSON.stringify({ message, ...fields })));

  // The old worker, step 1 of a claim: mark a job as ours (locks `jobs`).
  await scene.worker.query("BEGIN");
  await scene.worker.query("UPDATE jobs SET claim_token = 'old-worker' WHERE id = (SELECT MIN(id) FROM jobs)");

  // The new instance starts; its setup locks `tasks`, then waits for `jobs`.
  const starting = scene.startNewInstance();
  await scene.waitForLockWait();

  // The old worker, step 2: read the task (needs `tasks`). Opposite order: a deadlock.
  const claim = scene.worker.query("SELECT title FROM tasks LIMIT 1")
    .then(async () => { await scene.worker.query("COMMIT"); return "claimed"; })
    .catch(async (error: Error) => { await scene.worker.query("ROLLBACK"); return `failed: ${error.message}`; });

  assert.deepEqual(await Promise.all([starting, claim]), ["started", "claimed"]);
  assert.ok(logged.some((message) => /deadlock|lock wait/.test(message)), "setup said it retried");
  const [row] = await scene.oldInstance.query("SELECT version FROM schema_version");
  assert.equal(row.version, schemaVersion);
});

test("While setup waits on a long worker transaction, the running app is blocked for at most about a second at a time", options, async (t) => {
  const scene = await deployScene(t);
  await scene.pretendSchemaChanged();
  t.mock.method(console, "info", () => {});

  // A worker transaction that holds `jobs` for 3 seconds (no deadlock, just slow).
  await scene.worker.query("BEGIN");
  await scene.worker.query("UPDATE jobs SET claim_token = 'slow-worker' WHERE id = (SELECT MIN(id) FROM jobs)");
  const starting = scene.startNewInstance();
  await scene.waitForLockWait();

  // Meanwhile the old instance keeps serving: a task read must never wait long behind setup.
  const reads: number[] = [];
  const until = performance.now() + 3_000;
  while (performance.now() < until) {
    const started = performance.now();
    await scene.oldInstance.query("SELECT COUNT(*) FROM tasks");
    reads.push(performance.now() - started);
  }
  await scene.worker.query("COMMIT");

  assert.equal(await starting, "started");
  const slowest = Math.max(...reads);
  assert.ok(slowest < 1_500, `the slowest task read waited ${Math.round(slowest)} ms`);
});
