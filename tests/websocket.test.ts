import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { on, once } from "node:events";
import { test, type TestContext } from "node:test";
import WebSocket from "ws";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import type { TaskParser } from "../smart-add.ts";

async function startSocketServer(t: TestContext, heartbeatMs?: number, parseTask?: TaskParser) {
  const database = openTaskDatabase(":memory:");
  function addUser(email: string) {
    const { lastInsertRowid } = database.prepare("INSERT INTO users (email, password_hash) VALUES (?, ?)")
      .run(email, "unused-test-hash");
    return lastInsertRowid;
  }
  const ownerId = addUser("socket-owner@example.com");

  function sessionCookie(expiresAt = Date.now() + 60_000, userId = ownerId) {
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest("hex");
    database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(hash, userId, expiresAt);
    return `tracker_session=${token}`;
  }

  const server = createTaskServer(useSqliteDatabase(database), parseTask, false, { heartbeatMs });
  t.after(async () => {
    try {
      server.closeTaskSockets();
      const closed = once(server, "close");
      server.close();
      await closed;
    } finally {
      database.close();
    }
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const socketUrl = `ws://127.0.0.1:${address.port}/ws`;
  return {
    addUser,
    server,
    sessionCookie,
    origin,
    socketUrl,
    async connect(cookie: string) {
      const socket = new WebSocket(socketUrl, { origin, headers: { Cookie: cookie } });
      const messages: unknown[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const [baseline] = await Promise.all([once(socket, "message"), once(socket, "open")]);
      const ready = JSON.parse(baseline[0].toString());
      assert.equal(ready.type, "task_ready");
      messages.shift();
      return {
        ready,
        socket,
        messages,
        async readMessages() {
          // Earlier frames arrive before the server's reply to this ping.
          const pong = once(socket, "pong");
          socket.ping();
          await pong;
          return messages.splice(0);
        },
      };
    },
    request(cookie: string, path: string, method: string, body?: object) {
      return fetch(`${origin}${path}`, {
        method,
        headers: { Cookie: cookie, ...(body && { "Content-Type": "application/json" }) },
        body: body && JSON.stringify(body),
      });
    },
  };
}

async function expectRejected(socket: WebSocket, status: number) {
  const [error] = await once(socket, "error");
  assert.equal(error.message, `Unexpected server response: ${status}`);
  assert.notEqual(socket.readyState, WebSocket.OPEN);
}

test("WebSocket upgrades require a valid session cookie", { timeout: 5000 }, async (t) => {
  const { origin, socketUrl, sessionCookie } = await startSocketServer(t);
  await expectRejected(new WebSocket(socketUrl, { origin }), 401);
  const expiredCookie = sessionCookie(Date.now() - 1000);
  await expectRejected(new WebSocket(socketUrl, { origin, headers: { Cookie: expiredCookie } }), 401);
});

test("/ws upgrades a signed-in same-origin client and rejects a foreign origin", { timeout: 5000 }, async (t) => {
  const { origin, socketUrl, sessionCookie, server } = await startSocketServer(t);
  const response = await fetch(`${origin}/ws`);
  assert.equal(response.status, 426);
  assert.equal(response.headers.get("upgrade"), "websocket");
  await response.json();

  const headers = { Cookie: sessionCookie(Date.now() + 60_000) };
  await expectRejected(new WebSocket(socketUrl, { origin: "https://another.example", headers }), 403);
  const socket = new WebSocket(socketUrl, { origin, headers });
  const upgraded = once(socket, "upgrade");
  await once(socket, "open");
  const [handshake] = await upgraded;
  assert.equal(handshake.statusCode, 101);

  const closed = once(socket, "close");
  server.closeTaskSockets();
  await closed;
});

test("heartbeat retains a responding socket and drops one that misses its pong", { timeout: 5000 }, async (t) => {
  const { origin, socketUrl, sessionCookie } = await startSocketServer(t, 50);
  const options = { origin, headers: { Cookie: sessionCookie(Date.now() + 60_000) } };
  const alive = new WebSocket(socketUrl, options);
  const silent = new WebSocket(socketUrl, { ...options, autoPong: false });
  const silentClosed = once(silent, "close");
  await Promise.all([once(alive, "open"), once(silent, "open")]);
  const [closeCode] = await silentClosed;

  assert.equal(closeCode, 1006);
  assert.equal(alive.readyState, WebSocket.OPEN);
  const aliveClosed = once(alive, "close");
  alive.close();
  await aliveClosed;
});

test("task writes reach both sockets for the owner and are private to that account", { timeout: 5000 }, async (t) => {
  const { addUser, connect, request, sessionCookie } = await startSocketServer(t);
  const owner = sessionCookie();
  const other = sessionCookie(undefined, addUser("other@example.com"));
  const [first, second, unrelated] = await Promise.all([connect(owner), connect(owner), connect(other)]);

  const create = await request(owner, "/tasks", "POST", { title: "Original task" });
  assert.equal(create.status, 201);
  const created = await create.json();
  const path = `/tasks/${created.id}`;
  const put = await request(owner, path, "PUT", { title: "Replaced task" });
  assert.equal(put.status, 200);
  const replaced = await put.json();
  const patch = await request(owner, path, "PATCH", { status: "done" });
  assert.equal(patch.status, 200);
  const updated = await patch.json();
  assert.equal((await request(other, path, "DELETE")).status, 404);
  assert.equal((await request(owner, path, "DELETE")).status, 204);

  const expected = [
    { type: "task_changed", sequence: 1, action: "created", task: created },
    { type: "task_changed", sequence: 2, action: "updated", task: replaced },
    { type: "task_changed", sequence: 3, action: "updated", task: updated },
    { type: "task_changed", sequence: 4, action: "deleted", task: updated },
  ];
  assert.deepEqual(await first.readMessages(), expected);
  assert.deepEqual(await second.readMessages(), expected);
  assert.deepEqual(await unrelated.readMessages(), []);

  const otherWrite = await request(other, "/tasks", "POST", { title: "Other account's first event" });
  assert.equal(otherWrite.status, 201);
  assert.deepEqual(await unrelated.readMessages(), [
    { type: "task_changed", sequence: 1, action: "created", task: await otherWrite.json() },
  ]);
  assert.deepEqual(await first.readMessages(), []);
});

test("a Smart Add batch publishes each saved task and a closed socket receives nothing further", { timeout: 5000 }, async (t) => {
  const { connect, request, sessionCookie } = await startSocketServer(t, undefined, async () => ({
    tasks: [{ title: "Buy milk", description: null }, { title: "Call the plumber", description: "Ask about the leak." }],
  }));
  const cookie = sessionCookie();
  const [open, disconnected] = await Promise.all([connect(cookie), connect(cookie)]);
  const closed = once(disconnected.socket, "close");
  disconnected.socket.close();
  await closed;

  const suggestion = await request(cookie, "/tasks/parse?multiple=true", "POST", { text: "Buy milk and call the plumber" });
  assert.equal(suggestion.status, 200);
  const smartAddToken = suggestion.headers.get("Smart-Add-Token");
  assert.ok(smartAddToken);
  await suggestion.json();
  assert.deepEqual(await open.readMessages(), []);

  const create = await request(cookie, "/tasks", "POST", { smartAddToken });
  assert.equal(create.status, 201);
  const { tasks } = await create.json();
  assert.equal(tasks.length, 2);
  assert.deepEqual(await open.readMessages(), tasks.map((task: unknown, index: number) => ({
    type: "task_changed", sequence: index + 1, action: "created", task,
  })));
  assert.deepEqual(disconnected.messages, []);
});

test("logout closes the revoked session's socket while a different session for the same user stays open", { timeout: 5000 }, async (t) => {
  const { connect, request, sessionCookie } = await startSocketServer(t);
  const revoked = sessionCookie();
  const active = sessionCookie();
  const [oldTab, otherTab] = await Promise.all([connect(revoked), connect(active)]);
  const kicked = once(oldTab.socket, "close");
  assert.equal((await request(revoked, "/auth/logout", "POST")).status, 204);
  assert.equal((await kicked)[0], 1008);

  const create = await request(active, "/tasks", "POST", { title: "Still connected" });
  assert.equal(create.status, 201);
  assert.deepEqual(await otherTab.readMessages(), [
    { type: "task_changed", sequence: 1, action: "created", task: await create.json() },
  ]);
  assert.deepEqual(oldTab.messages, []);
});

test("joining tabs get the current sequence and the heartbeat confirms the latest write", { timeout: 5000 }, async (t) => {
  const { connect, request, sessionCookie } = await startSocketServer(t, 100);
  const cookie = sessionCookie();
  const original = await connect(cookie);
  assert.deepEqual(original.ready, { type: "task_ready", sequence: 0 });

  const created = await request(cookie, "/tasks", "POST", { title: "Check the latest sequence" });
  assert.equal(created.status, 201);
  await created.json();
  const joining = await connect(cookie);
  assert.deepEqual(joining.ready, { type: "task_ready", sequence: 1 });

  for await (const [data] of on(original.socket, "message", { signal: t.signal })) {
    const frame = JSON.parse(data.toString());
    if (frame.type === "task_sync" && frame.sequence === 1) return;
  }
});
