---
surface: cli:evoke
covers: [bin, src, worker, specs]
checks:
  - node --test test/run.test.mjs test/worker.test.mjs test/context.test.mjs
  - formal: npm run verify:formal
  - property: node --test test/run-lifecycle-invariants.test.mjs
---
# Run work from Git and retrieve its evidence

An agent can run a command from a Git ref, then retrieve the exact commit, exit status, scrubbed transcript, and hashes of uploaded artifacts from the shared Record.

## Journey

1. Run `evoke run OWNER/REPO@REF --record -- COMMAND` and produce an artifact under `$EVOKE_OUT`.
2. Read the resulting run through the headless CLI or authenticated read-only SQL. Inspect the resolved commit, exit code, transcript, and artifact SHA-256.

## Contracts

- Resolve the ref before booting a disposable Boat sandbox. Run the command from that commit and scrub secrets from the transcript before storing it.
- Keep evidence status separate from command exit status. Report artifacts as verified only after the Record acknowledges their hashes. Queue failed Record writes for retry and clean up the sandbox.
- Persist the digest of the injected documents in both `run.context_digest` and `run.meta.context_digest`. The Record accepts legacy payloads and returns a nullable digest on insert, replay and query.
- Use `evoke run --with-context` to compile the live bundle, or `--context-dir DIR` to reuse the documents saved by `evoke context --out DIR`. Both paths hash the actual mounted contents.
