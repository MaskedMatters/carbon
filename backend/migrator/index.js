import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MongoClient } from "mongodb";

const MONGO_URI = process.env.MIGRATE_MONGO_URI || "mongodb://legacy-mongo:27017/carbon-labs";
const DATA_DIR = process.env.DATA_DIR || "/app/data";
const DB_PATH = path.join(DATA_DIR, "carbon.db");
const ENV_FILE = process.env.MIGRATE_ENV_FILE || "/app/.env";
const TARGET_UID = Number.parseInt(process.env.TARGET_UID || "1000", 10);
const TARGET_GID = Number.parseInt(process.env.TARGET_GID || "1000", 10);

function toIsoString(value, fallback = null) {
  if (!value) return fallback;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function parseEnvFile(text) {
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    map.set(key, val);
  }
  return map;
}

function migrateEnvFile() {
  if (!fs.existsSync(ENV_FILE)) {
    console.log(`[migrator] No .env file mounted at ${ENV_FILE}; skipping .env migration.`);
    return { skipped: true };
  }

  const stat = fs.statSync(ENV_FILE);
  if (stat.isDirectory()) {
    console.log(`[migrator] ${ENV_FILE} is a directory; skipping .env migration.`);
    return { skipped: true };
  }

  const original = fs.readFileSync(ENV_FILE, "utf8");
  const vars = parseEnvFile(original);
  const additions = [];
  const changes = [];

  // Ensure all 3 required saas secrets exist and are >= 32 chars
  const ensureSecret = (name) => {
    const current = vars.get(name) || "";
    if (current.length < 32) {
      const generated = crypto.randomBytes(32).toString("hex");
      additions.push(`${name}=${generated}`);
      changes.push(`Generated ${name}`);
    }
  };

  ensureSecret("SESSION_SECRET");
  ensureSecret("WISP_TOKEN_SECRET");
  ensureSecret("INTERNAL_API_SECRET");

  // Map legacy main-branch FRONTEND_PORT -> saas APP_PORT if APP_PORT is unset
  const legacyFrontendPort = vars.get("FRONTEND_PORT") || "";
  const currentAppPort = vars.get("APP_PORT") || "";
  if (legacyFrontendPort && !currentAppPort) {
    additions.push(`APP_PORT=${legacyFrontendPort}`);
    changes.push(`Mapped legacy FRONTEND_PORT=${legacyFrontendPort} -> APP_PORT=${legacyFrontendPort}`);
  }

  if (additions.length === 0) {
    console.log("[migrator] .env already contains all required saas variables.");
    return { updated: false, changes: [] };
  }

  // Create a one-time backup of the main-branch .env before modifying
  const backupPath = `${ENV_FILE}.main.bak`;
  if (!fs.existsSync(backupPath)) {
    try {
      fs.copyFileSync(ENV_FILE, backupPath);
      console.log(`[migrator] Backed up original .env to ${path.basename(backupPath)}`);
    } catch {
      // Single-file bind mounts cannot create sibling files; continue safely
    }
  }

  const block =
    `\n# --- Added automatically by Carbon Labs main -> saas migrator (${new Date().toISOString()}) ---\n` +
    additions.join("\n") +
    "\n";

  // Rewrite in place (works reliably even on single-file Docker bind mounts)
  fs.writeFileSync(ENV_FILE, original.replace(/\s*$/, "\n") + block, "utf8");
  console.log(`[migrator] Updated .env (${changes.join("; ")}).`);
  return { updated: true, changes };
}

function initSqlite() {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  if (fs.existsSync(DB_PATH)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = path.join(DATA_DIR, `carbon.db.pre-migrate-${stamp}.bak`);
    fs.copyFileSync(DB_PATH, backup);
    console.log(`[migrator] Backed up existing SQLite database to ${path.basename(backup)}`);
  }

  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'admin', 'superadmin')),
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved')),
      created_at TEXT NOT NULL,
      last_active_at TEXT,
      is_browsing INTEGER NOT NULL DEFAULT 0,
      browsing_heartbeat_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      author_id TEXT,
      author_username TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at DESC);
  `);

  return db;
}

function fixDataOwnership() {
  try {
    fs.chownSync(DATA_DIR, TARGET_UID, TARGET_GID);
    for (const entry of fs.readdirSync(DATA_DIR)) {
      fs.chownSync(path.join(DATA_DIR, entry), TARGET_UID, TARGET_GID);
    }
  } catch (err) {
    console.warn(`[migrator] Warning: could not chown ${DATA_DIR} to ${TARGET_UID}:${TARGET_GID}: ${err.message}`);
  }
}

async function migrateMongoToSqlite(db) {
  console.log(`[migrator] Connecting to legacy MongoDB at ${MONGO_URI}...`);
  const client = new MongoClient(MONGO_URI, {
    serverSelectionTimeoutMS: 15_000,
  });

  await client.connect();
  const mongoDb = client.db();

  const collections = (await mongoDb.listCollections().toArray()).map((c) => c.name);
  console.log(`[migrator] Found MongoDB collections: ${collections.join(", ") || "(none)"}`);

  const stats = {
    usersMigrated: 0,
    usersSkippedExisting: 0,
    usersSkippedRejected: 0,
    messagesMigrated: 0,
    messagesSkippedExisting: 0,
  };

  // Map MongoDB ObjectId string -> SQLite user id (uuid)
  const mongoIdToSqliteId = new Map();

  // Pre-seed map from existing SQLite users by normalized username so re-runs resolve author_id cleanly
  const existingUsersByName = new Map();
  for (const row of db.prepare("SELECT id, username FROM users").all()) {
    existingUsersByName.set(row.username.toLowerCase(), row.id);
  }

  const insertUser = db.prepare(
    `INSERT INTO users (id, username, password_hash, role, status, created_at, last_active_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  const insertMessage = db.prepare(
    `INSERT OR IGNORE INTO messages (id, title, content, author_id, author_username, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  const existingSuperadmin = db
    .prepare("SELECT id FROM users WHERE role = 'superadmin' LIMIT 1")
    .get();
  let hasSuperadmin = Boolean(existingSuperadmin);

  db.exec("BEGIN IMMEDIATE");
  try {
    if (collections.includes("users")) {
      const mongoUsers = await mongoDb.collection("users").find({}).sort({ createdAt: 1 }).toArray();
      for (const u of mongoUsers) {
        const username = String(u.username || "").trim();
        const passwordHash = String(u.passwordHash || "");
        if (!username || !passwordHash) continue;

        const rawStatus = String(u.status || "approved").toLowerCase();
        if (rawStatus === "rejected") {
          stats.usersSkippedRejected += 1;
          continue;
        }
        const status = rawStatus === "pending" ? "pending" : "approved";

        let role = ["superadmin", "admin", "user"].includes(u.role) ? u.role : "user";
        if (role === "superadmin") {
          if (hasSuperadmin) {
            role = "admin";
          } else {
            hasSuperadmin = true;
          }
        }

        const mongoIdStr = String(u._id);
        const existingId = existingUsersByName.get(username.toLowerCase());
        if (existingId) {
          mongoIdToSqliteId.set(mongoIdStr, existingId);
          stats.usersSkippedExisting += 1;
          continue;
        }

        const id = typeof u.uuid === "string" && u.uuid.trim() ? u.uuid.trim() : crypto.randomUUID();
        const createdAt = toIsoString(u.createdAt, new Date().toISOString());
        const lastActiveAt = toIsoString(u.lastActiveAt, null);

        insertUser.run(id, username, passwordHash, role, status, createdAt, lastActiveAt);
        existingUsersByName.set(username.toLowerCase(), id);
        mongoIdToSqliteId.set(mongoIdStr, id);
        stats.usersMigrated += 1;
      }
    }

    if (collections.includes("messages")) {
      const mongoMessages = await mongoDb
        .collection("messages")
        .find({})
        .sort({ createdAt: 1 })
        .toArray();

      for (const m of mongoMessages) {
        const title = String(m.title || "").trim();
        const content = String(m.content || "").trim();
        const authorUsername = String(m.authorUsername || "admin").trim();
        if (!title || !content) continue;

        // Deterministic ID derived from MongoDB ObjectId makes re-running 100% idempotent
        const id = `mongo-${String(m._id)}`;
        const authorId =
          (m.authorId ? mongoIdToSqliteId.get(String(m.authorId)) : null) ||
          existingUsersByName.get(authorUsername.toLowerCase()) ||
          null;
        const createdAt = toIsoString(m.createdAt, new Date().toISOString());

        const res = insertMessage.run(id, title, content, authorId, authorUsername, createdAt);
        if (res.changes > 0) {
          stats.messagesMigrated += 1;
        } else {
          stats.messagesSkippedExisting += 1;
        }
      }
    }

    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw err;
  } finally {
    await client.close();
  }

  return stats;
}

async function main() {
  console.log("==================================================================");
  console.log(" Carbon Labs Migrator: main (MongoDB) -> saas (SQLite + Wisp)");
  console.log("==================================================================");

  const envResult = migrateEnvFile();
  const db = initSqlite();

  try {
    const dbStats = await migrateMongoToSqlite(db);
    // Flush WAL back into main carbon.db file before shutting down
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.close();
    fixDataOwnership();

    console.log("");
    console.log("Migration Summary:");
    console.log(`  Users migrated:           ${dbStats.usersMigrated}`);
    console.log(`  Users skipped (existing): ${dbStats.usersSkippedExisting}`);
    console.log(`  Users skipped (rejected): ${dbStats.usersSkippedRejected}`);
    console.log(`  Announcements migrated:   ${dbStats.messagesMigrated}`);
    console.log(`  Announcements skipped:    ${dbStats.messagesSkippedExisting}`);
    console.log(
      `  .env status:              ${envResult.skipped ? "skipped (not mounted)" : envResult.updated ? "updated" : "already up to date"}`,
    );
    console.log("");
    console.log("Next steps:");
    console.log("  1. Stop legacy containers and start the new saas stack:");
    console.log("       docker compose --profile migrator down --remove-orphans");
    console.log("       docker compose up --build -d");
    console.log("  2. Log in with your existing username & password.");
    console.log("  3. Once verified, you may optionally delete the old mongo_data volume");
    console.log("     and ./volumes folder (left untouched as a safety backup).");
    console.log("==================================================================");
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    console.error("[migrator] Migration failed:", err);
    process.exit(1);
  }
}

main();
