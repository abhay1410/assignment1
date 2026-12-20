import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { createTaskServer } from "../app.ts";
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import type { Embedder } from "../embeddings.ts";
import type { Logger } from "../log.ts";

/** A clock the test moves by hand. */
export function testClock(start = Date.parse("2030-01-01T09:00:00.000Z")) {
  let time = start;
  return { now: () => time, advance: (ms: number) => { time += ms; } };
}

/**
 * Starts the app on an in-memory database, with a way to sign people in. Pass `existing` to start
 * a second server on the same database, like a restart; the caller closes that database.
 */
export async function startApiServer(
  t: TestContext, now = testClock().now, existing?: DatabaseSync, { trustProxyHops = 0, log, adminToken, embedder }: { trustProxyHops?: number; log?: Logger; adminToken?: string; embedder?: Embedder } = {},
) {
  const sqlite = existing ?? openTaskDatabase(":memory:");
  const server = createTaskServer(useSqliteDatabase(sqlite), undefined, false, { now, trustProxyHops, log, adminToken, embedder });
  t.after(async () => {
    server.closeTaskSockets();
    await new Promise((resolve) => server.close(resolve));
    if (!existing) sqlite.close();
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
    const call = (method: string, path: string, body?: object, headers: Record<string, string> = {}) =>
      fetch(baseUrl + path, {
        method,
        headers: { Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body && JSON.stringify(body),
      });
    return {
      userId,
      call,
      async mintKey(input: object = { name: "CLI", scopes: ["tasks:read", "tasks:write"] }) {
        const response = await call("POST", "/api/keys", input);
        assert.equal(response.status, 201);
        return (await response.json()) as { id: number; key: string; key_hint: string; scopes: string[]; expires_at: string | null };
      },
    };
  }

  /** Calls the API as a program would: no cookie, just the key. */
  const withKey = (key: string, method: string, path: string, body?: object, headers: Record<string, string> = {}) =>
    fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body && JSON.stringify(body),
    });

  return { sqlite, baseUrl, signIn, withKey };
}
