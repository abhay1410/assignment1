import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { SessionIdentity } from "./sessions.ts";

export type TaskChangeAction = "created" | "updated" | "deleted";
const maxBufferedBytes = 256 * 1024;

function rejectUpgrade(socket: Duplex, status: "401 Unauthorized" | "403 Forbidden" | "404 Not Found" | "503 Service Unavailable") {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function allowsOrigin(request: IncomingMessage, secure: boolean) {
  const { origin, host } = request.headers;
  if (origin === undefined) return true;
  if (!host) return false;

  try {
    const protocol = secure ? "https:" : "http:";
    return new URL(`${protocol}//${host}`).origin === origin;
  } catch {
    return false;
  }
}

export function attachTaskSockets(
  server: Server,
  authenticate: (request: IncomingMessage) => Promise<SessionIdentity | undefined>,
  secureCookies: boolean,
  heartbeatMs = 30_000,
) {
  const websocketServer = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024 });
  const socketsByUser = new Map<number, Map<WebSocket, SessionIdentity>>();
  const awaitingPong = new WeakSet<WebSocket>();
  let revocationVersion = 0;
  let closing = false;

  server.on("upgrade", async (request, socket, head) => {
    function onSocketError() {
      socket.destroy();
    }
    socket.on("error", onSocketError);

    if (request.method !== "GET" || request.url !== "/ws") {
      rejectUpgrade(socket, "404 Not Found");
      return;
    }
    if (!allowsOrigin(request, secureCookies)) {
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }

    let session: SessionIdentity | undefined;
    try {
      let checkedVersion: number;
      do {
        checkedVersion = revocationVersion;
        session = await authenticate(request);
      } while (checkedVersion !== revocationVersion && !closing && !socket.destroyed);
    } catch {
      rejectUpgrade(socket, "503 Service Unavailable");
      return;
    }
    if (socket.destroyed) return;
    if (closing) {
      rejectUpgrade(socket, "503 Service Unavailable");
      return;
    }
    if (!session || session.expiresAt <= Date.now()) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }

    const identity = session;
    websocketServer.handleUpgrade(request, socket, head, (connection) => {
      socket.off("error", onSocketError);
      const userSockets = socketsByUser.get(identity.userId) ?? new Map<WebSocket, SessionIdentity>();
      userSockets.set(connection, identity);
      socketsByUser.set(identity.userId, userSockets);

      connection.on("pong", () => awaitingPong.delete(connection));
      connection.on("error", () => connection.terminate());
      connection.once("close", () => {
        userSockets.delete(connection);
        if (userSockets.size === 0) socketsByUser.delete(identity.userId);
      });
    });
  });

  const heartbeat = setInterval(() => {
    for (const userSockets of socketsByUser.values()) {
      for (const [connection, session] of userSockets) {
        if (connection.readyState !== WebSocket.OPEN) continue;
        if (session.expiresAt <= Date.now()) {
          connection.close(1008, "Session expired");
          continue;
        }
        if (awaitingPong.has(connection)) {
          connection.terminate();
          continue;
        }
        awaitingPong.add(connection);
        connection.ping();
      }
    }
  }, heartbeatMs).unref();

  function broadcast(userId: number, action: TaskChangeAction, task: Record<string, unknown>) {
    const userSockets = socketsByUser.get(userId);
    if (!userSockets) return;
    const message = JSON.stringify({ type: "task_changed", action, task });
    const now = Date.now();
    for (const [connection, session] of userSockets) {
      if (connection.readyState !== WebSocket.OPEN) continue;
      if (session.expiresAt <= now) {
        connection.close(1008, "Session expired");
      } else if (connection.bufferedAmount > maxBufferedBytes) {
        connection.terminate();
      } else {
        connection.send(message);
      }
    }
  }

  function closeSession(sessionHash: string) {
    revocationVersion++;
    for (const userSockets of socketsByUser.values()) {
      for (const [connection, session] of userSockets) {
        if (session.sessionHash === sessionHash) connection.close(1008, "Session ended");
      }
    }
  }

  function closeTaskSockets() {
    if (closing) return;
    closing = true;
    clearInterval(heartbeat);
    for (const userSockets of socketsByUser.values()) {
      for (const connection of userSockets.keys()) connection.terminate();
    }
    websocketServer.close();
  }

  server.once("close", closeTaskSockets);
  return { broadcast, closeSession, closeTaskSockets };
}
