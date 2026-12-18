import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { config } from "./config.js";
import { db, serializeUser } from "./db.js";

export const SESSION_COOKIE_NAME = "carbon.sid";
const USERNAME_PATTERN = /^[A-Za-z0-9_-]{3,24}$/;

export function validateUsername(value) {
  const username = String(value ?? "").trim();
  if (!USERNAME_PATTERN.test(username)) {
    return {
      ok: false,
      error: "Username must be 3–24 characters using only letters, numbers, underscores, or hyphens.",
    };
  }
  return { ok: true, value: username };
}

export function validatePassword(value) {
  const password = String(value ?? "");
  if (password.length < 8 || password.length > 128) {
    return { ok: false, error: "Password must be between 8 and 128 characters." };
  }
  return { ok: true, value: password };
}

export async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

function hashSessionToken(rawToken) {
  return crypto
    .createHmac("sha256", config.sessionSecret)
    .update(rawToken)
    .digest("hex");
}

export function parseCookies(cookieHeader) {
  const cookies = Object.create(null);
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function createSession(userId) {
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashSessionToken(rawToken);
  const now = new Date();
  const expires = new Date(now.getTime() + config.sessionTtlHours * 3600 * 1000);

  db.prepare(
    "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  ).run(tokenHash, userId, now.toISOString(), expires.toISOString());

  return { rawToken, expires };
}

export function deleteSessionByToken(rawToken) {
  if (!rawToken) return;
  const tokenHash = hashSessionToken(rawToken);
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
}

export function deleteAllUserSessions(userId) {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

export function setSessionCookie(res, rawToken, expires) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Expires=${expires.toUTCString()}`,
  ];
  if (config.forceSecureCookies) {
    parts.push("Secure");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearSessionCookie(res) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ];
  if (config.forceSecureCookies) {
    parts.push("Secure");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function attachSessionUser(req, _res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) {
    req.user = null;
    req.rawSessionToken = null;
    return next();
  }

  const tokenHash = hashSessionToken(rawToken);
  const nowIso = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'approved'`,
    )
    .get(tokenHash, nowIso);

  if (!row) {
    req.user = null;
    req.rawSessionToken = rawToken;
    return next();
  }

  req.user = serializeUser(row);
  req.rawSessionToken = rawToken;
  return next();
}

export function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Authentication required." });
  }
  return next();
}

export function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Authentication required." });
  }
  if (req.user.role !== "admin" && req.user.role !== "superadmin") {
    return res.status(403).json({ error: "Administrator privileges required." });
  }
  return next();
}

export function enforceCsrfAndOrigin(req, res, next) {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return next();
  }

  if (req.headers["x-carbon-request"] !== "1") {
    return res.status(403).json({ error: "Missing required CSRF header." });
  }

  const origin = req.headers.origin;
  if (origin) {
    const normalizedOrigin = origin.replace(/\/+$/, "");
    const hostHeader = req.headers.host;
    const expectedFromHost = hostHeader
      ? [`http://${hostHeader}`, `https://${hostHeader}`]
      : [];
    const allowed = new Set([config.appPublicOrigin, ...expectedFromHost]);
    if (!allowed.has(normalizedOrigin)) {
      return res.status(403).json({ error: "Cross-origin request blocked." });
    }
  }

  return next();
}

export function createRateLimiter({ windowMs, max, keyPrefix }) {
  const buckets = new Map();

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets) {
      if (entry.resetAt <= now) buckets.delete(key);
    }
  }, Math.max(30_000, windowMs));
  cleanup.unref();

  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `${keyPrefix}:${ip}`;
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(Math.max(1, retryAfter)));
      return res.status(429).json({ error: "Too many requests. Please slow down." });
    }
    return next();
  };
}

export function mintWispTicket(user) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + config.wispTicketTtlSeconds;
  const payload = {
    uid: user.id,
    usr: user.username,
    role: user.role,
    iat: issuedAt,
    exp: expiresAt,
    jti: crypto.randomBytes(12).toString("base64url"),
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = crypto
    .createHmac("sha256", config.wispTokenSecret)
    .update(encodedPayload)
    .digest("base64url");

  return {
    ticket: `${encodedPayload}.${signature}`,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
    ttlSeconds: config.wispTicketTtlSeconds,
  };
}
