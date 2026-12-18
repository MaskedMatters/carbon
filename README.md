# Carbon Labs (`saas`)

> Self-hosted private web browser powered by an isolated **Scramjet 2.1 + Scramjet Controller + Epoxy 3.0 + hardened Wisp** Service Worker proxy, backed by SQLite and a hardened Squid egress firewall.

Carbon Labs renders websites natively inside the user's browser (zero VNC, zero per-user Chromium Docker containers) while tunneling encrypted web traffic through your server with strict home-network and residential-IP protections.

---

## Security Architecture

```text
                       [ User Browser ]
                              │
        ┌─────────────────────┴─────────────────────┐
        ▼ (Origin A: APP_PORT / app.domain)         ▼ (Origin B: PROXY_PORT / browse.domain)
  [ Nginx: App & API ]                       [ Nginx: Scramjet Sandbox & Wisp ]
  - Holds HttpOnly carbon.sid cookie         - Strictly cross-origin (NO /api, NO carbon.sid)
  - Strict CSP + rate limits                 - CSP frame-ancestors restricted to Origin A
        │                                    - Serves Scramjet 2.1 SW, Controller, Epoxy WASM
        ▼ (carbon-app-internal: internal)           │
  [ carbon-api (Node 22 + SQLite) ]                 ▼ (carbon-app-internal: internal)
  - Zero internet access                     [ carbon-wisp (Hardened Wisp v1 Gateway) ]
  - Zero Docker socket                       - HMAC-signed short-lived per-user ticket auth
  - Auth, approvals, announcements           - CSWSH Origin check + per-user rate/BW caps
  - Mints short-lived Wisp tickets           - TCP 80 & 443 ONLY · UDP blocked · Raw IPs blocked
        │                                    - Local TLDs, DoH, tunnels & trackers blocked
        └──── (carbon-core: internal) ───────┘      │
                                                    ▼ (carbon-wisp-internal: internal)
                                             [ carbon-egress-proxy (Hardened Squid) ]
                                             - HTTP CONNECT to ports 80 & 443 ONLY
                                             - Cloudflare Family DNS (1.1.1.3 / 1.0.0.3)
                                             - Blocks ALL RFC1918 / LAN / Loopback / CGNAT / IPv6-local
                                             - Aggregate bandwidth ceiling (delay_pools)
                                                    │
                                                    ▼ (carbon-egress-net)
                                            [ Public WWW (80 / 443) ]
```

---

## Quick Start (Docker Compose)

### 1. Configure `.env`

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Generate three distinct random secrets (minimum 32 characters each):

```bash
openssl rand -hex 32
openssl rand -hex 32
openssl rand -hex 32
```

Paste them into `SESSION_SECRET=`, `WISP_TOKEN_SECRET=`, and `INTERNAL_API_SECRET=` in `.env`. All optional variables can be left blank to use their documented defaults (including exposed ports `APP_PORT` / `PROXY_PORT` and `DEFAULT_SEARCH_ENGINE`).

### 2. Launch the Stack

```bash
docker compose up --build -d
```

### 3. Access Carbon Labs

* **Local testing:** Open `http://localhost:8000` (or your configured `APP_PORT`). Origin B automatically runs on `http://localhost:8001` (or your configured `PROXY_PORT`).
* **Production / Domain hosting:** Because browsers require a **Secure Context (`https://`)** for Service Workers on non-localhost origins, put both origins behind HTTPS (e.g., Caddy, Cloudflare Tunnel, Traefik, or Nginx Proxy Manager) and set:
  ```env
  APP_PUBLIC_ORIGIN=https://app.yourdomain.com
  PROXY_PUBLIC_ORIGIN=https://browse.yourdomain.com
  TRUST_PROXY=2
  FORCE_SECURE_COOKIES=true
  ```

---

## Upgrading from `main` (Docker + MongoDB) to `saas`

If your server is currently running the `main` branch (MongoDB + Chromium containers), use the built-in **`migrator`** Docker Compose profile to migrate your existing users, password hashes, pending signups, announcements, and `.env` file automatically with zero data loss:

```bash
# 1. Stop the old main-branch containers (keep volumes intact!)
docker compose down

# 2. Switch to the saas branch
git fetch origin
git checkout saas
git pull

# 3. Run the one-shot migrator profile (migrates .env + MongoDB -> SQLite)
docker compose --profile migrator run --rm --build migrator

# 4. Clean up temporary migrator & legacy containers, then launch the saas stack
docker compose --profile migrator down --remove-orphans
docker compose up --build -d
```

What the `migrator` profile does safely and idempotently:
* Reads your existing `mongo_data` volume (without modifying or deleting it) and copies all approved/pending users, bcrypt password hashes, roles, and Message Board announcements into the new `carbon_data` SQLite volume.
* Updates your `.env` in place: preserves `SESSION_SECRET`, maps legacy `FRONTEND_PORT` to `APP_PORT` if needed, and generates cryptographically random `WISP_TOKEN_SECRET` and `INTERNAL_API_SECRET` values if missing.
* Leaves your old `mongo_data` volume and `./volumes/` folder untouched as a backup until you verify everything works and choose to remove them.

---

## Managing the Stack

```bash
# View live logs across all 4 containers
docker compose logs -f

# Inspect blocked connection attempts on the Wisp gateway or Squid firewall
docker compose logs -f wisp egress-proxy

# Stop the stack (preserves SQLite database in carbon_data volume)
docker compose down

# Stop and wipe all database data
docker compose down -v
```
