import crypto from "node:crypto";
import express from "express";
import { config } from "../config.js";
import { db, serializeUser } from "../db.js";
import {
  deleteAllUserSessions,
  hashPassword,
  requireAdmin,
  validatePassword,
  validateUsername,
} from "../security.js";

const router = express.Router();

async function callWispInternal(pathname, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${config.wispInternalUrl}${pathname}`, {
      ...options,
      signal: controller.signal,
      headers: {
        "X-Internal-Secret": config.internalApiSecret,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Wisp gateway returned status ${response.status}`);
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

router.get("/admin/signups", requireAdmin, (_req, res) => {
  const rows = db
    .prepare("SELECT * FROM users WHERE status = 'pending' ORDER BY created_at ASC")
    .all();
  return res.json({ requests: rows.map(serializeUser) });
});

router.post("/admin/signups/:id/approve", requireAdmin, (req, res) => {
  const id = String(req.params.id ?? "").trim();
  const result = db
    .prepare("UPDATE users SET status = 'approved' WHERE id = ? AND status = 'pending'")
    .run(id);
  if (result.changes === 0) {
    return res.status(404).json({ error: "Pending signup request not found." });
  }
  return res.json({ ok: true });
});

router.post("/admin/signups/:id/deny", requireAdmin, (req, res) => {
  const id = String(req.params.id ?? "").trim();
  const result = db
    .prepare("DELETE FROM users WHERE id = ? AND status = 'pending'")
    .run(id);
  if (result.changes === 0) {
    return res.status(404).json({ error: "Pending signup request not found." });
  }
  return res.json({ ok: true });
});

router.get("/admin/users", requireAdmin, (_req, res) => {
  const rows = db
    .prepare(
      `SELECT * FROM users
       ORDER BY
         CASE role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
         created_at ASC`,
    )
    .all();
  return res.json({ users: rows.map(serializeUser) });
});

router.post("/admin/users", requireAdmin, async (req, res) => {
  const uCheck = validateUsername(req.body?.username);
  if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });

  const pCheck = validatePassword(req.body?.password);
  if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

  const role = req.body?.role === "admin" ? "admin" : "user";
  const conflict = db.prepare("SELECT id FROM users WHERE username = ?").get(uCheck.value);
  if (conflict) {
    return res.status(409).json({ error: "That username is already taken." });
  }

  const passwordHash = await hashPassword(pCheck.value);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, status, created_at)
     VALUES (?, ?, ?, ?, 'approved', ?)`,
  ).run(id, uCheck.value, passwordHash, role, now);

  const created = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  return res.status(201).json({ user: serializeUser(created) });
});

router.patch("/admin/users/:id/role", requireAdmin, (req, res) => {
  const id = String(req.params.id ?? "").trim();
  const nextRole = req.body?.role;
  if (nextRole !== "user" && nextRole !== "admin") {
    return res.status(400).json({ error: "Role must be 'user' or 'admin'." });
  }

  const target = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  if (!target) return res.status(404).json({ error: "User not found." });
  if (target.role === "superadmin") {
    return res.status(403).json({ error: "Cannot change the Super Admin role." });
  }
  if (target.id === req.user.id) {
    return res.status(400).json({ error: "You cannot change your own role." });
  }

  db.prepare("UPDATE users SET role = ? WHERE id = ?").run(nextRole, id);
  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  return res.json({ user: serializeUser(updated) });
});

router.delete("/admin/users/:id", requireAdmin, async (req, res) => {
  const id = String(req.params.id ?? "").trim();
  const target = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  if (!target) return res.status(404).json({ error: "User not found." });
  if (target.role === "superadmin") {
    return res.status(403).json({ error: "Cannot delete the Super Admin account." });
  }
  if (target.id === req.user.id) {
    return res.status(400).json({ error: "You cannot delete your own account." });
  }

  deleteAllUserSessions(id);
  db.prepare("DELETE FROM users WHERE id = ?").run(id);

  // Immediately sever any active Wisp proxy sockets owned by the deleted user
  try {
    await callWispInternal(`/internal/revoke/${encodeURIComponent(id)}`, { method: "POST" });
  } catch {
    // Wisp gateway may be restarting; user is already removed from DB
  }

  return res.json({ ok: true });
});

router.get("/admin/network", requireAdmin, async (_req, res) => {
  try {
    const telemetry = await callWispInternal("/internal/stats", { method: "GET" });
    return res.json(telemetry);
  } catch (err) {
    return res.status(502).json({
      error: "Unable to reach the Wisp proxy gateway.",
      detail: err.message,
    });
  }
});

router.post("/admin/network/disconnect/:userId", requireAdmin, async (req, res) => {
  const userId = String(req.params.userId ?? "").trim();
  if (!userId) return res.status(400).json({ error: "Missing userId." });

  try {
    const result = await callWispInternal(`/internal/revoke/${encodeURIComponent(userId)}`, {
      method: "POST",
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(502).json({
      error: "Failed to disconnect user on Wisp gateway.",
      detail: err.message,
    });
  }
});

export default router;
