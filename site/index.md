# evoke

**Run from a ref. Record what it proves.**

evoke boots a disposable VM at an exact commit, scrubs every byte that leaves it, and files the run in one cloud Record you can query from anywhere.

## The verbs

| Verb | What it does |
| --- | --- |
| `evoke run` | Execute from `owner/repo@ref` on a fresh Boat VM, recorded. The run is acknowledged by the Record before the VM is deleted. |
| `evoke sql` | Query the Record read-only. The guard runs in the CLI and again at the edge. |
| `evoke events` | Read the edge event bus from a cursor and acknowledge what you handled. |
| `evoke council` / `evoke duel` | Fixed shapes: three blind Frontier seats plus a chair, or two blind arms that differ in exactly one factor. |

```sh
evoke run acme/example@v1.0 --record --seat fable --skills tdd -- npm test
evoke sql "SELECT run_id, seat, exit_code, evidence_status FROM runs WHERE repo = 'acme/example' LIMIT 3" --json
evoke events --since 1 --type feedback.created --json
evoke council --question "Ship v0.1 today?" --dry-run --json
evoke duel --repo acme/example@v1.0 --vary skills --a 'cmd=npm test,skills=tdd' --b 'cmd=npm test,skills=tdd-v2' --dry-run
```

## Fail closed, every time

- **A ref is a commit.** `base_sha` is resolved remotely and annotated tags are peeled.
- **Acknowledged, then deleted.** The VM is torn down only after the Record answers 200 or 201; otherwise the run waits in a local outbox.
- **Exit code is not evidence.** `evidence_status` is recorded apart from `exit_code`, and the edge downgrades any "verified" claim it cannot match by SHA-256.
- **One scrubber.** The CLI, the shippers, and the Worker import the same `src/scrub.mjs`.

## What evoke owns

| evoke owns | evoke never owns |
| --- | --- |
| Running a command from an exact remote ref on a disposable VM | Deciding which agent works on what, and when (overmind) |
| The Record: runs, transcripts, artifacts, and events | Long-lived memory distilled from the Record (supercortex) |
| Hashing the skill files a run actually used | Writing, versioning, and publishing skills (spellbook) |
| Council and duel shapes: who sits, on which commit, recorded | Judging which output is better (verdict) |
| Edge events: signed webhooks, cron ticks, cursors, and acks | Reflecting on the Record and proposing change (mirari) |

## Architecture

Persephone / Boat VMs / Serenity → canonical scrubber (`src/scrub.mjs`) → cloud Record (D1 + FTS5 + R2 behind one Cloudflare Worker) → `evoke sql` and `evoke events` from anywhere.

## Links

- Source: https://github.com/misty-step/evoke
- Machine-readable summary: [llms.txt](llms.txt)
- Walkthrough video: [media/walkthrough.mp4](media/walkthrough.mp4)
