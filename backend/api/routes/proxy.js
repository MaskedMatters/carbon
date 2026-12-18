import express from "express";
import { config } from "../config.js";
import { db } from "../db.js";
import { createRateLimiter, mintWispTicket, requireAuth } from "../security.js";

const router = express.Router();

const ticketLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  keyPrefix: "proxy-ticket",
});

router.get("/proxy/config", requireAuth, (_req, res) => {
  return res.json({
    proxyOrigin: config.proxyPublicOrigin,
    defaultSearchEngine: config.defaultSearchEngine,
    ticketTtlSeconds: config.wispTicketTtlSeconds,
  });
});

router.post("/proxy/ticket", requireAuth, ticketLimiter, (req, res) => {
  const now = new Date().toISOString();
  db.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").run(now, req.user.id);

  const issued = mintWispTicket(req.user);
  return res.json({
    ticket: issued.ticket,
    expiresAt: issued.expiresAt,
    ttlSeconds: issued.ttlSeconds,
    proxyOrigin: config.proxyPublicOrigin,
    defaultSearchEngine: config.defaultSearchEngine,
  });
});

export default router;
