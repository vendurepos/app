#!/bin/bash
set -euo pipefail
# The only database reset may drop.
readonly DEMO_DB=vendurepos_demo
# The pristine copy used to restore the demo.
readonly GOLDEN_DB=vendurepos_demo_golden
# packages/vendure-plugin/src/service/store-epoch.service.ts mints a new epoch when this row is missing.
readonly STORE_EPOCH_KEY=tallyPos.storeEpoch
# Coolify's hostname for the vpdemo-postgres resource (its uuid; ADR 0013). Recreating that resource changes it.
readonly DEMO_HOST=jo4egtgpi9ee9bp3eradpr9t
# The only other non-template database allowed on this server.
readonly ADMIN_DB=postgres
# Pause before the one restore retry while dropped database connections finish closing.
readonly RESTORE_RETRY_SECONDS=2

trim() {
  local value=$1
  value=${value#"${value%%[![:space:]]*}"}
  printf '%s' "${value%"${value##*[![:space:]]}"}"
}

restart() {
  [[ ${DEMO_RESET_NO_RESTART:-} != 1 ]] || return 0
  echo "reset: $1"
  kill -TERM 1
}

[[ ${VENDURE_DB_NAME:-} == "$DEMO_DB" ]] || { echo "reset: VENDURE_DB_NAME must be $DEMO_DB" >&2; exit 2; }
[[ ${VENDURE_DB_HOST:-} == "$DEMO_HOST" ]] || { echo "reset: VENDURE_DB_HOST must be $DEMO_HOST" >&2; exit 2; }
[[ -z ${DATABASE_URL:-} ]] || { echo 'reset: DATABASE_URL is set; this script reads only VENDURE_DB_*' >&2; exit 2; }
unset PGHOSTADDR PGSERVICE
PGUSER=$(trim "$VENDURE_DB_USERNAME")
PGPASSWORD=$(trim "$VENDURE_DB_PASSWORD")
export PGHOST="$VENDURE_DB_HOST" PGPORT="$VENDURE_DB_PORT" PGUSER PGPASSWORD PGDATABASE="$ADMIN_DB"

guard_server() {
  databases=$(psql -X --csv -t -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c 'select datname from pg_database where not datistemplate')
  while IFS= read -r name; do
    case "$name" in
      "$ADMIN_DB"|"$DEMO_DB"|"$GOLDEN_DB") ;;
      *) echo "reset: $DEMO_HOST holds $name; this is not the demo server" >&2; exit 2 ;;
    esac
  done <<< "$databases"
  local tables
  tables=$(psql -X -tA -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_toast%'")
  [[ $tables == 0 ]] || { echo "reset: $DEMO_HOST's postgres database holds tables; this is not the demo server" >&2; exit 2; }
  grep -Fxq "$GOLDEN_DB" <<< "$databases" || { echo 'reset: no golden copy' >&2; exit 2; }
}
guard_server
psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "DROP DATABASE $DEMO_DB WITH (FORCE)"
restore() {
  psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "CREATE DATABASE $DEMO_DB TEMPLATE $GOLDEN_DB"
}

if ! restore; then
  sleep "$RESTORE_RETRY_SECONDS" || true
  if ! restore; then
    echo "reset: could not restore $DEMO_DB from $GOLDEN_DB; restarting so start.sh restores it" >&2
    restart 'restarting with the demo database missing'
    exit 1
  fi
fi
if ! psql -X -v ON_ERROR_STOP=1 -d "$DEMO_DB" -c "DELETE FROM settings_store_entry WHERE key = '$STORE_EPOCH_KEY' AND scope = ''"; then
  echo "reset: restored $DEMO_DB but could not delete its store epoch; tills will not refresh until it is deleted" >&2
  restart 'restored the golden copy without deleting the store epoch; restarting the server on the fresh database'
  exit 1
fi
restart 'restored the golden copy; restarting the server on the fresh database'
