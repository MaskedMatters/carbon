import "dotenv/config";
import bcrypt from "bcryptjs";
import cookieSignature from "cookie-signature";
import MongoStore from "connect-mongo";
import express from "express";
import http from "node:http";
import session from "express-session";
import httpProxy from "http-proxy";
import mongoose from "mongoose";
import crypto from "node:crypto";
import User from "./models/User.js";
import Message from "./models/Message.js";
import { DockerManager } from "./dockerManager.js";

const app = express();
app.disable("x-powered-by");

const port = Number(process.env.PORT ?? 3001);
const isProduction = process.env.NODE_ENV === "production";
const isDockerContainer = Boolean(process.env.DOCKER_CONTAINER);
const forceSecureCookies = process.env.FORCE_SECURE_COOKIES === "true";

function buildMongoUri() {
  if (process.env.MONGO_URI) {
    return process.env.MONGO_URI;
  }
  if (isDockerContainer) {
    const mongoUser = process.env.MONGO_ROOT_USER || "carbon";
    const mongoPass = process.env.MONGO_ROOT_PASSWORD;
    if (!mongoPass) {
      throw new Error("MONGO_ROOT_PASSWORD must be set in Docker environment.");
    }
    return `mongodb://${encodeURIComponent(mongoUser)}:${encodeURIComponent(mongoPass)}@mongo:27017/carbon-labs?authSource=admin`;
  }
  return "mongodb://127.0.0.1:27017/carbon-labs";
}

const mongoUri = buildMongoUri();
const sessionSecret = process.env.SESSION_SECRET;

if (
  !sessionSecret ||
  sessionSecret.length < 32 ||
  sessionSecret === "replace-this-with-a-long-random-secret"
) {
  throw new Error(
    "SESSION_SECRET must be set to a strong random value of at least 32 characters (e.g. `openssl rand -hex 32`).",
  );
}

// Constant-time dummy hash for timing-safe login rejection
const DUMMY_BCRYPT_HASH = bcrypt.hashSync(crypto.randomBytes(24).toString("hex"), 12);

const dockerManager = new DockerManager();
const proxy = httpProxy.createProxyServer({
  changeOrigin: true,
  ws: true,
  xfwd: true,
});

// Strip Carbon Labs session cookies before forwarding anything to Chromium containers,
// and attach per-session Basic Auth credentials when present.
proxy.on("proxyReq", (proxyReq, req) => {
  proxyReq.removeHeader("cookie");
  if (req._chromiumAuthHeader) {
    proxyReq.setHeader("authorization", req._chromiumAuthHeader);
  }
});

proxy.on("proxyReqWs", (proxyReq, req) => {
  proxyReq.removeHeader("cookie");
  if (req._chromiumAuthHeader) {
    proxyReq.setHeader("authorization", req._chromiumAuthHeader);
  }
});

// Prevent Chromium container responses from setting cookies on Carbon Labs' origin
// and enforce frame-ancestors + nosniff.
proxy.on("proxyRes", (proxyRes) => {
  delete proxyRes.headers["set-cookie"];
  proxyRes.headers["x-content-type-options"] = "nosniff";
  proxyRes.headers["x-frame-options"] = "SAMEORIGIN";
});

const sessionStore = MongoStore.create({
  mongoUrl: mongoUri,
  collectionName: "sessions",
});

app.use(express.json({ limit: "10kb" }));

const rawTrustProxy = process.env.TRUST_PROXY;
if (rawTrustProxy !== undefined && rawTrustProxy !== "") {
  const parsed = Number(rawTrustProxy);
  app.set("trust proxy", Number.isNaN(parsed) ? rawTrustProxy === "true" : parsed);
} else if (isProduction) {
  app.set("trust proxy", 1);
}

// Baseline security headers for all responses
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});

app.use(
  session({
    name: "carbon.sid",
    secret: sessionSecret,
    proxy: Boolean(app.get("trust proxy")),
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: forceSecureCookies ? true : isProduction ? "auto" : false,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  }),
);

// Sliding-window in-memory rate limiter (bounded, auto-sweeping)
function createRateLimiter({ windowMs, max, message, keyPrefix }) {
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) {
        hits.delete(key);
      }
    }
  }, Math.min(windowMs, 5 * 60 * 1000));
  cleanup.unref();

  return (req, res, next) => {
    const clientIp = req.ip || req.socket?.remoteAddress || "unknown";
    const key = `${keyPrefix}:${clientIp}`;
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(Math.max(0, max - entry.count)));

    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        error: message || "Too many requests. Please try again later.",
      });
    }
    return next();
  };
}

const generalApiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 300,
  keyPrefix: "api",
  message: "Too many API requests. Please slow down.",
});
const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: "login",
  message: "Too many login attempts. Please wait 15 minutes before trying again.",
});
const signupLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyPrefix: "signup",
  message: "Too many sign-up requests from this IP. Please try again later.",
});
const onboardingLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyPrefix: "onboarding",
  message: "Too many onboarding attempts. Please try again later.",
});
const containerActionLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 15,
  keyPrefix: "container",
  message: "Too many container lifecycle requests. Please wait a moment.",
});
const imageCheckLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 10,
  keyPrefix: "image-check",
  message: "Too many registry update checks. Please wait a few minutes.",
});

app.use("/api/", generalApiLimiter);

// Strict Same-Origin helper (protects both mutating API routes and WebSocket upgrades)
function isSameOrigin(originHeader, hostHeader) {
  if (!originHeader || !hostHeader) return false;
  try {
    const parsedOrigin = new URL(originHeader);
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
      return false;
    }
    return parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase();
  } catch {
    return false;
  }
}

// CSRF protection on all state-changing /api/* routes:
// 1) Require custom header X-Carbon-Request: 1 (prevents form CSRF & accidental cross-context calls)
// 2) Verify Origin matches Host whenever Origin header is sent
app.use("/api/", (req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    return next();
  }
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (origin && !isSameOrigin(origin, host)) {
    return res.status(403).json({ error: "Cross-origin request blocked." });
  }
  if (req.headers["x-carbon-request"] !== "1") {
    return res.status(403).json({ error: "Missing required CSRF protection header." });
  }
  return next();
});

const asyncHandler = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

const usernamePattern = /^[a-zA-Z0-9_-]{3,24}$/;
const maxPasswordBytes = 72;

function isValidObjectId(id) {
  return typeof id === "string" && mongoose.isValidObjectId(id);
}

async function destroyAllUserSessions(userId, excludeSessionId = null) {
  try {
    const collection = mongoose.connection.collection("sessions");
    const idStr = String(userId);
    const filter = {
      session: { $regex: `"userId":"${idStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"` },
    };
    if (excludeSessionId) {
      filter._id = { $ne: excludeSessionId };
    }
    await collection.deleteMany(filter);
  } catch (err) {
    console.warn("[Auth] Could not purge sessions for user:", err.message);
  }
}

async function requireAuth(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Not authenticated." });
  }
  const user = await User.findById(req.session.userId);
  if (!user || user.status !== "approved") {
    req.session.destroy(() => {});
    return res.status(401).json({ error: "User session expired or account is not active." });
  }
  req.user = user;
  return next();
}

function requireAdmin(req, res, next) {
  if (req.user.role !== "admin" && req.user.role !== "superadmin") {
    return res.status(403).json({ error: "Access denied: Administrator privileges required." });
  }
  return next();
}

function validateCredentials(username, password, confirmPassword = null) {
  if (!usernamePattern.test(username)) {
    return "Username must be 3–24 characters and use only letters, numbers, underscores, or hyphens.";
  }
  const passwordBytes = Buffer.byteLength(password, "utf8");
  if (passwordBytes < 8 || passwordBytes > maxPasswordBytes) {
    return "Password must be between 8 and 72 bytes.";
  }
  if (confirmPassword !== null && password !== confirmPassword) {
    return "Passwords do not match.";
  }
  return null;
}

app.get("/api/healthz", (req, res) => res.json({ ok: true }));

// System status - checks if initial superadmin onboarding is needed
app.get(
  "/api/system/status",
  asyncHandler(async (req, res) => {
    const userCount = await User.countDocuments();
    return res.json({ onboardingRequired: userCount === 0 });
  }),
);

// Onboarding: Initial setup for the first account (Super Admin)
let isOnboardingInProgress = false;
app.post(
  "/api/auth/onboarding",
  onboardingLimiter,
  asyncHandler(async (req, res) => {
    if (isOnboardingInProgress) {
      return res.status(409).json({ error: "Onboarding is already in progress." });
    }
    isOnboardingInProgress = true;
    try {
      const userCount = await User.countDocuments();
      if (userCount > 0) {
        return res.status(403).json({ error: "Onboarding has already been completed." });
      }

      const body = req.body ?? {};
      const username = typeof body.username === "string" ? body.username.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const confirmPassword =
        typeof body.confirmPassword === "string" ? body.confirmPassword : "";

      const validationError = validateCredentials(username, password, confirmPassword);
      if (validationError) {
        return res.status(400).json({ error: validationError });
      }

      const usernameNormalized = username.toLowerCase();
      const passwordHash = await bcrypt.hash(password, 12);
      const userUuid = crypto.randomUUID();

      let user;
      try {
        user = await User.create({
          uuid: userUuid,
          username,
          usernameNormalized,
          passwordHash,
          role: "superadmin",
          status: "approved",
        });
      } catch (err) {
        if (err?.code === 11000) {
          return res.status(403).json({ error: "Onboarding has already been completed." });
        }
        throw err;
      }

      await new Promise((resolve, reject) => {
        req.session.regenerate((error) => (error ? reject(error) : resolve()));
      });
      req.session.userId = user.id;
      req.session.userUuid = user.uuid;
      await new Promise((resolve, reject) => {
        req.session.save((error) => (error ? reject(error) : resolve()));
      });

      return res.status(201).json({
        user: {
          username: user.username,
          uuid: user.uuid,
          role: user.role,
          isSuperAdmin: true,
        },
      });
    } finally {
      isOnboardingInProgress = false;
    }
  }),
);

// Public signup: requests sign up, requires admin approval
app.post(
  "/api/auth/signup",
  signupLimiter,
  asyncHandler(async (req, res) => {
    const userCount = await User.countDocuments();
    if (userCount === 0) {
      return res.status(400).json({
        error: "No administrator exists yet. Please complete initial onboarding first.",
      });
    }

    const body = req.body ?? {};
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const confirmPassword =
      typeof body.confirmPassword === "string" ? body.confirmPassword : "";

    const validationError = validateCredentials(username, password, confirmPassword);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const usernameNormalized = username.toLowerCase();
    const passwordHash = await bcrypt.hash(password, 12);
    const userUuid = crypto.randomUUID();

    try {
      await User.create({
        uuid: userUuid,
        username,
        usernameNormalized,
        passwordHash,
        role: "user",
        status: "pending",
      });
    } catch (error) {
      if (error?.code === 11000) {
        return res.status(409).json({ error: "That username is already taken or requested." });
      }
      throw error;
    }

    return res.status(201).json({
      pending: true,
      message:
        "You request to sign up has been submitted. Try to log in periodically until you are able to access the dashboard.",
    });
  }),
);

// User login (rate-limited + constant-time bcrypt check)
app.post(
  "/api/auth/login",
  loginLimiter,
  asyncHandler(async (req, res) => {
    const body = req.body ?? {};
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const user = await User.findOne({ usernameNormalized: username.toLowerCase() });

    const hashToCompare = user?.passwordHash || DUMMY_BCRYPT_HASH;
    const passwordValid = await bcrypt.compare(password, hashToCompare);

    if (!user || !passwordValid) {
      return res.status(401).json({ error: "The username or password is incorrect." });
    }

    if (user.status === "pending") {
      return res.status(403).json({
        error:
          "Your account is pending administrator approval. Please wait for an administrator to approve your request.",
      });
    }

    if (user.status === "rejected") {
      return res.status(403).json({
        error:
          "Your account request was not approved. Please contact an administrator.",
      });
    }

    if (!user.uuid) {
      user.uuid = crypto.randomUUID();
      await user.save();
    }

    await new Promise((resolve, reject) => {
      req.session.regenerate((error) => (error ? reject(error) : resolve()));
    });
    req.session.userId = user.id;
    req.session.userUuid = user.uuid;
    await new Promise((resolve, reject) => {
      req.session.save((error) => (error ? reject(error) : resolve()));
    });

    return res.json({
      user: {
        username: user.username,
        uuid: user.uuid,
        role: user.role,
        isSuperAdmin: user.role === "superadmin",
      },
    });
  }),
);

// Current user profile
app.get(
  "/api/auth/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = req.user;
    return res.json({
      user: {
        username: user.username,
        uuid: user.uuid,
        role: user.role,
        isSuperAdmin: user.role === "superadmin",
      },
    });
  }),
);

// Logout
app.post(
  "/api/auth/logout",
  requireAuth,
  asyncHandler(async (req, res) => {
    await User.findByIdAndUpdate(req.user._id, { lastActiveAt: null });
    await new Promise((resolve, reject) => {
      req.session.destroy((error) => (error ? reject(error) : resolve()));
    });
    res.clearCookie("carbon.sid", {
      httpOnly: true,
      sameSite: "lax",
      secure: forceSecureCookies || Boolean(req.secure),
    });
    return res.status(204).end();
  }),
);

// Presence update - active browser session usage
app.post(
  "/api/presence",
  requireAuth,
  asyncHandler(async (req, res) => {
    const active = Boolean(req.body?.active);
    if (active) {
      dockerManager.touchActivity(req.user.uuid);
    }
    await User.findByIdAndUpdate(req.user._id, {
      lastActiveAt: active ? new Date() : null,
    });
    return res.json({ ok: true });
  }),
);

// Active statistics (users actively viewing/using the browser within last 45s)
app.get(
  "/api/stats/active",
  requireAuth,
  asyncHandler(async (req, res) => {
    const threshold = new Date(Date.now() - 45000);
    const activeUsers = await User.find({
      status: "approved",
      lastActiveAt: { $gte: threshold },
    }).select("username lastActiveAt");

    return res.json({
      count: activeUsers.length,
      activeUsers: activeUsers.map((u) => ({
        username: u.username,
        lastActiveAt: u.lastActiveAt,
      })),
    });
  }),
);

// Account Settings: Change username
app.post(
  "/api/user/profile",
  requireAuth,
  asyncHandler(async (req, res) => {
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    if (!usernamePattern.test(username)) {
      return res.status(400).json({
        error: "Username must be 3–24 characters and use only letters, numbers, underscores, or hyphens.",
      });
    }

    const usernameNormalized = username.toLowerCase();
    const existing = await User.findOne({
      usernameNormalized,
      _id: { $ne: req.user._id },
    });
    if (existing) {
      return res.status(409).json({ error: "That username is already taken." });
    }

    req.user.username = username;
    req.user.usernameNormalized = usernameNormalized;
    await req.user.save();

    return res.json({
      user: {
        username: req.user.username,
        uuid: req.user.uuid,
        role: req.user.role,
        isSuperAdmin: req.user.role === "superadmin",
      },
      message: "Username updated successfully.",
    });
  }),
);

// Account Settings: Change password (invalidates all other active sessions)
app.post(
  "/api/user/password",
  requireAuth,
  asyncHandler(async (req, res) => {
    const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
    const confirmNewPassword =
      typeof req.body?.confirmNewPassword === "string" ? req.body.confirmNewPassword : "";

    if (!(await bcrypt.compare(currentPassword, req.user.passwordHash))) {
      return res.status(400).json({ error: "Current password is incorrect." });
    }

    const validationError = validateCredentials(req.user.username, newPassword, confirmNewPassword);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    req.user.passwordHash = await bcrypt.hash(newPassword, 12);
    await req.user.save();

    await destroyAllUserSessions(req.user.id, req.sessionID);

    return res.json({ ok: true, message: "Password updated successfully." });
  }),
);

// Message Board: Get messages
app.get(
  "/api/messages",
  requireAuth,
  asyncHandler(async (req, res) => {
    const messages = await Message.find().sort({ createdAt: -1 }).limit(50);
    return res.json({ messages });
  }),
);

// Message Board: Create message (Admin only)
app.post(
  "/api/messages",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
    const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";

    if (!title || !content) {
      return res.status(400).json({ error: "Title and content are required." });
    }
    if (title.length > 150) {
      return res.status(400).json({ error: "Title must be 150 characters or fewer." });
    }
    if (content.length > 4000) {
      return res.status(400).json({ error: "Message content must be 4000 characters or fewer." });
    }

    const message = await Message.create({
      authorUsername: req.user.username,
      authorId: req.user._id,
      title,
      content,
    });

    return res.status(201).json({ message });
  }),
);

// Message Board: Delete message (Admin only)
app.delete(
  "/api/messages/:id",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid message ID." });
    }
    await Message.findByIdAndDelete(req.params.id);
    return res.json({ ok: true });
  }),
);

// Admin: Get pending sign up requests
app.get(
  "/api/admin/signups",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const requests = await User.find({ status: "pending" })
      .select("username createdAt uuid")
      .sort({ createdAt: -1 });
    return res.json({ requests });
  }),
);

// Admin: Approve a pending sign up request
app.post(
  "/api/admin/signups/:id/approve",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid request ID." });
    }
    const targetUser = await User.findById(req.params.id);
    if (!targetUser || targetUser.status !== "pending") {
      return res.status(404).json({ error: "Pending registration request not found." });
    }
    targetUser.status = "approved";
    await targetUser.save();
    return res.json({ ok: true, message: `Approved ${targetUser.username}.` });
  }),
);

// Admin: Deny a pending sign up request (strictly restricted to pending non-superadmin users)
app.post(
  "/api/admin/signups/:id/deny",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid request ID." });
    }
    const targetUser = await User.findById(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ error: "Pending registration request not found." });
    }
    if (targetUser.role === "superadmin" || targetUser.status !== "pending") {
      return res.status(403).json({
        error: "Only pending sign-up requests can be denied from this endpoint.",
      });
    }
    await dockerManager.remove(targetUser.uuid);
    await User.findByIdAndDelete(targetUser._id);
    await destroyAllUserSessions(targetUser.id);
    return res.json({ ok: true, message: `Denied and removed request for ${targetUser.username}.` });
  }),
);

// Admin: Get all users
app.get(
  "/api/admin/users",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const users = await User.find()
      .select("username uuid role status createdAt lastActiveAt")
      .sort({ createdAt: -1 });
    return res.json({ users });
  }),
);

// Admin: Manually create a user
app.post(
  "/api/admin/users",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = req.body ?? {};
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const role = body.role === "admin" ? "admin" : "user";

    const validationError = validateCredentials(username, password);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const usernameNormalized = username.toLowerCase();
    const existing = await User.findOne({ usernameNormalized });
    if (existing) {
      return res.status(409).json({ error: "That username is already taken." });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const userUuid = crypto.randomUUID();

    const created = await User.create({
      uuid: userUuid,
      username,
      usernameNormalized,
      passwordHash,
      role,
      status: "approved",
    });

    return res.status(201).json({
      user: {
        id: created.id,
        uuid: created.uuid,
        username: created.username,
        role: created.role,
        status: created.status,
      },
    });
  }),
);

// Admin: Update user role (promote/demote)
app.patch(
  "/api/admin/users/:id/role",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid user ID." });
    }
    const targetUser = await User.findById(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ error: "User not found." });
    }

    if (targetUser.role === "superadmin") {
      return res.status(403).json({ error: "The Super Admin role cannot be modified." });
    }

    if (targetUser.id === req.user.id) {
      return res.status(400).json({ error: "You cannot modify your own role." });
    }

    if (targetUser.role === "admin" && req.user.role !== "superadmin") {
      return res.status(403).json({ error: "Only the Super Admin can demote another administrator." });
    }

    const nextRole = req.body?.role === "admin" ? "admin" : "user";
    const wasAdmin = targetUser.role === "admin";
    targetUser.role = nextRole;
    await targetUser.save();

    if (wasAdmin && nextRole === "user") {
      await destroyAllUserSessions(targetUser.id);
    }

    return res.json({ ok: true, user: { username: targetUser.username, role: targetUser.role } });
  }),
);

// Admin: Delete user
app.delete(
  "/api/admin/users/:id",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid user ID." });
    }
    const targetUser = await User.findById(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ error: "User not found." });
    }

    if (targetUser.role === "superadmin") {
      return res.status(403).json({ error: "The Super Admin cannot be deleted." });
    }

    if (targetUser.id === req.user.id) {
      return res.status(400).json({ error: "You cannot delete your own account." });
    }

    if (targetUser.role === "admin" && req.user.role !== "superadmin") {
      return res.status(403).json({ error: "Only the Super Admin can delete another administrator." });
    }

    // Stop and remove container, delete bind volume, and purge active sessions
    await dockerManager.remove(targetUser.uuid);
    await User.findByIdAndDelete(targetUser._id);
    await destroyAllUserSessions(targetUser.id);

    return res.json({ ok: true, message: `User ${targetUser.username} has been deleted.` });
  }),
);

// Admin: Docker and volume statistics
app.get(
  "/api/admin/docker",
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const users = await User.find().select("uuid username");
    const usersMap = Object.fromEntries(users.map((u) => [u.uuid, u.username]));
    const stats = await dockerManager.getDockerStats(usersMap);
    return res.json(stats);
  }),
);

app.post(
  "/api/admin/docker/check-image",
  requireAuth,
  requireAdmin,
  imageCheckLimiter,
  asyncHandler(async (req, res) => {
    const result = await dockerManager.checkForImageUpdate(true);
    return res.json({ ok: true, result });
  }),
);

// Container lifecycle endpoints
app.get(
  "/api/container",
  requireAuth,
  asyncHandler(async (req, res) => {
    const containerStatus = await dockerManager.getStatus(req.user.uuid);
    return res.json({ container: containerStatus });
  }),
);

app.post(
  "/api/container/start",
  requireAuth,
  containerActionLimiter,
  asyncHandler(async (req, res) => {
    const result = await dockerManager.start(req.user.uuid);
    return res.json({ container: result });
  }),
);

app.post(
  "/api/container/stop",
  requireAuth,
  containerActionLimiter,
  asyncHandler(async (req, res) => {
    const result = await dockerManager.stop(req.user.uuid);
    return res.json({ container: result });
  }),
);

app.post(
  "/api/container/remove",
  requireAuth,
  containerActionLimiter,
  asyncHandler(async (req, res) => {
    const result = await dockerManager.remove(req.user.uuid);
    return res.json({ container: result });
  }),
);

// Proxy HTTP requests for Chromium session (authenticated + cookie-stripped)
app.use(
  "/session",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.originalUrl === "/session") {
      return res.redirect(301, "/session/");
    }

    const proxyInfo = await dockerManager.getProxyInfo(req.user.uuid);
    if (!proxyInfo) {
      return res.status(409).send("Start or join your Chromium container first.");
    }

    req._chromiumAuthHeader = proxyInfo.authHeader;
    proxy.web(req, res, { target: proxyInfo.target }, (error) => {
      console.error("[Proxy] Could not proxy Chromium request:", error);
      if (!res.headersSent) {
        res.status(502).send("The Chromium session is temporarily unavailable.");
      } else {
        res.destroy(error);
      }
    });
  }),
);

function getSessionIdFromCookie(req) {
  const cookieHeader = req.headers.cookie ?? "";
  const sessionCookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("carbon.sid="))
    ?.slice("carbon.sid=".length);

  if (!sessionCookie) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(sessionCookie);
  } catch {
    return null;
  }
  if (!decoded.startsWith("s:")) return null;
  return cookieSignature.unsign(decoded.slice(2), sessionSecret);
}

const server = http.createServer(app);

// Handle WebSocket proxying for Selkies/KasmVNC (CSWSH Origin check + live DB auth + cookie stripping)
server.on("upgrade", (req, socket, head) => {
  if (req.url !== "/session" && !req.url?.startsWith("/session/")) {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return;
  }

  // Strictly validate Origin header to prevent Cross-Site WebSocket Hijacking (CSWSH)
  if (!isSameOrigin(req.headers.origin, req.headers.host)) {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }

  const sessionId = getSessionIdFromCookie(req);
  if (!sessionId) {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }

  sessionStore.get(sessionId, async (error, storedSession) => {
    if (error || !storedSession?.userId) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }

    try {
      // Always verify against live MongoDB record so deleted/rejected users cannot connect
      const user = await User.findById(storedSession.userId).select("uuid status");
      if (!user || user.status !== "approved" || !user.uuid) {
        socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
        return;
      }

      const proxyInfo = await dockerManager.getProxyInfo(user.uuid);
      if (!proxyInfo) {
        socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
        return;
      }

      const parsedUrl = new URL(req.url, "http://localhost");
      parsedUrl.pathname = parsedUrl.pathname.slice("/session".length) || "/";
      req.url = `${parsedUrl.pathname}${parsedUrl.search}`;

      // Strip session cookie and inject container Basic Auth before upgrading
      delete req.headers.cookie;
      req._chromiumAuthHeader = proxyInfo.authHeader;

      proxy.ws(req, socket, head, { target: proxyInfo.target }, (wsError) => {
        console.error("[Proxy] Chromium WebSocket error:", wsError);
        socket.destroy();
      });
    } catch (err) {
      console.error("[Proxy] Upgrade error:", err);
      socket.end("HTTP/1.1 500 Internal Server Error\r\n\r\n");
    }
  });
});

app.use((error, req, res, next) => {
  console.error(error);
  if (res.headersSent) {
    return next(error);
  }
  const status =
    Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 500
      ? error.statusCode
      : 500;
  return res.status(status).json({
    error:
      error?.userMessage ??
      (status < 500 ? error.message : "Something went wrong. Please try again."),
  });
});

async function migrateLegacyUsers() {
  try {
    // 1. Backfill status="approved" on any legacy user documents missing status
    const statusResult = await User.updateMany(
      { status: { $exists: false } },
      { $set: { status: "approved" } },
    );
    if (statusResult.modifiedCount > 0) {
      console.log(`[Migration] Set status="approved" on ${statusResult.modifiedCount} legacy user(s).`);
    }

    // 2. Backfill role="user" on any legacy user documents missing role
    const roleResult = await User.updateMany(
      { role: { $exists: false } },
      { $set: { role: "user" } },
    );
    if (roleResult.modifiedCount > 0) {
      console.log(`[Migration] Set role="user" on ${roleResult.modifiedCount} legacy user(s).`);
    }

    // 3. Backfill uuid on any legacy user documents missing uuid
    const missingUuidUsers = await User.find({
      $or: [{ uuid: { $exists: false } }, { uuid: null }, { uuid: "" }],
    });
    for (const user of missingUuidUsers) {
      user.uuid = crypto.randomUUID();
      await user.save();
    }
    if (missingUuidUsers.length > 0) {
      console.log(`[Migration] Generated UUIDs for ${missingUuidUsers.length} legacy user(s).`);
    }

    // 4. Ensure at least one superadmin exists if users already exist
    const totalUsers = await User.countDocuments();
    if (totalUsers > 0) {
      const superAdminCount = await User.countDocuments({ role: "superadmin" });
      if (superAdminCount === 0) {
        const candidate =
          (await User.findOne({ role: "admin", status: "approved" }).sort({ createdAt: 1 })) ||
          (await User.findOne({ status: "approved" }).sort({ createdAt: 1 })) ||
          (await User.findOne().sort({ createdAt: 1 }));
        if (candidate) {
          candidate.role = "superadmin";
          candidate.status = "approved";
          await candidate.save();
          console.log(`[Migration] Promoted existing user '${candidate.username}' to superadmin.`);
        }
      }
    }
  } catch (err) {
    console.warn("[Migration] Legacy user normalization warning:", err.message);
  }
}

try {
  await mongoose.connect(mongoUri);
  await migrateLegacyUsers();
  await dockerManager.cleanupLegacyContainers();
  dockerManager.startIdleReaper();

  // In Docker mode, bind ONLY to the carbon-edge network IP so zero ports are exposed on user networks
  const bindHost = isDockerContainer
    ? (await dockerManager.getSelfEdgeIp()) || "0.0.0.0"
    : "127.0.0.1";

  server.listen(port, bindHost, () => {
    console.log(`Carbon Labs API listening on http://${bindHost}:${port}`);
  });
} catch (error) {
  console.error("Could not start Carbon Labs API:", error);
  process.exitCode = 1;
}

let isShuttingDown = false;
async function handleShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Server] Received ${signal}. Saving and removing active browser containers...`);

  try {
    await dockerManager.stopAllActiveContainers();
  } catch (err) {
    console.error("[Server] Error saving containers during shutdown:", err);
  }

  server.close(() => {
    mongoose.connection
      .close(false)
      .then(() => {
        console.log("[Server] Graceful shutdown complete.");
        process.exit(0);
      })
      .catch(() => process.exit(0));
  });

  // Failsafe timeout after 25s
  setTimeout(() => {
    console.warn("[Server] Forced shutdown timeout reached.");
    process.exit(0);
  }, 25000);
}

process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));
