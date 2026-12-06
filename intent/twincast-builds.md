---
surface: cli:evoke
covers: [src/cli.mjs, src/duel.mjs, src/run.mjs, src/verdict.mjs]
checks:
  - node --test test/duel.test.mjs test/twincast-prompt-file.test.mjs
---
# Run agent builds through Twincast

An operator compares two agent builds from the same commit, testing one declared difference and submitting blinded evidence for judging.

## Journey

1. Attempt `evoke run OWNER/REPO@REF --kind build -- true` and see the CLI direct you to `evoke twincast`.
2. Provide a hypothesis and one varying factor to Twincast. Inspect the two build runs linked by the same comparison ID.

## Contracts

- Build runs require a Twincast arm and comparison ID. The `duel` alias uses the same path. Solo-build overrides are rejected.
- Resolve the base once for both arms. Reject identical arms and changes on multiple factors before execution. Keep deterministic jobs and cold verification available through `evoke run`.
