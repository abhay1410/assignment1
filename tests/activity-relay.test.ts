import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createMemoryActivityStore, type ActivityInput, type ActivityStore } from "../activity.ts";
import { insertOutboxEvent } from "../activity-outbox.ts";
import { createOutboxQueue, maxRetryWaitMs, relayNextActivity, runActivityRelay } from "../activity-relay.ts";
import { openTaskDatabase, useSqliteDatabase, type TaskDatabase } from "../database.ts";
import { openPostgresDatabase } from "../postgres.ts";
import { createScratchPostgres } from "./scratch-postgres.ts";

// Run against PostgreSQL too:  $env:TEST_DATABASE_URL = 'postgres://postgres:localtest@127.0.0.1:55432/postgres'
const postgresUrl = process.env.TEST_DATABASE_URL;
const quiet = { info() {}, error() {} };

/** A clock the test moves by hand. */
function testClock() {
  let time = Date.parse("2030-01-01T09:00:00.000Z");
  return { now: () => time, advance: (ms: number) => { time += ms; } };
}

/** The in-memory store, with a switch that makes every write fail like MongoDB being down. */
function switchableStore() {
  const store = createMemoryActivityStore();
  let down = false;
  const wrapped: ActivityStore = {
    record: (input, options) => (down ? Promise.reject(new Error("connect ECONNREFUSED")) : store.record(input, options)),
    list: (userId, options) => store.list(userId, options),
  };
  return { store: wrapped, documents: store.documents, setDown: (value: boolean) => { down = value; } };
}

const created = (userId: number, title: string): ActivityInput =>
  ({ action: "created", userId, taskId: 1, task: { title, description: null, status: "todo" } });

async function setup(database: TaskDatabase) {
  const [user] = await database.query("INSERT INTO users (email, password_hash) VALUES ('relay@example.com', 'x') RETURNING id");
  const userId = Number(user.id);
  async function queue(title: string, at: number) {
    const { sql, values } = insertOutboxEvent(created(userId, title), new Date(at));
    await database.query(sql, values);
  }
  async function rows() {
    return (await database.query("SELECT id, status, attempts, run_at, last_error FROM activity_outbox ORDER BY id"))
      .map((row) => ({ ...row, id: Number(row.id), attempts: Number(row.attempts) }));
  }
  return { userId, queue, rows };
}

async function drain(queue: ReturnType<typeof createOutboxQueue>, store: ActivityStore) {
  let copied = 0;
  while (await relayNextActivity(queue, store, quiet)) copied++;
  return copied;
}

function relayContract(name: string, open: () => Promise<{ database: TaskDatabase; cleanup(): Promise<void> }>) {
  describe(name, () => {
    test("Copies waiting rows oldest first, with the time of the task write, and marks them done", async () => {
      const { database, cleanup } = await open();
      try {
        const clock = testClock();
        const { userId, queue, rows } = await setup(database);
        await queue("First", clock.now() - 2_000);
        await queue("Second", clock.now() - 1_000);
        const { store, documents } = switchableStore();
        const outbox = createOutboxQueue(database, clock.now);

        assert.equal(await drain(outbox, store), 2);
        assert.deepEqual(documents.map((document) => "task" in document && document.task.title), ["First", "Second"]);
        assert.equal(documents[0].at.toISOString(), "2030-01-01T08:59:58.000Z");
        assert.deepEqual((await rows()).map((row) => row.status), ["done", "done"]);
        assert.deepEqual((await store.list(userId)).events.map((event) => "task" in event && event.task.title), ["Second", "First"]);
      } finally {
        await cleanup();
      }
    });

    test("While MongoDB is down, rows wait with a growing delay, then are copied once it is back", async () => {
      const { database, cleanup } = await open();
      try {
        const clock = testClock();
        const { queue, rows } = await setup(database);
        await queue("Call the plumber", clock.now());
        const { store, documents, setDown } = switchableStore();
        const outbox = createOutboxQueue(database, clock.now);

        setDown(true);
        assert.equal(await relayNextActivity(outbox, store, quiet), true);
        let [row] = await rows();
        assert.equal(row.status, "failed");
        assert.equal(row.attempts, 1);
        assert.equal(row.run_at, "2030-01-01T09:00:10.000Z", "first retry after 10 seconds");
        assert.match(String(row.last_error), /ECONNREFUSED/);

        // Not due yet: the worker leaves it alone.
        assert.equal(await relayNextActivity(outbox, store, quiet), false);

        setDown(false);
        clock.advance(10_000);
        assert.equal(await relayNextActivity(outbox, store, quiet), true);
        [row] = await rows();
        assert.equal(row.status, "done");
        assert.equal(documents.length, 1);
      } finally {
        await cleanup();
      }
    });

    test("The wait stops growing at 5 minutes, and an event is never given up on", async () => {
      const { database, cleanup } = await open();
      try {
        const clock = testClock();
        const { queue, rows } = await setup(database);
        await queue("Call the plumber", clock.now());
        const { store, documents, setDown } = switchableStore();
        const outbox = createOutboxQueue(database, clock.now);

        setDown(true);
        const waits: number[] = [];
        for (let attempt = 1; attempt <= 12; attempt++) {
          const before = clock.now();
          assert.equal(await relayNextActivity(outbox, store, quiet), true, `attempt ${attempt} ran`);
          const [row] = await rows();
          waits.push(Date.parse(String(row.run_at)) - before);
          clock.advance(maxRetryWaitMs);
        }
        assert.deepEqual(waits.slice(0, 6).map((ms) => ms / 1000), [10, 20, 40, 80, 160, 300]);
        assert.ok(waits.slice(6).every((ms) => ms === maxRetryWaitMs));
        assert.equal((await rows())[0].status, "failed", "still waiting to be copied, not dead");

        setDown(false);
        assert.equal(await drain(outbox, store), 1);
        assert.equal(documents.length, 1);
      } finally {
        await cleanup();
      }
    });

    test("A worker that crashed after copying leaves a claim; the next pass copies again, and the duplicate is ignored", async () => {
      const { database, cleanup } = await open();
      try {
        const clock = testClock();
        const { queue, rows } = await setup(database);
        await queue("Call the plumber", clock.now());
        const { store, documents } = switchableStore();
        const outbox = createOutboxQueue(database, clock.now);

        // The first worker copies the event, then dies before marking the row done.
        const claim = await outbox.claim();
        assert.ok(claim);
        await store.record(claim.event, { at: claim.at, outboxId: claim.id });
        assert.equal((await rows())[0].status, "running");

        // While the claim is fresh, nobody else takes the row.
        assert.equal(await relayNextActivity(outbox, store, quiet), false);

        // A minute later the claim has run out, and another pass picks the row up again.
        clock.advance(60_000);
        assert.equal(await relayNextActivity(outbox, store, quiet), true);
        assert.equal((await rows())[0].status, "done");
        assert.equal(documents.length, 1, "copied twice, stored once");
      } finally {
        await cleanup();
      }
    });

    test("Two workers at the same time copy every row, each into one document", async () => {
      const { database, cleanup } = await open();
      try {
        const clock = testClock();
        const { queue, rows } = await setup(database);
        for (let n = 1; n <= 20; n++) await queue(`Task ${n}`, clock.now());
        const { store, documents } = switchableStore();
        const outbox = createOutboxQueue(database, clock.now);

        const [a, b] = await Promise.all([drain(outbox, store), drain(outbox, store)]);
        assert.equal(a + b, 20);
        assert.equal(documents.length, 20);
        assert.ok((await rows()).every((row) => row.status === "done"));
      } finally {
        await cleanup();
      }
    });

    test("Old rows are cleaned up: copied ones after a day, never-copied ones after 30 days", async () => {
      const { database, cleanup } = await open();
      try {
        const clock = testClock();
        const day = 24 * 60 * 60_000;
        const { queue, rows } = await setup(database);
        const { store } = switchableStore();
        const outbox = createOutboxQueue(database, clock.now);

        await queue("Copied two days ago", clock.now() - 2 * day);
        await queue("Copied an hour ago", clock.now() - 60 * 60_000);
        await drain(outbox, store);
        await queue("Waiting for 31 days", clock.now() - 31 * day);
        await queue("Waiting for 2 days", clock.now() - 2 * day);

        assert.equal(await outbox.purge(), 2);
        const left = await database.query("SELECT event FROM activity_outbox ORDER BY id");
        assert.deepEqual(left.map((row) => JSON.parse(String(row.event)).task.title), ["Copied an hour ago", "Waiting for 2 days"]);
        assert.equal((await rows()).length, 2);
      } finally {
        await cleanup();
      }
    });
  });
}

relayContract("Activity relay on SQLite", async () => {
  const database = useSqliteDatabase(openTaskDatabase(":memory:"));
  return { database, cleanup: async () => database.close() };
});

if (postgresUrl) {
  relayContract("Activity relay on PostgreSQL", async () => {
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

test("A copy that never answers counts as failed, so the relay moves on instead of waiting forever", async () => {
  const database = useSqliteDatabase(openTaskDatabase(":memory:"));
  try {
    const clock = testClock();
    const { queue, rows } = await setup(database);
    await queue("Stuck behind a dead connection", clock.now());
    await queue("Next in line", clock.now());
    const { store, documents } = switchableStore();
    const hanging: ActivityStore = { ...store, record: () => new Promise(() => {}) }; // never settles
    const outbox = createOutboxQueue(database, clock.now);

    assert.equal(await relayNextActivity(outbox, hanging, quiet, 50), true);
    const [first] = await rows();
    assert.equal(first.status, "failed");
    assert.match(String(first.last_error), /did not answer within/);

    // The next row is not held up by the first one.
    assert.equal(await relayNextActivity(outbox, store, quiet, 50), true);
    assert.deepEqual(documents.map((document) => "task" in document && document.task.title), ["Next in line"]);
  } finally {
    database.close();
  }
});

test("The relay loop keeps copying until it is stopped", async () => {
  const database = useSqliteDatabase(openTaskDatabase(":memory:"));
  try {
    const { queue } = await setup(database);
    const { store, documents } = switchableStore();
    const stop = new AbortController();
    const running = runActivityRelay(createOutboxQueue(database), store, stop.signal, quiet);

    await queue("Arrives while the loop is idle", Date.now());
    for (let wait = 0; wait < 50 && documents.length === 0; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(documents.length, 1);

    stop.abort();
    await running;
  } finally {
    database.close();
  }
});
