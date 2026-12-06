import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { insertOutboxEvent } from "../activity-outbox.ts";
import { openTaskDatabase, useSqliteDatabase, type TaskDatabase } from "../database.ts";
import { openPostgresDatabase } from "../postgres.ts";
import { createScratchPostgres } from "./scratch-postgres.ts";

// Run against PostgreSQL too:  $env:TEST_DATABASE_URL = 'postgres://postgres:localtest@127.0.0.1:55432/postgres'
const postgresUrl = process.env.TEST_DATABASE_URL;

async function addUser(database: TaskDatabase) {
  const [user] = await database.query(
    "INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [`outbox-${randomUUID()}@example.com`]);
  return Number(user.id);
}

/** Inserts a task and its "created" event the way the app will: one transaction, the event uses the new id. */
function createTaskWithEvent(database: TaskDatabase, userId: number, title: string, afterBoth?: () => void) {
  return database.withTransaction(async (tx) => {
    const [task] = await tx.query("INSERT INTO tasks (user_id, title) VALUES ($1, $2) RETURNING id, title, description, status", [userId, title]);
    const event = { action: "created" as const, userId, taskId: Number(task.id), task: { title, description: null, status: "todo" } };
    const { sql, values } = insertOutboxEvent(event, new Date("2030-01-01T09:00:00.000Z"));
    await tx.query(sql, values);
    afterBoth?.();
    return Number(task.id);
  });
}

async function countFor(database: TaskDatabase, userId: number) {
  const [tasks] = await database.query("SELECT COUNT(*) AS n FROM tasks WHERE user_id = $1", [userId]);
  const [events] = await database.query("SELECT COUNT(*) AS n FROM activity_outbox WHERE user_id = $1", [userId]);
  return { tasks: Number(tasks.n), events: Number(events.n) };
}

function outboxContract(name: string, open: () => Promise<{ database: TaskDatabase; cleanup(): Promise<void> }>) {
  describe(name, () => {
    test("A task and its outbox event commit together, and the event is waiting to be copied", async () => {
      const { database, cleanup } = await open();
      try {
        const userId = await addUser(database);
        const taskId = await createTaskWithEvent(database, userId, "Call the plumber");
        assert.deepEqual(await countFor(database, userId), { tasks: 1, events: 1 });

        const [row] = await database.query(
          "SELECT event, created_at, status, attempts, run_at FROM activity_outbox WHERE user_id = $1", [userId]);
        assert.deepEqual(JSON.parse(String(row.event)), {
          action: "created", userId, taskId, task: { title: "Call the plumber", description: null, status: "todo" },
        });
        assert.equal(row.created_at, "2030-01-01T09:00:00.000Z");
        assert.equal(row.status, "pending");
        assert.equal(Number(row.attempts), 0);
      } finally {
        await cleanup();
      }
    });

    test("If anything fails after the task insert, the task and the event are both rolled back", async () => {
      const { database, cleanup } = await open();
      try {
        const userId = await addUser(database);
        await assert.rejects(
          createTaskWithEvent(database, userId, "Never saved", () => { throw new Error("the process crashed here"); }),
          /crashed/,
        );
        assert.deepEqual(await countFor(database, userId), { tasks: 0, events: 0 });
      } finally {
        await cleanup();
      }
    });

    test("If the event cannot be written, the task is not saved either", async () => {
      const { database, cleanup } = await open();
      try {
        const userId = await addUser(database);
        await assert.rejects(database.withTransaction(async (tx) => {
          await tx.query("INSERT INTO tasks (user_id, title) VALUES ($1, 'Orphan')", [userId]);
          // user_id points at no user: the foreign key refuses the outbox row.
          const { sql, values } = insertOutboxEvent(
            { action: "created", userId: 999_999_999, taskId: 1, task: { title: "Orphan", description: null, status: "todo" } }, new Date());
          await tx.query(sql, values);
        }));
        assert.deepEqual(await countFor(database, userId), { tasks: 0, events: 0 });
      } finally {
        await cleanup();
      }
    });

    test("Transactions started at the same time both commit", async () => {
      const { database, cleanup } = await open();
      try {
        const userId = await addUser(database);
        await Promise.all([1, 2, 3].map((n) => createTaskWithEvent(database, userId, `Task ${n}`)));
        assert.deepEqual(await countFor(database, userId), { tasks: 3, events: 3 });
      } finally {
        await cleanup();
      }
    });
  });
}

outboxContract("SQLite outbox", async () => {
  const database = useSqliteDatabase(openTaskDatabase(":memory:"));
  return { database, cleanup: async () => database.close() };
});

if (postgresUrl) {
  outboxContract("PostgreSQL outbox", async () => {
    // A database of its own: other test files run at the same time against the shared one.
    const scratch = await createScratchPostgres(postgresUrl);
    const database = await openPostgresDatabase(scratch.url);
    return {
      database,
      async cleanup() {
        await database.close();
        await scratch.drop();
      },
    };
  });
}

test("On SQLite, a query that bypasses the open transaction is refused instead of joining it", async () => {
  const database = useSqliteDatabase(openTaskDatabase(":memory:"));
  try {
    const userId = await addUser(database);
    await assert.rejects(database.withTransaction(async (tx) => {
      await tx.query("INSERT INTO tasks (user_id, title) VALUES ($1, 'Inside')", [userId]);
      await database.query("INSERT INTO tasks (user_id, title) VALUES ($1, 'Outside')", [userId]);
    }), /outside the open transaction/);
    assert.deepEqual(await countFor(database, userId), { tasks: 0, events: 0 });
    // The database is usable again afterwards.
    await createTaskWithEvent(database, userId, "After");
    assert.deepEqual(await countFor(database, userId), { tasks: 1, events: 1 });
  } finally {
    database.close();
  }
});
