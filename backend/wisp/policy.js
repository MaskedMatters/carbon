import crypto from "node:crypto";
import net from "node:net";
import { config } from "./config.js";
import { STREAM_TYPE } from "./protocol.js";

const ALLOWED_PORTS = new Set([80, 443]);

const BLOCKED_TLDS = [
  ".local",
  ".lan",
  ".home",
  ".home.arpa",
  ".arpa",
  ".internal",
  ".localhost",
  ".localdomain",
  ".intranet",
  ".corp",
  ".private",
  ".onion",
  ".i2p",
];

const BLOCKED_EXACT_OR_SUFFIX_DOMAINS = [
  // DNS-over-HTTPS bypass endpoints (prevents bypassing Cloudflare Family DNS)
  "dns.google",
  "dns.google.com",
  "cloudflare-dns.com",
  "mozilla.cloudflare-dns.com",
  "one.one.one.one",
  "dns.quad9.net",
  "doh.opendns.com",
  "dns.adguard.com",
  "dns.adguard-dns.com",
  "dns.nextdns.io",
  "doh.cleanbrowsing.org",
  "doh.mullvad.net",
  // Reverse-tunneling services
  "ngrok.io",
  "ngrok-free.app",
  "ngrok.app",
  "trycloudflare.com",
  "serveo.net",
  "localhost.run",
  "localtunnel.me",
  "loca.lt",
  // Major public torrent trackers & torrent indexes (residential IP / DMCA safety)
  "opentrackr.org",
  "openbittorrent.com",
  "thepiratebay.org",
  "1337x.to",
  "nyaa.si",
  "yts.mx",
  "rarbg.to",
  "torrentgalaxy.to",
  "limetorrents.lol",
  ...config.extraBlockedDomains,
];

const VALID_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const VALID_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

// Map of userId -> epoch ms until which all tickets issued before revocation are rejected
const revokedUsers = new Map();

export function revokeUser(userId) {
  const nowSec = Math.floor(Date.now() / 1000);
  const untilMs = Date.now() + (config.wispTicketTtlSeconds + 60) * 1000;
  revokedUsers.set(userId, { revokedAtSec: nowSec, expiresAtMs: untilMs });
}

export function pruneRevocations() {
  const now = Date.now();
  for (const [uid, entry] of revokedUsers) {
    if (entry.expiresAtMs <= now) revokedUsers.delete(uid);
  }
}

export function verifyWispTicket(ticket) {
  if (!ticket || typeof ticket !== "string" || ticket.length > 1024) {
    return { ok: false, reason: "missing_ticket" };
  }

  const dotIdx = ticket.indexOf(".");
  if (dotIdx <= 0 || dotIdx !== ticket.lastIndexOf(".")) {
    return { ok: false, reason: "malformed_ticket" };
  }

  const encodedPayload = ticket.slice(0, dotIdx);
  const providedSig = ticket.slice(dotIdx + 1);

  const expectedSig = crypto
    .createHmac("sha256", config.wispTokenSecret)
    .update(encodedPayload)
    .digest("base64url");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { ok: false, reason: "invalid_signature" };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid_payload" };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !payload?.uid ||
    !payload?.usr ||
    typeof payload.exp !== "number" ||
    typeof payload.iat !== "number"
  ) {
    return { ok: false, reason: "incomplete_payload" };
  }

  if (payload.exp <= nowSec) {
    return { ok: false, reason: "ticket_expired" };
  }

  const revocation = revokedUsers.get(payload.uid);
  if (revocation && payload.iat <= revocation.revokedAtSec) {
    return { ok: false, reason: "user_revoked" };
  }

  return {
    ok: true,
    user: {
      id: String(payload.uid),
      username: String(payload.usr),
      role: String(payload.role || "user"),
    },
    expiresAtMs: payload.exp * 1000,
  };
}

export function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  const normalized = String(origin).replace(/\/+$/, "");
  const allowed = new Set([config.proxyPublicOrigin]);
  if (req.headers.host) {
    allowed.add(`http://${req.headers.host}`);
    allowed.add(`https://${req.headers.host}`);
  }
  return allowed.has(normalized);
}

export function validateConnectTarget({ streamType, port, hostname }) {
  // 1. TCP only (zero UDP)
  if (streamType !== STREAM_TYPE.TCP) {
    return { ok: false, category: "udp_blocked", detail: "UDP streams are disabled." };
  }

  // 2. Ports 80 and 443 only
  if (!ALLOWED_PORTS.has(port)) {
    return {
      ok: false,
      category: "port_blocked",
      detail: `Port ${port} is blocked; only TCP 80 and 443 are permitted.`,
    };
  }

  // 3. Strict hostname normalization & validation (prevents CRLF/HTTP injection & raw IPs)
  const raw = String(hostname ?? "").trim().toLowerCase();
  const host = raw.endsWith(".") ? raw.slice(0, -1) : raw;

  if (!host || host.length > 253) {
    return { ok: false, category: "ip_or_local_blocked", detail: "Invalid hostname length." };
  }

  // Block raw IPv4, IPv6, bracketed IPv6, and non-FQDN single-label hosts (e.g. localhost, router, api)
  const unwrapped = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (net.isIP(unwrapped) !== 0 || !VALID_HOSTNAME_RE.test(host)) {
    return {
      ok: false,
      category: "ip_or_local_blocked",
      detail: "Direct IP addresses and non-FQDN hostnames are blocked.",
    };
  }

  // Require an alphabetic or punycode TLD — defeats octal/decimal/hex IP tricks (e.g. 0177.0.0.1)
  const labels = host.split(".");
  const tld = labels[labels.length - 1];
  if (!VALID_TLD_RE.test(tld)) {
    return {
      ok: false,
      category: "ip_or_local_blocked",
      detail: "Invalid or numeric TLD blocked.",
    };
  }

  // 4. Local / internal / darknet TLD blocklist
  for (const suffix of BLOCKED_TLDS) {
    if (host.endsWith(suffix)) {
      return {
        ok: false,
        category: "ip_or_local_blocked",
        detail: `Local/restricted TLD (${suffix}) blocked.`,
      };
    }
  }

  // 5. DoH bypass, reverse tunnel, and torrent tracker domain blocklist
  if (labels[0] === "tracker" || labels[0] === "announce") {
    return {
      ok: false,
      category: "domain_blocked",
      detail: "Torrent tracker subdomain blocked.",
    };
  }

  for (const blocked of BLOCKED_EXACT_OR_SUFFIX_DOMAINS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) {
      return {
        ok: false,
        category: "domain_blocked",
        detail: `Domain ${blocked} is blocked by policy.`,
      };
    }
  }

  return { ok: true, hostname: host, port };
}

export class TokenBucket {
  constructor(rateBytesPerSec, burstBytes) {
    this.rate = rateBytesPerSec;
    this.capacity = burstBytes;
    this.tokens = burstBytes;
    this.lastRefill = Date.now();
  }

  consume(bytes) {
    const now = Date.now();
    const elapsedSec = Math.max(0, (now - this.lastRefill) / 1000);
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.rate);
    this.lastRefill = now;

    if (this.tokens >= bytes) {
      this.tokens -= bytes;
      return 0;
    }

    const deficit = bytes - this.tokens;
    this.tokens = 0;
    return Math.ceil((deficit / this.rate) * 1000);
  }
}

export class SlidingWindowLimiter {
  constructor(windowMs, maxEvents) {
    this.windowMs = windowMs;
    this.maxEvents = maxEvents;
    this.timestamps = [];
  }

  tryAcquire() {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxEvents) {
      return false;
    }
    this.timestamps.push(now);
    return true;
  }
}
