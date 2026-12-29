#!/usr/bin/env bash
# shellcheck disable=SC2329  # the case_* functions are run by name below
# Tests the real bundle checker against temporary exports without printing findings.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export RXDB_PREMIUM=test-token-123
mkdir "$root/clean" "$root/token" "$root/key" "$root/map"
for d in clean token key map; do
  : > "$root/$d/bundle.js"
  printf '%s\n' '<html><script src="/bundle.js" defer></script></html>' > "$root/$d/index.html"
done
printf '%s\n' 'var k="test-token-123";' > "$root/token/bundle.js"
printf '%s\n' '-----BEGIN PRIVATE KEY-----' > "$root/key/key.pem"
: > "$root/map/app.js.map"
limit=$(sed -n 's/^MAX_UPFRONT_JS_BYTES=\([0-9]*\).*/\1/p' "$here/check-web-bundle.sh")

# fixture <name> <index.html body> [<file> <bytes>]...
fixture() {
  local dir="$root/$1"
  mkdir "$dir"
  printf '<html>%s</html>\n' "$2" > "$dir/index.html"
  shift 2
  while (( $# )); do head -c "$2" /dev/zero > "$dir/$1"; shift 2; done
}
# fails <name> <text>: the checker exits 1 and prints the text.
fails() {
  local status=0
  bash "$here/check-web-bundle.sh" "$root/$1" > "$root/out" 2>&1 || status=$?
  [[ $status == 1 ]] && grep -qF -- "$2" "$root/out"
}

case_clean() {
  bash "$here/check-web-bundle.sh" "$root/clean" > "$root/out" 2>&1
}
case_token() {
  local status=0
  bash "$here/check-web-bundle.sh" "$root/token" > "$root/out" 2>&1 || status=$?
  [[ $status == 1 ]] && grep -q 'licence token' "$root/out" &&
    ! grep -qF 'test-token-123' "$root/out"
}
case_skipped() {
  env -u RXDB_PREMIUM bash "$here/check-web-bundle.sh" "$root/token" > "$root/out" 2>&1 &&
    grep -q 'licence-token check skipped' "$root/out"
}
case_key() {
  local status=0
  bash "$here/check-web-bundle.sh" "$root/key" > "$root/out" 2>&1 || status=$?
  [[ $status == 1 ]] && grep -q 'private key' "$root/out"
}
case_map() {
  local status=0
  bash "$here/check-web-bundle.sh" "$root/map" > "$root/out" 2>&1 || status=$?
  [[ $status == 1 ]] && grep -q 'source maps' "$root/out"
}
case_missing() {
  local status=0
  bash "$here/check-web-bundle.sh" "$root/missing" > "$root/out" 2>&1 || status=$?
  [[ $status == 2 ]]
}
case_under() {
  # Quotes, attribute order, a tag over two lines, a query, a hash, a repeat; data-src is no src.
  fixture under "<script src=\"/a.js?v=1\" defer></script><script defer src='/b.js#x'></script><script
    type=\"module\" src=\"/c.js\"></script><script data-src=\"/no.js\" src=\"/a.js\"></script>" \
    a.js 100 b.js 20 c.js 3
  bash "$here/check-web-bundle.sh" "$root/under" > "$root/out" 2> /dev/null &&
    grep -qxF "check-web-bundle: up-front JavaScript 123 B of $limit B" "$root/out" &&
    grep -qxF 'check-web-bundle: ok' "$root/out"
}
case_over() {
  local half=$((limit / 2 + 1))
  fixture over '<script src="/a.js"></script><script src="/b.js"></script>' a.js "$half" b.js "$half"
  fails over 'over the limit' && grep -qF "loads $((half * 2)) B" "$root/out"
}
case_exact() {
  fixture exact '<script src="/a.js"></script><script src="/b.js"></script>' a.js "$((limit - 1))" b.js 1
  bash "$here/check-web-bundle.sh" "$root/exact" > "$root/out" 2>&1
}
case_lazy() {
  fixture lazy '<script src="/a.js"></script>' a.js 7 lazy.js "$((limit + 1))"
  bash "$here/check-web-bundle.sh" "$root/lazy" > "$root/out" 2>&1 &&
    grep -qF 'up-front JavaScript 7 B' "$root/out"
}
case_noindex() {
  mkdir "$root/noindex"
  fails noindex 'no index.html in the web export'
}
case_noscript() {
  fixture noscript '<script>var a = 1;</script>' a.js 1
  fails noscript 'index.html loads no script'
}
case_notindist() {
  local src
  fixture notindist '<script src="/a.js"></script><script src="/test-token-123.js"></script>' a.js 1
  fails notindist 'which is not in the web export' && ! grep -qF 'test-token-123' "$root/out" &&
    ! grep -qF 'up-front JavaScript' "$root/out" || return 1
  for src in /gone.js //a.js https://cdn.example/a.js; do
    printf '<script src="%s"></script>\n' "$src" > "$root/notindist/index.html"
    fails notindist "index.html loads $src, which is not in the web export" || return 1
  done
}

failed=0
for c in 'clean export passes:case_clean' 'token found, never printed:case_token' \
  'token check skipped without the variable:case_skipped' 'private key found:case_key' \
  'source map found:case_map' 'missing export:case_missing' \
  'under the limit passes, sum printed:case_under' 'two scripts together over the limit:case_over' \
  'exactly at the limit passes:case_exact' 'script not loaded up front not counted:case_lazy' \
  'no index.html:case_noindex' 'no script in index.html:case_noscript' \
  'script not in the export, token never printed:case_notindist'; do
  if "${c##*:}"; then echo "ok - ${c%:*}"; else echo "not ok - ${c%:*}"; failed=1; fi
done
exit "$failed"
