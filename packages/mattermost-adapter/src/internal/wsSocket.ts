import WebSocket from "ws";
import type { SocketFactory } from "./wsClient.js";

const HEARTBEAT_INTERVAL_MS = 30_000;
const PONG_DEADLINE_MS = 30_000;

/**
 * The production socket: `ws` with the Bearer header on upgrade, plus a client-side heartbeat. A
 * connection that dies silently (a NAT dropping it) raises no close event, so the adapter pings
 * every 30s and terminates a socket whose pong does not come back, which hands control to the
 * reconnect loop and its catch-up pass. It does not rely on the server pinging first.
 */
export const createWsSocketFactory = (): SocketFactory => (url, headers) => {
  const socket = new WebSocket(url, { headers });
  let pongDeadline: NodeJS.Timeout | undefined;
  const heartbeat = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    socket.ping();
    pongDeadline = setTimeout(() => socket.terminate(), PONG_DEADLINE_MS);
    pongDeadline.unref();
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();
  socket.on("pong", () => clearTimeout(pongDeadline));
  socket.on("close", () => {
    clearInterval(heartbeat);
    clearTimeout(pongDeadline);
  });
  return {
    onMessage: (listener) => {
      socket.on("message", (data) => listener(data.toString()));
    },
    onClose: (listener) => {
      socket.on("close", listener);
    },
    onError: (listener) => {
      socket.on("error", listener);
    },
    terminate: () => socket.terminate(),
  };
};
