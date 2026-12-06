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

## 6-Seat Frontier Routing Law

For pixel and visual taste judgments, use `claude-fable-5-2` in `claude-code` at default effort with `evoke context` and the `ibelick/extract-taste` structural craft rubric. Read `calibrated_critic` in `evoke context --json` or the “Calibrated visual critic” section of `science-context.md` for the configuration and evidence.

The 2026-12-06 Critic Calibration Meta-Eval covered 192 strictly leak-free held-out blind judgments across 16 Phaedrus Verdict decks. Fable agreed with Phaedrus on 13 of 16 (81.2%) in 58.9s. Opus and Neon each reached 68.8%, with Neon taking 169.6s. Astra reached 62.5%. Unanchored raw critics averaged 56.2%.

- Use `claude-opus-5-5` and `gemini-4-carbon-high` for secondary cold cross-family verification of code and architecture.
- Use `gemini-4-neon-high` for natural copywriting and synthesis.
- Use `gpt-6.2-astra` at medium or high effort for combinatorial and clean-room engineering.
- Use `gpt-6.2-sol` at medium effort for fast UI construction.
