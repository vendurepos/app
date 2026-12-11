#!/bin/bash
set -euo pipefail
# The hosted demo store's database.
readonly DEMO_DB=vendurepos_demo
# The pristine copy against which reset order counts are checked.
readonly GOLDEN_DB=vendurepos_demo_golden
# Coolify's hostname for the vpdemo-postgres resource (its uuid; ADR 0013). Recreating that resource changes it.
readonly DEMO_HOST=jo4egtgpi9ee9bp3eradpr9t
# The only other non-template database allowed on this server.
readonly ADMIN_DB=postgres

image=${1:?usage: smoke.sh <image>}
network=vpdemo-smoke
postgres=vpdemo-smoke-postgres
backend=vpdemo-smoke-backend
port=${SMOKE_PORT:-3990}
password=$(openssl rand -hex 12)
admin_password=$(openssl rand -hex 24)
tester_password=$(openssl rand -hex 12)
cookie_secret=$(openssl rand -hex 24)

docker network create "$network" >/dev/null
trap 'docker rm -fv "$backend" "$postgres" >/dev/null || true; docker network rm "$network" >/dev/null' EXIT
docker run -d --name "$postgres" --network "$network" --network-alias "$DEMO_HOST" \
  -e POSTGRES_USER=vendure -e POSTGRES_DB="$ADMIN_DB" -e POSTGRES_PASSWORD="$password" postgres:16-alpine
deadline=$((SECONDS + 60))
until docker exec "$postgres" pg_isready -q -t 1 -h 127.0.0.1 -U vendure -d "$ADMIN_DB"; do
  (( SECONDS < deadline )) || { echo 'smoke: Postgres readiness timed out' >&2; exit 1; }
  sleep 1
done
docker run -d --name "$backend" --network "$network" --restart always -p "127.0.0.1:$port:3000" \
  -e VENDURE_SUPERADMIN_USERNAME=demo-admin -e VENDURE_SUPERADMIN_PASSWORD="$admin_password" \
  -e VENDURE_DEMO_TESTER_USERNAME=demo-tester@vendurepos.invalid -e VENDURE_DEMO_TESTER_PASSWORD="$tester_password" \
  -e VENDURE_DB_USERNAME=vendure -e VENDURE_DB_PASSWORD="$password" -e VENDURE_COOKIE_SECRET="$cookie_secret" \
  -e VENDURE_API_DEBUG=false -e VENDURE_CORS_ORIGINS=https://app.vendurepos.com "$image"

wait_api() {
  local deadline=$((SECONDS + $1))
  while (( SECONDS < deadline )); do
    if [[ $(docker inspect -f '{{.RestartCount}}' "$backend") -ge $2 ]] &&
      curl -fs --max-time 2 -H 'content-type: application/json' --data '{"query":"{ __typename }"}' \
        "http://127.0.0.1:$port/shop-api" | grep -Eq '"__typename"[[:space:]]*:[[:space:]]*"Query"'; then return; fi
    sleep 1
  done
  docker logs --tail 80 "$backend" 2>&1 | sed -e "s/$password/[redacted]/g" -e "s/$admin_password/[redacted]/g" -e "s/$tester_password/[redacted]/g" -e "s/$cookie_secret/[redacted]/g" >&2
  exit 1
}
wait_api 300 0
docker exec "$backend" npm run --silent seed:check
docker exec "$backend" npm run --silent smoke:check
docker exec "$backend" npm run --silent hosted:check
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' "$postgres" "$backend" | tee -a "${SMOKE_STATS_FILE:-/dev/null}"

order_count() {
  docker exec "$postgres" psql -U vendure -d "$1" -tAc 'select count(*) from "order"'
}
orders=$(order_count "$DEMO_DB")
(( orders > 0 ))
restarts=$(docker inspect -f '{{.RestartCount}}' "$backend")
docker exec "$backend" /app/deploy/demo-backend/reset.sh
wait_api 120 "$((restarts + 1))"
orders=$(order_count "$DEMO_DB")
golden_orders=$(order_count "$GOLDEN_DB")
[[ $orders == "$golden_orders" ]]
docker exec "$backend" npm run --silent smoke:check
docker exec "$backend" npm run --silent hosted:check

status=0
docker exec -e VENDURE_DB_NAME=vendure "$backend" /app/deploy/demo-backend/reset.sh || status=$?
[[ $status == 2 ]]
exists=$(docker exec "$postgres" psql -U vendure -d "$ADMIN_DB" -tAc "select 1 from pg_database where datname = '$DEMO_DB'")
[[ $exists == 1 ]]

docker stop "$backend" >/dev/null
docker exec "$postgres" psql -U vendure -d "$ADMIN_DB" -c "DROP DATABASE $GOLDEN_DB"
docker start "$backend" >/dev/null
deadline=$((SECONDS + 90))
until docker logs "$backend" 2>&1 | grep -F 'seeded but has no golden copy' >/dev/null; do
  if (( SECONDS >= deadline )); then
    docker logs --tail 40 "$backend" 2>&1 | sed -e "s/$password/[redacted]/g" -e "s/$admin_password/[redacted]/g" -e "s/$tester_password/[redacted]/g" -e "s/$cookie_secret/[redacted]/g" >&2
    exit 1
  fi
  sleep 1
done
if curl -fs --max-time 2 -H 'content-type: application/json' --data '{"query":"{ __typename }"}' \
  "http://127.0.0.1:$port/shop-api" | grep -Eq '"__typename"[[:space:]]*:[[:space:]]*"Query"'; then
  echo 'smoke: a half-seeded store started' >&2
  exit 1
fi
echo 'demo-backend smoke: ok'
