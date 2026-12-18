import { config } from "./config.js";
import { SlidingWindowLimiter, TokenBucket } from "./policy.js";

const MAX_RECENT_BLOCKS = 50;

export const gatewayState = {
  startedAt: new Date().toISOString(),
  // userId -> { username, role, sockets: Set<ws>, activeStreams: number, bytesUp: number, bytesDown: number, connectedAt: string, lastActivityAt: string, bucket: TokenBucket, openLimiter: SlidingWindowLimiter }
  users: new Map(),
  totals: {
    connectionsAccepted: 0,
    streamsOpened: 0,
    bytesUp: 0,
    bytesDown: 0,
    blockedByCategory: {
      auth_failed: 0,
      port_blocked: 0,
      udp_blocked: 0,
      ip_or_local_blocked: 0,
      domain_blocked: 0,
      rate_limited: 0,
      squid_denied: 0,
    },
  },
  recentBlocked: [],
};

export function getOrCreateUserState(user) {
  let state = gatewayState.users.get(user.id);
  if (!state) {
    state = {
      userId: user.id,
      username: user.username,
      role: user.role,
      sockets: new Set(),
      activeStreams: 0,
      bytesUp: 0,
      bytesDown: 0,
      connectedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      bucket: new TokenBucket(config.userBandwidthBytesPerSec, config.userBurstBytes),
      openLimiter: new SlidingWindowLimiter(60_000, config.maxStreamOpensPerMin),
    };
    gatewayState.users.set(user.id, state);
  } else {
    state.username = user.username;
    state.role = user.role;
  }
  return state;
}

export function recordBlockedEvent({ category, username = "anonymous", target = "", detail = "" }) {
  if (Object.prototype.hasOwnProperty.call(gatewayState.totals.blockedByCategory, category)) {
    gatewayState.totals.blockedByCategory[category] += 1;
  }
  gatewayState.recentBlocked.unshift({
    timestamp: new Date().toISOString(),
    category,
    username,
    target,
    detail,
  });
  if (gatewayState.recentBlocked.length > MAX_RECENT_BLOCKS) {
    gatewayState.recentBlocked.length = MAX_RECENT_BLOCKS;
  }
}

export function buildTelemetrySnapshot(squidHealth) {
  const activeSessions = [];
  let totalActiveSockets = 0;
  let totalActiveStreams = 0;

  for (const state of gatewayState.users.values()) {
    if (state.sockets.size === 0 && state.activeStreams === 0) continue;
    totalActiveSockets += state.sockets.size;
    totalActiveStreams += state.activeStreams;
    activeSessions.push({
      userId: state.userId,
      username: state.username,
      role: state.role,
      sockets: state.sockets.size,
      activeStreams: state.activeStreams,
      bytesUp: state.bytesUp,
      bytesDown: state.bytesDown,
      connectedAt: state.connectedAt,
      lastActivityAt: state.lastActivityAt,
    });
  }

  const totalBlocked = Object.values(gatewayState.totals.blockedByCategory).reduce(
    (sum, n) => sum + n,
    0,
  );

  return {
    startedAt: gatewayState.startedAt,
    uptimeSeconds: Math.floor(process.uptime()),
    egressFirewall: squidHealth,
    policy: {
      allowedPorts: [80, 443],
      udpEnabled: false,
      directIpAllowed: false,
      dnsResolvers: ["1.1.1.3", "1.0.0.3"],
      maxStreamsPerUser: config.maxStreamsPerUser,
      maxSessionsPerUser: config.maxSessionsPerUser,
      maxStreamOpensPerMin: config.maxStreamOpensPerMin,
      userBandwidthMbps: Math.round((config.userBandwidthBytesPerSec * 8) / (1024 * 1024)),
    },
    summary: {
      activeUsers: activeSessions.length,
      activeSessions: totalActiveSockets,
      activeStreams: totalActiveStreams,
      totalStreamsOpened: gatewayState.totals.streamsOpened,
      totalBytesUp: gatewayState.totals.bytesUp,
      totalBytesDown: gatewayState.totals.bytesDown,
      totalBlocked,
    },
    blockedByCategory: { ...gatewayState.totals.blockedByCategory },
    sessions: activeSessions,
    recentBlocked: gatewayState.recentBlocked.slice(0, 25),
  };
}
