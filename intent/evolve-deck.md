---
surface: cli:evoke
covers: [src/cli.mjs, src/evolve.mjs, src/verdict.mjs]
checks:
  - node --test test/evolve.test.mjs
---
# Plan a new generation of a Verdict deck

An operator combines owner feedback with Verdict's pooled Elo rankings to keep strong candidates and plan mutations and wildcard explorations.

## Journey

1. Run `evoke evolve --deck SLUG --feedback NOTES --json` and review the plan.
2. Use `--apply` to record the plan. Submit finished candidates to Verdict with their generation, origin, and parent where applicable.

## Contracts

- Keep survivors in the deck as baselines, vary one factor per mutation, and issue only wildcard briefs when there are no eligible parents.
- Planning reads Verdict. Applying records one `evoke.evolution.planned` event per distinct plan. A dry run takes precedence over apply.
