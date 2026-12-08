---
surface: cli:evoke
covers: [config/surfaces.json, src/watchdog.mjs, src/verify-live.mjs, src/overmind-journey.mjs, src/verdict-journey.mjs, worker/src/watchdog.mjs]
checks:
  - node --test test/watchdog.test.mjs test/verify-live.test.mjs test/overmind-journey.test.mjs
---
# Detect and track production incidents

An operator can sweep the configured production surfaces and use the Record to distinguish confirmed failures, blind checks, and recovery.

## Journey

1. Run `evoke watchdog run --surfaces all --record --json` on a Chrome runner with access to the configured surfaces.
2. Read `GET /v1/watchdog/status` to inspect per-surface freshness and active incidents. Check the alert log for newly opened red incidents.

## Contracts

- Overmind serves the Verdict queue at `/verdict/app` and the Judge at `/app/judge/*`. The `evoke-api` surface probes `/evoke/healthz` through Cloudflare Access.
- The CLI sends Cloudflare Access credentials from `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` (or their `OVERMIND_ACCESS_` equivalents). Recording also requires `EVOKE_API_TOKEN`.

- Recheck a failed result once after five seconds. Matching red or blind results open an incident. Two consecutive clean ticks resolve it.
- Recording files the tick and appends a critical alert for a newly opened red. Status marks a surface stale after 30 minutes without a tick.
