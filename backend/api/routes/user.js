import express from "express";
import { db, serializeUser } from "../db.js";
import {
  createSession,
  deleteAllUserSessions,
  hashPassword,
  requireAuth,
  setSessionCookie,
  validatePassword,
  validateUsername,
  verifyPassword,
} from "../security.js";

const router = express.Router();

const PRESENCE_STALE_MS = 45_000;

router.post("/user/profile", requireAuth, (req, res) => {
  const uCheck = validateUsername(req.body?.username);
  if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });

  const conflict = db
    .prepare("SELECT id FROM users WHERE username = ? AND id != ?")
    .get(uCheck.value, req.user.id);
  if (conflict) {
    return res.status(409).json({ error: "That username is already in use." });
  }

  db.prepare("UPDATE users SET username = ? WHERE id = ?").run(uCheck.value, req.user.id);
  db.prepare("UPDATE messages SET author_username = ? WHERE author_id = ?").run(
    uCheck.value,
    req.user.id,
  );

  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  return res.json({ user: serializeUser(updated) });
});

router.post("/user/password", requireAuth, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword ?? "");
  const newPassword = String(req.body?.newPassword ?? "");
  const confirmNewPassword = String(req.body?.confirmNewPassword ?? "");

  if (!currentPassword) {
    return res.status(400).json({ error: "Current password is required." });
  }

  const pCheck = validatePassword(newPassword);
  if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

  if (newPassword !== confirmNewPassword) {
    return res.status(400).json({ error: "New passwords do not match." });
  }

  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  if (!row) return res.status(404).json({ error: "User not found." });

  const valid = await verifyPassword(currentPassword, row.password_hash);
  if (!valid) {
    return res.status(401).json({ error: "Current password is incorrect." });
  }

  const nextHash = await hashPassword(pCheck.value);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(nextHash, req.user.id);

  // Rotate all sessions on password change so compromised cookies are invalidated
  deleteAllUserSessions(req.user.id);
  const { rawToken, expires } = createSession(req.user.id);
  setSessionCookie(res, rawToken, expires);

  return res.json({ ok: true });
});

router.post("/presence", requireAuth, (req, res) => {
  const active = Boolean(req.body?.active);
  const now = new Date().toISOString();

  db.prepare(
    `UPDATE users
     SET is_browsing = ?, browsing_heartbeat_at = ?, last_active_at = ?
     WHERE id = ?`,
  ).run(active ? 1 : 0, active ? now : null, now, req.user.id);

  return res.json({ ok: true });
});

router.get("/stats/active", requireAuth, (_req, res) => {
  const cutoff = new Date(Date.now() - PRESENCE_STALE_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT username FROM users
       WHERE status = 'approved'
         AND is_browsing = 1
         AND browsing_heartbeat_at IS NOT NULL
         AND browsing_heartbeat_at >= ?
       ORDER BY username ASC`,
    )
    .all(cutoff);

  return res.json({
    count: rows.length,
    activeUsers: rows.map((r) => r.username),
  });
});

export default router;
