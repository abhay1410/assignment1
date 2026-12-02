import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase, type TaskDatabase } from "../database.ts";
import { openPostgresDatabase } from "../postgres.ts";

const taskCount = 50;
const warmupCount = 10;
const sampleCount = 100;
const burstCount = 50;
const burstMode = process.argv.includes("--burst");
const databaseUrl = process.env.BENCHMARK_DATABASE_URL?.trim();
const database = databaseUrl
  ? await openPostgresDatabase(databaseUrl).catch(() => {
      throw new Error("Could not open the PostgreSQL benchmark database.");
    })
  : useSqliteDatabase(openTaskDatabase(":memory:"));

const cacheEnabled = process.env.TASKS_CACHE !== "0";
const databaseName = databaseUrl ? "PostgreSQL" : "in-memory SQLite";
const cacheMode = cacheEnabled ? "ON" : "OFF";
const allSessionsChecked = Promise.withResolvers<void>();
let sessionQueries = 0;
let taskListQueries = 0;

const benchmarkDatabase: TaskDatabase = burstMode ? {
  ...database,
  async query(sql, values) {
    if (/\bFROM\s+tasks\b/i.test(sql) && /\bLIMIT\b/i.test(sql)) {
      // Keep the first list load pending until every request can reach the cold cache.
      await allSessionsChecked.promise;
      await nextTurn();
      taskListQueries++;
    }
    const rows = await database.query(sql, values);
    if (/\bFROM\s+sessions\b/i.test(sql)) {
      sessionQueries++;
      if (sessionQueries === burstCount) allSessionsChecked.resolve();
    }
    return rows;
  },
} : database;

const server = createTaskServer(benchmarkDatabase, undefined, false, { cacheEnabled });
const email = `tracker-benchmark-${randomUUID()}@example.com`;
const credentials = { email, password: randomBytes(24).toString("hex") };
let accountCreated = false;

function percentile(sorted: number[], fraction: number) {
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function measureBurst(getTasks: () => Promise<Response>) {
  const responses = await Promise.all(Array.from({ length: burstCount }, async () => {
    const response = await getTasks();
    const tasks = await response.json();
    assert.equal(tasks.length, taskCount, "Each burst response should contain the full task list.");
    return response.headers.get("x-cache");
  }));
  const misses = responses.filter((status) => status === "MISS").length;
  assert.equal(misses, burstCount, "All burst requests should reach the cold cache before the first load completes.");
  assert.equal(taskListQueries, cacheEnabled ? 1 : burstCount, "Unexpected number of task-list queries.");
  assert.equal(sessionQueries, burstCount, "Each burst request should check its session.");

  console.log(`${burstCount} concurrent cold-cache requests, ${databaseName}, cache ${cacheMode}`);
  console.log(`X-Cache: ${misses} MISS`);
  console.log(`Task-list queries ${taskListQueries} | Session queries ${sessionQueries}`);
}

async function measureLatency(getTasks: () => Promise<Response>) {
  for (let index = 0; index < warmupCount; index++) {
    const response = await getTasks();
    const tasks = await response.json();
    assert.equal(tasks.length, taskCount, "The benchmark should read the full fixture.");
  }

  const times: number[] = [];
  let hits = 0;
  let misses = 0;
  for (let index = 0; index < sampleCount; index++) {
    const start = performance.now();
    const response = await getTasks();
    await response.arrayBuffer();
    times.push(performance.now() - start);

    const outcome = response.headers.get("x-cache");
    if (outcome === "HIT") hits++;
    if (outcome === "MISS") misses++;
  }

  times.sort((a, b) => a - b);
  console.log(`${sampleCount} measured requests, ${taskCount} tasks, ${databaseName}, cache ${cacheMode}`);
  console.log(`p50 ${percentile(times, 0.50).toFixed(2)} ms | p95 ${percentile(times, 0.95).toFixed(2)} ms`);
  console.log(`X-Cache: ${hits} HIT, ${misses} MISS, ${sampleCount - hits - misses} without the header`);
}

try {
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  async function authenticate(path: "signup" | "login", expectedStatus: number) {
    const response = await fetch(`${origin}/auth/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(credentials),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, expectedStatus, `POST /auth/${path}`);
    return response;
  }

  const signup = await authenticate("signup", 201);
  accountCreated = true;
  const { id: userId } = await signup.json();
  assert.equal(typeof userId, "number");
  await database.transaction(Array.from({ length: taskCount }, (_, index) => ({
    sql: "INSERT INTO tasks (user_id, title, description, status) VALUES ($1, $2, $3, $4)",
    values: [userId, `Benchmark task ${index + 1}`, `Description for task ${index + 1}.`, index % 2 ? "done" : "todo"],
  })));

  const login = await authenticate("login", 200);
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie, "The benchmark account did not receive a session cookie.");
  const taskHeaders = { Cookie: cookie };
  await login.json();

  async function getTasks() {
    const response = await fetch(`${origin}/tasks`, {
      headers: taskHeaders,
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, "GET /tasks");
    return response;
  }

  if (burstMode) {
    await measureBurst(getTasks);
  } else {
    await measureLatency(getTasks);
  }
} finally {
  allSessionsChecked.resolve();
  try {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    if (accountCreated) await database.query("DELETE FROM users WHERE email = $1", [email]);
  } finally {
    await database.close();
  }
}
