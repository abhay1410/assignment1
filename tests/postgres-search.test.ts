import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { TaskDatabase } from "../database.ts";
import { createEmbeddingQueue } from "../embedding-queue.ts";
import { processNextEmbedding } from "../embedding-worker.ts";
import { cosineSimilarity } from "../embeddings.ts";
import { openPostgresDatabase } from "../postgres.ts";
import { searchTasks } from "../semantic-search.ts";
import { createFakeEmbedder, fakeEmbed } from "./fake-embedder.ts";

// Needs a disposable PostgreSQL database with the pgvector extension available:
// $env:TEST_DATABASE_URL = 'postgres://postgres:localtest@127.0.0.1:55432/postgres'
const connectionString = process.env.TEST_DATABASE_URL;

test("PostgreSQL ranks with pgvector inside the database, per user, without loading every vector", {
  skip: !connectionString, timeout: 30_000,
}, async () => {
  assert.ok(connectionString);
  const database = await openPostgresDatabase(connectionString);
  const run = randomUUID();
  const userIds: number[] = [];
  try {
    async function addUser(name: string) {
      const [user] = await database.query(
        "INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [`${name}-${run}@example.com`]);
      userIds.push(Number(user.id));
      return Number(user.id);
    }
    async function addTask(userId: number, title: string) {
      const [task] = await database.query("INSERT INTO tasks (user_id, title) VALUES ($1, $2) RETURNING id", [userId, title]);
      return Number(task.id);
    }

    const alice = await addUser("alice");
    const bob = await addUser("bob");
    const titles = ["Buy milk", "Call the plumber", "Book a dentist appointment"];
    for (const title of titles) await addTask(alice, title);
    await addTask(bob, "Fix the leaking pipe");

    // The triggers queued the jobs; the worker embeds them into the pgvector column.
    const queue = createEmbeddingQueue(database, () => Date.now() + 5_000);
    while (await processNextEmbedding(queue, createFakeEmbedder(), { info() {}, error() {} }));

    const waiting = await addTask(alice, "Repair the tap"); // not embedded yet
    const broken = await addTask(alice, "Pipe leak");
    await database.query("UPDATE jobs SET status = 'dead' WHERE task_id = $1", [broken]);

    // Record every SQL statement the search runs.
    const statements: string[] = [];
    const spy: TaskDatabase = { ...database, query: (sql, values) => (statements.push(sql), database.query(sql, values)) };
    const result = await searchTasks(spy, createFakeEmbedder(), alice, "fix the sink", 2);

    assert.deepEqual(result.results.map((task) => task.title), ["Call the plumber", "Buy milk"], "Top 2, best first, Alice's only");
    const expected = cosineSimilarity(fakeEmbed("fix the sink"), fakeEmbed("Call the plumber"));
    assert.ok(Math.abs(result.results[0].score - expected) < 0.001, `pgvector score ${result.results[0].score}, JS ${expected}`);
    assert.equal(result.not_embedded, 2);
    assert.equal(result.index_failed, 1);
    assert.ok(statements.some((sql) => sql.includes("<=>") && sql.includes("LIMIT")), "Ranking ran in PostgreSQL");
    assert.ok(!statements.some((sql) => sql.includes("embedding::text")), "No vectors were loaded into JavaScript");
    assert.ok(waiting > 0);
  } finally {
    if (userIds.length) await database.query("DELETE FROM users WHERE id = ANY($1)", [userIds]);
    await database.close();
  }
});
