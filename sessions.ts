import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SqlStatement, TaskDatabase } from "./database.ts";

const cookieName = "tracker_session";
const sessionAgeSeconds = 24 * 60 * 60;

export type SessionIdentity = { userId: number; sessionHash: string; expiresAt: number };

function hashSessionId(id: string) {
  return createHash("sha256").update(id).digest("hex");
}

function readSessionHash(request: IncomingMessage) {
  const prefix = `${cookieName}=`;
  for (const part of request.headers.cookie?.split(";") ?? []) {
    const cookie = part.trim();
    if (cookie.startsWith(prefix)) {
      const id = cookie.slice(prefix.length);
      return /^[A-Za-z0-9_-]{43}$/.test(id) ? hashSessionId(id) : undefined;
    }
  }
}

export function createSessionStore(database: TaskDatabase, secureCookies: boolean, onRevoke: (sessionHash: string) => void) {
  const insertSession = "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)";
  const findSession = `
    SELECT users.id, users.email, users.created_at, sessions.expires_at
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = $1 AND sessions.expires_at > $2
  `;
  const deleteSession = "DELETE FROM sessions WHERE token_hash = $1 AND expires_at > $2 RETURNING token_hash";
  const deleteExpired = "DELETE FROM sessions WHERE expires_at <= $1";
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${secureCookies ? "; Secure" : ""}`;

  function setCookie(response: ServerResponse, id: string, maxAge: number) {
    response.setHeader("Set-Cookie", `${cookieName}=${id}; ${cookieFlags}; Max-Age=${maxAge}`);
  }

  async function lookup(request: IncomingMessage) {
    const sessionHash = readSessionHash(request);
    if (!sessionHash) return;
    const [row] = await database.query(findSession, [sessionHash, Date.now()]);
    if (row) return { row, sessionHash };
  }

  return {
    async currentUser(request: IncomingMessage) {
      const session = await lookup(request);
      if (!session) return;
      const { expires_at, ...user } = session.row;
      return user;
    },
    async socketSession(request: IncomingMessage): Promise<SessionIdentity | undefined> {
      const session = await lookup(request);
      if (!session || typeof session.row.id !== "number") return;
      return { userId: session.row.id, sessionHash: session.sessionHash, expiresAt: Number(session.row.expires_at) };
    },
    async start(request: IncomingMessage, response: ServerResponse, userId: number) {
      const id = randomBytes(32).toString("base64url");
      const previousSession = readSessionHash(request);
      const now = Date.now();
      const statements: SqlStatement[] = [{ sql: deleteExpired, values: [now] }];
      if (previousSession) {
        statements.push({ sql: deleteSession, values: [previousSession, now] });
      }
      statements.push({ sql: insertSession, values: [hashSessionId(id), userId, now + sessionAgeSeconds * 1000] });
      await database.transaction(statements);
      if (previousSession) onRevoke(previousSession);
      setCookie(response, id, sessionAgeSeconds);
    },
    async end(request: IncomingMessage, response: ServerResponse) {
      const sessionHash = readSessionHash(request);
      if (!sessionHash) return false;
      const [deletedSession] = await database.query(deleteSession, [sessionHash, Date.now()]);
      if (!deletedSession) {
        return false;
      }
      onRevoke(sessionHash);
      setCookie(response, "", 0);
      return true;
    },
  };
}
