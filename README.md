# Carbon Labs

> Self-hosted private Chromium desktop workspaces with strict network isolation, persistent per-user volume storage, role-based administration, sign-up approvals, and live telemetry.

Carbon Labs is packaged as a hardened multi-container Docker Compose application designed to be safely self-hosted on a home network.

---

## Hardened Security Architecture

```text
                       [ Host / User Browser ]
                                  │
                                  ▼ (Port 8000 / FRONTEND_PORT)
                    [ Frontend: Nginx (carbon-edge) ]
                    - Security headers (CSP, X-Frame-Options, nosniff)
                    - Per-IP rate limiting + request body size caps
                                  │
                                  ▼
               [ Backend: Non-Root Express API ] (carbon-edge IP only)
               - CSRF + Origin/CSWSH protection + rate limiting
               - Strips carbon.sid cookies before proxying to Chromium
               - Per-session random Basic Auth to Chromium UI
                                  │
        ┌─────────────────────────┼─────────────────────────┐
        ▼ (carbon-core: internal) ▼ (carbon-core: internal) ▼ (carbon-user-<uuid>: internal)
 [ MongoDB Server ]    [ Docker Socket Proxy ]     [ User Chromium Container ]
 - SCRAM Auth Enabled  - Blocks EXEC/BUILD/VOLUMES - Isolated per-user internal net
 - Zero WAN/User route - No root socket in backend - Zero route to LAN or other users
                                                   - Dropped caps + CPU/RAM/PID limits
                                                   - Read-only Chromium Managed Policy
                                                             │
                                                             ▼ (HTTP/HTTPS Proxy ONLY)
                                                [ Egress Firewall Proxy (Squid) ]
                                                - Blocks ALL RFC1918 / LAN / Loopback / IPv6-local
                                                - Ports 80 & 443 ONLY (blocks SMTP/SSH/P2P/BitTorrent)
                                                - Cloudflare Family DNS (1.1.1.3 / 1.0.0.3)
                                                - Blocks .torrent / .onion / DoH bypass / tunnels
                                                - Per-container connection & bandwidth throttling
                                                             │
                                                             ▼
                                                    [ Public Internet ]
```

---

## Quick Start (Docker Compose)

### 1. Configure `.env`

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Generate a secure `SESSION_SECRET` (minimum 32 characters) and `MONGO_ROOT_PASSWORD`:

```bash
openssl rand -hex 32
openssl rand -hex 24
```

Paste the values into `SESSION_SECRET=` and `MONGO_ROOT_PASSWORD=` in `.env`.

> [!NOTE]
> **Upgrading from an earlier Carbon Labs deployment (zero data loss):**
> You do **NOT** need to wipe `mongo_data` or `./volumes`. Simply add `MONGO_ROOT_PASSWORD=<random-secret>` to your existing `.env` (keep your existing `SESSION_SECRET`, ensuring it is at least 32 characters) and run `docker compose up --build -d`:
> - `carbon-mongo` automatically detects your existing database, provisions the SCRAM root user without touching your existing `users`/`messages`/`sessions`, and enables `--auth`.
> - `carbon-volumes-init` automatically fixes `./volumes` ownership to UID `1000:1000` for the non-root backend.
> - `carbon-backend` automatically normalizes any legacy user records and gracefully recycles any pre-existing unisolated Chromium containers while preserving every user's `./volumes/<uuid>` browser profile.

Ensure the `volumes/` directory exists and is writable by UID `1000` (matching the non-root `node` backend and Chromium container):

```bash
mkdir -p volumes
```

### 2. Launch the Stack

Build and start all services in detached mode:

```bash
docker compose up --build -d
```

### 3. Access the Application

Open your browser to:

```text
http://localhost:8000
```

*(Or whichever port you set for `FRONTEND_PORT`)*.

1. **Initial Setup**: Complete the `/onboarding` screen to create the primary **Super Admin** account.
2. **Dashboard**: Access your isolated browser container, real-time message board, user management, sign-up approvals, and live Docker telemetry.

---

## Managing the Stack

```bash
# View combined logs
docker compose logs -f

# View logs for a specific service (e.g., backend or egress-proxy)
docker compose logs -f backend
docker compose logs -f egress-proxy

# Stop the application (gracefully saves and deletes active browser containers)
docker compose down

# Stop the application and purge database data
docker compose down -v
```

---

## Docker Statistics Tab

The Administrator **Docker Stats** tab monitors the Carbon Labs core & security stack alongside active user browsers:
- **`carbon-frontend`**: Web client & hardened Nginx reverse proxy
- **`carbon-backend`**: Non-root Node.js API & container lifecycle manager
- **`carbon-mongo`**: Authenticated MongoDB document database
- **`carbon-socket-proxy`**: Restricted Docker API proxy
- **`carbon-egress-proxy`**: Hardened Squid outbound firewall proxy
- **`chromium-<userUUID>`**: Active user Chromium desktops (deleted cleanly on stop; data persists in volume)
- **`volumes/<userUUID>`**: Persistent per-user browser volumes on disk

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `SESSION_SECRET` | *(Required)* | Random secret (min 32 chars) used to sign session cookies |
| `MONGO_ROOT_USER` | `carbon` | MongoDB root username |
| `MONGO_ROOT_PASSWORD` | *(Required)* | MongoDB root password for SCRAM authentication |
| `FRONTEND_PORT` | `8000` | Exposed public port for the web interface |
| `DOCKER_SOCKET_PATH` | `/var/run/docker.sock` | Path to host Docker socket (mounted only into `socket-proxy`) |
| `HOST_VOLUMES_DIR` | `./volumes` | Host path for user volume bind mounts |
| `TRUST_PROXY` | `1` | Trusted proxy hops (`1` for built-in Nginx, `2` if behind Cloudflare/Caddy/Traefik) |
| `FORCE_SECURE_COOKIES` | `false` | Set `true` when serving Carbon Labs over HTTPS |
| `CHROMIUM_IMAGE` | `lscr.io/linuxserver/chromium:latest` | Chromium container image |
| `CONTAINER_MEMORY_MB` | `2048` | Memory & swap cap (MB) per user Chromium container |
| `CONTAINER_CPUS` | `2` | CPU core quota per user Chromium container |
| `CONTAINER_PIDS_LIMIT` | `512` | Max process count (fork-bomb protection) per Chromium container |
| `CONTAINER_IDLE_TIMEOUT_MINUTES` | `30` | Auto-stop & remove idle containers after N minutes (`0` disables) |
| `MAX_ACTIVE_CONTAINERS` | `15` | Maximum concurrent active user browser containers |
| `TZ` | `UTC` | Timezone configured inside containers |
