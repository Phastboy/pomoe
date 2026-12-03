#!/usr/bin/env bash
# Typecheck plus unit, real-PostgreSQL and loopback tests against a clean cluster.
set -euo pipefail
app=$(cd -- "$(dirname -- "$0")/.." && pwd)
mkdir -p "$app/.data/tmp"
workspace=$(mktemp -d "${TMPDIR:-$app/.data/tmp}/venues-and-stays-test.XXXXXX")
trap 'pg_ctl -D "$workspace/db" -m fast -w stop >/dev/null 2>&1 || true' EXIT
port=${VENUES_TEST_DB_PORT:-55494}
initdb -D "$workspace/db" -A trust --no-locale -E UTF8 > "$workspace/init.log"
if ! pg_ctl -D "$workspace/db" -l "$workspace/postgres.log" -o "-p $port -c unix_socket_directories= -h 127.0.0.1" -w start; then
  cat "$workspace/postgres.log"
  exit 1
fi
database="postgresql://$(id -un)@127.0.0.1:$port/venues_and_stays_test?sslmode=disable"
export DATABASE_URL="$database"
dbmate --url "$DATABASE_URL" --migrations-dir "$app/db/migrations" --no-dump-schema up
cd "$app"
bun --no-env-file check
bun --no-env-file scripts/seed.ts
VENUES_TEST_DATABASE_URL="$DATABASE_URL" bun --no-env-file test ./test/
