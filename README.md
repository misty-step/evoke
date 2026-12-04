# evoke

Self-recording execution, a universal cloud Record, an edge event bus, and deterministic council/duel shapes.

**Run from a ref. Record what it proves.** evoke boots a disposable VM at an exact commit, scrubs every byte that leaves it, and files the run in one cloud Record you can query from anywhere.

Site: <https://evoke.mistystep.io/> · Machine-readable: [`site/llms.txt`](site/llms.txt), [`site/index.md`](site/index.md)

## Install

Requires Node 22 or newer. evoke has **zero runtime dependencies**; Wrangler is a dev dependency used only to run and deploy the Worker.

```sh
npm install -g github:misty-step/evoke
evoke help
```

Configuration comes from the environment, or from `~/.config/evoke/evoke.env` (keep it `chmod 600`). Environment variables win.

| Variable | Default | Purpose |
| --- | --- | --- |
| `EVOKE_URL` | `https://evoke.mistystep.io` | Edge API base URL |
| `EVOKE_API_TOKEN` | (none) | Bearer token for `/v1/*`. Never injected into VMs. |
| `EVOKE_GIT_BASE` | `https://github.com` | Where `owner/repo` resolves |
| `EVOKE_BOAT_BIN` | `boat` | Boat CLI binary |
| `EVOKE_STATE_DIR` | `~/.local/state/evoke` | Outbox, sync cursors, duel keys |
| `EVOKE_HOST` | short hostname | Host label on runs and transcripts |
| `EVOKE_SKILLS_DIR` | `~/.claude/skills` | Where `--skills` names resolve |

## Verbs

```sh
# 1. Execute from a remote ref, recorded. Then attach evidence.
evoke run acme/example@v1.0 --record --seat fable --skills tdd -- npm test
evoke put demo.mp4 --run run_0mx9drgiq536890fb80f14022 --kind video

# 2. Query the Record read-only from any host or VM, and ship transcripts.
evoke sql "SELECT run_id, exit_code, evidence_status FROM runs WHERE repo = 'acme/example' LIMIT 5"
evoke sync persephone --once

# 3. Read the edge event bus from a cursor, then acknowledge.
evoke events --since 0 --type feedback.created --json
evoke events --ack scry:fb_7

# 4. Fixed shapes.
evoke council --question "Ship v0.1 today?" --dry-run --json
evoke duel --repo acme/example@v1.0 --vary skills \
  --a 'cmd=npm test,skills=tdd' --b 'cmd=npm test,skills=tdd-v2' --dry-run
```

`evoke outbox [--flush]` lists or delivers anything still waiting for the edge to acknowledge.

### `evoke run`

1. Resolves `owner/repo@ref` (default `@HEAD`) with `git ls-remote`. No local checkout. Annotated tags are peeled (`refs/tags/<name>^{}`), so `base_sha` is always a commit.
2. Boots a sandbox with `boat --no-update new --type default --environment default --ttl <ttl> --json`, then fetches and checks out exactly `base_sha` inside it.
3. Injects only non-secret metadata: `EVOKE_RUN_ID`, `EVOKE_REPO`, `EVOKE_REF`, `EVOKE_BASE_SHA`, `EVOKE_SEAT`, `EVOKE_SKILLS_DIR`, and `EVOKE_OUT` with `--record`.
4. Streams output through a line scrubber. The full transcript is scrubbed, then stored as a content-addressed blob.
5. With `--record`, collects `$EVOKE_OUT`, uploads every file to `/v1/blobs`, and checks each SHA-256 the edge returns.
6. POSTs the immutable run record to `/v1/runs` and **waits for a 200/201 ACK before deleting the VM**. If the edge is unreachable, the record goes to `~/.local/state/evoke/outbox/`. The VM is always deleted in `finally`.

`exit_code` and `evidence_status` are separate fields:

| `evidence_status` | Meaning |
| --- | --- |
| `none` | Evidence was not requested (no `--record`) |
| `unverified` | Requested, but nothing was produced, or uploads are still queued |
| `failed` | Collection or upload failed, or a hash did not match. The CLI exits 3 even if the command exited 0 |
| `verified` | Every artifact is stored and its SHA-256 was confirmed by the edge |

The edge checks a `verified` claim too. If any referenced artifact is missing from the Record, it stores the run as `unverified`.

`--dry-run` prints the full plan, including the in-VM script, and never calls Boat or the Record. If the ref cannot be resolved, the plan reports `resolve_error` and `base_sha: null`. A real run fails closed instead.

### `evoke council`

The seats are a frozen constant in [`src/council.mjs`](src/council.mjs): `claude-fable-5-2`, `gpt-6.2-astra`, and `gemini-4-carbon-high`, all at effort `high`, plus a Frontier chair (`--chair fable|astra`). No flag can change a model, provider, or effort. `--model`, `--effort`, `--provider`, `--seat`, `--tier`, `--fast`, and any unknown flag exit 2. The seats answer blind in separate conversations on one ephemeral VM. The chair synthesizes over shuffled, anonymous papers. All four papers and the verdict are recorded under one `group_id`.

### `evoke duel`

`--vary` names exactly one factor (`cmd`, `seat`, `skills`, or `prompt`). `--a` and `--b` must differ on that factor and nothing else (`diff_count == 1`). Identical arms, multi-factor arms, or a mismatched `--vary` exit 2. Both arms run in parallel on separate disposable VMs at one resolved `base_sha`, recorded under a shared `duel_id`. A `duel.ready` event is emitted for `verdict`. The blind X/Y mapping stays local in `~/.local/state/evoke/duels/`; only a salted commitment goes to the Record.

Arm specs are `key=value` pairs (`cmd=npm test,skills=tdd+lint`) or JSON (`{"cmd":"npm test","skills":["tdd"]}`).

### `evoke sync`

`evoke sync persephone` ships `~/.claude/projects` and `~/.codex/sessions`. `evoke sync serenity` also ships `~/.gemini/antigravity` (agy). `--dir <path> --harness <name>` points at any folder of `.jsonl` files. Each pass works like this:

- Reads new bytes from a per-file byte-offset cursor, and only complete lines.
- Scrubs the chunk. Uploads the raw chunk to `/v1/blobs` and an indexed text extract to `/v1/transcripts`.
- Advances the cursor **only after both requests are acknowledged**.
- On failure, queues the unsent requests in the outbox, with the cursor move attached to the last one. The file is not re-read until that entry is delivered, so chunks are never skipped or duplicated.

On macOS, [`scripts/install-serenity-sync.sh`](scripts/install-serenity-sync.sh) installs a LaunchAgent that runs `evoke sync serenity --once` every 5 minutes (`--print` to inspect, `--uninstall` to remove).

## The canonical scrubber

[`src/scrub.mjs`](src/scrub.mjs) is pure ECMAScript. The CLI, the run wrapper, the shippers, and the Worker all import it, so redaction is byte-identical everywhere, and so are the hashes of scrubbed artifacts. `scrub(text)` returns `{ text, redactions, kinds }`. It covers:

- GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`)
- Anthropic, OpenAI, Stripe (`sk_live_`, `rk_live_`), and Slack (`xox[baprs]-`) keys
- AWS access keys and Cloudflare tokens
- JWTs and PEM private keys, including truncated and JSON-escaped ones
- `Authorization` headers and bare `Bearer` tokens
- `scheme://user:pass@` credentials
- `KEY=VALUE` / `"key": "value"` pairs for `*_TOKEN`, `*_SECRET`, `*_KEY`, and `*_PASSWORD`

## The edge Worker and the Record

[`worker/`](worker/) is one Cloudflare Worker (`evoke.mistystep.io`) with D1 (`evoke-record`), R2 (`evoke-blobs`), static assets from [`site/`](site/), and two crons.

| Route | Auth | |
| --- | --- | --- |
| `GET /healthz` | public | `{ status, service, environment, release, d1 }` |
| `POST /v1/runs`, `GET /v1/runs`, `GET /v1/runs/:id` | Bearer | Scrubbed, immutable, idempotent by `run_id` |
| `POST /v1/blobs`, `GET /v1/blobs/:sha256` | Bearer | Content-addressed R2; text is scrubbed before hashing |
| `POST /v1/transcripts` | Bearer | Scrubbed, idempotent by `transcript_id` |
| `POST /v1/sql` | Bearer | Read-only guard (shared with the CLI); single statement; returns `{ columns, rows, row_count }` |
| `GET /v1/events`, `POST /v1/events`, `POST /v1/events/:id/ack` | Bearer | Cursor pagination (`since`, `type`, `limit`, `pending`) |
| `POST /v1/webhooks/github` | HMAC `X-Hub-Signature-256` | |
| `POST /v1/webhooks/sentry` | HMAC `Sentry-Hook-Signature` | |
| `POST /v1/webhooks/scry` | HMAC `X-Scry-Signature` | e.g. `feedback.created` |
| cron `30 8 * * *` / `0 */6 * * *` | | `schedule.daily_reflect` / `schedule.agy_canary` events |

The bearer token and HMAC signatures are compared in constant time. A missing server secret fails closed with 503. Every other GET is served from `site/` with a strict CSP, `nosniff`, `X-Frame-Options: DENY`, and `strict-origin-when-cross-origin`.

Schema: [`worker/migrations/0001_init.sql`](worker/migrations/0001_init.sql). The tables are `runs`, `events`, `transcripts`, and `artifacts`, plus a `record_fts` FTS5 index (porter, unicode61) that triggers keep in sync on every insert.

```sh
npm install
npm run dev     # local D1 + wrangler dev --local --test-scheduled; put test secrets in worker/.dev.vars
npm run smoke   # boots the Worker on throwaway local state and checks the API end to end
```

Deploying: create the D1 database and R2 bucket, put the real `database_id` in `worker/wrangler.toml`, and set the secrets with `wrangler secret put` (`EVOKE_API_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `SENTRY_WEBHOOK_SECRET`, `SCRY_WEBHOOK_SECRET`). Then run `npm run deploy`.

## Tests

```sh
npm test
```

`node --test` covers:

- Every scrubber family
- Remote ref resolution against a real bare repo, including annotated and nested tags
- The frozen council roster and duel `diff_count == 1` enforcement
- The Worker, run against an in-memory D1 (`node:sqlite` with the real migration and FTS5) and an in-memory R2
- End-to-end `evoke run` through a fake Boat binary: ACK before teardown, outbox on outage, and evidence states
- The sync cursor and outbox contract

## Boundaries

evoke owns execution from a ref, the Record, the scrubber, the edge event bus, and the council and duel shapes. It does not schedule agents (overmind), keep long-lived memory (supercortex), author skills (spellbook), judge outcomes (verdict), or reflect on the Record (mirari).

## License

MIT. Fonts in `site/fonts/` are under the SIL Open Font License 1.1 (see the `OFL-*.txt` files there).
