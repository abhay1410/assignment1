import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { SessionIdentity } from "./sessions.ts";

export type TaskChangeAction = "created" | "updated" | "deleted";
type TaskFeed = { sequence: number; sockets: Map<WebSocket, SessionIdentity> };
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

function sendFrame(connection: WebSocket, message: string) {
  if (connection.bufferedAmount > maxBufferedBytes) {
    connection.terminate();
    return;
  }
  connection.send(message, (error) => {
    if (error) connection.terminate();
  });
}

function syncFrame(type: "task_ready" | "task_sync", sequence: number) {
  return JSON.stringify({ type, sequence });
}

export function attachTaskSockets(
  server: Server,
  authenticate: (request: IncomingMessage) => Promise<SessionIdentity | undefined>,
  secureCookies: boolean,
  heartbeatMs = 30_000,
) {
  const websocketServer = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024 });
  const feedsByUser = new Map<number, TaskFeed>();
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
      const feed = feedsByUser.get(identity.userId) ?? { sequence: 0, sockets: new Map<WebSocket, SessionIdentity>() };
      feed.sockets.set(connection, identity);
      feedsByUser.set(identity.userId, feed);

      connection.on("pong", () => awaitingPong.delete(connection));
      connection.on("error", () => connection.terminate());
      connection.once("close", () => {
        feed.sockets.delete(connection);
        if (feed.sockets.size === 0) feedsByUser.delete(identity.userId);
      });
      sendFrame(connection, syncFrame("task_ready", feed.sequence));
    });
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const { sequence, sockets } of feedsByUser.values()) {
      const checkpoint = syncFrame("task_sync", sequence);
      for (const [connection, session] of sockets) {
        if (connection.readyState !== WebSocket.OPEN) continue;
        if (session.expiresAt <= now) {
          connection.close(1008, "Session expired");
          continue;
        }
        if (awaitingPong.has(connection)) {
          connection.terminate();
          continue;
        }
        awaitingPong.add(connection);
        connection.ping();
        sendFrame(connection, checkpoint);
      }
    }
  }, heartbeatMs).unref();

  function broadcast(userId: number, action: TaskChangeAction, task: Record<string, unknown>) {
    const feed = feedsByUser.get(userId);
    if (!feed) return;
    const message = JSON.stringify({ type: "task_changed", sequence: ++feed.sequence, action, task });
    const now = Date.now();
    for (const [connection, session] of feed.sockets) {
      if (connection.readyState !== WebSocket.OPEN) continue;
      if (session.expiresAt <= now) {
        connection.close(1008, "Session expired");
      } else {
        sendFrame(connection, message);
      }
    }
  }

  function closeSession(sessionHash: string) {
    revocationVersion++;
    for (const { sockets } of feedsByUser.values()) {
      for (const [connection, session] of sockets) {
        if (session.sessionHash === sessionHash) connection.close(1008, "Session ended");
      }
    }
  }

  function closeTaskSockets() {
    if (closing) return;
    closing = true;
    clearInterval(heartbeat);
    for (const { sockets } of feedsByUser.values()) {
      for (const connection of sockets.keys()) connection.terminate();
    }
    websocketServer.close();
  }

  server.once("close", closeTaskSockets);
  return { broadcast, closeSession, closeTaskSockets };
}
