#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ $# != 0 ]]; then
  echo 'Usage: bash scripts/stripe-live-e2e.sh' >&2
  exit 2
fi
if [[ ! ${STRIPE_TEST_SECRET_KEY:-} =~ ^sk_test_[A-Za-z0-9]+$ ]]; then
  echo 'STRIPE_TEST_SECRET_KEY is missing or not a test-mode key' >&2
  exit 3
fi
if [[ ! -x node_modules/.bin/vitest ]]; then
  echo 'run npm ci in packages/vendure-plugin first' >&2
  exit 5
fi

running=''
if [[ -f .test-stack.env ]]; then
  project=$(sed -n 's/^PLUGIN_TEST_PROJECT=//p' .test-stack.env)
  if [[ -n $project ]]; then
    running=$(docker compose -p "$project" ps -q)
  fi
fi
if [[ -z $running ]]; then
  trap 'bash scripts/test-stack.sh down' EXIT
  bash scripts/test-stack.sh up
fi
plugin=0 app=0
"$HOME/.claude/bin/test-slot-run" --wait 600 npx vitest run test/stripe-live.e2e.ts --maxWorkers=1 || plugin=$?
echo "stripe-live: plugin $plugin"
if [[ -z $running ]]; then
  bash scripts/test-stack.sh down
  trap - EXIT
fi
E2E_SPECS=e2e/terminal.spec.ts "$HOME/.claude/bin/test-slot-run" --wait 600 bash ../../scripts/e2e.sh || app=$?
echo "stripe-live: app $app"
(( plugin == 0 && app == 0 ))
