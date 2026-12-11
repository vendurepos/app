#!/bin/bash
set -euo pipefail
# The hosted demo store's database.
readonly DEMO_DB=vendurepos_demo
# The pristine copy of the seeded store.
readonly GOLDEN_DB=vendurepos_demo_golden
# The demo Postgres's hostname on the Coolify network; the desk changes this line if Coolify names it differently.
readonly DEMO_HOST=vpdemo-postgres
# The only other non-template database allowed on this server.
readonly ADMIN_DB=postgres

[[ ${VENDURE_DB_NAME:-} == "$DEMO_DB" ]] || { echo "start: VENDURE_DB_NAME must be $DEMO_DB" >&2; exit 2; }
[[ ${VENDURE_DB_HOST:-} == "$DEMO_HOST" ]] || { echo "start: VENDURE_DB_HOST must be $DEMO_HOST" >&2; exit 2; }
if [[ ${VENDURE_SUPERADMIN_USERNAME:-} =~ ^[[:space:]]*(superadmin)?[[:space:]]*$ ]]; then
  echo 'start: VENDURE_SUPERADMIN_USERNAME must be set and not superadmin' >&2; exit 2
fi
[[ ${VENDURE_DEMO_TESTER_USERNAME:-} =~ [^[:space:]] ]] || { echo 'start: VENDURE_DEMO_TESTER_USERNAME must be set' >&2; exit 2; }
[[ ${VENDURE_DEMO_TESTER_PASSWORD:-} =~ [^[:space:]] ]] || { echo 'start: VENDURE_DEMO_TESTER_PASSWORD must be set' >&2; exit 2; }
unset PGHOSTADDR PGSERVICE
export PGHOST="$VENDURE_DB_HOST" PGPORT="$VENDURE_DB_PORT" PGUSER="$VENDURE_DB_USERNAME" PGPASSWORD="$VENDURE_DB_PASSWORD" PGDATABASE="$ADMIN_DB"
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
}
guard_server
if ! grep -Fxq "$DEMO_DB" <<< "$databases"; then
  psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "CREATE DATABASE $DEMO_DB"
fi
channel=$(psql -X -v ON_ERROR_STOP=1 -d "$DEMO_DB" -tAc "select to_regclass('public.channel')")
if [[ -z $channel ]]; then
  npm run --silent seed
  npm run --silent seed:hosted
  if ! grep -Fxq "$GOLDEN_DB" <<< "$databases"; then
    psql -X -v ON_ERROR_STOP=1 -d "$ADMIN_DB" -c "CREATE DATABASE $GOLDEN_DB TEMPLATE $DEMO_DB"
  fi
else
  stale=$(psql -X -v ON_ERROR_STOP=1 -d "$DEMO_DB" -tAc "select 1 from \"user\" where identifier = 'superadmin' and \"deletedAt\" is null limit 1")
  [[ -z $stale ]] || { echo 'start: the database still has the dev superadmin; reseed it from empty' >&2; exit 2; }
fi
exec node --import tsx src/index.ts
