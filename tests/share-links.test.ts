import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger } from "../log.ts";
import { startApiServer, testClock } from "./api-helpers.ts";

const shareUrl = /^http:\/\/127\.0\.0\.1:\d+\/shared\/([A-Za-z0-9_-]{43})$/;

/** Alice signed in with one task, and a stranger: plain fetch, no cookie, no key. */
async function setUp(t: Parameters<typeof startApiServer>[0], options: Parameters<typeof startApiServer>[3] = {}) {
  const clock = testClock();
  const server = await startApiServer(t, clock.now, undefined, options);
  const alice = server.signIn("alice@example.test");
  const task = await (await alice.call("POST", "/tasks", {
    title: "Pick up <the> keys & post", description: "Spare set is\nunder the mat",
  })).json();
  const share = async (body?: object) => {
    const response = await alice.call("POST", `/tasks/${task.id}/share`, body);
    const json = await response.json();
    return { response, json, token: shareUrl.exec(json.url ?? "")?.[1] ?? "" };
  };
  const stranger = (path: string, init: RequestInit = {}) => fetch(server.baseUrl + path, init);
  return { ...server, clock, alice, task, share, stranger };
}

test("A stranger with no account opens the link and sees the task, read-only, and nothing else", async (t) => {
  const { share, stranger, task } = await setUp(t);
  const { response, json, token } = await share();
  assert.equal(response.status, 201);
  assert.ok(token, json.url);
  assert.equal(json.task_id, task.id);
  assert.equal(json.views, 0);
  assert.equal(Date.parse(json.expires_at) - Date.parse(json.created_at), 7 * 86_400_000, "7 days by default");

  const page = await stranger(`/shared/${token}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type")!, /^text\/html/);
  const html = await page.text();
  assert.ok(html.includes("<h1>Pick up &lt;the&gt; keys &amp; post</h1>"), "title, escaped");
  assert.ok(html.includes("Spare set is\nunder the mat"));
  assert.ok(html.includes("To do"));
  assert.ok(html.includes('<meta name="robots" content="noindex'));
  assert.doesNotMatch(html, /<script|<form|<input|<button|<a\s|href=/i, "nothing to run, submit or follow");
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
  assert.equal(page.headers.get("set-cookie"), null);

  const data = await (await stranger(`/shared/${token}.json`)).json();
  assert.deepEqual(Object.keys(data).sort(), ["created_at", "description", "expires_at", "status", "title"], "no id, no owner");
  assert.equal(data.status, "todo");
});

test("Only a SHA-256 hash of the token is stored: the raw token is nowhere in the database", async (t) => {
  const { share, sqlite, stranger } = await setUp(t);
  const { token } = await share();
  await stranger(`/shared/${token}`);
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
  for (const table of tables) {
    const dump = JSON.stringify(sqlite.prepare(`SELECT * FROM "${table}"`).all());
    assert.ok(!dump.includes(token), `the token is in ${table}`);
  }
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(token).digest("hex");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM task_shares WHERE token_hash = ?").get(hash)!.n, 1);
});

test("Expired, revoked, deleted, unknown and malformed links are all the same plain 404", async (t) => {
  const { share, stranger, clock, alice, task } = await setUp(t);
  const notFound = async (path: string) => {
    const response = await stranger(path);
    assert.equal(response.status, 404, path);
    assert.equal(await response.text(), "Not found\n");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
  };
  await notFound(`/shared/${"A".repeat(43)}`);
  await notFound("/shared/short");
  await notFound("/shared/");

  const short = await share({ expires_in: 60 });
  assert.equal(Date.parse(short.json.expires_at) - Date.parse(short.json.created_at), 60_000);
  clock.advance(59_000);
  assert.equal((await stranger(`/shared/${short.token}`)).status, 200);
  clock.advance(1_000);
  await notFound(`/shared/${short.token}`);
  await notFound(`/shared/${short.token}.json`);

  const live = await share();
  assert.equal((await alice.call("DELETE", `/tasks/${task.id}/share`)).status, 204);
  await notFound(`/shared/${live.token}`);
  assert.equal((await alice.call("DELETE", `/tasks/${task.id}/share`)).status, 204, "revoking twice is fine");

  // Sharing again makes a new link and kills the old one: the old URL could never be shown again.
  const first = await share();
  const second = await share();
  await notFound(`/shared/${first.token}`);
  assert.equal((await stranger(`/shared/${second.token}`)).status, 200);
  await alice.call("DELETE", `/tasks/${task.id}`);
  await notFound(`/shared/${second.token}`);
});

test("A token opens one page: it cannot list, change or delete anything", async (t) => {
  const { share, stranger, alice, task } = await setUp(t);
  await alice.call("POST", "/tasks", { title: "Another private task" });
  const { token } = await share();
  const asKey = { Authorization: `Bearer ${token}` };
  const asCookie = { Cookie: `tracker_session=${token}` };

  assert.equal((await stranger("/api/v1/tasks", { headers: asKey })).status, 401);
  assert.equal((await stranger("/tasks", { headers: asCookie })).status, 401);
  assert.equal((await stranger(`/tasks/${task.id}`, { headers: asCookie })).status, 401);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const response = await stranger(`/shared/${token}`, { method });
    assert.equal(response.status, 405, method);
  }
  assert.equal((await stranger(`/shared/${token}/../../tasks`)).status, 401, "the URL parser resolves this to /tasks");
  assert.equal((await stranger(`/shared/${token}/x`)).status, 404);
  assert.equal((await alice.call("GET", `/tasks/${task.id}`)).status, 200, "the task is unchanged");
});

test("Only the owner can share, see or revoke a task's link", async (t) => {
  const { signIn, alice, task, share, stranger, sqlite } = await setUp(t);
  const { token } = await share();
  const bob = signIn("bob@example.test");
  assert.equal((await bob.call("POST", `/tasks/${task.id}/share`)).status, 404);
  assert.equal((await bob.call("GET", `/tasks/${task.id}/share`)).status, 404);
  assert.equal((await bob.call("DELETE", `/tasks/${task.id}/share`)).status, 404);
  assert.deepEqual(await (await bob.call("GET", "/tasks/shares")).json(), []);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM task_shares").get()!.n, 1, "bob made no link");
  assert.equal((await stranger(`/shared/${token}`)).status, 200, "and alice's still works");
  assert.equal((await stranger(`/tasks/${task.id}/share`, { method: "POST" })).status, 401, "nobody signed in");
  assert.equal((await alice.call("POST", "/tasks/999/share")).status, 404);
});

test("With an API key: tasks:write shares and revokes, tasks:read only looks", async (t) => {
  const { alice, task, withKey, stranger } = await setUp(t);
  const writer = (await alice.mintKey()).key;
  const reader = (await alice.mintKey({ name: "Reader", scopes: ["tasks:read"] })).key;

  const created = await withKey(writer, "POST", `/api/v1/tasks/${task.id}/share`, { expires_in: 3600 });
  assert.equal(created.status, 201);
  const { url } = await created.json();
  assert.equal((await fetch(url)).status, 200);

  assert.equal((await withKey(reader, "POST", `/api/v1/tasks/${task.id}/share`)).status, 403);
  const status = await withKey(reader, "GET", `/api/v1/tasks/${task.id}/share`);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).views, 1);
  assert.equal((await withKey(reader, "GET", "/api/v1/tasks/shares")).status, 200);
  assert.equal((await withKey(writer, "DELETE", `/api/v1/tasks/${task.id}/share`)).status, 204);
  const gone = await withKey(reader, "GET", `/api/v1/tasks/${task.id}/share`);
  assert.deepEqual([gone.status, (await gone.json()).error.code], [404, "not_shared"]);
  assert.equal((await stranger(new URL(url).pathname)).status, 404);
});

test("expires_in must be whole seconds from a minute to 30 days", async (t) => {
  const { share } = await setUp(t);
  for (const body of [{ expires_in: 59 }, { expires_in: 30 * 86_400 + 1 }, { expires_in: 1.5 }, { expires_in: "60" }, { other: 1 }]) {
    assert.equal((await share(body)).response.status, 422, JSON.stringify(body));
  }
  assert.equal((await share({ expires_in: 30 * 86_400 })).response.status, 201);
  assert.equal((await share({})).response.status, 201);
});

test("The owner sees whether anyone opened it; refused requests do not count", async (t) => {
  const { share, stranger, alice, task } = await setUp(t);
  const { token } = await share();
  await stranger(`/shared/${token}`);
  await stranger(`/shared/${token}.json`);
  await stranger(`/shared/${token}`, { method: "POST" });
  const [listed] = await (await alice.call("GET", "/tasks/shares")).json();
  assert.equal(listed.task_id, task.id);
  assert.equal(listed.views, 2);
  assert.ok(listed.last_viewed_at);
});

test("Rate limits: per address first, then per link, even across addresses", async (t) => {
  const { share, stranger, clock } = await setUp(t, { trustProxyHops: 1 });
  const { token } = await share();
  const from = (address: string, path = `/shared/${token}`) => stranger(path, { headers: { "X-Forwarded-For": address } });

  // One address: 10 quick requests, made-up tokens included, then 429.
  for (let n = 1; n <= 10; n++) assert.equal((await from("203.0.113.1", n % 2 ? `/shared/${"B".repeat(43)}` : undefined)).status, n % 2 ? 404 : 200);
  const limited = await from("203.0.113.1");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "1");
  assert.equal(limited.headers.get("cache-control"), "no-store");

  // Many addresses, one link: 20 quick views of the link in total (5 above), then 429 for everyone.
  for (let n = 1; n <= 15; n++) assert.equal((await from(`198.51.100.${n}`)).status, 200, `view ${n}`);
  assert.equal((await from("198.51.100.99")).status, 429);
  clock.advance(10_000);
  assert.equal((await from("198.51.100.99")).status, 200, "both buckets refill");
});

test("The token never reaches a log line", async (t) => {
  const lines: string[] = [];
  const log = createLogger({}, { write: (line) => lines.push(line), level: "debug" });
  const { share, stranger } = await setUp(t, { log });
  const { token } = await share();
  await stranger(`/shared/${token}`);
  await stranger(`/shared/${token}.json`);
  await new Promise((done) => setTimeout(done, 20));
  assert.ok(lines.some((line) => line.includes('"route":"/shared/:token"')));
  assert.ok(!lines.join("\n").includes(token));
});
