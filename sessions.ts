import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { runTaskTransaction } from "./database.ts";

const cookieName = "tracker_session";
const sessionAgeSeconds = 24 * 60 * 60;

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

export function createSessionStore(database: DatabaseSync, secureCookies: boolean) {
  const insertSession = database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)");
  const findSession = database.prepare(`
    SELECT users.id, users.email, users.created_at
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `);
  const deleteSession = database.prepare("DELETE FROM sessions WHERE token_hash = ? AND expires_at > ?");
  const deleteExpired = database.prepare("DELETE FROM sessions WHERE expires_at <= ?");
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${secureCookies ? "; Secure" : ""}`;

  function setCookie(response: ServerResponse, id: string, maxAge: number) {
    response.setHeader("Set-Cookie", `${cookieName}=${id}; ${cookieFlags}; Max-Age=${maxAge}`);
  }

  return {
    currentUser(request: IncomingMessage) {
      const sessionHash = readSessionHash(request);
      return sessionHash ? findSession.get(sessionHash, Date.now()) : undefined;
    },
    start(request: IncomingMessage, response: ServerResponse, userId: number) {
      const id = randomBytes(32).toString("base64url");
      const previousSession = readSessionHash(request);
      const now = Date.now();
      runTaskTransaction(database, () => {
        deleteExpired.run(now);
        if (previousSession) {
          deleteSession.run(previousSession, now);
        }
        insertSession.run(hashSessionId(id), userId, now + sessionAgeSeconds * 1000);
      });
      setCookie(response, id, sessionAgeSeconds);
    },
    end(request: IncomingMessage, response: ServerResponse) {
      const sessionHash = readSessionHash(request);
      if (!sessionHash || deleteSession.run(sessionHash, Date.now()).changes === 0) {
        return false;
      }
      setCookie(response, "", 0);
      return true;
    },
  };
}
