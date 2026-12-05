import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { embeddingDimensions } from "../embeddings.ts";
import { listEmbeddedTasks, saveTaskEmbedding } from "../task-embeddings.ts";
import { fakeEmbed } from "./fake-embedder.ts";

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
  assert.equal(await saveTaskEmbedding(database, 1, vector, new Date("2030-01-01T00:00:00Z")), true);

  const [task] = await listEmbeddedTasks(database, 1);
  assert.deepEqual(task, { id: 1, title: "Call the plumber", description: "About the leak", status: "todo", embedding: vector });
  assert.equal(sqlite.prepare("SELECT embedded_at FROM tasks WHERE id = 1").get()?.embedded_at, "2030-01-01T00:00:00.000Z");
  sqlite.close();
});

test("Only the user's own embedded tasks are listed; unembedded tasks are left out", async () => {
  const { sqlite, database } = setUp();
  await saveTaskEmbedding(database, 1, fakeEmbed("Call the plumber"));
  await saveTaskEmbedding(database, 3, fakeEmbed("Fix the tap"));

  assert.deepEqual((await listEmbeddedTasks(database, 1)).map((task) => task.id), [1]); // task 2 is not embedded, task 3 is user 2's
  assert.deepEqual((await listEmbeddedTasks(database, 2)).map((task) => task.id), [3]);
  sqlite.close();
});

test("Saving a vector of the wrong size or with bad numbers is refused", async () => {
  const { sqlite, database } = setUp();
  await assert.rejects(saveTaskEmbedding(database, 1, [0.1, 0.2]), /384 finite numbers/);
  await assert.rejects(saveTaskEmbedding(database, 1, new Array(embeddingDimensions).fill(Number.NaN)), /finite/);
  assert.deepEqual(await listEmbeddedTasks(database, 1), []);
  sqlite.close();
});

test("Saving for a task that was deleted reports false instead of failing", async () => {
  const { sqlite, database } = setUp();
  assert.equal(await saveTaskEmbedding(database, 999, fakeEmbed("Gone")), false);
  sqlite.close();
});

test("A database from before Day 9 gains the embedding columns when opened, keeping its tasks", () => {
  const folder = mkdtempSync(join(tmpdir(), "tracker-"));
  const path = join(folder, "tasks.db");
  try {
    // Make a database that looks like Day 8: same schema, but without the new columns.
    const old = openTaskDatabase(path);
    old.exec(`
      ALTER TABLE tasks DROP COLUMN embedding;
      ALTER TABLE tasks DROP COLUMN embedded_at;
      INSERT INTO users (id, email, password_hash) VALUES (1, 'a@example.com', 'x');
      INSERT INTO tasks (user_id, title) VALUES (1, 'Old task');
    `);
    old.close();

    const reopened = openTaskDatabase(path);
    const names = reopened.prepare("PRAGMA table_info(tasks)").all().map((column) => column.name);
    assert.ok(names.includes("embedding") && names.includes("embedded_at"));
    assert.deepEqual({ ...reopened.prepare("SELECT title, embedding FROM tasks").get() }, { title: "Old task", embedding: null });
    reopened.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
