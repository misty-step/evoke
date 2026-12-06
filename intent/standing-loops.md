---
surface: cli:evoke
covers: [fleet, examples/evoke.yaml, src/fleet.mjs, src/foundations.mjs, src/reaper.mjs, src/rules.mjs, worker/src/index.mjs, worker/wrangler.toml]
checks:
  - node --test test/rules.test.mjs test/foundations.test.mjs test/mirari-fleet.test.mjs
---
# Dispatch standing work from fleet rules

An operator can apply versioned rules that turn clock ticks and verified events into queued work for the fleet.

## Journey

1. Validate and apply `fleet/repos.yaml`, then inspect the independent weekly sunset review dispatches for the registered repositories.
2. Inspect dispatches from the reconcile, watchdog, and Sentry triage templates when applied and their events arrive.
3. Run `evoke foundations audit --record` and retrieve the latest snapshot for consumers such as Overmind.

## Contracts

- The reaper reviews sunsets Mondays at 09:15 UTC. Reconcile audits Foundations at 08:30 UTC, the watchdog checks live surfaces every 15 minutes, and Sentry triage convenes a council for a matching new issue.
- The Foundations audit reads default branches, reports the legacy package's receipt and waiver status, and publishes successful snapshots for authenticated Record consumers.
- A matching event queues one dispatch per active rule version, including during delivery retries.
