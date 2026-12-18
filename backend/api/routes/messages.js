import crypto from "node:crypto";
import express from "express";
import { db, serializeMessage } from "../db.js";
import { requireAdmin, requireAuth } from "../security.js";

const router = express.Router();

router.get("/messages", requireAuth, (_req, res) => {
  const rows = db
    .prepare("SELECT * FROM messages ORDER BY created_at DESC LIMIT 100")
    .all();
  return res.json({ messages: rows.map(serializeMessage) });
});

router.post("/messages", requireAdmin, (req, res) => {
  const title = String(req.body?.title ?? "").trim();
  const content = String(req.body?.content ?? "").trim();

  if (!title || title.length > 140) {
    return res.status(400).json({ error: "Title must be between 1 and 140 characters." });
  }
  if (!content || content.length > 4000) {
    return res.status(400).json({ error: "Message content must be between 1 and 4000 characters." });
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO messages (id, title, content, author_id, author_username, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, title, content, req.user.id, req.user.username, now);

  const created = db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
  return res.status(201).json({ message: serializeMessage(created) });
});

router.delete("/messages/:id", requireAdmin, (req, res) => {
  const id = String(req.params.id ?? "").trim();
  const result = db.prepare("DELETE FROM messages WHERE id = ?").run(id);
  if (result.changes === 0) {
    return res.status(404).json({ error: "Announcement not found." });
  }
  return res.json({ ok: true });
});

export default router;
