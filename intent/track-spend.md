---
surface: cli:evoke
covers: [src/cost.mjs, worker/src/index.mjs, worker/migrations/0003_cost_telemetry.sql]
checks:
  - node --test test/cost.test.mjs
---
# Inspect run spend and provider usage

An operator can log costs and provider usage in the Record, import estimates for completed TryJuice jobs, and guard against a daily spend cap.

## Journey

1. Record run costs or run `evoke cost sync-juice` to import completed provider usage.
2. Run `evoke cost summary --daily-cap LIMIT --json` and inspect the UTC totals and exit status.

## Contracts

- Upsert usage by provider and generation ID. Actual costs take precedence over estimates, and a priced run supplies the dollar total for its linked events.
- Cost summary and sync exit 1 when the current UTC day's Record total exceeds the cap.
