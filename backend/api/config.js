import "dotenv/config";
import path from "node:path";

function envString(name, fallback = "") {
  const raw = process.env[name];
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function envInt(name, fallback, min = 0) {
  const raw = envString(name, "");
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Invalid integer value for ${name}: "${raw}"`);
  }
  return parsed;
}

function envBool(name, fallback = false) {
  const raw = envString(name, "").toLowerCase();
  if (!raw) return fallback;
  if (raw === "true" || raw === "1" || raw === "yes") return true;
  if (raw === "false" || raw === "0" || raw === "no") return false;
  throw new Error(`Invalid boolean value for ${name}: "${raw}"`);
}

function requireSecret(name, minLength = 32) {
  const value = envString(name, "");
  if (!value || value.length < minLength) {
    throw new Error(
      `Missing or weak required secret ${name}. Set a random secret of at least ${minLength} characters in .env.`,
    );
  }
  return value;
}

const VALID_SEARCH_ENGINES = new Set(["duckduckgo", "google", "startpage", "brave"]);

const defaultSearchEngine = envString("DEFAULT_SEARCH_ENGINE", "duckduckgo").toLowerCase();
if (!VALID_SEARCH_ENGINES.has(defaultSearchEngine)) {
  throw new Error(
    `Invalid DEFAULT_SEARCH_ENGINE "${defaultSearchEngine}". Must be one of: ${[...VALID_SEARCH_ENGINES].join(", ")}`,
  );
}

const appPort = envInt("APP_PORT", 8000, 1);
const proxyPort = envInt("PROXY_PORT", 8001, 1);

const appPublicOrigin = envString("APP_PUBLIC_ORIGIN", `http://localhost:${appPort}`).replace(
  /\/+$/,
  "",
);
const proxyPublicOrigin = envString(
  "PROXY_PUBLIC_ORIGIN",
  `http://localhost:${proxyPort}`,
).replace(/\/+$/, "");

const dataDir = envString("DATA_DIR", "/app/data");

export const config = Object.freeze({
  port: envInt("API_INTERNAL_PORT", 3001, 1),
  trustProxy: envInt("TRUST_PROXY", 1, 0),
  forceSecureCookies: envBool("FORCE_SECURE_COOKIES", appPublicOrigin.startsWith("https://")),
  sessionSecret: requireSecret("SESSION_SECRET", 32),
  wispTokenSecret: requireSecret("WISP_TOKEN_SECRET", 32),
  internalApiSecret: requireSecret("INTERNAL_API_SECRET", 32),
  sessionTtlHours: envInt("SESSION_TTL_HOURS", 24 * 7, 1),
  wispTicketTtlSeconds: envInt("WISP_TICKET_TTL_SECONDS", 300, 60),
  appPort,
  proxyPort,
  appPublicOrigin,
  proxyPublicOrigin,
  defaultSearchEngine,
  dataDir,
  dbPath: path.join(dataDir, "carbon.db"),
  wispInternalUrl: envString("WISP_INTERNAL_URL", "http://wisp:4001").replace(/\/+$/, ""),
});
