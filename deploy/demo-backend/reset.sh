#!/bin/bash
set -euo pipefail
# The only database reset may drop.
readonly DEMO_DB=vendurepos_demo
# The pristine copy used to restore the demo.
readonly GOLDEN_DB=vendurepos_demo_golden
# The demo Postgres's hostname on the Coolify network; the desk changes this line if Coolify names it differently.
readonly DEMO_HOST=vpdemo-postgres
# The only other non-template database allowed on this server.
readonly ADMIN_DB=postgres

[[ ${VENDURE_DB_NAME:-} == "$DEMO_DB" ]] || { echo "reset: VENDURE_DB_NAME must be $DEMO_DB" >&2; exit 2; }
[[ ${VENDURE_DB_HOST:-} == "$DEMO_HOST" ]] || { echo "reset: VENDURE_DB_HOST must be $DEMO_HOST" >&2; exit 2; }
[[ -z ${DATABASE_URL:-} ]] || { echo 'reset: DATABASE_URL is set; this script reads only VENDURE_DB_*' >&2; exit 2; }
unset PGHOSTADDR PGSERVICE
export PGHOST="$VENDURE_DB_HOST" PGPORT="$VENDURE_DB_PORT" PGUSER="$VENDURE_DB_USERNAME" PGPASSWORD="$VENDURE_DB_PASSWORD" PGDATABASE="$ADMIN_DB"

guard_server() {
  databases=$(psql -X --csv -t -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c 'select datname from pg_database where not datistemplate')
  while IFS= read -r name; do
    case "$name" in
      "$ADMIN_DB"|"$DEMO_DB"|"$GOLDEN_DB") ;;
      *) echo "reset: $DEMO_HOST holds $name; this is not the demo server" >&2; exit 2 ;;
    esac
  done <<< "$databases"
  grep -Fxq "$GOLDEN_DB" <<< "$databases" || { echo 'reset: no golden copy' >&2; exit 2; }
}
guard_server
psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "DROP DATABASE $DEMO_DB WITH (FORCE)"
psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "CREATE DATABASE $DEMO_DB TEMPLATE $GOLDEN_DB"
if [[ ${DEMO_RESET_NO_RESTART:-} != 1 ]]; then
  echo 'reset: restored the golden copy; restarting the server on the fresh database'
  kill -TERM 1
fi
