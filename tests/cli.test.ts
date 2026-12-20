import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { saveConfig } from "../cli/config.ts";
import { ApiError, NetworkError } from "../cli/client.ts";
import { run } from "../cli/main.ts";
import { withRetries } from "../cli/retry.ts";
import { useSqliteDatabase } from "../database.ts";
import { createEmbeddingQueue } from "../embedding-queue.ts";
import { processNextEmbedding } from "../embedding-worker.ts";
import { startApiServer, testClock } from "./api-helpers.ts";
import { createFakeEmbedder } from "./fake-embedder.ts";

const key = `tk_live_${"a".repeat(39)}WXYZ`;
const usage = { object: "usage", from: "2030-01-01", to: "2030-01-07", keys: [{ id: 1, name: "Laptop", key_hint: "WXYZ", total: 7, days: [] }] };

type Seen = { method: string; url: string; authorization?: string; idempotencyKey?: string; body?: unknown };

const tasks = [
  { id: 1, title: "Renew passport", description: "Photos first", status: "todo", created_at: "2030-01-01T09:00:00.000Z" },
  { id: 12, title: "Line one\nline two \x1b[31mred", description: null, status: "in_progress", created_at: "2030-01-02T09:00:00.000Z" },
];

/** A real HTTP server on this computer whose answers the test decides. */
async function fakeServer(t: TestContext, answer: (request: IncomingMessage, response: ServerResponse) => void) {
  const requests: Seen[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    requests.push({
      method: request.method!, url: request.url!, authorization: request.headers.authorization, ...(text ? { body: JSON.parse(text) } : {}),
      ...(request.headers["idempotency-key"] ? { idempotencyKey: String(request.headers["idempotency-key"]) } : {}),
    });
    answer(request, response);
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { requests, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "X-Request-Id": "req-1" }).end(JSON.stringify(body));
}

/** An address where nothing listens: a server had this port a moment ago and closed. */
async function closedUrl() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, "close");
  return `http://127.0.0.1:${port}`;
}

/** One user's computer: its own config folder, and what `tk` printed. */
function computer(t: TestContext, typedKey = key) {
  const folder = mkdtempSync(join(tmpdir(), "tk-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const env = { TK_CONFIG_DIR: join(folder, "tk") };
  const waits: number[] = [];
  const clock = testClock();
  return {
    env,
    /** Every wait tk asked for, in milliseconds. None of them is real: the clock just jumps. */
    waits,
    clock,
    configFile: join(env.TK_CONFIG_DIR, "config.json"),
    logIn: (url: string) => saveConfig(join(env.TK_CONFIG_DIR, "config.json"), { url, key: typedKey }),
    async tk(...argv: string[]) {
      let out = "", err = "";
      const code = await run(argv, {
        env, stdout: (text) => { out += text; }, stderr: (text) => { err += text; }, readKey: async () => typedKey,
        timing: { now: clock.now, random: () => 0.5, sleep: async (ms) => { waits.push(ms); clock.advance(ms); } },
      });
      return { code, out, err };
    },
  };
}

test("tk login checks the key, saves it, and whoami uses it", async (t) => {
  const server = await fakeServer(t, (_, response) => json(response, 200, usage));
  const { tk, configFile } = computer(t, `\x1b[200~${key}\x1b[201~\r\n`); // as a terminal may deliver a paste

  const login = await tk("login", "--url", server.url);
  assert.equal(login.code, 0, login.err);
  assert.match(login.out, /Logged in .* with key "Laptop" \(ends in WXYZ\)/);
  assert.ok(!(login.out + login.err).includes(key), "the key is never printed");
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), { url: server.url, key });

  const who = await tk("whoami");
  assert.equal(who.code, 0);
  assert.match(who.out, /key "Laptop".*\n7 requests/);
  assert.deepEqual(JSON.parse((await tk("whoami", "--json")).out), {
    url: server.url, key_name: "Laptop", key_hint: "WXYZ", requests_last_7_days: 7,
  });
  assert.deepEqual(server.requests[0], { method: "GET", url: "/api/v1/usage", authorization: `Bearer ${key}` });
});

test("The config file can be read by its owner only, even when it replaces an open one", async (t) => {
  const server = await fakeServer(t, (_, response) => json(response, 200, usage));
  const { tk, configFile } = computer(t);
  await tk("login", "--url", server.url);
  if (process.platform !== "win32") execFileSync("chmod", ["644", configFile]);
  await tk("login", "--url", server.url);

  if (process.platform === "win32") {
    const entries = execFileSync("icacls", [configFile], { encoding: "utf8" }).split("\n").filter((line) => /:\(/.test(line));
    assert.equal(entries.length, 1, "one entry in the access list");
    assert.ok(entries[0].toLowerCase().includes(`\\${userInfo().username.toLowerCase()}:(f)`), entries[0]);
  } else {
    assert.equal(statSync(configFile).mode & 0o777, 0o600);
    assert.equal(statSync(join(configFile, "..")).mode & 0o777, 0o700);
  }
});

test("A refused key is not saved, and the old one survives", async (t) => {
  let status = 200;
  const server = await fakeServer(t, (_, response) => status === 200
    ? json(response, 200, usage)
    : json(response, 401, { error: { type: "authentication_error", code: "api_key_revoked", message: "This API key has been revoked." } }));
  const { tk, configFile } = computer(t);
  await tk("login", "--url", server.url);
  const before = readFileSync(configFile, "utf8");
  status = 401;

  const refused = await tk("login", "--url", server.url);
  assert.equal(refused.code, 1);
  assert.equal(refused.out, "");
  assert.match(refused.err, /your key is wrong or revoked, run tk login.*has been revoked/);
  assert.equal(readFileSync(configFile, "utf8"), before);
  assert.equal((await tk("whoami")).code, 1);
});

test("Something that is not a key never reaches the network", async (t) => {
  const server = await fakeServer(t, (_, response) => json(response, 200, usage));
  const { tk, configFile } = computer(t, "hunter2");
  const result = await tk("login", "--url", server.url);
  assert.equal(result.code, 1);
  assert.match(result.err, /it has 7 characters/);
  assert.ok(!result.err.includes("hunter2"));
  assert.equal(server.requests.length, 0);
  assert.ok(!existsSync(configFile));
});

test("Usage mistakes exit 2, help exits 0, and a misplaced key is not repeated", async (t) => {
  const { tk } = computer(t);
  for (const argv of [[], ["nope"], ["whoami", "--nope"], ["whoami", "extra"], ["login", "--url", "http://example.com"], ["login", "--url", "x"],
    ["list", "--status", "nope"], ["list", "extra"], ["add"], ["add", " "], ["add", "buy", "milk"], ["done"], ["done", "x"], ["done", "0"],
    ["rm"], ["rm", "1", "2"], ["search"]]) {
    const result = await tk(...argv);
    assert.equal(result.code, 2, argv.join(" "));
    assert.equal(result.out, "");
    assert.notEqual(result.err, "");
  }
  assert.ok(!(await tk("login", key)).err.includes(key));
  for (const argv of [["--help"], ["help"], ["login", "--help"], ["whoami", "-h"], ["list", "-h"], ["add", "-h"], ["done", "-h"], ["rm", "-h"], ["search", "-h"]]) {
    const result = await tk(...argv);
    assert.equal(result.code, 0);
    assert.match(result.out, /Usage: tk/);
    assert.equal(result.err, "");
  }
});

test("Clear failures: not logged in, damaged config, no server, a web page instead of JSON", async (t) => {
  const { tk, configFile } = computer(t);
  assert.match((await tk("whoami")).err, /not logged in/i);

  const server = await fakeServer(t, (_, response) => json(response, 200, usage));
  await tk("login", "--url", server.url);
  writeFileSync(configFile, "{");
  assert.match((await tk("whoami")).err, /damaged/);

  const page = await fakeServer(t, (_, response) => { response.writeHead(502, { "Content-Type": "text/html" }).end("<h1>Bad gateway</h1>"); });
  const bad = await tk("login", "--url", page.url);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /502/);

  const closed = await tk("login", "--url", await closedUrl());
  assert.equal(closed.code, 1);
  assert.match(closed.err, /Could not reach http:\/\/127\.0\.0\.1:\d+ \(ECONNREFUSED\)/);
});

test("tk list prints a table, or with --json exactly what the API sent", async (t) => {
  const server = await fakeServer(t, (request, response) => json(response, 200, request.url!.includes("done") ? [] : tasks));
  const { tk, logIn } = computer(t);
  logIn(server.url);

  const table = await tk("list");
  assert.equal(table.err, "");
  assert.equal(table.out, [
    "ID  STATUS       CREATED     TITLE",
    "1   todo         2030-01-01  Renew passport",
    "12  in_progress  2030-01-02  Line one line two  [31mred", // one line, and the colour code is dead
    "",
  ].join("\n"));

  const raw = await tk("list", "--json");
  assert.deepEqual(JSON.parse(raw.out), tasks);

  // Nothing found: stdout stays clean for the next program, and JSON is still JSON.
  assert.deepEqual(await tk("list", "--status", "done"), { code: 0, out: "", err: "No tasks.\n" });
  assert.deepEqual(await tk("list", "--status", "done", "--json"), { code: 0, out: "[]\n", err: "" });
  assert.equal(server.requests.at(-1)!.url, "/api/v1/tasks?status=done");
});

test("add, done, rm and search send what the API expects", async (t) => {
  const server = await fakeServer(t, (request, response) => {
    if (request.method === "DELETE") return response.writeHead(204).end();
    if (request.method === "GET") return json(response, 200, { query: "q", results: [{ ...tasks[0], score: 0.456 }], not_embedded: 2, index_failed: 0 });
    json(response, request.method === "POST" ? 201 : 200, tasks[0]);
  });
  const { tk, logIn } = computer(t);
  logIn(server.url);

  assert.equal((await tk("add", "Renew passport", "-d", "Photos first")).out, "Added task 1: Renew passport\n");
  assert.equal((await tk("add", "No description")).code, 0);
  assert.equal((await tk("done", "1")).out, "Done: 1: Renew passport\n");
  assert.equal((await tk("rm", "1")).out, "Deleted task 1.\n");
  const found = await tk("search", "travel & papers?");
  assert.equal(found.out, "ID  SCORE  STATUS  TITLE\n1   0.46   todo    Renew passport\n");
  assert.match(found.err, /2 tasks are not indexed yet/);

  assert.deepEqual(server.requests.map(({ method, url, body }) => [method, url, body]), [
    ["POST", "/api/v1/tasks", { title: "Renew passport", description: "Photos first" }],
    ["POST", "/api/v1/tasks", { title: "No description" }],
    ["PATCH", "/api/v1/tasks/1", { status: "done" }],
    ["DELETE", "/api/v1/tasks/1", undefined],
    ["GET", "/api/v1/tasks/search?q=travel+%26+papers%3F", undefined],
  ]);
});

test("Against the real API: add, list, search, done, rm, and the errors on the way", async (t) => {
  const embedder = createFakeEmbedder();
  const { baseUrl, signIn, sqlite } = await startApiServer(t, undefined, undefined, { embedder });
  const person = signIn("cli@example.test");
  const { tk, logIn } = computer(t, (await person.mintKey()).key);
  logIn(baseUrl);

  const added = JSON.parse((await tk("add", "Call the plumber", "-d", "Kitchen", "--json")).out);
  await tk("add", "Buy milk");
  const stranger = signIn("stranger@example.test");
  await stranger.call("POST", "/tasks", { title: "Fix the sink" }); // a better match, but not ours
  assert.match((await tk("search", "fix the sink")).err, /2 tasks are not indexed yet/);

  // The worker's part: embed every waiting task.
  const queue = createEmbeddingQueue(useSqliteDatabase(sqlite), () => Date.now() + 5_000);
  while (await processNextEmbedding(queue, embedder, { info() {}, error() {} }));
  const found = JSON.parse((await tk("search", "fix the sink", "--json")).out);
  assert.deepEqual(found.results.map((task: { title: string }) => task.title), ["Call the plumber", "Buy milk"]);

  assert.equal((await tk("done", String(added.id))).code, 0);
  const done = JSON.parse((await tk("list", "--status", "done", "--json")).out);
  assert.deepEqual(done, [{ ...added, status: "done" }]);

  assert.equal((await tk("rm", String(added.id))).code, 0);
  const again = await tk("rm", String(added.id));
  assert.deepEqual([again.code, again.out], [1, ""]);
  assert.match(again.err, /not found.*status 404, request /i);

  // A read-only key can search but not add.
  const reader = computer(t, (await person.mintKey({ name: "Reader", scopes: ["tasks:read"] })).key);
  reader.logIn(baseUrl);
  assert.equal((await reader.tk("search", "milk")).code, 0);
  assert.match((await reader.tk("add", "x")).err, /tasks:write scope.*status 403/);
});

test("Against the real API: login and whoami, then a revoked key", async (t) => {
  const { baseUrl, signIn } = await startApiServer(t);
  const person = signIn("cli@example.test");
  const minted = await person.mintKey({ name: "My laptop", scopes: ["tasks:read"] });
  const { tk } = computer(t, minted.key);

  assert.equal((await tk("login", "--url", baseUrl)).code, 0);
  assert.match((await tk("whoami")).out, /key "My laptop"/);
  await person.call("DELETE", `/api/keys/${minted.id}`);
  const revoked = await tk("whoami");
  assert.equal(revoked.code, 1);
  assert.match(revoked.err, /run tk login/);
});

// ---- Retries -----------------------------------------------------------------------------------

/** Answers each request with the next step; the last step repeats. "drop" cuts the connection instead of answering. */
function script(...steps: (number | "drop" | { status: number; retryAfter: string })[]) {
  let next = 0;
  return (request: IncomingMessage, response: ServerResponse) => {
    const step = steps[Math.min(next++, steps.length - 1)];
    if (step === "drop") return void request.socket.destroy();
    const status = typeof step === "number" ? step : step.status;
    if (typeof step === "object") response.setHeader("Retry-After", step.retryAfter);
    if (status === 204) return void response.writeHead(204).end();
    json(response, status, status < 400 ? (request.method === "GET" ? tasks : tasks[0]) : { error: { type: "x", message: "Nope." } });
  };
}

async function against(t: TestContext, ...steps: Parameters<typeof script>) {
  const server = await fakeServer(t, script(...steps));
  const person = computer(t);
  person.logIn(server.url);
  return { ...person, requests: server.requests };
}

test("429 waits exactly what Retry-After says, then tries again, for a POST too", async (t) => {
  const { tk, waits, requests } = await against(t, { status: 429, retryAfter: "7" }, 200);
  const list = await tk("list", "--json");
  assert.equal(list.code, 0);
  assert.deepEqual(JSON.parse(list.out), tasks, "the notice about waiting is not in the JSON");
  assert.match(list.err, /answered 429\. Trying again in 7\.0 s \(attempt 2 of 4\)/);
  assert.deepEqual(waits, [7_000]);
  assert.equal(requests.length, 2);

  const add = await against(t, { status: 429, retryAfter: "1" }, 201);
  assert.equal((await add.tk("add", "x")).code, 0);
  assert.equal(add.requests.length, 2);
});

test("Retry-After can be a date, and can be missing", async (t) => {
  const date = await against(t, { status: 429, retryAfter: new Date(testClock().now() + 5_000).toUTCString() }, 200);
  assert.equal((await date.tk("list")).code, 0);
  assert.deepEqual(date.waits, [5_000]);

  const missing = await against(t, 429, 200);
  assert.equal((await missing.tk("list")).code, 0);
  assert.deepEqual(missing.waits, [750]);
});

test("429 is bounded: by attempts, and by how long the server asks to wait", async (t) => {
  const busy = await against(t, { status: 429, retryAfter: "2" });
  const result = await busy.tk("list");
  assert.equal(result.code, 1);
  assert.match(result.err, /status 429.*Gave up after 4 attempts/);
  assert.deepEqual(busy.waits, [2_000, 2_000, 2_000]);
  assert.equal(busy.requests.length, 4);

  const hour = await against(t, { status: 429, retryAfter: "3600" });
  assert.equal((await hour.tk("list")).code, 1);
  assert.deepEqual([hour.waits, hour.requests.length], [[], 1], "never earlier than asked: it stops instead");
});

test("500 backs off for longer each time, with jitter, then gives up loudly", async (t) => {
  const { tk, waits, requests } = await against(t, 500);
  const result = await tk("list");
  assert.deepEqual([result.code, result.out], [1, ""]);
  assert.match(result.err, /status 500.*Gave up after 4 attempts/);
  assert.deepEqual(waits, [750, 1_500, 3_000]); // random() is 0.5: the middle of each range
  assert.equal(requests.length, 4);

  // The same policy at both ends of the dice.
  for (const [random, expected] of [[0, [500, 1_000, 2_000]], [1, [1_000, 2_000, 4_000]]] as const) {
    const seen: number[] = [];
    const always = withRetries(async () => { throw new ApiError(503, "down"); },
      { repeatable: true, timing: { now: () => 0, random: () => random, sleep: async (ms) => { seen.push(ms); } } });
    await assert.rejects(always, /down/);
    assert.deepEqual(seen, expected);
  }
});

test("A short outage is survived, and a 503's Retry-After is respected", async (t) => {
  const outage = await against(t, 502, "drop", 200);
  assert.equal((await outage.tk("list")).code, 0);
  assert.deepEqual(outage.waits, [750, 1_500]);

  const search = await against(t, { status: 503, retryAfter: "30" }, 200);
  await search.tk("list");
  assert.deepEqual(search.waits, [30_000]);
});

test("401 and other 4xx fail at once, with zero retries", async (t) => {
  const refused = await against(t, 401);
  const result = await refused.tk("list");
  assert.equal(result.code, 1);
  assert.match(result.err, /your key is wrong or revoked, run tk login/);
  assert.deepEqual([refused.waits, refused.requests.length], [[], 1]);

  for (const status of [403, 404, 422]) {
    const other = await against(t, status);
    assert.equal((await other.tk("list")).code, 1);
    assert.equal(other.requests.length, 1, String(status));
  }
});

test("tk add retries with the same Idempotency-Key, and a new add gets a new one", async (t) => {
  const { tk, requests } = await against(t, 500, "drop", 201);
  assert.equal((await tk("add", "x")).code, 0);
  assert.equal((await tk("add", "x")).code, 0);
  const keys = requests.map((request) => request.idempotencyKey);
  assert.match(keys[0]!, /^[0-9a-f-]{36}$/);
  assert.deepEqual(keys.slice(0, 3), [keys[0], keys[0], keys[0]]);
  assert.notEqual(keys[3], keys[0]);

  // When it has to give up, it says what is not known.
  const down = await against(t, 500);
  assert.match((await down.tk("add", "x")).err, /Gave up after 4 attempts\. The task may have been added anyway/);
  const refused = await against(t, 422);
  assert.doesNotMatch((await refused.tk("add", "x")).err, /may have been added/);
});

test("Without a key, a POST that may have landed is never repeated", async () => {
  for (const error of [new ApiError(500, "down"), new NetworkError("lost", undefined, false)]) {
    let sent = 0;
    const timing = { now: () => 0, random: () => 0, sleep: async () => {} };
    await assert.rejects(withRetries(async () => { sent++; throw error; }, { repeatable: false, timing }), error);
    assert.deepEqual([sent, error.mayHaveLanded], [1, true]);
  }
});

test("Against the real API: the task is saved, the answer is lost, and the retry does not add it twice", async (t) => {
  const { baseUrl, signIn } = await startApiServer(t);
  let lost = 0;
  // Stands between tk and the API, passes everything on, and loses the first two answers.
  const proxy = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { authorization, "content-type": type, "idempotency-key": idempotencyKey } = request.headers;
    const answer = await fetch(baseUrl + request.url, {
      method: request.method, body: chunks.length ? Buffer.concat(chunks) : undefined,
      headers: { Authorization: authorization!, ...(type ? { "Content-Type": type } : {}), ...(idempotencyKey ? { "Idempotency-Key": String(idempotencyKey) } : {}) },
    });
    const body = await answer.text();
    if (request.method === "POST" && lost < 2) {
      assert.equal(answer.status, 201, "the API did its part");
      lost++;
      return void request.socket.destroy();
    }
    response.writeHead(answer.status, { "Content-Type": "application/json" }).end(body);
  }).listen(0, "127.0.0.1");
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  await once(proxy, "listening");

  const { tk, logIn, waits } = computer(t, (await signIn("cli@example.test").mintKey()).key);
  logIn(`http://127.0.0.1:${(proxy.address() as { port: number }).port}`);
  const added = JSON.parse((await tk("add", "Buy milk", "--json")).out);
  assert.equal(lost, 2);
  assert.equal(waits.length, 2);
  assert.deepEqual(JSON.parse((await tk("list", "--json")).out), [added]);
});

test("With no connection at all, even a POST is tried again: the server never saw it", async (t) => {
  const { tk, logIn, waits } = computer(t);
  logIn(await closedUrl());
  const result = await tk("add", "x");
  assert.equal(result.code, 1);
  assert.match(result.err, /Gave up after 4 attempts/);
  assert.doesNotMatch(result.err, /may have been added/);
  assert.equal(waits.length, 3);
});

test("A DELETE whose answer was lost is done when the retry finds nothing; a plain 404 is still an error", async (t) => {
  const lost = await against(t, "drop", 404);
  assert.deepEqual([(await lost.tk("rm", "1")).code, lost.requests.length], [0, 2]);
  const missing = await against(t, 404);
  assert.equal((await missing.tk("rm", "1")).code, 1);
  const limited = await against(t, { status: 429, retryAfter: "1" }, 404); // refused, so it cannot have deleted anything
  assert.equal((await limited.tk("rm", "1")).code, 1);
});

test("Against the real API: a fast loop runs into the rate limit and waits its way through", async (t) => {
  const person = computer(t);
  const { baseUrl, signIn } = await startApiServer(t, person.clock.now); // tk's waits move the server's clock too
  saveConfig(person.configFile, { url: baseUrl, key: (await signIn("cli@example.test").mintKey()).key });
  for (let n = 1; n <= 13; n++) assert.equal((await person.tk("add", `Task ${n}`)).code, 0, `task ${n}`);
  assert.deepEqual(person.waits, [1_000, 1_000, 1_000], "a burst of 10, then one a second");
  person.clock.advance(60_000);
  assert.equal(JSON.parse((await person.tk("list", "--json")).out).length, 13);
});

test("The real program: the key piped to stdin, results on stdout, errors on stderr", async (t) => {
  const server = await fakeServer(t, (_, response) => json(response, 200, usage));
  const { env } = computer(t);
  const program = async (args: string[], input = "") => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../cli/tk.ts", import.meta.url)), ...args], { env: { ...process.env, ...env } });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.stdin.end(input);
    const [code] = await once(child, "close");
    return { code, out, err };
  };
  const login = await program(["login", "--url", server.url], `${key}\n`);
  assert.equal(login.code, 0, login.err);
  assert.equal(login.err, "");
  assert.equal(JSON.parse((await program(["whoami", "--json"])).out).key_name, "Laptop");
  const wrong = await program(["nope"]);
  assert.deepEqual([wrong.code, wrong.out], [2, ""]);
});
