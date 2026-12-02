import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { openPostgresDatabase } from "../postgres.ts";

const taskCount = 50;
const warmupCount = 10;
const sampleCount = 100;
const databaseUrl = process.env.BENCHMARK_DATABASE_URL?.trim();
const database = databaseUrl
  ? await openPostgresDatabase(databaseUrl).catch(() => {
      throw new Error("Could not open the PostgreSQL benchmark database.");
    })
  : useSqliteDatabase(openTaskDatabase(":memory:"));

const cacheEnabled = process.env.TASKS_CACHE !== "0";
const server = createTaskServer(database, undefined, false, { cacheEnabled });
const email = `tracker-benchmark-${randomUUID()}@example.com`;
const credentials = { email, password: randomBytes(24).toString("hex") };
let accountCreated = false;

function percentile(sorted: number[], fraction: number) {
  return sorted[Math.ceil(sorted.length * fraction) - 1];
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
  console.log(`${sampleCount} measured requests, ${taskCount} tasks, ${databaseUrl ? "PostgreSQL" : "in-memory SQLite"}, cache ${cacheEnabled ? "ON" : "OFF"}`);
  console.log(`p50 ${percentile(times, 0.50).toFixed(2)} ms | p95 ${percentile(times, 0.95).toFixed(2)} ms`);
  console.log(`X-Cache: ${hits} HIT, ${misses} MISS, ${sampleCount - hits - misses} without the header`);
} finally {
  try {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    if (accountCreated) await database.query("DELETE FROM users WHERE email = $1", [email]);
  } finally {
    await database.close();
  }
}
