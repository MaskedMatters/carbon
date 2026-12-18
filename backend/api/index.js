import express from "express";
import { config } from "./config.js";
import { db, pruneExpiredSessions } from "./db.js";
import {
  attachSessionUser,
  createRateLimiter,
  enforceCsrfAndOrigin,
} from "./security.js";
import authRoutes from "./routes/auth.js";
import userRoutes from "./routes/user.js";
import messagesRoutes from "./routes/messages.js";
import proxyRoutes from "./routes/proxy.js";
import adminRoutes from "./routes/admin.js";

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", config.trustProxy);

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  next();
});

app.use(express.json({ limit: "64kb", strict: true }));

app.get("/health", (_req, res) => {
  db.prepare("SELECT 1").get();
  res.json({ ok: true, service: "carbon-api" });
});

const apiLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 300,
  keyPrefix: "api",
});

app.use("/api", apiLimiter, enforceCsrfAndOrigin, attachSessionUser);
app.use("/api", authRoutes);
app.use("/api", userRoutes);
app.use("/api", messagesRoutes);
app.use("/api", proxyRoutes);
app.use("/api", adminRoutes);

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON request body." });
  }
  console.error("[carbon-api] Unhandled error:", err);
  return res.status(500).json({ error: "Internal server error." });
});

pruneExpiredSessions();
const pruneTimer = setInterval(pruneExpiredSessions, 15 * 60_000);
pruneTimer.unref();

const server = app.listen(config.port, "0.0.0.0", () => {
  console.log(`[carbon-api] Listening on port ${config.port}`);
});

function shutdown(signal) {
  console.log(`[carbon-api] Received ${signal}, shutting down cleanly...`);
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
