import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { embeddingDimensions } from "../embeddings.ts";
import { listEmbeddedTasks, saveTaskEmbedding } from "../task-embeddings.ts";
import { fakeEmbed } from "./fake-embedder.ts";

const plumber = { id: 1, title: "Call the plumber", description: "About the leak" };
const milk = { id: 2, title: "Buy milk", description: null };
const tap = { id: 3, title: "Fix the tap", description: null };

function setUp() {
  const sqlite = openTaskDatabase(":memory:");
  sqlite.exec(`
    INSERT INTO users (id, email, password_hash) VALUES (1, 'a@example.com', 'x'), (2, 'b@example.com', 'x');
    INSERT INTO tasks (id, user_id, title, description) VALUES
      (1, 1, 'Call the plumber', 'About the leak'),
      (2, 1, 'Buy milk', NULL),
      (3, 2, 'Fix the tap', NULL);
  `);
  return { sqlite, database: useSqliteDatabase(sqlite) };
}

test("A new task starts as 'not embedded yet'", () => {
  const { sqlite } = setUp();
  const row = sqlite.prepare("SELECT embedding, embedded_at FROM tasks WHERE id = 1").get();
  assert.deepEqual({ ...row }, { embedding: null, embedded_at: null });
  sqlite.close();
});

test("A saved vector comes back exactly the same, with the time it was stored", async () => {
  const { sqlite, database } = setUp();
  const vector = fakeEmbed("Call the plumber. About the leak");
  assert.equal(await saveTaskEmbedding(database, plumber, vector, new Date("2030-01-01T00:00:00Z")), true);

  const [task] = await listEmbeddedTasks(database, 1);
  assert.deepEqual(task, { ...plumber, status: "todo", embedding: vector });
  assert.equal(sqlite.prepare("SELECT embedded_at FROM tasks WHERE id = 1").get()?.embedded_at, "2030-01-01T00:00:00.000Z");
  sqlite.close();
});

test("Only the user's own embedded tasks are listed; unembedded tasks are left out", async () => {
  const { sqlite, database } = setUp();
  await saveTaskEmbedding(database, plumber, fakeEmbed("Call the plumber"));
  await saveTaskEmbedding(database, tap, fakeEmbed("Fix the tap"));

  assert.deepEqual((await listEmbeddedTasks(database, 1)).map((task) => task.id), [1]); // task 2 is not embedded, task 3 is user 2's
  assert.deepEqual((await listEmbeddedTasks(database, 2)).map((task) => task.id), [3]);
  sqlite.close();
});

test("Saving a vector of the wrong size or with bad numbers is refused", async () => {
  const { sqlite, database } = setUp();
  await assert.rejects(saveTaskEmbedding(database, plumber, [0.1, 0.2]), /384 finite numbers/);
  await assert.rejects(saveTaskEmbedding(database, plumber, new Array(embeddingDimensions).fill(Number.NaN)), /finite/);
  assert.deepEqual(await listEmbeddedTasks(database, 1), []);
  sqlite.close();
});

test("A vector is not saved for a deleted task, or for text the task no longer has", async () => {
  const { sqlite, database } = setUp();
  assert.equal(await saveTaskEmbedding(database, { id: 999, title: "Gone", description: null }, fakeEmbed("Gone")), false);
  assert.equal(await saveTaskEmbedding(database, { ...milk, title: "Buy bread" }, fakeEmbed("Buy bread")), false);
  assert.equal(await saveTaskEmbedding(database, { ...plumber, description: null }, fakeEmbed("Call the plumber")), false);
  assert.deepEqual(await listEmbeddedTasks(database, 1), []);
  sqlite.close();
});

test("A database from before Day 9 gains the embedding columns and queues its old tasks", () => {
  const folder = mkdtempSync(join(tmpdir(), "tracker-"));
  const path = join(folder, "tasks.db");
  try {
    // Make a database that looks like Day 8: no embedding triggers, columns, or jobs.
    const old = openTaskDatabase(path);
    old.exec(`
      DROP TRIGGER tasks_embed_after_insert;
      DROP TRIGGER tasks_embed_after_text_update;
      ALTER TABLE tasks DROP COLUMN embedding;
      ALTER TABLE tasks DROP COLUMN embedded_at;
      INSERT INTO users (id, email, password_hash) VALUES (1, 'a@example.com', 'x');
      INSERT INTO tasks (user_id, title) VALUES (1, 'Old task');
    `);
    assert.equal(old.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 0);
    old.close();

    const reopened = openTaskDatabase(path);
    const names = reopened.prepare("PRAGMA table_info(tasks)").all().map((column) => column.name);
    assert.ok(names.includes("embedding") && names.includes("embedded_at"));
    assert.deepEqual({ ...reopened.prepare("SELECT title, embedding FROM tasks").get() }, { title: "Old task", embedding: null });
    assert.deepEqual(reopened.prepare("SELECT type, task_id, status FROM jobs").all().map((row) => ({ ...row })),
      [{ type: "embed_task", task_id: 1, status: "pending" }]);
    reopened.close();

    // Opening again does not queue the same task twice.
    const again = openTaskDatabase(path);
    assert.equal(again.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 1);
    again.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
