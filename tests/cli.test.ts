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
import { run } from "../cli/main.ts";
import { useSqliteDatabase } from "../database.ts";
import { createEmbeddingQueue } from "../embedding-queue.ts";
import { processNextEmbedding } from "../embedding-worker.ts";
import { startApiServer } from "./api-helpers.ts";
import { createFakeEmbedder } from "./fake-embedder.ts";

const key = `tk_live_${"a".repeat(39)}WXYZ`;
const usage = { object: "usage", from: "2030-01-01", to: "2030-01-07", keys: [{ id: 1, name: "Laptop", key_hint: "WXYZ", total: 7, days: [] }] };

type Seen = { method: string; url: string; authorization?: string; body?: unknown };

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

/** One user's computer: its own config folder, and what `tk` printed. */
function computer(t: TestContext, typedKey = key) {
  const folder = mkdtempSync(join(tmpdir(), "tk-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const env = { TK_CONFIG_DIR: join(folder, "tk") };
  return {
    env,
    configFile: join(env.TK_CONFIG_DIR, "config.json"),
    logIn: (url: string) => saveConfig(join(env.TK_CONFIG_DIR, "config.json"), { url, key: typedKey }),
    async tk(...argv: string[]) {
      let out = "", err = "";
      const code = await run(argv, {
        env, stdout: (text) => { out += text; }, stderr: (text) => { err += text; }, readKey: async () => typedKey,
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

  const closed = await tk("login", "--url", "http://127.0.0.1:1");
  assert.equal(closed.code, 1);
  assert.match(closed.err, /Could not reach http:\/\/127\.0\.0\.1:1/);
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
