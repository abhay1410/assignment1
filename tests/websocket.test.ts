import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import WebSocket from "ws";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";

async function startSocketServer(t: TestContext, heartbeatMs?: number) {
  const database = openTaskDatabase(":memory:");
  const { lastInsertRowid: userId } = database.prepare("INSERT INTO users (email, password_hash) VALUES (?, ?)")
    .run("socket-owner@example.com", "unused-test-hash");

  function sessionCookie(expiresAt: number) {
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest("hex");
    database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(hash, userId, expiresAt);
    return `tracker_session=${token}`;
  }

  const server = createTaskServer(useSqliteDatabase(database), undefined, false, { heartbeatMs });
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
  return {
    server,
    sessionCookie,
    origin: `http://127.0.0.1:${address.port}`,
    socketUrl: `ws://127.0.0.1:${address.port}/ws`,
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
