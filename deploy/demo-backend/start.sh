#!/bin/bash
set -euo pipefail
# The hosted demo store's database.
readonly DEMO_DB=vendurepos_demo
# The pristine copy of the seeded store.
readonly GOLDEN_DB=vendurepos_demo_golden
# packages/vendure-plugin/src/service/store-epoch.service.ts mints a new epoch when this row is missing.
readonly STORE_EPOCH_KEY=tallyPos.storeEpoch
# Coolify's hostname for the vpdemo-postgres resource (its uuid; ADR 0013). Recreating that resource changes it.
readonly DEMO_HOST=jo4egtgpi9ee9bp3eradpr9t
# The only other non-template database allowed on this server.
readonly ADMIN_DB=postgres

trim() {
  local value=$1
  value=${value#"${value%%[![:space:]]*}"}
  printf '%s' "${value%"${value##*[![:space:]]}"}"
}

[[ ${VENDURE_DB_NAME:-} == "$DEMO_DB" ]] || { echo "start: VENDURE_DB_NAME must be $DEMO_DB" >&2; exit 2; }
[[ ${VENDURE_DB_HOST:-} == "$DEMO_HOST" ]] || { echo "start: VENDURE_DB_HOST must be $DEMO_HOST" >&2; exit 2; }
if [[ ${VENDURE_SUPERADMIN_USERNAME:-} =~ ^[[:space:]]*(superadmin)?[[:space:]]*$ ]]; then
  echo 'start: VENDURE_SUPERADMIN_USERNAME must be set and not superadmin' >&2; exit 2
fi
tester_username=$(trim "${VENDURE_DEMO_TESTER_USERNAME:-}")
tester_password=$(trim "${VENDURE_DEMO_TESTER_PASSWORD:-}")
[[ -n $tester_username ]] || { echo 'start: VENDURE_DEMO_TESTER_USERNAME must be set' >&2; exit 2; }
[[ $tester_username != "$(trim "$VENDURE_SUPERADMIN_USERNAME")" && $tester_username != superadmin ]] || { echo 'start: VENDURE_DEMO_TESTER_USERNAME must not be the superadmin' >&2; exit 2; }
[[ -n $tester_password ]] || { echo 'start: VENDURE_DEMO_TESTER_PASSWORD must be set' >&2; exit 2; }
(( ${#tester_password} >= 12 )) || { echo 'start: VENDURE_DEMO_TESTER_PASSWORD must be at least 12 characters' >&2; exit 2; }
[[ $tester_password != "$tester_username" ]] || { echo 'start: VENDURE_DEMO_TESTER_PASSWORD must not equal the username' >&2; exit 2; }
unset PGHOSTADDR PGSERVICE
PGUSER=$(trim "$VENDURE_DB_USERNAME")
PGPASSWORD=$(trim "$VENDURE_DB_PASSWORD")
export PGHOST="$VENDURE_DB_HOST" PGPORT="$VENDURE_DB_PORT" PGUSER PGPASSWORD PGDATABASE="$ADMIN_DB"
deadline=$((SECONDS + 60))
until pg_isready -q -t 1 -d "$ADMIN_DB"; do
  (( SECONDS < deadline )) || { echo 'start: Postgres readiness timed out' >&2; exit 1; }
  sleep 1
done

guard_server() {
  databases=$(psql -X --csv -t -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c 'select datname from pg_database where not datistemplate')
  while IFS= read -r name; do
    case "$name" in
      "$ADMIN_DB"|"$DEMO_DB"|"$GOLDEN_DB") ;;
      *) echo "start: $DEMO_HOST holds $name; this is not the demo server" >&2; exit 2 ;;
    esac
  done <<< "$databases"
  local tables
  tables=$(psql -X -tA -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_toast%'")
  [[ $tables == 0 ]] || { echo "start: $DEMO_HOST's postgres database holds tables; this is not the demo server" >&2; exit 2; }
}
guard_server
if ! grep -Fxq "$DEMO_DB" <<< "$databases"; then
  if grep -Fxq "$GOLDEN_DB" <<< "$databases"; then
    # A failed reset leaves the demo missing beside its golden copy; restore it rather than reseed.
    psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "CREATE DATABASE $DEMO_DB TEMPLATE $GOLDEN_DB"
    psql -X -v ON_ERROR_STOP=1 -d "$DEMO_DB" -c "DELETE FROM settings_store_entry WHERE key = '$STORE_EPOCH_KEY' AND scope = ''"
  else
    psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "CREATE DATABASE $DEMO_DB"
  fi
fi
channel=$(psql -X -v ON_ERROR_STOP=1 -d "$DEMO_DB" -tAc "select to_regclass('public.channel')")
if [[ -z $channel ]]; then
  npm run --silent seed
  npm run --silent seed:hosted
  if ! grep -Fxq "$GOLDEN_DB" <<< "$databases"; then
    psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "CREATE DATABASE $GOLDEN_DB TEMPLATE $DEMO_DB"
  fi
else
  grep -Fxq "$GOLDEN_DB" <<< "$databases" || { echo 'start: the demo database is seeded but has no golden copy; first boot did not finish, reseed it from empty' >&2; exit 2; }
  stale=$(psql -X -v ON_ERROR_STOP=1 -d "$DEMO_DB" -tAc "select 1 from \"user\" where identifier = 'superadmin' and \"deletedAt\" is null limit 1")
  [[ -z $stale ]] || { echo 'start: the database still has the dev superadmin; drop vendurepos_demo and vendurepos_demo_golden so the next start reseeds from empty' >&2; exit 2; }
fi
exec node --import tsx src/index.ts
