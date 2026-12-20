import assert from "node:assert/strict";
import { test } from "node:test";
import { openTaskDatabase, useSqliteDatabase, type TaskDatabase } from "../database.ts";
import { createOnce, idempotencyRetentionMs, purgeIdempotencyKeys } from "../idempotency.ts";
import { openPostgresDatabase } from "../postgres.ts";
import { startApiServer } from "./api-helpers.ts";
import { createScratchPostgres } from "./scratch-postgres.ts";

const postgresUrl = process.env.TEST_DATABASE_URL;

test("Sending the same key again returns the first answer and creates nothing", async (t) => {
  const { signIn, withKey, sqlite } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const { key } = await alice.mintKey();
  const add = (body: object, idempotencyKey = "key-1") => withKey(key, "POST", "/api/v1/tasks", body, { "Idempotency-Key": idempotencyKey });

  const first = await add({ title: "Buy milk", remind_at: "2030-01-02T09:00:00Z" });
  const second = await add({ title: "Buy milk", remind_at: "2030-01-02T09:00:00Z" });
  assert.deepEqual([first.status, first.headers.get("idempotent-replayed")], [201, null]);
  assert.deepEqual([second.status, second.headers.get("idempotent-replayed")], [201, "true"]);
  assert.equal(second.headers.get("location"), first.headers.get("location"));
  assert.deepEqual(await second.json(), await first.json());

  const count = () => Number(sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get()!.n);
  assert.equal(count(), 1);

  // Another API key of the same person is the same person; another person is not.
  const rotated = (await alice.mintKey({ name: "New", scopes: ["tasks:write"] })).key;
  const viaNewKey = await withKey(rotated, "POST", "/api/v1/tasks", { title: "Buy milk", remind_at: "2030-01-02T09:00:00Z" }, { "Idempotency-Key": "key-1" });
  assert.equal(viaNewKey.headers.get("idempotent-replayed"), "true");
  const bobs = await withKey((await signIn("bob@example.test").mintKey()).key, "POST", "/api/v1/tasks", { title: "Bob's" }, { "Idempotency-Key": "key-1" });
  assert.deepEqual([bobs.status, (await bobs.json()).title], [201, "Bob's"]);
  assert.equal(count(), 2);

  // Without the header, or with a new key, the same text is a new task, as before.
  await add({ title: "Buy milk" }, "key-2");
  await withKey(key, "POST", "/api/v1/tasks", { title: "Buy milk" });
  assert.equal(count(), 4);
});

test("A key used for something else, or a malformed one, is refused", async (t) => {
  const { signIn, withKey, sqlite } = await startApiServer(t);
  const { key } = await signIn("alice@example.test").mintKey();
  const add = (title: string, idempotencyKey: string) => withKey(key, "POST", "/api/v1/tasks", { title }, { "Idempotency-Key": idempotencyKey });
  await add("Buy milk", "key-1");

  const reused = await add("Buy bread", "key-1");
  assert.deepEqual([reused.status, (await reused.json()).error.code], [422, "idempotency_key_reused"]);
  for (const bad of ["", "two words", "x".repeat(256)]) {
    const response = await add("Buy bread", bad);
    assert.deepEqual([response.status, (await response.json()).error.code], [422, "invalid_idempotency_key"], bad);
  }
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get()!.n), 1);
});

test("A request that failed is not remembered: the retry runs afresh", async (t) => {
  const { signIn, withKey, sqlite } = await startApiServer(t);
  const { key } = await signIn("alice@example.test").mintKey();
  const add = () => withKey(key, "POST", "/api/v1/tasks", { title: "Buy milk" }, { "Idempotency-Key": "key-1" });

  sqlite.exec("CREATE TRIGGER boom BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.equal((await add()).status, 500);
  sqlite.exec("DROP TRIGGER boom");
  const retry = await add();
  assert.deepEqual([retry.status, retry.headers.get("idempotent-replayed")], [201, null]);
});

test("Ten copies at the same moment create one thing (SQLite, and PostgreSQL)", async (t) => {
  async function check(database: TaskDatabase) {
    const [{ id }] = await database.query("INSERT INTO users (email, password_hash) VALUES ('once@example.test', 'x') RETURNING id");
    const userId = Number(id);
    const send = (key: string, afterInsert = async () => {}) => database.withTransaction((tx) =>
      createOnce(tx, { userId, key, request: { title: "x" }, nowMs: 1_000 }, async () => {
        const [task] = await tx.query("INSERT INTO tasks (user_id, title) VALUES ($1, 'x') RETURNING id", [userId]);
        await afterInsert();
        return { id: Number(task.id) };
      }));
    const count = async () => Number((await database.query("SELECT COUNT(*) AS n FROM tasks"))[0].n);

    const results = await Promise.all(Array.from({ length: 10 }, () => send("same")));
    assert.equal(results.filter((result) => result.outcome === "created").length, 1);
    assert.equal(results.filter((result) => result.outcome === "replayed").length, 9);
    assert.equal(new Set(results.map((result) => result.outcome !== "mismatch" && result.value.id)).size, 1);
    assert.equal(await count(), 1);

    // The first copy crashes while the second waits for it: the second takes over.
    let second: ReturnType<typeof send> | undefined;
    await assert.rejects(send("crash", async () => {
      second = send("crash");
      await new Promise((done) => setTimeout(done, 100)); // PostgreSQL: time for it to reach the INSERT and wait there
      throw new Error("crashed after the insert");
    }), /crashed/);
    assert.equal((await second!).outcome, "created");
    assert.equal(await count(), 2);

    assert.equal(await purgeIdempotencyKeys(database, 1_000 + idempotencyRetentionMs - 1), 0, "kept for a day");
    assert.equal(await purgeIdempotencyKeys(database, 1_000 + idempotencyRetentionMs), 2);
  }

  const sqlite = useSqliteDatabase(openTaskDatabase(":memory:"));
  try {
    await check(sqlite);
  } finally {
    sqlite.close();
  }
  if (!postgresUrl) return t.diagnostic("set TEST_DATABASE_URL to also check PostgreSQL");
  const scratch = await createScratchPostgres(postgresUrl);
  const postgres = await openPostgresDatabase(scratch.url);
  try {
    await check(postgres);
  } finally {
    await postgres.close();
    await scratch.drop();
  }
});
