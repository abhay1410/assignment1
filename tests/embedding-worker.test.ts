import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { createEmbeddingQueue } from "../embedding-queue.ts";
import { processNextEmbedding, runEmbeddingWorker } from "../embedding-worker.ts";
import { EmbeddingUnavailableError, type Embedder } from "../embeddings.ts";
import { listEmbeddedTasks } from "../task-embeddings.ts";
import { createFakeEmbedder, fakeEmbed } from "./fake-embedder.ts";

const quietLog = { info() {}, error() {} };

function setUp(t: TestContext) {
  const sqlite = openTaskDatabase(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec("INSERT INTO users (id, email, password_hash) VALUES (1, 'a@example.com', 'x')");
  // The test clock runs a little ahead, so jobs the database just queued "now" are already due.
  let now = Date.now() + 5_000;
  const queue = createEmbeddingQueue(useSqliteDatabase(sqlite), () => now);
  const job = (taskId: number | bigint) => ({
    ...sqlite.prepare("SELECT status, attempts, run_at, last_error FROM jobs WHERE type = 'embed_task' AND task_id = ? ORDER BY id DESC").get(taskId),
  });
  const addTask = (title: string, description: string | null = null) =>
    sqlite.prepare("INSERT INTO tasks (user_id, title, description) VALUES (1, ?, ?)").run(title, description).lastInsertRowid;
  return { sqlite, database: useSqliteDatabase(sqlite), queue, job, addTask, tick: (ms: number) => (now += ms), now: () => now };
}

test("The worker embeds a queued task and marks the job done", async (t) => {
  const { database, queue, job, addTask } = setUp(t);
  const id = addTask("Call the plumber", "About the leak");
  const embedder = createFakeEmbedder();

  assert.equal(await processNextEmbedding(queue, embedder, quietLog), true);
  assert.deepEqual(embedder.calls, [["Call the plumber. About the leak"]]);
  const [task] = await listEmbeddedTasks(database, 1);
  assert.equal(task.id, Number(id));
  assert.deepEqual(task.embedding, fakeEmbed("Call the plumber. About the leak"));
  assert.equal(job(id).status, "done");

  assert.equal(await processNextEmbedding(queue, embedder, quietLog), false, "Nothing left to do");
});

test("An edit made while the model is running is not overwritten by the old vector", async (t) => {
  const { sqlite, database, queue, job, addTask } = setUp(t);
  const id = addTask("Buy milk");
  const slowEmbedder: Embedder = {
    async embed(texts) {
      sqlite.prepare("UPDATE tasks SET title = 'Buy bread' WHERE id = ?").run(id); // someone edits meanwhile
      return texts.map(fakeEmbed);
    },
  };

  await processNextEmbedding(queue, slowEmbedder, quietLog);
  assert.deepEqual(await listEmbeddedTasks(database, 1), [], "The 'Buy milk' vector was thrown away");
  assert.equal(job(id).status, "pending", "The edit queued a newer job");

  await processNextEmbedding(queue, createFakeEmbedder(), quietLog);
  assert.deepEqual((await listEmbeddedTasks(database, 1))[0].embedding, fakeEmbed("Buy bread"));
});

test("When the model is down, the job waits 30 seconds and keeps its attempts", async (t) => {
  const { database, queue, job, addTask, tick, now } = setUp(t);
  const id = addTask("Call the plumber");
  const brokenModel: Embedder = { embed: async () => { throw new EmbeddingUnavailableError(); } };

  await processNextEmbedding(queue, brokenModel, quietLog);
  assert.deepEqual(job(id), {
    status: "failed", attempts: 0, run_at: new Date(now() + 30_000).toISOString(),
    last_error: "The semantic search model is not available right now.",
  });
  tick(29_999);
  assert.equal(await processNextEmbedding(queue, createFakeEmbedder(), quietLog), false, "Too early to retry");
  tick(1);
  assert.equal(await processNextEmbedding(queue, createFakeEmbedder(), quietLog), true);
  assert.equal((await listEmbeddedTasks(database, 1)).length, 1);
});

test("Other errors back off and the job is dead after 5 attempts", async (t) => {
  const { queue, job, addTask, tick } = setUp(t);
  const id = addTask("Call the plumber");
  const buggy: Embedder = { embed: async () => { throw new Error("Unexpected bug"); } };

  for (const [index, wait] of [10_000, 20_000, 40_000, 80_000].entries()) {
    await processNextEmbedding(queue, buggy, quietLog);
    assert.deepEqual([job(id).status, job(id).attempts], ["failed", index + 1]);
    tick(wait);
  }
  await processNextEmbedding(queue, buggy, quietLog);
  assert.deepEqual([job(id).status, job(id).attempts, job(id).last_error], ["dead", 5, "Unexpected bug"]);
});

test("Deleting a task removes its waiting job", async (t) => {
  const { sqlite, queue, addTask } = setUp(t);
  const id = addTask("Never mind");
  sqlite.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  assert.equal(await processNextEmbedding(queue, createFakeEmbedder(), quietLog), false);
});

test("The worker loop embeds every waiting task and stops when asked", async (t) => {
  const { database, queue, addTask } = setUp(t);
  for (const title of ["Call the plumber", "Buy milk", "Book a dentist appointment"]) addTask(title);

  const shutdown = new AbortController();
  const embedder = createFakeEmbedder();
  const done = Promise.withResolvers<void>();
  const worker = runEmbeddingWorker(queue, {
    async embed(texts) {
      if (embedder.calls.length === 2) done.resolve();
      return embedder.embed(texts);
    },
  }, shutdown.signal, quietLog);
  await done.promise;
  shutdown.abort();
  await worker;
  assert.deepEqual((await listEmbeddedTasks(database, 1)).map((task) => task.title),
    ["Call the plumber", "Buy milk", "Book a dentist appointment"]);
});
