---
surface: cli:evoke
covers: [src/cli.mjs, src/duel.mjs, src/run.mjs, src/verdict.mjs, src/context.mjs]
checks:
  - node --test test/duel.test.mjs test/twincast-prompt-file.test.mjs test/context.test.mjs
---
# Run agent builds through Twincast

An operator compares two agent builds from the same commit, testing one declared difference and submitting blinded evidence for judging.

## Journey

1. Attempt `evoke run OWNER/REPO@REF --kind build -- true` and see the CLI direct you to `evoke twincast`.
2. Provide a hypothesis and one varying factor to Twincast. Inspect the two build runs linked by the same comparison ID.

## Contracts

- Build runs require a Twincast arm and comparison ID. The `duel` alias uses the same path. Solo-build overrides are rejected.
- Resolve the base once for both arms. Reject identical arms and changes on multiple factors before execution. Keep deterministic jobs and cold verification available through `evoke run`.
- Compile live Verdict taste, owner references and Science routing once before launching the pair. Both arms receive the same UTF-8 documents through Boat file uploads. Each prompt begins with instructions to read `$EVOKE_TASTE_CONTEXT` and `$EVOKE_SCIENCE_CONTEXT`, including when the operator supplies no prompt.
- Dry runs and completed duels expose the shared `context_digest`. Use `--no-context` for raw synthetic isolation.
- Run `evoke context --check page.html --domain example.com` before submitting HTML for judging. Any detected violation exits with status 1.
