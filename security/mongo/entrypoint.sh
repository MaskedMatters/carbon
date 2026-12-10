#!/usr/bin/env bash
set -euo pipefail

# Seamless zero-data-loss upgrade from unauthenticated mongo_data volumes:
# When an existing /data/db already exists from an earlier Carbon Labs deployment,
# the official mongo:7 entrypoint skips MONGO_INITDB_ROOT_* user creation while still
# starting mongod with --auth, which would lock out the backend.
# This wrapper checks existing initialized databases on localhost-only port 27018 first,
# ensures the configured root user exists (preserving all existing collections), and then
# hands off to the official entrypoint with authentication enforced.

if [ -n "${MONGO_INITDB_ROOT_USERNAME:-}" ] && [ -n "${MONGO_INITDB_ROOT_PASSWORD:-}" ] && [ -f "/data/db/WiredTiger" ]; then
  echo "[carbon-mongo] Existing database detected. Ensuring authentication user is provisioned..."

  run_as_mongo() {
    if [ "$(id -u)" = "0" ]; then
      gosu mongodb "$@"
    else
      "$@"
    fi
  }

  # Ensure data dir ownership if upgrading from an older container
  if [ "$(id -u)" = "0" ]; then
    chown -R mongodb:mongodb /data/db
  fi

  # Start temporary localhost-only mongod without auth on port 27018 (unreachable externally)
  run_as_mongo mongod \
    --dbpath /data/db \
    --bind_ip 127.0.0.1 \
    --port 27018 \
    --noauth \
    --fork \
    --logpath /tmp/mongo-upgrade.log

  cleanup_temp() {
    run_as_mongo mongod --dbpath /data/db --shutdown >/dev/null 2>&1 || true
    rm -f /tmp/mongo-upgrade.log
  }
  trap cleanup_temp EXIT

  # Wait until temporary instance is ready
  for _ in $(seq 1 30); do
    if mongosh --quiet --host 127.0.0.1 --port 27018 --eval "db.adminCommand('ping').ok" >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done

  # Create root user if missing, or update password to match .env if already present
  mongosh --quiet --host 127.0.0.1 --port 27018 admin <<'EOF'
const rootUser = process.env.MONGO_INITDB_ROOT_USERNAME;
const rootPwd = process.env.MONGO_INITDB_ROOT_PASSWORD;
const existing = db.getUser(rootUser);
if (!existing) {
  print(`[carbon-mongo] Creating root admin user '${rootUser}' on existing database...`);
  db.createUser({
    user: rootUser,
    pwd: rootPwd,
    roles: [{ role: "root", db: "admin" }],
  });
  print("[carbon-mongo] Root user created successfully. Existing data preserved.");
} else {
  print(`[carbon-mongo] Root admin user '${rootUser}' already exists; syncing credentials...`);
  db.updateUser(rootUser, { pwd: rootPwd });
}
EOF

  cleanup_temp
  trap - EXIT
  echo "[carbon-mongo] Authentication migration check complete. Starting mongod with --auth..."
fi

exec /usr/local/bin/docker-entrypoint.sh "$@"
