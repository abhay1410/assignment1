import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { MongoClient } from "mongodb";
import { createMemoryActivityStore, createMongoActivityStore, type ActivityStore } from "../activity.ts";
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
  return { sqlite, baseUrl, signIn, alice: signIn("alice@example.com"), bob: signIn("bob@example.com") };
}

/** Activity is written without waiting, so give the store a moment to finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("Every kind of task write appends one activity event with a snapshot of the task", async (t) => {
  const activity = createMemoryActivityStore();
  const { alice } = await startServer(t, activity);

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
  await settle();

  const events = (await activity.list(alice.userId)).events.reverse(); // oldest first, to read in order
  assert.deepEqual(events.map(({ id, at, ...event }) => event), [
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
  const { alice, bob } = await startServer(t, activity);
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
  await settle();
  assert.equal(activity.documents.length, 1, "only Alice's successful create");
});

test("If the activity store fails, the task write still succeeds and the failure is logged", async (t) => {
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
  const brokenStore: ActivityStore = {
    record: async () => { throw new Error("MongoDB is down"); },
    list: async () => { throw new Error("MongoDB is down"); },
  };
  const { alice } = await startServer(t, brokenStore);

  const task = await alice.addTask("Call the plumber");
  assert.equal((await alice.send("PATCH", `/tasks/${task.id}`, { status: "done" })).status, 200);
  const list = await alice.get("/tasks");
  assert.deepEqual((await list.json()).map((item: { status: string }) => item.status), ["done"]);
  await settle();
  assert.equal(errors.length, 2);
  assert.match(String(errors[0][0]), /Could not record "created" activity/);
  assert.equal(errors[0][1], "MongoDB is down");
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
