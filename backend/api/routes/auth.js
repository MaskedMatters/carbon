import crypto from "node:crypto";
import express from "express";
import { config } from "../config.js";
import { db, serializeUser } from "../db.js";
import {
  clearSessionCookie,
  createRateLimiter,
  createSession,
  deleteSessionByToken,
  hashPassword,
  setSessionCookie,
  validatePassword,
  validateUsername,
  verifyPassword,
} from "../security.js";

const router = express.Router();

const authLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  keyPrefix: "auth",
});

// Precomputed valid bcrypt hash for timing-safe dummy comparison when user does not exist
const DUMMY_HASH = "$2a$12$C6UzMDM.H6dfI/f/IKcEeO7e.b0u9W7u7n8j4r8L6u8P9Q5K1J2G6";

router.get("/system/status", (_req, res) => {
  const row = db.prepare("SELECT COUNT(*) AS count FROM users").get();
  res.json({
    onboardingRequired: Number(row?.count ?? 0) === 0,
    defaultSearchEngine: config.defaultSearchEngine,
    proxyOrigin: config.proxyPublicOrigin,
  });
});

router.get("/auth/me", (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: "Not authenticated." });
  }
  return res.json({ user: req.user });
});

router.post("/auth/onboarding", authLimiter, async (req, res) => {
  const existingCount = Number(db.prepare("SELECT COUNT(*) AS count FROM users").get()?.count ?? 0);
  if (existingCount > 0) {
    return res.status(403).json({ error: "System onboarding has already been completed." });
  }

  const uCheck = validateUsername(req.body?.username);
  if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });

  const pCheck = validatePassword(req.body?.password);
  if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

  if (req.body?.confirmPassword !== undefined && req.body.confirmPassword !== pCheck.value) {
    return res.status(400).json({ error: "Passwords do not match." });
  }

  const passwordHash = await hashPassword(pCheck.value);
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const countInsideTx = Number(
      db.prepare("SELECT COUNT(*) AS count FROM users").get()?.count ?? 0,
    );
    if (countInsideTx > 0) {
      db.exec("ROLLBACK");
      return res.status(403).json({ error: "System onboarding has already been completed." });
    }

    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, status, created_at, last_active_at)
       VALUES (?, ?, ?, 'superadmin', 'approved', ?, ?)`,
    ).run(userId, uCheck.value, passwordHash, now, now);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }

  const created = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  const { rawToken, expires } = createSession(userId);
  setSessionCookie(res, rawToken, expires);
  return res.status(201).json({ user: serializeUser(created) });
});

router.post("/auth/signup", authLimiter, async (req, res) => {
  const existingCount = Number(db.prepare("SELECT COUNT(*) AS count FROM users").get()?.count ?? 0);
  if (existingCount === 0) {
    return res.status(400).json({ error: "Initial setup is required before signups." });
  }

  const uCheck = validateUsername(req.body?.username);
  if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });

  const pCheck = validatePassword(req.body?.password);
  if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

  if (req.body?.confirmPassword !== undefined && req.body.confirmPassword !== pCheck.value) {
    return res.status(400).json({ error: "Passwords do not match." });
  }

  const conflict = db.prepare("SELECT id FROM users WHERE username = ?").get(uCheck.value);
  if (conflict) {
    return res.status(409).json({ error: "That username is already taken." });
  }

  const passwordHash = await hashPassword(pCheck.value);
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, status, created_at)
     VALUES (?, ?, ?, 'user', 'pending', ?)`,
  ).run(userId, uCheck.value, passwordHash, now);

  return res.status(201).json({
    pending: true,
    message: "Registration request submitted for admin approval.",
  });
});

router.post("/auth/login", authLimiter, async (req, res) => {
  const username = String(req.body?.username ?? "").trim();
  const password = String(req.body?.password ?? "");

  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }

  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username);
  if (!row) {
    await verifyPassword(password, DUMMY_HASH);
    return res.status(401).json({ error: "Invalid username or password." });
  }

  const valid = await verifyPassword(password, row.password_hash);
  if (!valid) {
    return res.status(401).json({ error: "Invalid username or password." });
  }

  if (row.status !== "approved") {
    return res.status(403).json({
      error: "Your account is still pending administrator approval.",
    });
  }

  const now = new Date().toISOString();
  db.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").run(now, row.id);

  if (req.rawSessionToken) {
    deleteSessionByToken(req.rawSessionToken);
  }

  const { rawToken, expires } = createSession(row.id);
  setSessionCookie(res, rawToken, expires);

  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(row.id);
  return res.json({ user: serializeUser(updated) });
});

router.post("/auth/logout", (req, res) => {
  if (req.rawSessionToken) {
    deleteSessionByToken(req.rawSessionToken);
  }
  if (req.user) {
    db.prepare("UPDATE users SET is_browsing = 0 WHERE id = ?").run(req.user.id);
  }
  clearSessionCookie(res);
  return res.json({ ok: true });
});

export default router;
