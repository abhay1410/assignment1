import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase, type TaskDatabase } from "../database.ts";
import { createLogger } from "../log.ts";
import { startApiServer, testClock } from "./api-helpers.ts";

const silent = createLogger({}, { level: "silent" });
const hour = 3_600_000;

/** The fields that must survive a round trip: everything but the id. */
const comparable = ({ id, ...task }: Record<string, unknown>) => task;

function fileWith(tasks: object[], extra: object = {}) {
  return { version: 1, exported_at: "2030-01-01T08:00:00.000Z", tasks, ...extra };
}
const plainTask = (title: string, created_at = "2029-12-01T10:00:00.000Z") =>
  ({ title, description: null, status: "todo", created_at, remind_at: null });

async function exportOf(call: (method: string, path: string) => Promise<Response>, path = "/tasks/export") {
  const response = await call("GET", path);
  assert.equal(response.status, 200);
  return { response, file: await response.json() };
}

test("Round trip: export from one account, import into a fresh one, and everything matches but the ids", async (t) => {
  const clock = testClock();
  const { signIn, sqlite } = await startApiServer(t, clock.now);
  const alice = signIn("alice@example.test");
  const make = async (body: object) => (await (await alice.call("POST", "/tasks", body)).json()) as { id: number };
  await make({ title: "Call the plumber", description: "About the \"kitchen\" sink, ünïcödé ✓\nsecond line" });
  const done = await make({ title: "File taxes" });
  await alice.call("PATCH", `/tasks/${done.id}`, { status: "done" });
  await make({ title: "Dentist", status: "in_progress", remind_at: "2030-01-02T09:00:00.000Z" });
  const ai = await make({ title: "From Smart Add" });
  sqlite.prepare("UPDATE tasks SET ai_generated = 1 WHERE id = ?").run(ai.id);

  const { response, file } = await exportOf(alice.call);
  assert.match(response.headers.get("content-disposition")!, /^attachment; filename="tasks-2030-01-01\.json"$/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(file.version, 1);
  assert.equal(file.exported_at, "2030-01-01T09:00:00.000Z");
  assert.equal(file.next_after_id, null, "the whole account fits in one file");
  assert.equal(file.tasks.length, 4);
  assert.equal(file.tasks[2].remind_at, "2030-01-02T09:00:00.000Z");
  assert.equal(file.tasks[3].source, "smart_add");

  clock.advance(hour);
  const bob = signIn("bob@example.test");
  const imported = await bob.call("POST", "/tasks/import", file);
  assert.equal(imported.status, 200);
  assert.deepEqual(await imported.json(), { dry_run: false, total: 4, existing: 0, reminders_dropped: 0, imported: 4 });

  const { file: bobsFile } = await exportOf(bob.call);
  assert.deepEqual(bobsFile.tasks.map(comparable), file.tasks.map(comparable), "titles, text, status, created_at, reminder, source");
  const aliceIds = new Set(file.tasks.map((task: { id: number }) => task.id));
  assert.ok(bobsFile.tasks.every((task: { id: number }) => !aliceIds.has(task.id)), "new ids, made by this database");
  const reminder = sqlite.prepare("SELECT run_at FROM jobs WHERE type = 'task_reminder' AND task_id = ?").get(bobsFile.tasks[2].id);
  assert.equal(reminder?.run_at, "2030-01-02T09:00:00.000Z", "the imported reminder is scheduled");
});

test("Importing the same file twice is a no-op the second time; the preview says so before writing", async (t) => {
  const { signIn, sqlite } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const file = fileWith([plainTask("One"), plainTask("Two"), plainTask("Three")]);
  const count = () => Number(sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get()!.n);

  const preview = await alice.call("POST", "/tasks/import?dry_run=true", file);
  assert.deepEqual(await preview.json(), { dry_run: true, total: 3, existing: 0, reminders_dropped: 0, to_import: 3 });
  assert.equal(count(), 0, "a preview writes nothing");

  assert.equal((await (await alice.call("POST", "/tasks/import", file)).json()).imported, 3);
  const again = await (await alice.call("POST", "/tasks/import", file)).json();
  assert.deepEqual(again, { dry_run: false, total: 3, existing: 3, reminders_dropped: 0, imported: 0 });
  assert.equal(count(), 3);
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS n FROM activity_outbox").get()!.n), 0, "no feed configured: nothing queued");

  // A file that overlaps: two of these exist, one is new.
  const overlap = fileWith([plainTask("Two"), plainTask("Three"), plainTask("Four")]);
  assert.deepEqual(await (await alice.call("POST", "/tasks/import?dry_run=true", overlap)).json(),
    { dry_run: true, total: 3, existing: 2, reminders_dropped: 0, to_import: 1 });

  // The same title made at another time is a different task.
  const later = fileWith([plainTask("One", "2029-12-02T10:00:00.000Z")]);
  assert.equal((await (await alice.call("POST", "/tasks/import", later)).json()).imported, 1);
});

test("Two identical tasks in a file are both kept, and importing it again still adds nothing", async (t) => {
  const { signIn } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const twins = fileWith([plainTask("Buy milk"), plainTask("Buy milk")]);
  assert.equal((await (await alice.call("POST", "/tasks/import", twins)).json()).imported, 2);
  assert.equal((await (await alice.call("POST", "/tasks/import", twins)).json()).imported, 0);
  const triplets = fileWith([plainTask("Buy milk"), plainTask("Buy milk"), plainTask("Buy milk")]);
  assert.equal((await (await alice.call("POST", "/tasks/import", triplets)).json()).imported, 1, "counted, not just matched");
});

test("One bad task rejects the whole file, names the task and field, and changes nothing", async (t) => {
  const { signIn, sqlite } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const tasks = [plainTask("A"), plainTask("B"), plainTask("C"), { ...plainTask("D"), status: "finished" }, { ...plainTask("E"), title: "  " }];
  const response = await alice.call("POST", "/tasks/import", fileWith(tasks));
  assert.equal(response.status, 422);
  const body = await response.json();
  assert.equal(body.code, "invalid_task");
  assert.equal(body.index, 3);
  assert.equal(body.field, "status");
  assert.match(body.error, /^tasks\[3\]\.status: .* 1 more problem in the file\. Nothing was imported\.$/);
  assert.deepEqual(body.errors.map((error: { index: number; field: string }) => [error.index, error.field]), [[3, "status"], [4, "title"]]);
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get()!.n), 0, "A, B and C were not imported either");

  const cases: [object, number, string, string][] = [
    [{ ...fileWith([]), version: 2 }, 422, "unsupported_version", "version"],
    [{ tasks: [] }, 422, "invalid_file", "version"],
    [fileWith([], { owner: 1 }), 422, "invalid_file", "owner"],
    [fileWith([{ ...plainTask("X"), user_id: 2 }]), 422, "invalid_task", "user_id"],
    [fileWith([{ ...plainTask("X"), created_at: "2031-01-01T00:00:00Z" }]), 422, "invalid_task", "created_at"],
    [fileWith([{ ...plainTask("X"), remind_at: "tomorrow" }]), 422, "invalid_task", "remind_at"],
    [fileWith([{ title: "X" }]), 422, "invalid_task", "description"],
  ];
  for (const [file, status, code, field] of cases) {
    const answer = await alice.call("POST", "/tasks/import", file);
    const json = await answer.json();
    assert.equal(answer.status, status, JSON.stringify(json));
    assert.equal(json.code, code);
    assert.equal(json.field, field);
  }
  assert.equal((await alice.call("POST", "/tasks/import", undefined, { "Content-Type": "application/json" })).status, 400, "no JSON at all");
});

test("A failure halfway through the inserts rolls back everything: no tasks, no jobs, no events", async (t) => {
  const sqlite = openTaskDatabase(":memory:");
  const real = useSqliteDatabase(sqlite);
  let inserts = 0;
  // The database fails on the second batch of inserts, after 200 tasks went in.
  const failing: TaskDatabase = {
    ...real,
    dialect: real.dialect,
    query: real.query.bind(real),
    transaction: real.transaction.bind(real),
    close: real.close.bind(real),
    withTransaction: (work) => real.withTransaction((tx) => work({
      query: async (sql, values) => {
        if (sql.includes("INSERT INTO tasks") && ++inserts === 2) throw new Error("disk full, say");
        return tx.query(sql, values);
      },
    })),
  };
  const server = createTaskServer(failing, undefined, false, { now: testClock().now, log: silent });
  t.after(async () => {
    server.closeTaskSockets();
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const userId = Number(sqlite.prepare("INSERT INTO users (email, password_hash) VALUES ('a@example.test', 'x')").run().lastInsertRowid);
  const token = randomBytes(32).toString("base64url");
  sqlite.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(createHash("sha256").update(token).digest("hex"), userId, Date.now() + 60_000);

  const tasks = Array.from({ length: 300 }, (_, index) => ({ ...plainTask(`Task ${index}`), remind_at: "2031-01-01T00:00:00.000Z" }));
  const response = await fetch(`http://127.0.0.1:${port}/tasks/import`, {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: `tracker_session=${token}` }, body: JSON.stringify(fileWith(tasks)),
  });
  assert.equal(response.status, 500);
  assert.equal(inserts, 2, "the first batch had gone in");
  for (const table of ["tasks", "jobs", "activity_outbox"]) {
    assert.equal(Number(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n), 0, table);
  }
});

test("Size cap: bytes are counted as they arrive, whatever Content-Length says", async (t) => {
  const { signIn, baseUrl, sqlite } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const cookie = `tracker_session=${await sessionTokenOf(sqlite, alice.userId)}`;
  const { port } = new URL(baseUrl);

  // A chunked upload has no Content-Length at all. The client sends 1.5 MB and never finishes:
  // a server that waited for the whole body would hang. This one answers as soon as it passes 1 MB.
  const answer = await new Promise<{ status: number; body: string; sentBeforeAnswer: number }>((resolve, reject) => {
    let sent = 0;
    const req = httpRequest({ port, method: "POST", path: "/tasks/import", headers: { "Content-Type": "application/json", Cookie: cookie } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        resolve({ status: res.statusCode!, body, sentBeforeAnswer: sent });
        req.destroy();
      });
    });
    req.on("error", reject);
    const chunk = Buffer.alloc(64 * 1024, " ");
    const pump = () => {
      while (sent < 1.5 * 1024 * 1024) {
        sent += chunk.length;
        if (!req.write(chunk)) return void req.once("drain", pump);
      }
      // ... and never calls req.end().
    };
    req.write("{");
    pump();
  });
  assert.equal(answer.status, 413);
  assert.equal(JSON.parse(answer.body).code, "file_too_large");

  // A Content-Length over the cap is refused before a byte of the body is read.
  const claimed = await new Promise<number>((resolve, reject) => {
    const req = httpRequest({ port, method: "POST", path: "/tasks/import", headers: { "Content-Type": "application/json", "Content-Length": 2 * 1024 * 1024, Cookie: cookie } },
      (res) => { res.resume(); resolve(res.statusCode!); req.destroy(); });
    req.on("error", reject);
    req.write("{"); // and nothing more
  });
  assert.equal(claimed, 413);

  // Exactly the cap is fine (it is valid JSON padded with spaces).
  const padded = JSON.stringify(fileWith([plainTask("Fits")]));
  const atCap = await fetch(baseUrl + "/tasks/import", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: padded + " ".repeat(1024 * 1024 - padded.length),
  });
  assert.equal(atCap.status, 200);
  const overCap = await fetch(baseUrl + "/tasks/import", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: padded + " ".repeat(1024 * 1024 - padded.length + 1),
  });
  assert.equal(overCap.status, 413);
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get()!.n), 1);
});

test("Count cap: 1,000 tasks import; 1,001 are refused", async (t) => {
  const { signIn, sqlite } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const many = (n: number) => fileWith(Array.from({ length: n }, (_, index) => plainTask(`Task ${index}`)));
  const tooMany = await alice.call("POST", "/tasks/import", many(1001));
  assert.equal(tooMany.status, 413);
  assert.equal((await tooMany.json()).code, "too_many_tasks");
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get()!.n), 0);
  assert.equal((await (await alice.call("POST", "/tasks/import", many(1000))).json()).imported, 1000);
});

test("Export caps a file at 1,000 tasks and 1 MB, and says where the next file starts", async (t) => {
  const { signIn, sqlite } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const insert = sqlite.prepare("INSERT INTO tasks (user_id, title, description) VALUES (?, ?, ?)");
  for (let index = 0; index < 1005; index += 1) insert.run(alice.userId, `Task ${index}`, null);

  const { file: first } = await exportOf(alice.call);
  assert.equal(first.tasks.length, 1000);
  assert.equal(first.next_after_id, first.tasks[999].id);
  const { response, file: second } = await exportOf(alice.call, `/tasks/export?after_id=${first.next_after_id}`);
  assert.match(response.headers.get("content-disposition")!, /-after-\d+\.json"$/);
  assert.equal(second.tasks.length, 5);
  assert.equal(second.next_after_id, null);
  assert.equal((await alice.call("GET", "/tasks/export?after_id=x")).status, 422);

  // Big descriptions: the file stops before 1 MB, so it can always be imported again.
  const bob = signIn("bob@example.test");
  for (let index = 0; index < 20; index += 1) insert.run(bob.userId, `Long ${index}`, "x".repeat(60_000));
  const big = await bob.call("GET", "/tasks/export");
  const text = await big.text();
  assert.ok(Buffer.byteLength(text) <= 1024 * 1024, `${Buffer.byteLength(text)} bytes`);
  const bigFile = JSON.parse(text);
  assert.ok(bigFile.tasks.length < 20 && bigFile.next_after_id === bigFile.tasks.at(-1).id);
  const carol = signIn("carol@example.test");
  const back = await carol.call("POST", "/tasks/import", undefined, { "Content-Type": "application/json" });
  assert.equal(back.status, 400, "(the helper sends objects; send the raw text instead)");
  const raw = await fetch(new URL("/tasks/import", big.url), {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: `tracker_session=${await sessionTokenOf(sqlite, carol.userId)}` }, body: text,
  });
  assert.equal((await raw.json()).imported, bigFile.tasks.length);
});

test("Reminders already in the past are dropped; the task is kept and the answer counts them", async (t) => {
  const clock = testClock();
  const { signIn, sqlite } = await startApiServer(t, clock.now);
  const alice = signIn("alice@example.test");
  const file = fileWith([
    { ...plainTask("Was due"), remind_at: "2029-12-31T09:00:00.000Z" },
    { ...plainTask("Still ahead"), remind_at: "2030-01-05T09:00:00+02:00" },
  ]);
  const result = await (await alice.call("POST", "/tasks/import", file)).json();
  assert.equal(result.imported, 2);
  assert.equal(result.reminders_dropped, 1);
  const rows = sqlite.prepare("SELECT title, remind_at FROM tasks ORDER BY id").all();
  assert.deepEqual(rows.map((row) => [row.title, row.remind_at]), [["Was due", null], ["Still ahead", "2030-01-05T07:00:00.000Z"]]);
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'task_reminder'").get()!.n), 1);
});

test("Imports land only in the caller's own account; ids in the file are never trusted", async (t) => {
  const { signIn, sqlite, withKey } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const bob = signIn("bob@example.test");
  const alicesTask = await (await alice.call("POST", "/tasks", { title: "Alice's own" })).json();

  // Bob's file claims Alice's task id. It is read, then ignored: Bob gets a new task of his own.
  const file = fileWith([{ id: alicesTask.id, ...plainTask("Overwrite?") }]);
  assert.equal((await (await bob.call("POST", "/tasks/import", file)).json()).imported, 1);
  const owners = sqlite.prepare("SELECT id, user_id, title FROM tasks ORDER BY id").all();
  assert.deepEqual(owners.map((row) => [row.user_id, row.title]), [[alice.userId, "Alice's own"], [bob.userId, "Overwrite?"]]);
  assert.notEqual(owners[1].id, alicesTask.id);

  // Signed out: nothing. With a key: the key's owner, and only with tasks:write.
  const anonymous = await fetch(new URL("/tasks/import", (await alice.call("GET", "/tasks")).url), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(file) });
  assert.equal(anonymous.status, 401);
  const reader = await alice.mintKey({ name: "read", scopes: ["tasks:read"] });
  const exported = await withKey(reader.key, "GET", "/api/v1/tasks/export");
  assert.equal(exported.status, 200);
  assert.deepEqual((await exported.json()).tasks.map((task: { title: string }) => task.title), ["Alice's own"]);
  const refused = await withKey(reader.key, "POST", "/api/v1/tasks/import", fileWith([plainTask("Nope")]));
  assert.equal(refused.status, 403);
  const writer = await alice.mintKey({ name: "write", scopes: ["tasks:read", "tasks:write"] });
  const viaKey = await withKey(writer.key, "POST", "/api/v1/tasks/import", fileWith([plainTask("By key")]));
  assert.equal(viaKey.status, 200);
  const invalid = await withKey(writer.key, "POST", "/api/v1/tasks/import", fileWith([{ title: 1 }]));
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).error.code, "invalid_task", "the API's error shape");
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS n FROM tasks WHERE user_id = ?").get(alice.userId)!.n), 2);
});

/** The session token startApiServer made for this user is only in the cookie; make another. */
async function sessionTokenOf(sqlite: import("node:sqlite").DatabaseSync, userId: number) {
  const token = randomBytes(32).toString("base64url");
  sqlite.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(createHash("sha256").update(token).digest("hex"), userId, Date.now() + 60_000);
  return token;
}

const postgresUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL: round trip, and the an import waits for another one into the same account", { skip: !postgresUrl, timeout: 60_000 }, async (t) => {
  const { createScratchPostgres } = await import("./scratch-postgres.ts");
  const { openPostgresDatabase } = await import("../postgres.ts");
  const scratch = await createScratchPostgres(postgresUrl!);
  const database = await openPostgresDatabase(scratch.url);
  const server = createTaskServer(database, undefined, false, { log: silent });
  t.after(async () => {
    server.closeTaskSockets();
    await new Promise((resolve) => server.close(resolve));
    await database.close();
    await scratch.drop();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function account(email: string) {
    const credentials = JSON.stringify({ email, password: "export-import-password" });
    const headers = { "Content-Type": "application/json" };
    await (await fetch(`${base}/auth/signup`, { method: "POST", headers, body: credentials })).body?.cancel();
    const login = await fetch(`${base}/auth/login`, { method: "POST", headers, body: credentials });
    const cookie = login.headers.get("set-cookie")!.split(";", 1)[0];
    return (method: string, path: string, body?: object) =>
      fetch(base + path, { method, headers: { ...headers, Cookie: cookie }, body: body && JSON.stringify(body) });
  }

  const alice = await account("alice@example.test");
  await alice("POST", "/tasks", { title: "Keep this", description: "With text", remind_at: "2099-01-02T09:00:00Z" });
  const second = await (await alice("POST", "/tasks", { title: "And this" })).json();
  await alice("PATCH", `/tasks/${second.id}`, { status: "done" });
  const { file } = await exportOf(alice);
  assert.equal(file.tasks.length, 2);
  assert.match(file.tasks[0].created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, "TIMESTAMPTZ written as ISO");

  // Alice's own export, imported back: PostgreSQL keeps microseconds, the file has milliseconds.
  assert.equal((await (await alice("POST", "/tasks/import", file)).json()).existing, 2, "her tasks are recognised");

  // The race, made certain: another import of the same file is mid-transaction for Bob (its rows
  // are inserted, not yet committed, and it holds his lock). Without the lock this import could not
  // see those rows yet and would insert both tasks again. With it, it waits, then finds them.
  const bob = await account("bob@example.test");
  const [{ id: bobId }] = await database.query("SELECT id FROM users WHERE email = 'bob@example.test'");
  const { default: pg } = await import("pg");
  const other = new pg.Client({ connectionString: scratch.url });
  await other.connect();
  await other.query("BEGIN");
  await other.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [bobId]);
  for (const task of file.tasks) {
    await other.query("INSERT INTO tasks (user_id, title, description, status, created_at) VALUES ($1, $2, $3, $4, $5)",
      [bobId, task.title, task.description, task.status, task.created_at]);
  }
  let answered = false;
  const pending = bob("POST", "/tasks/import", file).then((response) => { answered = true; return response.json(); });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(answered, false, "the import waits for the other one's lock");
  await other.query("COMMIT");
  await other.end();
  assert.deepEqual(await pending, { dry_run: false, total: 2, existing: 2, reminders_dropped: 0, imported: 0 });
  await database.query("DELETE FROM tasks WHERE user_id = $1", [bobId]);
  assert.equal((await (await bob("POST", "/tasks/import", file)).json()).imported, 2);
  const { file: bobsFile } = await exportOf(bob);
  assert.deepEqual(bobsFile.tasks.map(comparable), file.tasks.map(comparable));
  const [job] = await database.query("SELECT run_at FROM jobs WHERE type = 'task_reminder' AND task_id = $1", [bobsFile.tasks[0].id]);
  assert.equal(job?.run_at, "2099-01-02T09:00:00.000Z");
});
