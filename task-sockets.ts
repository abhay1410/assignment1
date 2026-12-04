import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";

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
  authenticate: (request: IncomingMessage) => Promise<number | undefined>,
  secureCookies: boolean,
  heartbeatMs = 30_000,
) {
  const websocketServer = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024 });
  const socketsByUser = new Map<number, Set<WebSocket>>();
  const awaitingPong = new WeakSet<WebSocket>();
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

    let userId: number | undefined;
    try {
      userId = await authenticate(request);
    } catch {
      rejectUpgrade(socket, "503 Service Unavailable");
      return;
    }
    if (socket.destroyed) return;
    if (closing) {
      rejectUpgrade(socket, "503 Service Unavailable");
      return;
    }
    if (userId === undefined) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }

    const ownerId = userId;
    websocketServer.handleUpgrade(request, socket, head, (connection) => {
      socket.off("error", onSocketError);
      const userSockets = socketsByUser.get(ownerId) ?? new Set<WebSocket>();
      userSockets.add(connection);
      socketsByUser.set(ownerId, userSockets);

      connection.on("pong", () => awaitingPong.delete(connection));
      connection.on("error", () => connection.terminate());
      connection.once("close", () => {
        userSockets.delete(connection);
        if (userSockets.size === 0) socketsByUser.delete(ownerId);
      });
    });
  });

  const heartbeat = setInterval(() => {
    for (const userSockets of socketsByUser.values()) {
      for (const connection of userSockets) {
        if (connection.readyState !== WebSocket.OPEN) continue;
        if (awaitingPong.has(connection)) {
          connection.terminate();
          continue;
        }
        awaitingPong.add(connection);
        connection.ping();
      }
    }
  }, heartbeatMs).unref();

  function closeTaskSockets() {
    if (closing) return;
    closing = true;
    clearInterval(heartbeat);
    for (const userSockets of socketsByUser.values()) {
      for (const connection of userSockets) connection.terminate();
    }
    websocketServer.close();
  }

  server.once("close", closeTaskSockets);
  return closeTaskSockets;
}
