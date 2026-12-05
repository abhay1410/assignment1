import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { createEmbeddingQueue } from "../embedding-queue.ts";
import { processNextEmbedding } from "../embedding-worker.ts";
import { EmbeddingUnavailableError, type Embedder } from "../embeddings.ts";
import { createFakeEmbedder } from "./fake-embedder.ts";

const quietLog = { info() {}, error() {} };

/** Starts the app with a chosen embedder and two signed-in users, Alice and Bob. */
async function startSearchServer(t: TestContext, embedder?: Embedder) {
  const sqlite = openTaskDatabase(":memory:");
  const database = useSqliteDatabase(sqlite);
  const server = createTaskServer(database, undefined, false, { embedder });
  t.after(async () => {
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
    const cookie = `tracker_session=${token}`;
    return {
      userId,
      get: (path: string) => fetch(baseUrl + path, { headers: { Cookie: cookie } }),
      addTask: (title: string) => fetch(`${baseUrl}/tasks`, {
        method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ title }),
      }).then((response) => response.json()),
    };
  }

  /** Plays the worker's part: embeds every waiting task with the fake model. */
  async function runWorker() {
    const queue = createEmbeddingQueue(database, () => Date.now() + 5_000);
    while (await processNextEmbedding(queue, createFakeEmbedder(), quietLog));
  }

  return { baseUrl, sqlite, signIn, runWorker, alice: signIn("alice@example.com"), bob: signIn("bob@example.com") };
}

test("'fix the sink' finds 'Call the plumber' first, with scores from best to worst", async (t) => {
  const { alice, runWorker } = await startSearchServer(t, createFakeEmbedder());
  for (const title of ["Buy milk", "Call the plumber", "Book a dentist appointment"]) await alice.addTask(title);
  await runWorker();

  const response = await alice.get("/tasks/search?q=fix%20the%20sink");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.query, "fix the sink");
  assert.equal(body.not_embedded, 0);
  assert.deepEqual(body.results.map((task: { title: string }) => task.title),
    ["Call the plumber", "Buy milk", "Book a dentist appointment"]);
  const [best] = body.results;
  assert.deepEqual(Object.keys(best).sort(), ["description", "id", "score", "status", "title"]);
  assert.ok(best.score > 0.3 && best.score <= 1, `plumber score was ${best.score}`);
  const scores = body.results.map((task: { score: number }) => task.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
});

test("Search only ever returns the signed-in user's own tasks", async (t) => {
  const { alice, bob, runWorker } = await startSearchServer(t, createFakeEmbedder());
  await alice.addTask("Buy milk");
  await bob.addTask("Fix the leaking pipe"); // a perfect match, but it is Bob's
  await runWorker();

  const aliceResults = (await (await alice.get("/tasks/search?q=fix the sink")).json()).results;
  assert.deepEqual(aliceResults.map((task: { title: string }) => task.title), ["Buy milk"]);
  const bobResults = (await (await bob.get("/tasks/search?q=fix the sink")).json()).results;
  assert.deepEqual(bobResults.map((task: { title: string }) => task.title), ["Fix the leaking pipe"]);
});

test("Tasks the worker has not embedded yet are left out and counted", async (t) => {
  const { alice, runWorker } = await startSearchServer(t, createFakeEmbedder());
  await alice.addTask("Buy milk");
  await runWorker();
  await alice.addTask("Call the plumber"); // the worker has not run since

  const body = await (await alice.get("/tasks/search?q=fix the sink")).json();
  assert.deepEqual(body.results.map((task: { title: string }) => task.title), ["Buy milk"]);
  assert.equal(body.not_embedded, 1);
});

test("A task whose embedding job died is reported as index_failed, not as indexing", async (t) => {
  const { alice, runWorker, sqlite } = await startSearchServer(t, createFakeEmbedder());
  await alice.addTask("Buy milk");
  await runWorker();
  const broken = await alice.addTask("Call the plumber");
  sqlite.prepare("UPDATE jobs SET status = 'dead', attempts = 5 WHERE task_id = ?").run(broken.id);

  const body = await (await alice.get("/tasks/search?q=fix the sink")).json();
  assert.deepEqual(body.results.map((task: { title: string }) => task.title), ["Buy milk"]);
  assert.equal(body.not_embedded, 1);
  assert.equal(body.index_failed, 1);
});

test("limit caps how many results come back", async (t) => {
  const { alice, runWorker } = await startSearchServer(t, createFakeEmbedder());
  for (const title of ["Buy milk", "Call the plumber", "Book a dentist appointment"]) await alice.addTask(title);
  await runWorker();
  const body = await (await alice.get("/tasks/search?q=fix the sink&limit=1")).json();
  assert.deepEqual(body.results.map((task: { title: string }) => task.title), ["Call the plumber"]);
});

test("If the model cannot load, search answers 503 and the rest of the app still works", async (t) => {
  t.mock.method(console, "error", () => {});
  const broken: Embedder = { embed: async () => { throw new EmbeddingUnavailableError(new Error("model file missing")); } };
  const { alice } = await startSearchServer(t, broken);
  await alice.addTask("Call the plumber");

  const search = await alice.get("/tasks/search?q=fix the sink");
  assert.equal(search.status, 503);
  assert.equal(search.headers.get("retry-after"), "30");
  assert.match((await search.json()).error, /Semantic search is unavailable/);

  const list = await alice.get("/tasks");
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).map((task: { title: string }) => task.title), ["Call the plumber"]);
});

test("Search with no embedder configured also answers 503", async (t) => {
  const { alice } = await startSearchServer(t);
  assert.equal((await alice.get("/tasks/search?q=anything")).status, 503);
});

test("Search checks its input and requires sign-in", async (t) => {
  const embedder = createFakeEmbedder();
  const { alice, baseUrl } = await startSearchServer(t, embedder);
  for (const path of ["/tasks/search", "/tasks/search?q=", "/tasks/search?q=%20%20", `/tasks/search?q=${"a".repeat(501)}`,
    "/tasks/search?q=milk&limit=0", "/tasks/search?q=milk&limit=51", "/tasks/search?q=milk&limit=two"]) {
    const response = await alice.get(path);
    assert.equal(response.status, 422, path);
    await response.body?.cancel();
  }
  assert.equal((await fetch(`${baseUrl}/tasks/search?q=milk`)).status, 401);
  const post = await fetch(`${baseUrl}/tasks/search?q=milk`, { method: "POST" });
  assert.equal(post.status, 401, "Signed-out users learn nothing, whatever the method");
  assert.deepEqual(embedder.calls, [], "Bad requests never reach the model");
});
