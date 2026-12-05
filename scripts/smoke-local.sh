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
PID=""
# wrangler forks workerd: run it in its own process group and stop the whole group.
trap '[ -n "$PID" ] && kill -- -"$PID" 2>/dev/null; rm -rf "$STATE"' EXIT
if curl -s -o /dev/null "$BASE/healthz"; then echo "port $PORT is already in use; set PORT=<free port>" >&2; exit 1; fi

npx wrangler d1 migrations apply evoke-record --local --persist-to "$STATE" >/dev/null
setsid npx wrangler dev --local --test-scheduled --port "$PORT" --ip 127.0.0.1 --persist-to "$STATE" \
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
check "GET /api/health" 200 "$(code "$BASE/api/health")"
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

# Event -> Rule -> Run, through the real CLI against local D1.
ROOT="$(cd .. && pwd)"
evoke() { EVOKE_URL="$BASE" EVOKE_API_TOKEN="$TOKEN" EVOKE_CONFIG_DIR="$STATE/cfg" EVOKE_STATE_DIR="$STATE/cli" node "$ROOT/bin/evoke.mjs" "$@"; }
jget() { node -pe "const d = JSON.parse(require('fs').readFileSync(0, 'utf8')); $1"; }
cost_body='{"provider":"example","model":"demo","generation_id":"smoke","cost_usd":0.42,"images_generated":1}'
check "cost event inserted" 201 "$(code "${auth[@]}" -X POST "$BASE/v1/costs" -d "$cost_body")"
check "cost event upserted" 200 "$(code "${auth[@]}" -X POST "$BASE/v1/costs" -d "$cost_body")"
check "cost summary uses one row" '0.42:1' "$(evoke cost summary --json | jget 'd.today_usd + ":" + d.today_count')"
check "rules apply (v1 x10)" 10 "$(evoke rules apply -f "$ROOT/examples/evoke.yaml" --json | jget 'd.appended')"
check "rules apply again is a no-op" 0 "$(evoke rules apply -f "$ROOT/examples/evoke.yaml" --json | jget 'd.appended')"
sed 's/cmd: npm test$/cmd: npm run test:ci/' "$ROOT/examples/evoke.yaml" >"$STATE/modified.yaml"
check "modified apply appends v2" "update:2" "$(evoke rules apply -f "$STATE/modified.yaml" --json | jget 'd.changes.filter(c => c.change !== "unchanged").map(c => c.change + ":" + c.version).join()')"
check "rules disable appends v3" "disable:3" "$(evoke rules disable api-tests-on-main --json | jget 'd.change + ":" + d.version')"
check "history keeps v1..v3" "1,2,3" "$(evoke sql "SELECT version FROM rule_versions WHERE rule_id = 'api-tests-on-main' ORDER BY version" --json | jget 'd.rows.map(r => r[0]).join()')"
check "UPDATE rule_versions rejected" 2 "$(evoke sql "UPDATE rule_versions SET status = 'active'" >/dev/null 2>&1; echo $?)"
emit() { curl -s "${auth[@]}" -X POST "$BASE/v1/events" -d "$1" | jget 'd.dispatches.map(x => x.rule_id).join() || "none"'; }
check "mirari event dispatches" "proposal-council" "$(emit '{"source":"mirari","event_type":"proposal.created","event_id":"p1"}')"
check "verdict event dispatches" "verdict-regression-duel" "$(emit '{"source":"verdict","event_type":"verdict.regressed","event_id":"v1","repo":"acme/api"}')"
check "reserved source rejected" 400 "$(code "${auth[@]}" -X POST "$BASE/v1/events" -d '{"source":"git","event_type":"push"}')"
body='{"type":"feedback.created","id":"fb_rules","repo":"acme/web","feedback":{"text":"rules"}}'
sig="$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SCRY" | awk '{print $NF}')"
check "feedback webhook dispatches" "feedback-triage" "$(curl -s -X POST "$BASE/v1/webhooks/scry" -H "x-scry-signature: sha256=$sig" -d "$body" | jget 'd.dispatches.map(x => x.rule_id).join() || "none"')"
evoke rules disable feedback-triage --json >/dev/null
body='{"type":"feedback.created","id":"fb_rules2","repo":"acme/web","feedback":{"text":"rules"}}'
sig="$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SCRY" | awk '{print $NF}')"
check "disabled rule skipped" "none" "$(curl -s -X POST "$BASE/v1/webhooks/scry" -H "x-scry-signature: sha256=$sig" -d "$body" | jget 'd.dispatches.map(x => x.rule_id).join() || "none"')"
code "$BASE/__scheduled?cron=30+8+*+*+*" >/dev/null
check "watchdog cron trigger" 200 "$(code "$BASE/__scheduled?cron=*/15+*+*+*+*")"
check "clock tick dispatches" "foundations-compliance-daily,live-watchdog,nightly-dependency-audit" "$(evoke sql "SELECT d.rule_id FROM rule_dispatches d JOIN events e ON e.seq = d.event_seq WHERE e.source = 'clock' ORDER BY d.rule_id" --json | jget 'd.rows.map(r => r[0]).join()')"
check "dispatches queryable" "6" "$(evoke sql "SELECT count(*) FROM rule_dispatches WHERE status = 'queued'" --json | jget 'd.rows[0][0]')"
check "watchdog status without token" 401 "$(code "$BASE/v1/watchdog/status")"
watchdog_body() {
  printf '{"id":"smoke-%s","checked_at":"2020-01-01T00:00:%s.000Z","results":[{"surface_id":"verdict-app","status":"%s","initial_status":"%s"%s}]}' \
    "$1" "$1" "$2" "$2" "${3:-}"
}
tick() { code "${auth[@]}" -X POST "$BASE/v1/watchdog/runs" -d "$(watchdog_body "$@")"; }
check "watchdog confirmed module failure" 201 "$(tick 00 OPEN_RED ',"confirmation_status":"OPEN_RED","failure_summary":"HTTP 401 /app-kit.js"')"
check "watchdog first clean tick" 201 "$(tick 01 PASS)"
check "watchdog remains red after one clean tick" 'OPEN_RED:1' "$(curl -fsS "${auth[@]}" "$BASE/v1/watchdog/status" | jget 'd.active_incidents[0].status + ":" + d.active_incidents[0].consecutive_passes')"
check "watchdog second clean tick" 201 "$(tick 02 PASS)"
check "watchdog incident resolved" 'RESOLVED:2' "$(evoke sql "SELECT status, consecutive_passes FROM watchdog_incidents" --json | jget 'd.rows[0].join(":")')"
check "watchdog runs queryable" 3 "$(evoke sql "SELECT count(*) FROM watchdog_runs" --json | jget 'd.rows[0][0]')"
check "rules in FTS5" 200 "$(code "${auth[@]}" -X POST "$BASE/v1/sql" -d "{\"sql\":\"SELECT ref_id FROM record_fts WHERE kind = 'rule' AND record_fts MATCH 'audit'\"}")"
check "GET /llms.txt" 200 "$(code "$BASE/llms.txt")"
check "GET /index.md" 200 "$(code "$BASE/index.md")"
echo "$pass checks passed"
