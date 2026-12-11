#!/bin/bash
# pnpm e2e:hosted-store (hosted demo item 4, ADR 0013) runs e2e/hosted-store.spec.ts
# by hand after an app or demo-backend deploy. It takes the tester login from the
# environment (~/agent/private/vendurepos-demo.md) and is never run in CI.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -z "${E2E_HOSTED_USERNAME:-}" || -z "${E2E_HOSTED_PASSWORD:-}" ]]; then
  echo 'e2e-hosted-store: E2E_HOSTED_USERNAME and E2E_HOSTED_PASSWORD must be set' >&2
  exit 2
fi

for arg in "$@"; do
  case "$arg" in
    --trace*|--debug|--ui|--headed)
      echo 'e2e-hosted-store: --trace, --debug, --ui and --headed are refused; they can record the tester login' >&2
      exit 2
      ;;
  esac
done

(
  cd apps/pos
  out=$(mktemp -d "${TMPDIR:-/tmp}/e2e-hosted-store.XXXXXXXX")
  trap 'rm -rf "$out"' EXIT
  E2E_HOSTED_STORE=1 E2E_BASE_URL="${E2E_BASE_URL:-https://app.vendurepos.com}" E2E_HOSTED_STORE_URL="${E2E_HOSTED_STORE_URL:-https://demo-api.vendurepos.com}" pnpm exec playwright test --output "$out" "$@"
)
