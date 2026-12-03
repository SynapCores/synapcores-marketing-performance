#!/bin/bash
# mktperf dashboard rollups: one refresh call to the local app (run by mktperf-rollups.service
# every 2 minutes, as the app user). The token is created by the app in its state dir; it is
# sent in a header read from a private temp file, never in argv. Quiet on success.
set -u
TOK=${ROLLUP_TOKEN_FILE:-/var/lib/mktperf-app/rollup-refresh.token}
URL=${ROLLUP_REFRESH_URL:-http://127.0.0.1:3015/api/internal/rollups}
if [ ! -r "$TOK" ]; then
  echo "token file $TOK not readable yet (the app creates it at boot); skipping this run"
  exit 0
fi
umask 077
hf=$(mktemp) body=$(mktemp)
trap 'rm -f "$hf" "$body"' EXIT
printf 'x-rollup-token: %s\n' "$(tr -d '\n' < "$TOK")" > "$hf"
code=$(curl -sS --noproxy '*' -m 110 -X POST -H @"$hf" -o "$body" -w '%{http_code}' "$URL" 2>&1)
if [ "$code" = 409 ]; then
  exit 0 # DASHBOARD_ROLLUPS=off in the app: nothing to do
fi
if [ "$code" != 200 ]; then
  echo "refresh failed: HTTP $code $(head -c 300 "$body" | tr -d '\n')"
  exit 1
fi
