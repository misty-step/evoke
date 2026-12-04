#!/usr/bin/env bash
# Boot the Worker on local D1/R2 with throwaway secrets and exercise the API.
# Usage: npm run smoke   (requires `npm install` for wrangler)
set -euo pipefail
cd "$(dirname "$0")/../worker"

PORT="${PORT:-8787}"
BASE="http://127.0.0.1:$PORT"
TOKEN="smoke-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
SCRY="scry-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
STATE="$(mktemp -d)"
trap 'kill "$PID" 2>/dev/null || true; rm -rf "$STATE"' EXIT

npx wrangler d1 migrations apply evoke-record --local --persist-to "$STATE" >/dev/null
npx wrangler dev --local --test-scheduled --port "$PORT" --ip 127.0.0.1 --persist-to "$STATE" \
  --var "EVOKE_API_TOKEN:$TOKEN" --var "SCRY_WEBHOOK_SECRET:$SCRY" \
  --var "GITHUB_WEBHOOK_SECRET:unused" --var "SENTRY_WEBHOOK_SECRET:unused" >"$STATE/dev.log" 2>&1 &
PID=$!
for _ in $(seq 1 60); do curl -fsS "$BASE/healthz" >/dev/null 2>&1 && break; sleep 0.5; done

pass=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then pass=$((pass + 1)); echo "ok   $1"; else echo "FAIL $1 (expected $2, got $3)"; exit 1; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
auth=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')
fake="ghp_$(printf 'Ab1%.0s' $(seq 1 12))"

check "GET /healthz" 200 "$(code "$BASE/healthz")"
check "POST /v1/runs without token" 401 "$(code -X POST "$BASE/v1/runs" -d '{}')"
check "POST /v1/runs" 201 "$(code "${auth[@]}" -X POST "$BASE/v1/runs" -d "{\"run_id\":\"run_smoke\",\"repo\":\"acme/example\",\"command\":\"echo $fake\",\"exit_code\":0}")"
stored="$(curl -s "${auth[@]}" -X POST "$BASE/v1/sql" -d '{"sql":"SELECT command FROM runs WHERE run_id = '"'"'run_smoke'"'"'"}')"
check "secret scrubbed at the edge" "echo [REDACTED:github_token]" "$(printf '%s' "$stored" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).rows[0][0]')"
check "FTS5 search" 200 "$(code "${auth[@]}" -X POST "$BASE/v1/sql" -d "{\"sql\":\"SELECT ref_id FROM record_fts WHERE record_fts MATCH 'echo'\"}")"
check "DELETE rejected" 400 "$(code "${auth[@]}" -X POST "$BASE/v1/sql" -d '{"sql":"DELETE FROM runs"}')"
check "stacked DROP rejected" 400 "$(code "${auth[@]}" -X POST "$BASE/v1/sql" -d '{"sql":"SELECT 1; DROP TABLE runs"}')"
body='{"type":"feedback.created","id":"fb_smoke","feedback":{"text":"hello"}}'
sig="$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SCRY" | awk '{print $NF}')"
check "scry bad signature" 401 "$(code -X POST "$BASE/v1/webhooks/scry" -H "x-scry-signature: sha256=$(printf '0%.0s' $(seq 1 64))" -d "$body")"
check "scry good signature" 200 "$(code -X POST "$BASE/v1/webhooks/scry" -H "x-scry-signature: sha256=$sig" -d "$body")"
check "feedback.created in /v1/events" 1 "$(curl -s "${auth[@]}" "$BASE/v1/events?type=feedback.created" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).events.length')"
check "cron trigger" 200 "$(code "$BASE/__scheduled?cron=30+8+*+*+*")"
check "GET /llms.txt" 200 "$(code "$BASE/llms.txt")"
check "GET /index.md" 200 "$(code "$BASE/index.md")"
echo "$pass checks passed"
