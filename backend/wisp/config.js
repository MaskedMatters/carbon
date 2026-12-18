import "dotenv/config";

function envString(name, fallback = "") {
  const raw = process.env[name];
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function envInt(name, fallback, min = 0) {
  const raw = envString(name, "");
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Invalid integer value for ${name}: "${raw}"`);
  }
  return parsed;
}

function requireSecret(name, minLength = 32) {
  const value = envString(name, "");
  if (!value || value.length < minLength) {
    throw new Error(
      `Missing or weak required secret ${name}. Set a random secret of at least ${minLength} characters in .env.`,
    );
  }
  return value;
}

const proxyPort = envInt("PROXY_PORT", 8001, 1);
const proxyPublicOrigin = envString(
  "PROXY_PUBLIC_ORIGIN",
  `http://localhost:${proxyPort}`,
).replace(/\/+$/, "");

const extraBlockedDomains = envString("WISP_EXTRA_BLOCKED_DOMAINS", "")
  .split(",")
  .map((entry) => entry.trim().toLowerCase())
  .filter(Boolean);

const userBandwidthMbps = envInt("USER_BANDWIDTH_MBPS", 25, 1);
const userBurstMb = envInt("USER_BURST_MB", 10, 1);

export const config = Object.freeze({
  wispPort: envInt("WISP_PUBLIC_PORT", 4000, 1),
  internalPort: envInt("WISP_INTERNAL_PORT", 4001, 1),
  wispTokenSecret: requireSecret("WISP_TOKEN_SECRET", 32),
  internalApiSecret: requireSecret("INTERNAL_API_SECRET", 32),
  wispTicketTtlSeconds: envInt("WISP_TICKET_TTL_SECONDS", 300, 60),
  proxyPublicOrigin,
  egressProxyHost: envString("EGRESS_PROXY_HOST", "egress-proxy"),
  egressProxyPort: envInt("EGRESS_PROXY_PORT", 3128, 1),
  maxSessionsPerUser: envInt("MAX_WISP_SESSIONS_PER_USER", 2, 1),
  maxStreamsPerUser: envInt("MAX_STREAMS_PER_USER", 64, 1),
  maxStreamOpensPerMin: envInt("MAX_STREAM_OPENS_PER_MIN", 180, 10),
  userBandwidthBytesPerSec: Math.floor((userBandwidthMbps * 1024 * 1024) / 8),
  userBurstBytes: userBurstMb * 1024 * 1024,
  idleTimeoutMs: envInt("WISP_IDLE_TIMEOUT_SECONDS", 900, 60) * 1000,
  dialTimeoutMs: envInt("WISP_DIAL_TIMEOUT_MS", 10_000, 1000),
  initialBufferSize: 128,
  extraBlockedDomains,
});
