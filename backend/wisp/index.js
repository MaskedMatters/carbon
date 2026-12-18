import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer } from "ws";
import { config } from "./config.js";
import {
  buildTelemetrySnapshot,
  gatewayState,
  getOrCreateUserState,
  recordBlockedEvent,
} from "./metrics.js";
import {
  isOriginAllowed,
  pruneRevocations,
  revokeUser,
  validateConnectTarget,
  verifyWispTicket,
} from "./policy.js";
import {
  CLOSE_REASON,
  encodeClose,
  encodeContinue,
  encodeData,
  PACKET_TYPE,
  parsePacket,
} from "./protocol.js";
import { checkSquidHealth, dialViaSquid } from "./squidDialer.js";

const CONTINUE_REFILL_THRESHOLD = 32;

function safeSend(ws, buffer) {
  if (ws.readyState === ws.OPEN) {
    ws.send(buffer, { binary: true });
  }
}

function rejectUpgrade(socket, statusCode, message) {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}\n`,
    );
  } catch {
    // ignore write failure on half-closed socket
  }
  socket.destroy();
}

function extractTicket(req) {
  try {
    const parsedUrl = new URL(req.url || "/", "http://wisp.local");
    const fromQuery = parsedUrl.searchParams.get("ticket");
    if (fromQuery) return fromQuery;
  } catch {
    // ignore malformed URL
  }
  return null;
}

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024, // 1 MiB max single Wisp frame
});

wss.on("connection", (ws, _req, auth) => {
  const userState = getOrCreateUserState(auth.user);

  // Enforce per-user concurrent Wisp session cap
  if (userState.sockets.size >= config.maxSessionsPerUser) {
    // Evict the oldest session so reconnecting tabs/refreshes stay seamless
    const oldest = userState.sockets.values().next().value;
    if (oldest) {
      try {
        oldest.close(4001, "Session superseded by a newer connection.");
      } catch {
        oldest.terminate();
      }
    }
  }

  userState.sockets.add(ws);
  userState.connectedAt = new Date().toISOString();
  userState.lastActivityAt = userState.connectedAt;
  gatewayState.totals.connectionsAccepted += 1;

  // Per-WebSocket active stream map: streamId -> { socket, hostname, port, pendingWrites, receivedSinceContinue, closed }
  const streams = new Map();
  let lastActivityMs = Date.now();

  const idleTimer = setInterval(() => {
    if (Date.now() - lastActivityMs > config.idleTimeoutMs) {
      ws.close(4000, "Idle timeout.");
    }
  }, 30_000);
  idleTimer.unref();

  // Wisp v1 server handshake: send initial CONTINUE for stream 0
  safeSend(ws, encodeContinue(0, config.initialBufferSize));

  function closeStream(streamId, reason, notifyClient = true) {
    const entry = streams.get(streamId);
    if (!entry || entry.closed) return;
    entry.closed = true;
    streams.delete(streamId);
    userState.activeStreams = Math.max(0, userState.activeStreams - 1);

    if (entry.socket && !entry.socket.destroyed) {
      entry.socket.destroy();
    }
    if (notifyClient) {
      safeSend(ws, encodeClose(streamId, reason));
    }
  }

  function handleConnect(packet) {
    const { streamId, streamType, port, hostname } = packet;
    if (streamId === 0 || streams.has(streamId)) {
      safeSend(ws, encodeClose(streamId, CLOSE_REASON.PROTOCOL_ERROR));
      return;
    }

    // 1. Policy validation (TCP 80/443 only, no UDP, no raw IP, no LAN/DoH/tunnel/torrent domains)
    const check = validateConnectTarget({ streamType, port, hostname });
    if (!check.ok) {
      recordBlockedEvent({
        category: check.category,
        username: auth.user.username,
        target: `${String(hostname || "").slice(0, 120)}:${port}`,
        detail: check.detail,
      });
      console.warn(
        `[carbon-wisp] BLOCKED user=${auth.user.username} target=${String(hostname || "").slice(0, 120)}:${port} reason=${check.category}`,
      );
      safeSend(ws, encodeClose(streamId, CLOSE_REASON.REFUSED_BY_POLICY));
      return;
    }

    // 2. Per-user active stream cap & sliding-window open-rate cap
    if (
      userState.activeStreams >= config.maxStreamsPerUser ||
      !userState.openLimiter.tryAcquire()
    ) {
      recordBlockedEvent({
        category: "rate_limited",
        username: auth.user.username,
        target: `${check.hostname}:${check.port}`,
        detail: "Exceeded per-user stream concurrency or open-rate limit.",
      });
      safeSend(ws, encodeClose(streamId, CLOSE_REASON.THROTTLED));
      return;
    }

    const entry = {
      socket: null,
      hostname: check.hostname,
      port: check.port,
      pendingData: [],
      receivedSinceContinue: 0,
      closed: false,
    };
    streams.set(streamId, entry);
    userState.activeStreams += 1;
    gatewayState.totals.streamsOpened += 1;

    dialViaSquid(check.hostname, check.port)
      .then(({ socket, leftover }) => {
        if (entry.closed || ws.readyState !== ws.OPEN) {
          socket.destroy();
          return;
        }
        entry.socket = socket;

        const forwardDownstream = (chunk) => {
          if (entry.closed || ws.readyState !== ws.OPEN) return;
          lastActivityMs = Date.now();
          userState.lastActivityAt = new Date(lastActivityMs).toISOString();
          userState.bytesDown += chunk.length;
          gatewayState.totals.bytesDown += chunk.length;

          const delayMs = userState.bucket.consume(chunk.length);
          if (delayMs > 0) {
            socket.pause();
            setTimeout(() => {
              if (!entry.closed && !socket.destroyed) {
                safeSend(ws, encodeData(streamId, chunk));
                socket.resume();
              }
            }, Math.min(delayMs, 1000));
          } else {
            safeSend(ws, encodeData(streamId, chunk));
          }
        };

        if (leftover && leftover.length > 0) {
          forwardDownstream(leftover);
        }

        // Flush any client DATA frames buffered during Squid CONNECT handshake
        if (entry.pendingData.length > 0) {
          for (const queued of entry.pendingData) {
            socket.write(queued);
          }
          entry.pendingData.length = 0;
        }

        socket.on("data", forwardDownstream);
        socket.on("end", () => closeStream(streamId, CLOSE_REASON.VOLUNTARY, true));
        socket.on("close", () => closeStream(streamId, CLOSE_REASON.VOLUNTARY, true));
        socket.on("error", () =>
          closeStream(streamId, CLOSE_REASON.UNEXPECTED_NETWORK_ERROR, true),
        );
      })
      .catch((err) => {
        if (err.dialCode === "squid_denied") {
          recordBlockedEvent({
            category: "squid_denied",
            username: auth.user.username,
            target: `${check.hostname}:${check.port}`,
            detail: err.message,
          });
          console.warn(
            `[carbon-wisp] SQUID_DENIED user=${auth.user.username} target=${check.hostname}:${check.port}`,
          );
          closeStream(streamId, CLOSE_REASON.REFUSED_BY_POLICY, true);
        } else if (err.dialCode === "timeout") {
          closeStream(streamId, CLOSE_REASON.CONNECTION_TIMED_OUT, true);
        } else {
          closeStream(streamId, CLOSE_REASON.DESTINATION_UNREACHABLE, true);
        }
      });
  }

  function handleData(packet) {
    const entry = streams.get(packet.streamId);
    if (!entry || entry.closed) return;

    const len = packet.data.length;
    userState.bytesUp += len;
    gatewayState.totals.bytesUp += len;

    const delayMs = userState.bucket.consume(len);
    const writeChunk = () => {
      if (entry.closed) return;
      if (entry.socket && !entry.socket.destroyed) {
        entry.socket.write(packet.data);
      } else {
        // Cap pre-connect buffered chunks to avoid memory exhaustion
        if (entry.pendingData.length < 32) {
          entry.pendingData.push(packet.data);
        } else {
          closeStream(packet.streamId, CLOSE_REASON.THROTTLED, true);
          return;
        }
      }

      entry.receivedSinceContinue += 1;
      if (entry.receivedSinceContinue >= CONTINUE_REFILL_THRESHOLD) {
        entry.receivedSinceContinue = 0;
        safeSend(ws, encodeContinue(packet.streamId, config.initialBufferSize));
      }
    };

    if (delayMs > 0) {
      setTimeout(writeChunk, Math.min(delayMs, 1000));
    } else {
      writeChunk();
    }
  }

  ws.on("message", (raw, isBinary) => {
    if (!isBinary) return;
    lastActivityMs = Date.now();
    userState.lastActivityAt = new Date(lastActivityMs).toISOString();

    const parsed = parsePacket(raw);
    if (!parsed.ok) {
      ws.close(1002, "Invalid Wisp frame.");
      return;
    }

    const { packet } = parsed;
    if (packet.type === PACKET_TYPE.CONNECT) {
      handleConnect(packet);
    } else if (packet.type === PACKET_TYPE.DATA) {
      handleData(packet);
    } else if (packet.type === PACKET_TYPE.CLOSE) {
      closeStream(packet.streamId, packet.reason, false);
    } else if (packet.type === PACKET_TYPE.INFO) {
      // Respond cleanly to Wisp v2 INFO handshake with v1 CONTINUE compatibility
      safeSend(ws, encodeContinue(0, config.initialBufferSize));
    }
  });

  function cleanupSession() {
    clearInterval(idleTimer);
    for (const streamId of [...streams.keys()]) {
      closeStream(streamId, CLOSE_REASON.VOLUNTARY, false);
    }
    userState.sockets.delete(ws);
    if (userState.sockets.size === 0 && userState.activeStreams === 0) {
      gatewayState.users.delete(userState.userId);
    }
  }

  ws.on("close", cleanupSession);
  ws.on("error", cleanupSession);
});

// Public Wisp WebSocket server (proxied ONLY from Origin B /wisp/ by Nginx)
const publicServer = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "carbon-wisp" }));
    return;
  }
  res.writeHead(426, { "Content-Type": "text/plain" });
  res.end("WebSocket upgrade required.\n");
});

publicServer.on("upgrade", (req, socket, head) => {
  const pathname = (req.url || "").split("?")[0];
  if (pathname !== "/wisp" && pathname !== "/wisp/") {
    return rejectUpgrade(socket, 404, "Not Found");
  }

  if (!isOriginAllowed(req)) {
    recordBlockedEvent({
      category: "auth_failed",
      target: req.headers.origin || "missing-origin",
      detail: "Rejected WebSocket upgrade with disallowed Origin.",
    });
    return rejectUpgrade(socket, 403, "Forbidden Origin");
  }

  const ticket = extractTicket(req);
  const auth = verifyWispTicket(ticket);
  if (!auth.ok) {
    recordBlockedEvent({
      category: "auth_failed",
      target: "/wisp/",
      detail: `Ticket rejected: ${auth.reason}`,
    });
    return rejectUpgrade(socket, 401, "Unauthorized");
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req, auth);
  });
});

// Internal control & telemetry HTTP server (accessible ONLY on carbon-core internal network)
function isInternalAuthorized(req) {
  const provided = String(req.headers["x-internal-secret"] || "");
  const expected = config.internalApiSecret;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const internalServer = http.createServer(async (req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "carbon-wisp-internal" }));
    return;
  }

  if (!isInternalAuthorized(req)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Forbidden" }));
    return;
  }

  if (req.method === "GET" && req.url === "/internal/stats") {
    const squidHealth = await checkSquidHealth();
    const snapshot = buildTelemetrySnapshot(squidHealth);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(snapshot));
    return;
  }

  if (req.method === "POST" && req.url?.startsWith("/internal/revoke/")) {
    const userId = decodeURIComponent(req.url.slice("/internal/revoke/".length));
    revokeUser(userId);

    const state = gatewayState.users.get(userId);
    let disconnectedSockets = 0;
    if (state) {
      for (const ws of [...state.sockets]) {
        disconnectedSockets += 1;
        try {
          ws.close(4003, "Session terminated by administrator.");
        } catch {
          ws.terminate();
        }
      }
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ revoked: true, userId, disconnectedSockets }));
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

const pruneTimer = setInterval(pruneRevocations, 60_000);
pruneTimer.unref();

publicServer.listen(config.wispPort, "0.0.0.0", () => {
  console.log(`[carbon-wisp] Public Wisp WS listening on port ${config.wispPort}`);
});

internalServer.listen(config.internalPort, "0.0.0.0", () => {
  console.log(`[carbon-wisp] Internal control API listening on port ${config.internalPort}`);
});

function shutdown(signal) {
  console.log(`[carbon-wisp] Received ${signal}, shutting down cleanly...`);
  for (const ws of wss.clients) {
    try {
      ws.close(1001, "Server shutting down.");
    } catch {
      ws.terminate();
    }
  }
  publicServer.close();
  internalServer.close();
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
