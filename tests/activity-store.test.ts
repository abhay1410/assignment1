import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { MongoClient } from "mongodb";
import {
  activityRetentionSeconds,
  createMemoryActivityStore,
  createMongoActivityStore,
  ensureActivityIndexes,
  InvalidCursorError,
  type ActivityDocument,
  type ActivityInput,
  type ActivityStore,
} from "../activity.ts";

// Run against real MongoDB too:  $env:TEST_MONGODB_URL = 'mongodb://127.0.0.1:27017'
const mongoUrl = process.env.TEST_MONGODB_URL;

/** A clock the test controls: each call returns the next millisecond unless frozen. */
function testClock(start = Date.parse("2030-01-01T09:00:00Z")) {
  let time = start;
  let frozen = false;
  return { now: () => new Date(frozen ? time : time++), freeze: () => { frozen = true; } };
}

const snapshot = (title: string, status = "todo") => ({ title, description: null, status });
const created = (userId: number, taskId: number, title = `Task ${taskId}`): ActivityInput =>
  ({ action: "created", userId, taskId, task: snapshot(title) });

async function collectAllPages(store: ActivityStore, userId: number, limit: number) {
  const titles: string[] = [];
  let before: string | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await store.list(userId, { before, limit });
    titles.push(...result.events.map((event) => ("task" in event ? event.task.title : "batch")));
    if (!result.next_before) return titles;
    before = result.next_before;
  }
  throw new Error("Pagination never ended");
}

/** The same behaviour is required from the fake and from MongoDB. */
function storeContract(name: string, makeStore: (now: () => Date) => Promise<{ store: ActivityStore; cleanup(): Promise<void> }>) {
  describe(name, () => {
    test("Events come back newest first, with their own shapes, for one user only", async () => {
      const clock = testClock();
      const { store, cleanup } = await makeStore(clock.now);
      try {
        await store.record(created(1, 7, "Call the plumber"));
        await store.record({ action: "updated", userId: 1, taskId: 7, task: snapshot("Call the plumber", "done"), changes: ["status"] });
        await store.record({ action: "smart_add", userId: 1, taskIds: [8, 9], tasks: [snapshot("Buy milk"), snapshot("Buy bread")] });
        await store.record(created(2, 10, "Someone else's task"));

        const { events, next_before } = await store.list(1);
        assert.equal(next_before, null);
        assert.deepEqual(events.map((event) => event.action), ["smart_add", "updated", "created"]);
        const [batch, update] = events;
        assert.match(batch.id, /^[0-9a-f]{24}$/);
        assert.equal(batch.at, "2030-01-01T09:00:00.002Z");
        assert.deepEqual(batch, {
          id: batch.id, at: batch.at, action: "smart_add", taskIds: [8, 9], tasks: [snapshot("Buy milk"), snapshot("Buy bread")],
        });
        assert.deepEqual(update, {
          id: update.id, at: update.at, action: "updated", taskId: 7, task: snapshot("Call the plumber", "done"), changes: ["status"],
        });
        assert.ok(!("userId" in batch), "The API does not need to repeat the user id");
        assert.deepEqual((await store.list(2)).events.map((event) => event.action), ["created"]);
        assert.deepEqual((await store.list(3)).events, []);
      } finally {
        await cleanup();
      }
    });

    test("Cursor pages walk every event exactly once", async () => {
      const { store, cleanup } = await makeStore(testClock().now);
      try {
        for (let id = 1; id <= 5; id++) await store.record(created(1, id));
        const first = await store.list(1, { limit: 2 });
        assert.deepEqual(first.events.map((event) => "taskId" in event && event.taskId), [5, 4]);
        assert.ok(first.next_before);
        assert.deepEqual(await collectAllPages(store, 1, 2), ["Task 5", "Task 4", "Task 3", "Task 2", "Task 1"]);
      } finally {
        await cleanup();
      }
    });

    test("New events arriving between pages do not shift or repeat older pages", async () => {
      const { store, cleanup } = await makeStore(testClock().now);
      try {
        for (let id = 1; id <= 4; id++) await store.record(created(1, id));
        const first = await store.list(1, { limit: 2 });
        for (let id = 5; id <= 7; id++) await store.record(created(1, id)); // the user keeps working
        const second = await store.list(1, { limit: 2, before: first.next_before! });
        assert.deepEqual(second.events.map((event) => "taskId" in event && event.taskId), [2, 1]);
        assert.equal(second.next_before, null);
      } finally {
        await cleanup();
      }
    });

    test("Events in the same millisecond still page without gaps or repeats", async () => {
      const clock = testClock();
      clock.freeze();
      const { store, cleanup } = await makeStore(clock.now);
      try {
        for (let id = 1; id <= 5; id++) await store.record(created(1, id));
        const titles = await collectAllPages(store, 1, 2);
        assert.deepEqual([...titles].sort(), ["Task 1", "Task 2", "Task 3", "Task 4", "Task 5"]);
      } finally {
        await cleanup();
      }
    });

    test("limit is kept between 1 and 50, and a made-up cursor is refused", async () => {
      const { store, cleanup } = await makeStore(testClock().now);
      try {
        for (let id = 1; id <= 55; id++) await store.record(created(1, id));
        assert.equal((await store.list(1, { limit: 500 })).events.length, 50);
        assert.equal((await store.list(1, { limit: 0 })).events.length, 1);
        assert.equal((await store.list(1)).events.length, 20, "default page size");
        for (const before of ["yesterday", "123", "123-nothex", "2030-01-01"]) {
          await assert.rejects(store.list(1, { before }), InvalidCursorError);
        }
      } finally {
        await cleanup();
      }
    });

    test("Copying the same outbox row again stores nothing new", async () => {
      const { store, cleanup } = await makeStore(testClock().now);
      try {
        const at = new Date("2030-01-01T08:00:00.123Z");
        assert.equal(await store.record(created(1, 7, "Call the plumber"), { at, outboxId: 41 }), true);
        assert.equal(await store.record(created(1, 7, "Call the plumber"), { at, outboxId: 41 }), false, "a repeat copy");
        // A different outbox row is a different event, even with the same content.
        assert.equal(await store.record(created(1, 7, "Call the plumber"), { at, outboxId: 42 }), true);

        const { events } = await store.list(1);
        assert.equal(events.length, 2);
        assert.ok(events.every((event) => event.at === "2030-01-01T08:00:00.123Z"), "the time of the task write, not of the copy");
      } finally {
        await cleanup();
      }
    });

    test("Several workers copying the same row at once still leave one document", async () => {
      const { store, cleanup } = await makeStore(testClock().now);
      try {
        const at = new Date("2030-01-01T08:00:00Z");
        const results = await Promise.all(Array.from({ length: 5 }, () => store.record(created(1, 7), { at, outboxId: 9 })));
        assert.deepEqual(results.filter(Boolean).length, 1);
        assert.equal((await store.list(1)).events.length, 1);
      } finally {
        await cleanup();
      }
    });

    test("An event copied late still sorts by when the task changed, and pages cleanly", async () => {
      const { store, cleanup } = await makeStore(testClock().now);
      try {
        const minute = (n: number) => new Date(Date.parse("2030-01-01T08:00:00Z") + n * 60_000);
        await store.record(created(1, 1, "First"), { at: minute(1), outboxId: 1 });
        await store.record(created(1, 3, "Third"), { at: minute(3), outboxId: 3 });
        // Row 2 failed to copy at first (MongoDB was down) and arrives last.
        await store.record(created(1, 2, "Second"), { at: minute(2), outboxId: 2 });
        assert.deepEqual(await collectAllPages(store, 1, 1), ["Third", "Second", "First"]);
      } finally {
        await cleanup();
      }
    });
  });
}

storeContract("In-memory activity store", async (now) => ({ store: createMemoryActivityStore(now), cleanup: async () => {} }));

if (mongoUrl) {
  storeContract("MongoDB activity store", async (now) => {
    const client = await MongoClient.connect(mongoUrl, { serverSelectionTimeoutMS: 3_000 });
    const database = client.db(`tracker_test_${randomUUID().slice(0, 8)}`);
    await ensureActivityIndexes(database.collection<ActivityDocument>("activity"));
    return {
      store: createMongoActivityStore(database, now),
      async cleanup() {
        await database.dropDatabase();
        await client.close();
      },
    };
  });
}

test("MongoDB has the (userId, at) index and a 30-day TTL index, and the feed query uses the index", {
  skip: !mongoUrl && "set TEST_MONGODB_URL to run against MongoDB",
}, async () => {
  const client = await MongoClient.connect(mongoUrl!, { serverSelectionTimeoutMS: 3_000 });
  const database = client.db(`tracker_test_${randomUUID().slice(0, 8)}`);
  try {
    const collection = database.collection<ActivityDocument>("activity");
    await ensureActivityIndexes(collection);
    await ensureActivityIndexes(collection); // running it again on the next start is harmless

    const indexes = await collection.indexes();
    const byName = Object.fromEntries(indexes.map((index) => [index.name, index]));
    assert.deepEqual(byName.user_newest_first.key, { userId: 1, at: -1, _id: -1 });
    assert.deepEqual(byName.expire_after_30_days.key, { at: 1 });
    assert.equal(byName.expire_after_30_days.expireAfterSeconds, activityRetentionSeconds);

    const store = createMongoActivityStore(database);
    for (let id = 1; id <= 3; id++) await store.record(created(1, id));
    const plan = await collection.find({ userId: 1 }).sort({ at: -1, _id: -1 }).limit(21).explain();
    const planText = JSON.stringify(plan.queryPlanner.winningPlan);
    assert.match(planText, /user_newest_first/, "uses the compound index");
    assert.doesNotMatch(planText, /"stage":"SORT"/, "no sorting in memory: the index is already in order");
  } finally {
    await database.dropDatabase();
    await client.close();
  }
});
