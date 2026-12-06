# evoke

**Run from a ref. Record what it proves.**

evoke boots a disposable VM at an exact commit, scrubs every byte that leaves it, and files a SHA-256-verified run in one cloud Record you can query from anywhere. One rule primitive, Event → Rule → Run, decides what runs when something happens.

```sh
npm install -g github:misty-step/evoke
```

## The pipeline

Every recorded run takes the same five steps, which the site's hero stage plays for each verb and for a simulated `git push`:

1. **Exact Git ref**: `owner/repo@ref` is resolved remotely with `git ls-remote`; annotated tags are peeled to a commit.
2. **Disposable VM**: the command runs on a fresh Boat VM that is deleted only after the Record acknowledges.
3. **Secret scrubber**: output, artifacts, and transcripts pass through `src/scrub.mjs`; secrets become `[REDACTED:<kind>]`.
4. **SHA-256 R2 proof**: artifacts are content-addressed in R2 (`blobs/sha256/<hash>`), and the edge downgrades any "verified" claim it cannot match.
5. **Queryable cloud Record**: D1 with FTS5, read-only through `evoke sql` from any host.

## The verbs

| Verb | What it does |
| --- | --- |
| `evoke run` | Execute deterministic jobs and cold verification from `owner/repo@ref` on a fresh Boat VM, recorded. |
| `evoke sql` | Query the Record read-only. The guard runs in the CLI and again at the edge. |
| `evoke events` | Read the edge event bus from a cursor and acknowledge what you handled. |
| `evoke rules` | Event → Rule → Run: apply a declarative `evoke.yaml`, list, add, and disable rules. Every change is a new append-only version. |
| `evoke council` | Convene three blind Frontier seats and a chair. |
| `evoke twincast` | Run agent builds as two blind arms that differ in exactly one factor. Use `--deck <slug>` to submit both to a Verdict deck. |

```sh
evoke run acme/example@v1.0 --kind verify --record -- npm test
evoke sql "SELECT run_id, seat, exit_code, evidence_status FROM runs WHERE repo = 'acme/example' LIMIT 3" --json
evoke events --since 1 --type feedback.created --json
evoke rules apply -f evoke.yaml
evoke council --question "Ship v0.1 today?" --dry-run --json
evoke twincast --repo acme/example@v1.0 --hypothesis "A revised skill improves test coverage" --vary skill --control tdd --treatment tdd-v2 --dry-run -- npm test
```

## Event → Rule → Run

Webhooks, cron ticks, studio loops, and repo audits are one primitive. An **event** arrives from one of six sources, the latest active version of each **rule** is matched on source, event type, repo, and payload filter, and every match queues a **run** in `rule_dispatches`.

| Source | Arrives as | Example rule |
| --- | --- | --- |
| `git` | Signed GitHub webhook: `push`, `pull_request.*` | Push to `main` on `acme/api` runs `npm test` |
| `mirari` | `POST /v1/events` with the bearer token | `proposal.created` convenes a council |
| `sentry` | Signed Sentry webhook: `issue.created` | A new error-level issue runs the smoke suite |
| `feedback` | Signed Scry webhook: `feedback.created` | Feedback on `acme/web` goes to a triage council |
| `clock` | The Worker's own cron: `clock.daily_reflect` | A nightly `npm audit` on `acme/api@main` |
| `verdict` | `POST /v1/events` with the bearer token | `verdict.regressed` starts a one-factor twincast |

```yaml
schema: evoke.rules/v1
rules:
  - id: api-tests-on-main
    source: git
    event: push
    repo: acme/api
    filter: { ref: refs/heads/main }
    action: { kind: run, target: acme/api@main, cmd: npm test }
```

```sh
evoke rules apply -f evoke.yaml [--prune] [--dry-run] [--json]   # appends a version only when a rule changes
evoke rules list [--all] [--source <src>] [--json]               # effective rules, or the full history
evoke rules add --id <id> --source <src> --event <type> --action-kind <run|council|twincast> [--repo <owner/repo>] [--target <repo@ref>] [--cmd <cmd>] [--preset <p>]
evoke rules disable <rule_id>                                    # appends a disabled version; history is kept
```

Rule versions live in `rule_versions` (append-only, indexed in FTS5) and matches in `rule_dispatches`, both queryable with `evoke sql`.

## Fail closed, every time

- **A ref is a commit.** `base_sha` is resolved remotely and annotated tags are peeled.
- **Acknowledged, then deleted.** The VM is torn down only after the Record answers 200 or 201; otherwise the run waits in a local outbox.
- **Exit code is not evidence.** `evidence_status` is recorded apart from `exit_code`, and the edge downgrades any "verified" claim it cannot match by SHA-256.
- **One scrubber.** The CLI, the shippers, and the Worker import the same `src/scrub.mjs`.

## What evoke owns

| evoke owns | evoke never owns |
| --- | --- |
| Running a command from an exact remote ref on a disposable VM | Deciding which agent works on what, and when (overmind) |
| The Record: runs, transcripts, artifacts, and events | Long-lived memory distilled from the Record (memory layer) |
| Hashing the skill files a run actually used | Writing, versioning, and publishing skills (spellbook) |
| Council and twincast shapes: who sits, on which commit, recorded | Judging which output is better (verdict) |
| Rules: versioned `evoke.yaml`, matching, and the dispatch queue | Claiming dispatches and scheduling the work (overmind) |
| Edge events: signed webhooks, cron ticks, cursors, and acks | Reflecting on the Record and proposing change (mirari) |

## Architecture

Workstations / Boat VMs / desktops → canonical scrubber (`src/scrub.mjs`) → cloud Record (D1 + FTS5 + R2 behind one Cloudflare Worker) → `evoke sql` and `evoke events` from anywhere. Events → rules (`evoke.yaml`) → queued dispatches → recorded runs.

## Links

- Source: https://github.com/misty-step/evoke
- Machine-readable summary: [llms.txt](llms.txt)
- Walkthrough video (1440×900, about 15 seconds): [media/walkthrough.mp4](media/walkthrough.mp4)
