#!/usr/bin/env bash
# Launch the operator service against a disposable local PostgreSQL cluster.
set -euo pipefail
app=$(cd -- "$(dirname -- "$0")/.." && pwd)
cd "$app"
workspace="$app/.data/dev"
mkdir -p -m 700 "$workspace"
port=${VENUES_DEV_DB_PORT:-55495}
started=0
if [[ ! -f "$workspace/db/PG_VERSION" ]]; then
  initdb -D "$workspace/db" -A trust --no-locale -E UTF8 > "$workspace/init.log"
fi
if ! pg_ctl -D "$workspace/db" status >/dev/null 2>&1; then
  if ! pg_ctl -D "$workspace/db" -l "$workspace/postgres.log" -o "-p $port -h 127.0.0.1 -c unix_socket_directories=" -w start; then
    cat "$workspace/postgres.log"
    exit 1
  fi
  started=1
fi
if [[ "$started" == "1" ]]; then
  trap 'pg_ctl -D "$workspace/db" -m fast -w stop >/dev/null 2>&1 || true' EXIT
fi

export DATABASE_URL="postgresql://$(id -un)@127.0.0.1:$port/venues_and_stays?sslmode=disable"
export PORT=${VENUES_DEV_HTTP_PORT:-3200}
export PUBLIC_URL="http://localhost:$PORT"
export SERVICE_TOKEN=${SERVICE_TOKEN:-local-sandbox-service-token-0123456789abcdefghijkl}
export HAVEN_SANDBOX_RETURN_URL=${HAVEN_SANDBOX_RETURN_URL:-http://localhost:3101/venues/checkout}
export SEED_PASSWORD=${SEED_PASSWORD:-haven-demo-password}

dbmate --url "$DATABASE_URL" --migrations-dir "$app/db/migrations" --no-dump-schema up
bun --no-env-file scripts/seed.ts

printf '\nVenues & Stays: %s/sign-in\n' "$PUBLIC_URL"
printf 'Operator login: owner@lagos-terrace.test / %s\n' "$SEED_PASSWORD"
printf 'Haven must use VENUES_SERVICE_TOKEN=%s\n\n' "$SERVICE_TOKEN"
bun --no-env-file --watch src/index.ts
