#!/bin/sh
set -eu

APP_PORT_VAL="${APP_PORT:-8000}"
PROXY_PORT_VAL="${PROXY_PORT:-8001}"

if [ -z "${APP_PUBLIC_ORIGIN:-}" ]; then
  export APP_PUBLIC_ORIGIN="http://localhost:${APP_PORT_VAL}"
fi

if [ -z "${PROXY_PUBLIC_ORIGIN:-}" ]; then
  export PROXY_PUBLIC_ORIGIN="http://localhost:${PROXY_PORT_VAL}"
fi

# Strip any trailing slashes for clean CSP and postMessage origin matching
export APP_PUBLIC_ORIGIN="$(printf '%s' "$APP_PUBLIC_ORIGIN" | sed 's:/*$::')"
export PROXY_PUBLIC_ORIGIN="$(printf '%s' "$PROXY_PUBLIC_ORIGIN" | sed 's:/*$::')"

envsubst '${APP_PUBLIC_ORIGIN} ${PROXY_PUBLIC_ORIGIN}' \
  < /etc/nginx/carbon.conf.template \
  > /etc/nginx/conf.d/default.conf
