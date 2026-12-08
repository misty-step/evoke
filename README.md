# evoke

Self-recording execution, a universal cloud Record, an edge event bus with one `Event → Rule → Run` primitive, and deterministic council/twincast shapes.

**Run from a ref. Record what it proves.** evoke boots a disposable VM at an exact commit, scrubs every byte that leaves it, and files the run in one cloud Record you can query from anywhere.

Site: <https://overmind.mistystep.io/evoke/> · Machine-readable: [`site/llms.txt`](site/llms.txt), [`site/index.md`](site/index.md)

Read the product promises in [Evoke's intent](intent/overview.md) or render them with `mirari view`.

## Install

Requires Node 22 or newer. The live checks also require Google Chrome. Wrangler is a dev dependency used to run and deploy the Worker.

```sh
npm install -g github:misty-step/evoke
evoke help
```

Configuration comes from the environment, or from `~/.config/evoke/evoke.env` (keep it `chmod 600`). Environment variables win.

| Variable | Default | Purpose |
| --- | --- | --- |
| `EVOKE_URL` | `https://overmind.mistystep.io/evoke` | Edge API base URL |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | unset | Overmind Cloudflare Access service token. Also accepts the `OVERMIND_ACCESS_` prefix. |
| `EVOKE_API_TOKEN` | (none) | Bearer token for `/v1/*`. Never injected into VMs. |
| `EVOKE_GIT_BASE` | `https://github.com` | Where `owner/repo` resolves |
| `EVOKE_BOAT_BIN` | `boat` | Boat CLI binary |
| `EVOKE_STATE_DIR` | `~/.local/state/evoke` | Outbox, sync cursors, twincast keys |
| `EVOKE_HOST` | short hostname | Host label on runs and transcripts |
| `EVOKE_SKILLS_DIR` | `~/.claude/skills` | Where `--skills` names resolve |
| `VERDICT_URL` | (none) | Base URL for Verdict decks and automatic blind twincast registration |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | (none) | Optional Cloudflare Access service token for Verdict |

## Verbs

```sh
# 1. Verify a remote ref, record the run, and attach evidence.
evoke run acme/example@v1.0 --kind verify --record -- npm test
evoke run acme/example@main --prompt task.md --stage ./fixtures -- 'ls "$EVOKE_STAGE_DIR"; cat "$EVOKE_PROMPT_FILE"'
evoke put demo.mp4 --run run_0mx9drgiq536890fb80f14022 --kind video

# 2. Query the Record read-only from any host or VM, ship transcripts, archive notes.
evoke sql "SELECT run_id, exit_code, evidence_status FROM runs WHERE repo = 'acme/example' LIMIT 5"
evoke sync server --once
evoke import ~/notes/decisions --source decisions --tag adr --dry-run

# 3. Read the edge event bus from a cursor, then acknowledge.
evoke events --since 0 --type feedback.created --json
evoke events --ack scry:fb_7

# 4. Event -> Rule -> Run: declarative, versioned, append-only rules.
evoke rules apply -f examples/evoke.yaml --dry-run
evoke rules apply -f examples/evoke.yaml
evoke rules list --all
evoke rules disable feedback-triage

# 5. Compare two build approaches or convene a council.
evoke council --question "Ship v0.1 today?" --dry-run --json
evoke twincast --repo acme/example@v1.0 --hypothesis "A structured brief yields a clearer result" \
  --vary prompt --control structured-spec --treatment high-bitrate-dump \
  --judge verdict:human --record -- ./build.sh
```

`evoke outbox [--flush]` lists or delivers anything still waiting for the edge to acknowledge.

### `evoke run`

1. Resolves `owner/repo@ref` (default `@HEAD`) with `git ls-remote`. No local checkout. Annotated tags are peeled (`refs/tags/<name>^{}`), so `base_sha` is always a commit.
2. Boots a sandbox with `boat --no-update new --type default --environment default --ttl <ttl> --json`, then fetches and checks out exactly `base_sha` inside it.
3. Injects run metadata including `EVOKE_RUN_ID`, `EVOKE_REPO`, `EVOKE_REF`, `EVOKE_BASE_SHA`, `EVOKE_SEAT`, `EVOKE_SKILLS_DIR`, and `EVOKE_OUT` with `--record`. `--profile <name>` scopes skills, MCP servers, and forwarded environment variables. `--prompt <file>` uploads the scrubbed file as `$EVOKE_PROMPT_FILE` and records its `prompt_sha256`. `--stage <dir>` tars a local directory (at most 32 MiB gzipped) and unpacks it at `$EVOKE_STAGE_DIR` (`$HOME/.evoke/stage`) before the command runs. Its size and SHA-256 go in `meta.stage`. A missing, empty, or oversized prompt or stage fails before any VM boots.
4. Streams output through a line scrubber. The full transcript is scrubbed, then stored as a content-addressed blob.
5. With `--record`, collects `$EVOKE_OUT` over the Boat API only (no SSH): one `boat exec --json` packs it into base64 chunks in the VM, each chunk is read back with `boat exec --json ... cat`, the tarball's SHA-256 is checked, and the VM temp dir is removed. It then uploads every file to `/v1/blobs`, and checks each SHA-256 the edge returns.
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

Use `evoke run` for deterministic jobs and cold verification. Set `--kind verify|deploy|scout|canary|ops` to classify a run in the Record as `meta.run_kind`. The default is `ops`. Agent builds require `evoke twincast --vary <model|reasoning|prompt|skill>`.

The checkout fetches one commit of history by default. Use `evoke run misty-step/evoke@master --depth 0 -- git log -5` when the job needs full history.

**Twincast Coverage %** is the percentage of recorded build runs with a `duel_id`. Each twincast contributes two build runs. The query includes historical runs and returns `NULL` when there are zero classified builds.

```sh
evoke sql "SELECT COUNT(duel_id) AS twincast_build_runs, COUNT(*) AS build_runs,
  100.0 * COUNT(duel_id) / NULLIF(COUNT(*), 0) AS twincast_coverage_pct
  FROM runs WHERE json_extract(meta_json, '$.run_kind') = 'build'"
```

#### Task-scoped profiles

```sh
evoke profiles list --json
evoke profiles show verifier --json
evoke run acme/example@main --profile verifier --dry-run --json -- git log -1
evoke run acme/example@main --profile backend --env GH_TOKEN -- npm test
```

| Profile | Skills | MCP servers | Allowed host environment variables | Capabilities | Default TTL |
| --- | --- | --- | --- | --- | --- |
| `ui-design` | `prototype`, `emil-design-eng`, `animate` | `juice` when `JUICE_API_KEY` is forwarded | `DISPLAY`, `JUICE_API_KEY` | Browser, write | 2,400 s |
| `backend` | Optional `design`, `verify` | — | `GH_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Write, deploy | 2,400 s |
| `verifier` | Optional `review-animations` | — | `DISPLAY` | Browser | 1,800 s |

Profiled runs start Boat with `--no-env` to drop stored account credentials and provision only the configured host variables. By default evoke forwards the nonempty allowlisted variables in its process environment. Repeat `--env KEY` to select a subset. Requesting a key outside the allowlist fails before boot. `--ttl` overrides the profile default. Capability flags describe the task for callers and harnesses. The command still runs in a writable, disposable checkout.

Use `~/.config/evoke/profiles.yaml` to add profiles or override built-in fields. `--profiles-file <file>` selects another YAML or JSON file for `run` and `profiles`. Overrides replace individual lists and preserve omitted fields. The `ui-design` and `verifier` overrides may narrow their credential access. Their built-in write and deploy restrictions also apply to overrides.

```yaml
schema: evoke.profiles/v1
profiles:
  documentation:
    skills: [docs]
    optional_skills: [style-guide]
    mcps:
      - name: references
        required: true
    env_allowlist: [REFERENCES_API_KEY]
    capabilities: {browser: false, write: true, deploy: false}
    default_ttl: 1200
mcp_servers:
  references:
    url: https://references.example.com/mcp
    bearer_token_env: REFERENCES_API_KEY
```

Repeat `--skills <a,b>` to add required skills to the profile. Evoke uploads each resolved skill once and records its SHA-256 in `skill_hashes`. Missing optional skills are skipped. Use `--mcp <a,b>` to add servers from `mcp_servers` or the built-in registry. Define servers with an HTTPS `url` and optional `bearer_token_env`, or a stdio `command`, public `args`, and a list of variable names in `env`. Credential values belong in the host environment. Servers with missing credentials are skipped unless declared `required: true` on the server or profile entry.

Evoke uploads the effective configuration to `$HOME/.evoke/profile.json` and `$HOME/.evoke/mcp.json`, available as `$EVOKE_PROFILE_FILE` and `$EVOKE_MCP_FILE`. Pass the MCP file to your harness, for example with Claude Code's `--strict-mcp-config --mcp-config "$EVOKE_MCP_FILE"`. The dry-run plan previews both files with references such as `${JUICE_API_KEY}`. The cloud Record stores the profile and capabilities, MCP names, and forwarded variable names. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcp-json)

### `evoke council`

The seats are a frozen constant in [`src/council.mjs`](src/council.mjs): `claude-fable-5-2`, `gpt-6.2-astra`, and `gemini-4-carbon-high`, all at effort `high`, plus a Frontier chair (`--chair fable|astra`). No flag can change a model, provider, or effort. `--model`, `--effort`, `--provider`, `--seat`, `--tier`, `--fast`, and any unknown flag exit 2. The seats answer blind in separate conversations on one ephemeral VM. The chair synthesizes over shuffled, anonymous papers. All four papers and the verdict are recorded under one `group_id`.

### `evoke twincast`

Use `evoke twincast` for agent builds. State a hypothesis, name one factor with `--vary model|reasoning|prompt|skill|mcp`, and supply `--control` and `--treatment` specs. Each spec can be a scalar for the varied factor, comma-separated key-value pairs such as `seat=claude-opus-5-5,skills=animate`, or a JSON object such as `{"model":"gpt-6.2-sol","skill":["animate"]}`. The command after `--` and shared flags such as `--seat`, `--skills`, `--mcp`, and `--profile` apply to both arms. Arm specs can override factor values. Identical arms, multiple differences, or a mismatch with `--vary` exit 2 before a VM boots.

With `--vary prompt`, an arm value of `@path/to/file.md` reads the prompt from that file (scrubbed, like `evoke run --prompt`) and ships its contents to the VM as `$EVOKE_PROMPT_FILE`. A bare value that is the path of an existing `.md`, `.markdown`, or `.txt` file is read the same way. Any other value is a literal inline prompt. A missing or empty `@file` exits 2. The dry-run plan shows each arm's scrubbed prompt text and lists the source files under `prompt_files`.

```sh
evoke twincast --repo acme/example@main --hypothesis "A structured brief yields a clearer result" \
  --vary prompt --control @prompts/structured.md --treatment @prompts/dump.md --dry-run -- ./build.sh
```

Skills and MCP servers use the run engine's provisioning. `--vary mcp` requires `--profile`, including for dry runs. The command can read `$EVOKE_MODEL` (also `$EVOKE_SEAT`), the reasoning level as `$EVOKE_EFFORT`, or the arm prompt via `$EVOKE_PROMPT_FILE`. `--record` collects evidence from `$EVOKE_OUT`. The two arms run in parallel on separate VMs from a single resolved `base_sha`. Both build records carry the `duel_id`, hypothesis, varied factor, and effective factor values. The Record and Verdict use the `effort` field for reasoning.

`--judge` accepts `human` (default), `frontier`, `verdict:human`, or `verdict:frontier`. With `VERDICT_URL` configured, Evoke submits plain-text results to `POST /api/duels`. Verdict assigns the slots visible to judges. Evoke saves its salted A/B mapping locally under `$EVOKE_STATE_DIR/duels`. The JSON summary and the Record's `duel.completed` event carry the experiment, run and evidence references, and registration status. An unset URL reports `unwired`. A retryable failure reports `queued` and can be retried with `evoke outbox --flush`. A permanent HTTP rejection reports `rejected`. Registration status leaves the arm exit codes intact.

`evoke duel` is a silent compatibility alias. `--a` and `--b` remain aliases for `--control` and `--treatment`. The legacy pair still accepts embedded `cmd=` specs and `--vary cmd`. `effort`, `skills`, `seat`, and `prompt_style` are accepted spellings for `reasoning`, `skill`, `model`, and `prompt`.

### `evoke rules`: Event → Rule → Run

Webhooks, cron ticks, studio loops, and repo audits are one primitive. An **event** arrives at the edge from one of six sources, a **rule** matches it, and a **run** is queued:

| Source | Arrives via |
| --- | --- |
| `git` | `POST /v1/webhooks/github` (HMAC), type `push`, `pull_request.opened`, … |
| `sentry` | `POST /v1/webhooks/sentry` (HMAC), type `issue.created`, … |
| `feedback` | `POST /v1/webhooks/scry` (HMAC), type `feedback.created` |
| `clock` | the Worker's cron triggers, types `clock.daily_reflect`, `clock.agy_canary`, and `clock.live_watchdog` |
| `mirari`, `verdict` | `POST /v1/events` with the bearer token and `"source": "mirari"` / `"verdict"` (any other service may use its own source name) |

`git`, `sentry`, `feedback`, and `clock` are reserved: only a verified signature or the Worker's own cron can produce them.

Rules live in a declarative file, [`examples/evoke.yaml`](examples/evoke.yaml):

```yaml
schema: evoke.rules/v1
rules:
  - id: api-tests-on-main
    source: git                 # git | mirari | sentry | feedback | clock | verdict | *
    event: push                 # exact type, "prefix.*", or "*"
    repo: acme/api              # optional: owner/repo or owner/*
    filter:                     # optional: dotted payload path -> value or [values]
      ref: refs/heads/main
    action:                     # run (target + cmd) | council (preset or question) | twincast (target + preset, or vary/a/b)
      kind: run
      target: acme/api@main
      cmd: npm test
```

```sh
evoke rules apply -f evoke.yaml [--prune] [--dry-run] [--json]
evoke rules add --id <id> --source <src> --event <type> [--repo <owner/repo>] --action-kind <run|council|twincast> \
  [--target <repo@ref>] [--cmd <cmd>] [--preset <p>] [--filter <path=value>]... [--json]
evoke rules list [--all] [--source <src>] [--json]
evoke rules disable <rule_id> [--json]
evoke rules validate -f evoke.yaml            # offline; for CI
```

- **Fail closed.** The parser is a zero-dependency YAML subset (JSON is accepted too). An unknown key, a missing field, a wrong `schema`, or an unsupported YAML feature (anchors, tags, block scalars) exits 2 before anything is sent, and the edge validates again with the same module, [`src/rules.mjs`](src/rules.mjs).
- **Append-only versions.** Every change appends a `(rule_id, version)` row to `rule_versions`; triggers reject `UPDATE` and `DELETE`. `apply` is idempotent: a rule gets a new version only when its definition changes. `--prune` appends a `disabled` version for every active rule the file omits. `disable` appends a `disabled` version and never deletes history. Re-applying a disabled rule appends a new `active` version. Each version carries the SHA-256 of the file that produced it, and every version is indexed in `record_fts`.
- **Dispatch.** When an event is first recorded, every rule whose latest version is `active` and matches `(source, event_type, repo, filter)` gets one `rule_dispatches` row with `status: 'queued'`. Redeliveries never dispatch twice. A scheduler reads `GET /v1/dispatches` (or `evoke sql`) and runs the action.

```sh
evoke sql "SELECT d.rule_id, d.rule_version, e.source, e.event_type, d.status
           FROM rule_dispatches d JOIN events e ON e.seq = d.event_seq ORDER BY d.event_seq DESC LIMIT 10"
```

To send both arms to one Initiative Elo Deck, add `--deck <slug>` to the twincast command. Use `--deck-title <title>` to create or upsert a blind visual deck. Deck submission implies `--record`, so write screenshots and walkthroughs to `$EVOKE_OUT` using names such as `desktop-light.png`, `desktop-dark.png`, `mobile.png`, and `walkthrough.mp4`. For already hosted assets, write a `verdict-media.json` media object to `$EVOKE_OUT` with fields such as `desktop` and `preview_url`. Evoke batches both arms after they produce blind-safe media and reports the deck and count in `verdict_registration`. A failed deck submission returns a nonzero exit code.

### Intent proofs and promotion

Signed GitHub pushes continue to emit `git/push`. If a push lists added, modified, or removed paths under `intent/` or at `DESIGN.md`, it also emits `mirari.intent.changed` from source `mirari` with the ref, before and after commits, and sorted paths. Each delivery gets one intent event and one dispatch per matching rule version. To activate the Evoke proof dispatch, run `evoke rules apply -f fleet/intent-proof.yaml`.

Run the gate in the target checkout on a trusted runner with Git, FFmpeg and Mirari installed. The runner sets `EVOKE_BUILDER_FAMILY`, `EVOKE_COLD_VERIFIER_FAMILY` and the cold verifier's Ed25519 public key (SPKI PEM) in `EVOKE_VERIFIER_PK`. Keep the signing key and runner configuration outside builder control. Pin the runner's Mirari installation with `EVOKE_MIRARI_BIN` or pin a supplied executable by its hex digest in `EVOKE_MIRARI_SHA256`.

```sh
evoke ship --repo misty-step/evoke --proof /tmp/verified-bundle.json --json
evoke mirari-check --repo misty-step/evoke --stage merge --commit "$PR_HEAD_SHA"
npm run deploy
```

The signed JSON bundle identifies the Mirari intent in `id`, its actual `surface`, `surface_kind`, `repo` and full Git `commit_sha`. Both `builder` and `verifier` identify their `family`, `model` and `harness`. The verifier supplies `verdict` (`PASS` or `PASS_WITH_MINOR_FINDINGS`) and evidence for the surface.

| Surface | Evidence |
| --- | --- |
| `web_ui` | `screenshots`, end-user `e2e_log`, numeric `console_errors: 0`, and either video or `headed: true` with journey `steps` |
| `desktop_macos` | `target_host: "macos"`, native screenshots and an end-user E2E transcript |
| `cli`, `api_service` | An E2E transcript and either video or journey steps |
| `formal_spec` | A formal check result with numeric `exit_code: 0` |

Mirari's declared surface kind determines the required evidence. Older intent URLs default to `web_ui` and `cli:` locators to `cli`. Configure ambiguous locators on the trusted runner, for example `EVOKE_D192_SURFACES='{"misty-step/cantrip":{"dictate":"desktop_macos"}}'`. A submitted bundle cannot lower the target's evidence requirements.

Screenshots are an array of raster artifact references. Use content-addressed Record blobs (`r2://blobs/sha256/<digest>`), inline image data URLs, or HTTPS URLs with their hashes in the `screenshot_sha256` map. Videos use `video_url` and `video_sha256`. Evoke reads the media and decodes a frame. Upstream Mirari v2 currently requires a video for every Fresh receipt, including surfaces where D-192 permits a transcript.

Sign the UTF-8 bytes of the key-sorted JSON bundle with the verifier key, then add `signature: { algorithm: "Ed25519", value: "<base64>" }`. For installations with a native Mirari verifier key, supply the additional detached `evoke_sig` on the Mirari v1 attested fields. The full signed D-192 document is the native walkthrough's attestation. Evoke calls `mirari prove <id> --bundle …` to attach it and requires `mirari check --json` to pass across the checkout. Both promotion stages re-read the attached receipts, authenticate the evidence and compare the covered files against the verified commits. A proof for an unchanged unit survives a later proof-only commit.

Fleet dispatches can also use `evoke prove --repo … --builder-family … --verifier-family … --commit … --dispatch-id …`. The runner runs the repository checks, invokes `EVOKE_COLD_VERIFIER --repo OWNER/REPO --commit SHA --video PATH` and uploads its fast-start H.264 recording. The verifier returns `commit`, `verifier_family`, `passed` and `evidence` containing the D-192 fields. The trusted runner signs with `EVOKE_VERIFIER_SK` (Ed25519 PKCS#8 PEM) and completes the lifecycle only after proof attachment and the repository gate.

The Worker exposes `POST /v1/run-lifecycle` for lifecycle actions and `GET /v1/run-lifecycle/:id/debits` for committed operation debits and their exact total in microdollars. Use the dispatch ID as the run ID to link the queue and lifecycle. Expired running leases receive terminal receipts at a scheduled tick or on the next action against the run. `npm run verify:formal` runs scripted Quint tests and seeded bounded simulations over two runs. The Node replay suite checks the same properties against the Worker and its D1 tables.

### Weekly fleet sunset review

```sh
evoke rules validate -f fleet/repos.yaml
evoke rules apply -f fleet/repos.yaml --dry-run
evoke rules apply -f fleet/repos.yaml
```

The versioned templates in `fleet/loops/` expand to ordinary Evoke rules. Each core repo gets its own reaper dispatch on Mondays at 09:15 UTC. The dispatch runner needs a checkout, Evoke, GitHub push and PR credentials, and Record access. Each reaper reads the target repository's `fleet/sunset.yaml` on its default branch. For example, an entry adopted on January 1 has a February 15 deadline.

```yaml
schema: evoke.sunset/v1
entries:
  - id: retired-release-rule
    kind: rule
    path: rules/retired-release.yaml
    expires: 2027-02-15
```

Register a tracked file per rule, skill or decision. Record linked runs with `evoke run --governance retired-release-rule ...` so their failures count toward the trailing 45-day review. Silence defaults to Dissolve. A linked failure defaults to Rewrite. An explicit `disposition` can choose Dissolve, Consolidate, Rewrite, or Renew. The grouped PR removes files marked Dissolve and moves renewed deadlines forward 45 days. It stays in draft when a reviewer needs to provide a consolidation or rewrite. Run `evoke reaper --repo OWNER/REPO --base BRANCH` to preview a proposal.

### `evoke verdict`

```bash
evoke verdict decks
evoke verdict deck-create --id mirari-landing --title "Mirari Landing Page" \
  --description "Greenfield Calm Editorial landing page candidates"
evoke verdict add-candidate --deck mirari-landing --id cand-01 \
  --desktop https://assets.example/a/01/desktop-light.png \
  --desktop-dark https://assets.example/a/01/desktop-dark.png \
  --label "Linen Design + Codex (v1)" --engine linen --model linen-design-v1 --cost-usd 0.19
evoke verdict add-candidate --deck mirari-landing --file candidates.json
```

All three commands support `--json`. Deck creation defaults to a blind visual deck asking “Which is better?” Set `--kind text` or `--question` to customize it. For an open deck, pass `--open` at creation and on candidate submission. Keep model and vendor names in provenance flags and use neutral titles, prose, IDs, and media URLs for blind judging.

Repeat `add-candidate` to submit more entries, or use one file for a batch of 5, 10, or 20. The file wraps candidates in a `{"candidates":[...]}` object. Each entry takes `title`, optional `id` and `body`, a `media` object (`desktop`, `desktop_dark`, `mobile`, `video`, `preview_url`, `images`), and optional `provenance` (`label`, `engine`, `model`, `cost_usd`, `run_id`, `artifact_url`). Use artifact URLs Verdict can access.

## Evolve a Verdict deck

```bash
evoke evolve --deck mirari-landing --feedback 'Clarify the visual hierarchy. Make typography more confident.' --json
evoke evolve --deck mirari-landing --feedback 'Clarify the visual hierarchy.' --apply
evoke verdict add-candidate --deck mirari-landing --title 'Editorial study' \
  --desktop https://assets.example/a/02/desktop.png --generation 2 --parent-id candidate-01 --origin mutation
```

`evoke evolve` uses pooled Elo from the deck's default Verdict lens. It treats candidates without generation metadata as Gen 1, then plans two survivors, three single-variable mutations, and two wildcard explorations by default. Survivors stay in the deck as head-to-head baselines for the next generation to beat. `--survivors`, `--mutations`, and `--wildcards` accept zero. `--generation` sets the target and uses the latest earlier generation as the source. When there are no eligible parents, the plan contains only wildcard briefs.

Planning reads Verdict. `--apply` also records `evoke.evolution.planned` in Evoke using `EVOKE_API_TOKEN`. Reapplying an identical plan produces one event. `--dry-run` takes precedence over `--apply`.

Attach lineage when submitting finished candidates. `--generation` takes a positive integer and `--origin` takes `survivor`, `mutation`, or `wildcard`. With `--file`, set `lineage` or `provenance.lineage` to an object such as `{"generation":2,"parent_id":"candidate-01","origin":"mutation"}`. Wildcards can omit `parent_id` or set it to `null` in the file. Verdict keeps lineage in rank provenance. Use neutral titles, bodies, and IDs in blind decks.

## Cost and usage

Use `--cost-usd`, `--credits-used`, `--cost-source`, and `--cost-detail '{"images_generated":2}'` to attach optional telemetry to `evoke run`. On `evoke twincast`, the values apply **to each arm**. Use `evoke cost log` for independent or differently priced arm usage.

```bash
evoke cost log --provider example --model text-v1 --cost-usd 0.42 --credits-used 3 \
  --generation-id sample-123 --repo misty-step/evoke --prompt-tokens 1800 --completion-tokens 230 --images 1
evoke cost log --provider linen --model linen-design --designs 1
evoke cost summary --days 30 --daily-cap 10 --json
evoke cost sync-juice --daily-cap 10 --json
```

Linen (linen.ai) estimates are $0.19 per design. Supply `--cost-usd` to log the actual charge, with `--designs` optional for the usage count.

The Record upserts costs by provider and generation ID. A run with a USD total supplies the USD for its linked events while their usage still contributes to the rollups. Unlinked events and events for unpriced runs contribute their own amounts. UTC windows include the current calendar day. Summary and sync exit 1 if today's Record total exceeds the cap.

Juice sync uses `JUICE_API_KEY` to list the latest 50 generations with one read-only GET. It records estimates for completed jobs, carrying their usage, completion time, and rate card into the Record. The sync reports page estimates alongside Record totals and indicates if older pages exist. Set `EVOKE_JUICE_PROMPT_USD_PER_MILLION` (default 10), `EVOKE_JUICE_COMPLETION_USD_PER_MILLION` (50), and `EVOKE_JUICE_IMAGE_USD_EACH` (0.20) to fit your budget. These planning rates are applied to the [usage counts returned by Juice](https://tryjuice.ai/platform/docs/generations). A subsequently reported actual cost takes precedence over an estimate.

## Foundations audit

```bash
evoke foundations audit --record --json
evoke foundations audit --repos misty-step/evoke,misty-step/overmind
```

The audit uses `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token` to read repository HEADs in a single GitHub GraphQL request. Each cell has the same status, reason, and receipt link semantics as Overmind's Matrix. The snapshot also includes lockfile and `llms.txt` presence. Exit 0 means GitHub returned a usable audit. `FAIL`, `STALE`, and `UNWIRED` cells can be part of a successful audit.

With `--record`, the audit writes a durable snapshot. Consumers with the Record bearer token can read `GET /v1/foundations/latest`. `examples/evoke.yaml` includes `foundations-compliance` for Misty Step pushes to `main` and `master` and `foundations-compliance-daily` for the Worker's 08:30 UTC clock event. Apply the rules and point the dispatch scheduler at a runner with `evoke` on `PATH`, GitHub credentials, and `EVOKE_API_TOKEN`.

## Production verification and watchdog

```bash
evoke verify-live --surface verdict-app --expect-release "$RELEASE_SHA" --mobile --out "$EVOKE_OUT" --record
evoke verify-live --all --json
evoke watchdog run --surfaces all --record --json
```

`npm run deploy` deploys Evoke with the current Git SHA, then requires `verify-live` to pass on the `evoke-api` health endpoint through Overmind. Use the same post-deploy step in each surface's deployment job and require its exit status before marking a release successful. The gate runs after the deployment reaches production.

The verifier sweeps all surfaces in [config/surfaces.json](config/surfaces.json) when run without a target. A browser target uses the desktop viewport by default. The `evoke-api` target checks health JSON without opening Chrome. `--mobile` adds a 390×844 mobile viewport. Configured health checks require HTTP 200. `--expect-release` also requires the health JSON's `release` field to equal the SHA. A custom URL uses `/healthz` when an expected release is supplied. The report and PNGs are saved under `--out`, or in a per-run directory under `EVOKE_OUT` or Evoke's state directory. `--record` also files evidence in the Record.

Set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` on the verify runner for protected surfaces. Overmind surfaces also accept the `OVERMIND_ACCESS_` prefix. The `ARTIFACTS_ACCESS_CLIENT_ID` and `ARTIFACTS_ACCESS_CLIENT_SECRET` pair is also accepted. Use only a service token scoped to the production surfaces. Google Chrome is discovered by channel, or through `EVOKE_CHROME_EXECUTABLE` for a custom installation. Set `EVOKE_CHROME_HEADED=1` for local walkthroughs. Exit codes are `0` for a pass, `2` for an application failure, `3` for missing or denied Access credentials, and `4` for a runner or evidence error.

`upkeep-app` uses `UPKEEP_ACCESS_CLIENT_ID` and `UPKEEP_ACCESS_CLIENT_SECRET` when both are set. Otherwise it uses the complete `OVERMIND_ACCESS_CLIENT_ID` and `OVERMIND_ACCESS_CLIENT_SECRET` pair. Its boot check requires rendered tabs and settled same-origin requests. Upkeep's boot assets are also behind Access, so the verifier authenticates the exact asset paths in the registry.

On Persephone, put `evoke` and Node on the systemd user service's PATH and install with `scripts/install-watchdog-timer.sh`. Set `EVOKE_API_TOKEN` and the Access pair in the service environment or `~/.config/evoke/watchdog.env`. Keep that file private. The user manager needs to stay running across logouts for the quarter-hour timer. The `live-watchdog` rule offers a dispatch-based scheduler for a real-Chrome runner. Operate one scheduler for a given set of surfaces so recovery counts distinct ticks.

A watchdog tick rechecks failures once after five seconds. Matching red and blind results open incidents. An incident resolves after two consecutive clean ticks for its surface. With `--record`, the CLI records the tick through `POST /v1/watchdog/runs` and appends a critical JSONL alert for a new red to `~/.local/share/supercortex/coo-alerts.jsonl` or `--alert-log <path>`. `GET /v1/watchdog/status` returns per-surface timestamps, active incidents, and a stale flag when the last tick is over 30 minutes old.

Configure `--triage-cmd` or `EVOKE_WATCHDOG_TRIAGE_CMD` with a trusted D-187 read/PR-only hook. It runs only for a newly opened red after a per-surface cooldown (120 minutes by default). On Linux it runs for up to two minutes under Bubblewrap with a temporary home, isolated process namespace, and no inherited credentials or host checkout. The hook receives `EVOKE_SURFACE_ID`, `EVOKE_INCIDENT_ID`, and `EVOKE_TRIAGE_RUN_ID`. A PR-writing hook must use a separately authorized PR-only integration.

## `evoke sync`

`evoke sync server` ships `~/.claude/projects` and `~/.codex/sessions`. `evoke sync desktop` also ships `~/.gemini/antigravity` (agy). `--dir <path> --harness <name>` points at any folder of `.jsonl` files. Each pass works like this:

- Reads new bytes from a per-file byte-offset cursor, and only complete lines.
- Scrubs the chunk. Uploads the raw chunk to `/v1/blobs` and an indexed text extract to `/v1/transcripts`.
- Advances the cursor **only after both requests are acknowledged**.
- On failure, queues the unsent requests in the outbox, with the cursor move attached to the last one. The file is not re-read until that entry is delivered, so chunks are never skipped or duplicated.

#### One-line macOS log shipper

```sh
curl -fsSL https://raw.githubusercontent.com/misty-step/evoke/master/scripts/install-mac-sync.sh | bash
```

[`scripts/install-mac-sync.sh`](scripts/install-mac-sync.sh) (also available as `evoke sync --install-mac`) is idempotent. Run it again to repair or restart the agent. It:

1. Checks for `node` 22 or newer.
2. Uses `evoke` from `PATH` or `~/.local/bin/evoke`. If neither exists, it links `~/.local/bin/evoke` to the checkout the script runs from. Otherwise it runs `npm install -g --prefix ~/.local github:misty-step/evoke`.
3. Keeps an existing `~/.config/evoke/evoke.env` and tightens it to `0600`. If the file is missing, it writes one with mode `0600`. The token comes from `$EVOKE_API_TOKEN` or from a hidden prompt on `/dev/tty`. The token is never printed and never put in the plist.
4. Writes `~/Library/LaunchAgents/io.mistystep.evoke-sync.plist`. The agent runs `evoke sync desktop --interval 60` with `KeepAlive`, `RunAtLoad`, and `ProcessType: Background`, and logs to `~/Library/Logs/evoke-sync.log`. The script restarts it with `launchctl bootout` and then `launchctl bootstrap gui/$(id -u)`. It also removes the older `io.mistystep.evoke.sync` agent, so transcripts are never shipped twice.

`--dry-run` prints every step and the plist without changing anything, and it works on Linux too. `--print` prints only the plist. `--uninstall` unloads and removes the agent but keeps `evoke.env`. To review the script before running it, pipe it through `bash -s -- --dry-run`.

The older [`scripts/install-desktop-sync.sh`](scripts/install-desktop-sync.sh) still installs a polling agent that runs `evoke sync desktop --once` every 5 minutes.

### `evoke import`

```sh
evoke import <file|dir> --source <name> [--tag <tag>]... [--dry-run] [--json]
```

`evoke import` archives captures, decision logs, and notes into the Record so they are searchable next to runs and transcripts. It walks the path recursively and picks up `.md`, `.txt`, `.json`, and `.jsonl` files. It skips `.git` and `node_modules`, never follows symlinks, and skips files that are empty, binary (NUL bytes or invalid UTF-8), or larger than 10 MiB. Every file is handled like this:

- The whole file is scrubbed with `src/scrub.mjs` before anything leaves the machine.
- The scrubbed bytes go to `/v1/blobs`, which stores them by SHA-256.
- The searchable text goes to `/v1/transcripts` with `harness = "import:<source>"` and `session_id = "import:<source>:<relpath>"`. Paths with characters the edge rejects are sanitized and get a hash suffix. `.jsonl` lines are turned into readable text. The text starts with `[import source=… path=… tags=…]`, so tags are searchable in `record_fts`.
- `transcript_id` is derived from the source, the relative path, and the SHA-256 of the scrubbed content. Re-running an import is a no-op, and unchanged files are reported as `duplicate`. An edited file is imported as a new version. Changing only the tags does not re-import a file.

The command prints a JSON summary with `files_scanned`, `files_imported`, `files_skipped` (and a `skipped` breakdown), `files_duplicate`, `files_queued`, `bytes_uploaded`, `redactions`, and a per-file list. `--dry-run` reads and scrubs every file but sends nothing, and it does not need a token. If the edge is unreachable, the unsent requests go to the outbox and the command exits 75.

```sh
evoke sql "SELECT source_path, length(content_text) FROM transcripts WHERE harness = 'import:decisions'"
evoke sql "SELECT ref_id FROM record_fts WHERE record_fts MATCH 'sqlite' AND kind = 'transcript'"
```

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

[`worker/`](worker/) is a Cloudflare Worker mounted at `/evoke/` on Overmind with D1 (`evoke-record`), R2 (`evoke-blobs`), static assets from [`site/`](site/), and scheduled triggers.

| Route | Auth | |
| --- | --- | --- |
| `GET /healthz`, `GET /api/health` | public | `{ status, service, environment, release, d1 }` |
| `POST /v1/runs`, `GET /v1/runs`, `GET /v1/runs/:id` | Bearer | Scrubbed, immutable, idempotent by `run_id` |
| `POST /v1/blobs`, `GET /v1/blobs/:sha256` | Bearer | Content-addressed R2; text is scrubbed before hashing |
| `POST /v1/transcripts` | Bearer | Scrubbed, idempotent by `transcript_id` |
| `POST /v1/sql` | Bearer | Read-only guard (shared with the CLI); single statement; returns `{ columns, rows, row_count }` |
| `GET /v1/events`, `POST /v1/events`, `POST /v1/events/:id/ack` | Bearer | Cursor pagination (`since`, `type`, `limit`, `pending`). `POST` takes an optional `source` (e.g. `mirari`, `verdict`); webhook and clock sources are reserved |
| `GET /v1/rules` (`?history=1`, `source`, `rule_id`, `status`), `POST /v1/rules`, `POST /v1/rules/apply`, `POST /v1/rules/:id/disable` | Bearer | Append-only rule versions; `apply` takes `{ schema, rules, prune, dry_run, yaml_sha256 }` |
| `POST /v1/costs` | Bearer | Record or upsert a provider cost event |
| `GET /v1/costs/summary` (`days`, `daily_cap_usd`) | Bearer | UTC spend totals, breakdowns, recent rows and cap status |
| `POST /v1/foundations/audits` | Bearer | Store a structured Foundations audit |
| `GET /v1/foundations/latest` | Bearer | Latest audit snapshot, ordered by audit time |
| `POST /v1/watchdog/runs` | Bearer | Store a confirmed watchdog tick and return newly opened incidents |
| `GET /v1/watchdog/status` | Bearer | Latest tick, active incidents, per-surface status and 30-minute staleness |
| `GET /v1/dispatches` (`status`, `rule_id`, `since`, `limit`) | Bearer | Queued `Event → Rule → Run` dispatches, joined with their event and rule action |
| `POST /v1/webhooks/github` | HMAC `X-Hub-Signature-256` | source `git` |
| `POST /v1/webhooks/sentry` | HMAC `Sentry-Hook-Signature` | source `sentry` |
| `POST /v1/webhooks/scry` | HMAC `X-Scry-Signature` | source `feedback`, e.g. `feedback.created` |
| cron `30 8 * * *` | | Emits `clock.daily_reflect` from source `clock` |
| cron `0 */6 * * *` | | Emits `clock.agy_canary` from source `clock` |
| cron `*/15 * * * *` | | Emits `clock.live_watchdog` from source `clock` |

The bearer token and HMAC signatures are compared in constant time. A missing server secret fails closed with 503. Every other GET is served from `site/` with a strict CSP, `nosniff`, `X-Frame-Options: DENY`, and `strict-origin-when-cross-origin`.

The [D1 migrations](worker/migrations) cover runs, artifacts, transcripts, events, rules, costs, Foundations audits, and the read-only SQL tables `watchdog_runs` and `watchdog_incidents`. The `record_fts` FTS5 index is maintained by insert triggers. Set `SENTRY_DSN` as an optional Worker secret to send unhandled HTTP 500 errors to Sentry. `npm run deploy` sets the health release from the current Git commit.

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

The Quint model checks paired, one-factor build dispatch and the per-arm lifecycle invariants. `node --test` covers:

- Every scrubber family
- Remote ref resolution against a real bare repo, including annotated and nested tags
- The frozen council roster and twincast `diff_count == 1` enforcement
- The Worker, run against an in-memory D1 (`node:sqlite` with the real migrations and FTS5) and an in-memory R2
- `evoke.yaml` parsing and fail-closed validation, append-only rule versioning (`add` v1 → unchanged `apply` → modified `apply` v2 → `disable` v3), `Event → Rule → Run` dispatch across all six sources, disabled rules skipped, and `evoke sql` over `rule_versions` and `rule_dispatches`
- End-to-end `evoke run` through a fake Boat binary: ACK before teardown, outbox on outage, and evidence states
- The sync cursor and outbox contract

## Boundaries

evoke owns execution from a ref, the Record, the scrubber, the edge event bus, the `Event → Rule → Run` rules and their dispatch queue, and the council and twincast shapes. It does not schedule agents (overmind), keep long-lived memory, author skills (spellbook), judge outcomes (verdict), or reflect on the Record (mirari).

## License

MIT. Fonts in `site/fonts/` are under the SIL Open Font License 1.1 (see the `OFL-*.txt` files there).
