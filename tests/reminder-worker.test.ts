import assert from "node:assert/strict";
import { test } from "node:test";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { createReminderQueue } from "../reminder-queue.ts";
import { processNextReminder, runReminderWorker } from "../reminder-worker.ts";

const dueAt = "2030-01-02T09:00:00.000Z";
const quietLog = { info() {}, error() {} };

test("Five delivery failures record the backoff schedule and leave the job dead", async (t) => {
  const database = openTaskDatabase(":memory:");
  t.after(() => database.close());
  database.exec("INSERT INTO users(email, password_hash) VALUES ('retry@example.com', 'unused')");
  database.prepare("INSERT INTO tasks(user_id, title, remind_at) VALUES (1, 'Retry this', ?)").run(dueAt);
  database.exec(`CREATE TEMP TRIGGER fail_notification BEFORE INSERT ON notifications
    BEGIN SELECT RAISE(ABORT, 'Simulated notification failure'); END`);
  const row = database.prepare("SELECT status, attempts, run_at, last_error, claim_token, claimed_until FROM jobs WHERE type = 'task_reminder'");
  let now = Date.parse(dueAt);
  const queue = createReminderQueue(useSqliteDatabase(database), () => now);

  for (const [index, delay] of [10_000, 20_000, 40_000, 80_000].entries()) {
    assert.equal(await processNextReminder(queue, quietLog), true);
    assert.deepEqual({ ...row.get() }, {
      status: "failed", attempts: index + 1, run_at: new Date(now + delay).toISOString(),
      last_error: "Simulated notification failure", claim_token: null, claimed_until: null,
    });
    now += delay - 1;
    assert.equal(await processNextReminder(queue, quietLog), false);
    now++;
  }

  assert.equal(await processNextReminder(queue, quietLog), true);
  assert.deepEqual({ ...row.get() }, {
    status: "dead", attempts: 5, run_at: new Date(now).toISOString(),
    last_error: "Simulated notification failure", claim_token: null, claimed_until: null,
  });
  now += 60 * 60 * 1_000;
  assert.equal(await processNextReminder(queue, quietLog), false);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM notifications").get()?.count, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM deliveries").get()?.count, 0);
});

test("Stopping the worker finishes its in-flight job and leaves the next job pending", async (t) => {
  const database = openTaskDatabase(":memory:");
  t.after(() => database.close());
  database.exec("INSERT INTO users(email, password_hash) VALUES ('shutdown@example.com', 'unused')");
  const insert = database.prepare("INSERT INTO tasks(user_id, title, remind_at) VALUES (1, ?, ?)");
  insert.run("Finish this", dueAt);
  insert.run("Leave this for another worker", dueAt);

  const queue = createReminderQueue(useSqliteDatabase(database), () => Date.parse(dueAt));
  const enteredDelivery = Promise.withResolvers<void>();
  const releaseDelivery = Promise.withResolvers<void>();
  const shutdown = new AbortController();
  const worker = runReminderWorker({
    ...queue,
    async deliver(claim) {
      enteredDelivery.resolve();
      await releaseDelivery.promise;
      return queue.deliver(claim);
    },
  }, shutdown.signal, quietLog);
  const status = database.prepare("SELECT status FROM jobs WHERE type = 'task_reminder' ORDER BY id");

  try {
    await enteredDelivery.promise;
    shutdown.abort();
    assert.deepEqual(status.all().map((job) => job.status), ["running", "pending"]);
  } finally {
    shutdown.abort();
    releaseDelivery.resolve();
    await worker;
  }
  assert.deepEqual(status.all().map((job) => job.status), ["done", "pending"]);
  assert.deepEqual(database.prepare("SELECT task_id FROM notifications").all().map((notification) => notification.task_id), [1]);
});
