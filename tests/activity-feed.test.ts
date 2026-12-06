import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { MongoClient } from "mongodb";
import { createMemoryActivityStore, createMongoActivityStore, type ActivityStore } from "../activity.ts";
import { createOutboxQueue, relayNextActivity } from "../activity-relay.ts";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";

/** Starts the app with a chosen activity store and a fake Smart Add parser that suggests two tasks. */
async function startServer(t: TestContext, activity?: ActivityStore) {
  const sqlite = openTaskDatabase(":memory:");
  const server = createTaskServer(useSqliteDatabase(sqlite), async () => ({ tasks: [
    { title: "Buy milk", description: null },
    { title: "Buy bread", description: "Wholemeal" },
  ] }), false, { activity });
  t.after(async () => {
    server.closeTaskSockets();
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  function signIn(email: string) {
    const userId = Number(sqlite.prepare("INSERT INTO users (email, password_hash) VALUES (?, 'x')").run(email).lastInsertRowid);
    const token = randomBytes(32).toString("base64url");
    sqlite.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(createHash("sha256").update(token).digest("hex"), userId, Date.now() + 60_000);
    const headers = { Cookie: `tracker_session=${token}`, "Content-Type": "application/json" };
    const send = (method: string, path: string, body?: object) =>
      fetch(baseUrl + path, { method, headers, body: body && JSON.stringify(body) });
    return {
      userId,
      send,
      get: (path: string) => fetch(baseUrl + path, { headers }),
      async addTask(title: string) {
        const response = await send("POST", "/tasks", { title });
        assert.equal(response.status, 201);
        return (await response.json()) as { id: number };
      },
    };
  }
  /** What the request put in the outbox, oldest first, without the user id. */
  function outboxEvents() {
    return sqlite.prepare("SELECT event FROM activity_outbox ORDER BY id").all()
      .map((row) => { const { userId, ...event } = JSON.parse(String(row.event)); return event; });
  }

  /**
   * Runs the worker's relay until the outbox is empty, as the worker process does in production.
   * `replayAll` first sends rows already done back to waiting, like a worker that crashed before marking them.
   */
  async function copyOutbox({ replayAll = false } = {}) {
    assert.ok(activity);
    if (replayAll) sqlite.exec("UPDATE activity_outbox SET status = 'pending'");
    const outbox = createOutboxQueue(useSqliteDatabase(sqlite));
    while (await relayNextActivity(outbox, activity, { info() {}, error() {} }));
  }

  return { sqlite, baseUrl, signIn, outboxEvents, copyOutbox, alice: signIn("alice@example.com"), bob: signIn("bob@example.com") };
}

test("Every kind of task write queues one activity event, with a snapshot of the task, in the outbox", async (t) => {
  const activity = createMemoryActivityStore();
  const { alice, outboxEvents } = await startServer(t, activity);

  const task = await alice.addTask("Call the plumber");
  assert.equal((await alice.send("PATCH", `/tasks/${task.id}`, { status: "done" })).status, 200);
  assert.equal((await alice.send("PUT", `/tasks/${task.id}`, { title: "Call the plumber again", description: "Leak is back" })).status, 200);

  const parsed = await alice.send("POST", "/tasks/parse?multiple=true", { text: "buy milk and bread" });
  const smartAddToken = parsed.headers.get("smart-add-token");
  assert.ok(smartAddToken);
  await parsed.body?.cancel();
  const saved = await alice.send("POST", "/tasks", { smartAddToken });
  assert.equal(saved.status, 201);
  const { tasks: batch } = await saved.json();

  assert.equal((await alice.send("DELETE", `/tasks/${task.id}`)).status, 204);

  // Nothing went to MongoDB during the requests: every event is waiting in the outbox.
  assert.equal(activity.documents.length, 0);
  assert.deepEqual(outboxEvents(), [
    { action: "created", taskId: task.id, task: { title: "Call the plumber", description: null, status: "todo" } },
    { action: "updated", taskId: task.id, task: { title: "Call the plumber", description: null, status: "done" }, changes: ["status"] },
    {
      action: "updated", taskId: task.id,
      task: { title: "Call the plumber again", description: "Leak is back", status: "todo" },
      changes: ["title", "description", "status"],
    },
    {
      action: "smart_add", taskIds: batch.map((item: { id: number }) => item.id),
      tasks: [{ title: "Buy milk", description: null, status: "todo" }, { title: "Buy bread", description: "Wholemeal", status: "todo" }],
    },
    // The deleted task is gone from the database, but the feed still knows what it was.
    { action: "deleted", taskId: task.id, task: { title: "Call the plumber again", description: "Leak is back", status: "todo" } },
  ]);
});

test("A failed or rejected write records nothing", async (t) => {
  const activity = createMemoryActivityStore();
  const { alice, bob, outboxEvents } = await startServer(t, activity);
  const task = await alice.addTask("Private task");

  for (const [method, path, body] of [
    ["POST", "/tasks", { title: "" }], // invalid
    ["PATCH", `/tasks/${task.id}`, { status: "finished" }], // invalid
    ["PATCH", "/tasks/999", { status: "done" }], // missing
  ] as const) {
    const response = await alice.send(method, path, body);
    assert.ok(response.status >= 400);
    await response.body?.cancel();
  }
  const stolen = await bob.send("DELETE", `/tasks/${task.id}`); // not Bob's task
  assert.equal(stolen.status, 404);
  assert.deepEqual(outboxEvents().map((event) => event.action), ["created"], "only Alice's successful create");
});

test("Task writes never touch MongoDB: with the store down they succeed, and their events wait in the outbox", async (t) => {
  const brokenStore: ActivityStore = {
    record: async () => { throw new Error("MongoDB is down"); },
    list: async () => { throw new Error("MongoDB is down"); },
  };
  const { alice, sqlite } = await startServer(t, brokenStore);

  const task = await alice.addTask("Call the plumber");
  assert.equal((await alice.send("PATCH", `/tasks/${task.id}`, { status: "done" })).status, 200);
  const list = await alice.get("/tasks");
  assert.deepEqual((await list.json()).map((item: { status: string }) => item.status), ["done"]);
  const waiting = sqlite.prepare("SELECT status, COUNT(*) AS n FROM activity_outbox GROUP BY status").all();
  assert.deepEqual(waiting.map((row) => ({ ...row })), [{ status: "pending", n: 2 }]);
});

test("If the event cannot be queued, the task write fails too: both or neither", async (t) => {
  t.mock.method(console, "error", () => {});
  const { alice, sqlite } = await startServer(t, createMemoryActivityStore());
  const task = await alice.addTask("Call the plumber");
  sqlite.exec("DROP TABLE activity_outbox"); // the outbox INSERT will now fail inside the transaction

  for (const [method, path, body] of [
    ["POST", "/tasks", { title: "Never saved" }],
    ["PATCH", `/tasks/${task.id}`, { status: "done" }],
    ["DELETE", `/tasks/${task.id}`],
  ] as const) {
    const response = await alice.send(method, path, body);
    assert.equal(response.status, 500, `${method} ${path}`);
    await response.body?.cancel();
  }
  const rows = sqlite.prepare("SELECT title, status FROM tasks").all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [{ title: "Call the plumber", status: "todo" }], "nothing changed");
});

test("Without a configured feed, nothing is queued", async (t) => {
  const { alice, sqlite } = await startServer(t);
  await alice.addTask("Call the plumber");
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS n FROM activity_outbox").get()?.n), 0);
});

type FeedPage = { events: { action: string; task?: { title: string } }[]; next_before: string | null };

async function readFeed(get: (path: string) => Promise<Response>, limit: number) {
  const titles: string[] = [];
  let path = `/activity?limit=${limit}`;
  for (let page = 0; page < 50; page++) {
    const response = await get(path);
    assert.equal(response.status, 200);
    const body = (await response.json()) as FeedPage;
    titles.push(...body.events.map((event) => event.task?.title ?? event.action));
    if (!body.next_before) return titles;
    path = `/activity?limit=${limit}&before=${encodeURIComponent(body.next_before)}`;
  }
  throw new Error("The feed never ended");
}

/** Shared by the fake and the real MongoDB: the HTTP behaviour must be identical. */
async function checkFeedOverHttp(t: TestContext, activity: ActivityStore) {
  const { alice, bob, copyOutbox } = await startServer(t, activity);
  for (const title of ["One", "Two", "Three", "Four", "Five"]) await alice.addTask(title);
  await bob.addTask("Bob's secret");
  await copyOutbox();

  assert.deepEqual(await readFeed(alice.get, 2), ["Five", "Four", "Three", "Two", "One"]);
  assert.deepEqual(await readFeed(bob.get, 2), ["Bob's secret"]);

  // Page 1, then new activity, then page 2: page 2 continues where page 1 stopped.
  const first = (await (await alice.get("/activity?limit=2")).json()) as FeedPage;
  await alice.addTask("Six");
  await alice.addTask("Seven");
  await copyOutbox();
  const second = (await (await alice.get(`/activity?limit=2&before=${encodeURIComponent(first.next_before!)}`)).json()) as FeedPage;
  assert.deepEqual(second.events.map((event) => event.task?.title), ["Three", "Two"]);

  // Every row delivered a second time: the feed still shows each event once.
  await copyOutbox({ replayAll: true });
  assert.deepEqual(await readFeed(alice.get, 3), ["Seven", "Six", "Five", "Four", "Three", "Two", "One"]);
}

test("GET /activity pages newest first, privately, and stays stable while new events arrive", async (t) => {
  await checkFeedOverHttp(t, createMemoryActivityStore());
});

test("GET /activity works the same against real MongoDB", {
  skip: !process.env.TEST_MONGODB_URL && "set TEST_MONGODB_URL to run against MongoDB",
}, async (t) => {
  const client = await MongoClient.connect(process.env.TEST_MONGODB_URL!, { serverSelectionTimeoutMS: 3_000 });
  const database = client.db(`tracker_test_${randomBytes(4).toString("hex")}`);
  t.after(async () => {
    await database.dropDatabase();
    await client.close();
  });
  await checkFeedOverHttp(t, createMongoActivityStore(database));
});

test("GET /activity checks its input, caps limit at 50, and needs a session", async (t) => {
  const activity = createMemoryActivityStore();
  const { alice, baseUrl } = await startServer(t, activity);
  for (let i = 0; i < 55; i++) await activity.record({ action: "created", userId: alice.userId, taskId: i, task: { title: `T${i}`, description: null, status: "todo" } });

  assert.equal(((await (await alice.get("/activity?limit=500")).json()) as FeedPage).events.length, 50);
  assert.equal(((await (await alice.get("/activity")).json()) as FeedPage).events.length, 20);
  for (const path of ["/activity?limit=0", "/activity?limit=ten", "/activity?before=yesterday", "/activity?before=12345"]) {
    const response = await alice.get(path);
    assert.equal(response.status, 422, path);
    await response.body?.cancel();
  }
  assert.equal((await fetch(`${baseUrl}/activity`)).status, 401);
  const post = await alice.send("POST", "/activity", {});
  assert.equal(post.status, 405);
  await post.body?.cancel();
});

test("Without a configured store, or with MongoDB down, GET /activity answers 503 and tasks still work", async (t) => {
  t.mock.method(console, "error", () => {});
  const off = await startServer(t);
  const notConfigured = await off.alice.get("/activity");
  assert.equal(notConfigured.status, 503);
  assert.match((await notConfigured.json()).error, /not configured/);
  await off.alice.addTask("Still works");

  const down = await startServer(t, {
    record: async () => { throw new Error("down"); },
    list: async () => { throw new Error("down"); },
  });
  const unavailable = await down.alice.get("/activity");
  assert.equal(unavailable.status, 503);
  assert.match((await unavailable.json()).error, /unavailable right now/);
  await down.alice.addTask("Still works");
});

test("If MongoDB stops answering, GET /activity gives up after 5 seconds with a 503", async (t) => {
  t.mock.method(console, "error", () => {});
  const { alice } = await startServer(t, {
    record: () => new Promise(() => {}),
    list: () => new Promise(() => {}), // a connection that never answers
  });
  const started = performance.now();
  const response = await alice.get("/activity");
  const elapsed = performance.now() - started;
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /unavailable right now/);
  assert.ok(elapsed >= 4_900 && elapsed < 7_000, `answered after ${Math.round(elapsed)} ms`);
});

test("With a real MongoDB driver pointed at a server that is not there, task writes do not wait for it", async (t) => {
  t.mock.method(console, "error", () => {});
  // Nothing listens on port 1. The driver would keep trying for its whole timeout.
  const client = new MongoClient("mongodb://127.0.0.1:1", { serverSelectionTimeoutMS: 2_000 });
  t.after(() => client.close());
  const { alice } = await startServer(t, createMongoActivityStore(client.db("tracker")));

  const started = performance.now();
  await alice.addTask("Call the plumber");
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `The create took ${Math.round(elapsed)} ms; it must not wait for MongoDB`);
  await new Promise((resolve) => setTimeout(resolve, 2_200)); // let the driver give up before closing
});
