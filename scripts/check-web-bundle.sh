#!/usr/bin/env bash
# Checks the web export for the licence token, private keys and source maps, and
# that the JavaScript index.html loads up front is within a limit.
# Never prints a match or the token.
# Usage: bash scripts/check-web-bundle.sh <dist>
set -euo pipefail
# Bytes (uncompressed) of every script the built index.html loads, added up.
# Measured on 2026-12-29: 4,245,722 B (demo and plain build). A PR which raises this says
# why; first try to load the new code after the first screen.
MAX_UPFRONT_JS_BYTES=4340000
dist=${1:-}
if [[ ! -d "$dist" ]]; then
  echo "check-web-bundle: no export at $dist" >&2
  exit 2
fi
failed=0
if [[ -n ${RXDB_PREMIUM:-} ]]; then
  if grep -rqF -- "$RXDB_PREMIUM" "$dist"; then
    echo 'check-web-bundle: the RxDB Premium licence token is in the web export' >&2
    failed=1
  fi
else
  echo 'check-web-bundle: RXDB_PREMIUM not set; licence-token check skipped'
fi
if grep -rqE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----' "$dist"; then
  echo 'check-web-bundle: a private key is in the web export' >&2
  failed=1
fi
if [[ -n $(find "$dist" -name '*.map' -print -quit) ]]; then
  echo 'check-web-bundle: source maps are in the web export' >&2
  failed=1
fi
if [[ ! -f "$dist/index.html" ]]; then
  echo 'check-web-bundle: no index.html in the web export; cannot measure the up-front JavaScript' >&2
  failed=1
else
  # One line per script src: join lines, take the script tags, then their attributes.
  srcs=$(export LC_ALL=C
    tr '\n\r\t' '   ' < "$dist/index.html" |
      grep -aoiE "<script[[:space:]]([^>\"']|\"[^\"]*\"|'[^']*')*>" |
      grep -aoE "[^[:space:]\"'=>]+[[:space:]]*=[[:space:]]*(\"[^\"]*\"|'[^']*'|[^[:space:]\"'>]+)" |
      sed -nE "s/^[sS][rR][cC][[:space:]]*=[[:space:]]*//p" |
      sed -E "s/^[\"']//; s/[\"']\$//; s/[?#].*//" | sort -u) || true
  if [[ -z $srcs ]]; then
    echo 'check-web-bundle: index.html loads no script; cannot measure the up-front JavaScript' >&2
    failed=1
  else
    sum=0
    measured=1
    while IFS= read -r src; do
      file="$dist/${src#/}"
      case $src in *:* | //* | ../* | */../*) file='' ;; esac
      if [[ ! -f $file ]]; then
        if [[ -n ${RXDB_PREMIUM:-} ]]; then src=${src//"$RXDB_PREMIUM"/[token]}; fi
        echo "check-web-bundle: index.html loads $src, which is not in the web export" >&2
        failed=1
        measured=0
        continue
      fi
      bytes=$(wc -c < "$file")
      sum=$((sum + bytes))
    done <<< "$srcs"
    if (( sum > MAX_UPFRONT_JS_BYTES )); then
      echo "check-web-bundle: index.html loads $sum B of JavaScript up front, over the limit of $MAX_UPFRONT_JS_BYTES B (MAX_UPFRONT_JS_BYTES)" >&2
      failed=1
    elif (( measured )); then
      echo "check-web-bundle: up-front JavaScript $sum B of $MAX_UPFRONT_JS_BYTES B"
    fi
  fi
fi
if (( failed )); then exit 1; fi
echo 'check-web-bundle: ok'
exit 0
