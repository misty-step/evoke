import { expandFleet, FLEET_SCHEMA } from './fleet.mjs';
import { runReaper } from './reaper.mjs';
import { rejectVerificationBypass } from './duel.mjs';
import { mirariGate, prove, ship } from './mirari.mjs';
// evoke CLI dispatcher. bin/evoke.mjs is a two-line shim around main().

import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { compileContext, checkHtmlAgainstContext } from './context.mjs';
import { DEFAULT_URL, loadConfig } from './config.mjs';
import { parseCostArgs, runCost } from './cost.mjs';
import { auditFoundations, parseFoundationsArgs } from './foundations.mjs';
import { request } from './api.mjs';
import { checkReadOnlySql } from './sqlguard.mjs';
import { flushOutbox, listOutbox } from './outbox.mjs';
import { executeRun, parsePutArgs, parseRunArgs, putFile, RUN_KINDS } from './run.mjs';
import { parseCouncilArgs, runCouncil } from './council.mjs';
import { UsageError } from './errors.mjs';
import {
  addVerdictCandidates, candidatesFromFlags, createVerdictDeck, listVerdictDecks, parseVerdictArgs, VERDICT_HELP,
} from './verdict.mjs';
import { EVOLVE_HELP, evolve, formatEvolution, parseEvolveArgs } from './evolve.mjs';
import { parseTwincastArgs, runTwincast } from './duel.mjs';
import { parseSyncArgs, runSync } from './sync.mjs';
import { importExitCode, parseImportArgs, runImport } from './import.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { sha256Hex } from './hash.mjs';
import { MAX_DOCUMENT_BYTES, RULE_SOURCES, RulesError, parseRulesDocument, parseYaml, ruleFromFlags } from './rules.mjs';
import { getProfile, loadProfiles, ProfileError } from './profiles.mjs';
import { parseVerifyLiveArgs, VERIFY_LIVE_HELP, verifyLive } from './verify-live.mjs';
import { parseWatchdogArgs, runWatchdog } from './watchdog.mjs';

export const VERSION = '0.1.0';

const HELP = `evoke ${VERSION} - self-recording execution and a universal cloud Record

Usage:
  evoke context [--top <k>] [--out <dir>] [--check <html-file>] [--domain <domain>] [--json]
  evoke run <owner/repo@ref> [--profile <name>] [--profiles-file <file>] [--skills <a,b>]
            [--mcp <a,b>] [--env <KEY>]... [--seat <name>] [--prompt <file>] [--stage <dir>]
            [--with-context | --context-dir <dir>] [--kind <${RUN_KINDS.join('|')}>] [--governance <id,...>]
            [--cost-usd <n>] [--credits-used <n>] [--cost-source <s>] [--cost-detail <json>]
            [--record] [--ttl <sec>] [--depth <n>] [--dry-run] [--json] -- <cmd...>
      --mcp <a,b>      add named MCP servers to the selected profile
      --prompt <file>  upload <file> (scrubbed) to the VM as $EVOKE_PROMPT_FILE
      --stage <dir>    tar <dir> (max 32 MiB gzipped) and unpack it in the VM at $EVOKE_STAGE_DIR
      --kind <kind>    classify the run in the Record (default ops)
      --depth <n>     Git fetch depth (default 1, use 0 for full history)
  evoke profiles list [--profiles-file <file>] [--json]
  evoke profiles show <name> [--profiles-file <file>] [--json]
  evoke put <file> [--run <id>] [--kind video|screenshot|log|blob] [--json]
  evoke sql "<SELECT ...>" [--json | --table]
  evoke events [--since <cursor>] [--type <type>] [--limit <n>] [--ack <id>] [--json]
  evoke council --question "..." [--chair fable|astra] [--dry-run] [--json]
  evoke twincast --repo <owner/repo@ref> --hypothesis <text> --vary <model|reasoning|prompt|skill|mcp>
                 --control <spec> --treatment <spec> [--judge <verdict:human|verdict:frontier|human|frontier>]
                 [--deck <slug> [--deck-title <title>]] [--no-context]
                 [--cost-usd <n>] [--credits-used <n>] [--cost-source <s>] [--cost-detail <json>]
                 [--profile <name>] [--ttl <sec>] [--record] [--dry-run] [--json] -- <cmd...>
      --a / --b        aliases for --control / --treatment
      Builds run as pairs. The factor effort is an alias for reasoning.
${VERDICT_HELP}
${EVOLVE_HELP}
  evoke cost log --provider <p> --model <m> (--cost-usd <n> | --designs <n> for linen) [--credits-used <n>] [--generation-id <id>]
                 [--repo <r>] [--run-id <id>] [--prompt-tokens <n>] [--completion-tokens <n>] [--images <n>] [--estimated] [--json]
  evoke cost summary [--days <30>] [--daily-cap <10>] [--json]
  evoke cost sync-juice [--daily-cap <10>] [--json]
  evoke foundations audit [--repos <owner/repo,...>] [--record] [--json]
${VERIFY_LIVE_HELP}
  evoke watchdog run [--surfaces all|<id>] [--record] [--alert-log <path>]
                     [--triage-cmd <cmd>] [--cooldown-min <120>] [--json]
  evoke reaper --repo <owner/repo> --base <branch> [--open-pr]
  evoke prove --repo <owner/repo> --builder-family <family> --verifier-family <family> [--commit <sha>] [--dispatch-id <id>]
  evoke ship --repo <owner/repo> --proof <bundle.json> [--mirari-bin <path>] [--json]
  evoke prove --repo <owner/repo> --proof <bundle.json> [--mirari-bin <path>] [--json]
  evoke mirari-check --repo <owner/repo> --stage <merge|deploy> [--commit <sha>] [--proof <bundle.json>] [--mirari-bin <path>] [--json]
  evoke rules list [--all] [--source <src>] [--json]
  evoke rules add --id <id> --source <src> --event <type> [--repo <owner/repo>] --action-kind <run|council|twincast>
                  [--target <repo@ref>] [--cmd <cmd>] [--preset <p>] [--filter <path=value>]... [--json]
  evoke rules apply -f <evoke.yaml> [--prune] [--dry-run] [--json]
  evoke rules disable <rule_id> [--json]
  evoke rules validate -f <evoke.yaml> [--json]
  evoke sync <server|desktop> [--once] [--interval <sec>] [--dir <path>] [--harness <name>]
  evoke sync --install-mac [--dry-run | --uninstall]
      install a launchd LaunchAgent running \`evoke sync desktop --interval 60\` (macOS)
  evoke import <path> --source <name> [--tag <tag>]... [--dry-run] [--json]
      archive .md/.txt/.json/.jsonl files (scrubbed, idempotent) into the Record
  evoke outbox [--flush] [--json]

Configuration comes from the environment or ~/.config/evoke/evoke.env:
  EVOKE_URL (default ${DEFAULT_URL}), EVOKE_API_TOKEN, EVOKE_GIT_BASE,
  EVOKE_BOAT_BIN, EVOKE_STATE_DIR, EVOKE_HOST, VERDICT_URL,
  CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET.
`;

const stdio = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };

export function formatTable(columns, rows) {
  if (!columns.length) return '(no columns)\n';
  const cell = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/\s+/g, ' ');
  const clip = (s) => (s.length > 80 ? `${s.slice(0, 79)}…` : s);
  const data = rows.map((r) => columns.map((_, i) => clip(cell(Array.isArray(r) ? r[i] : r[columns[i]]))));
  const widths = columns.map((c, i) => Math.max(c.length, ...data.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(columns), widths.map((w) => '-'.repeat(w)).join('  '), ...data.map(line), `(${rows.length} row${rows.length === 1 ? '' : 's'})`].join('\n') + '\n';
}

function parseSqlArgs(argv) {
  const opts = { query: null, format: 'table' };
  for (const a of argv) {
    if (a === '--json') opts.format = 'json';
    else if (a === '--table') opts.format = 'table';
    else if (a.startsWith('--')) throw new UsageError(`unknown flag for evoke sql: ${a}`);
    else if (opts.query === null) opts.query = a;
    else throw new UsageError('pass the query as one quoted argument');
  }
  if (!opts.query) throw new UsageError('usage: evoke sql "<SELECT ...>" [--json | --table]');
  return opts;
}

function parseEventsArgs(argv) {
  const opts = { since: null, type: null, limit: 50, ack: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--since') opts.since = val();
    else if (a === '--type') opts.type = val();
    else if (a === '--limit') opts.limit = Number(val());
    else if (a === '--ack') opts.ack = val();
    else if (a === '--json') opts.json = true;
    else throw new UsageError(`unknown flag for evoke events: ${a}`);
  }
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 500) throw new UsageError('--limit must be 1-500');
  if (opts.since !== null && !/^\d+$/.test(opts.since)) throw new UsageError('--since must be a numeric cursor');
  return opts;
}

const RULES_USAGE = 'usage: evoke rules <list|add|apply|disable|validate> (see "evoke help")';

/** Parse `evoke rules <sub> ...` flags. Unknown flags fail closed. */
export function parseRulesArgs(argv) {
  const [sub, ...rest] = argv;
  const opts = { sub, json: false, all: false, source: null, prune: false, dryRun: false, file: null, ruleId: null, flags: { filter: {} } };
  const allowed = {
    list: ['--all', '--source', '--json'],
    add: ['--id', '--source', '--event', '--repo', '--action-kind', '--target', '--cmd', '--preset', '--filter', '--json'],
    apply: ['-f', '--file', '--prune', '--dry-run', '--json'],
    disable: ['--json'],
    validate: ['-f', '--file', '--json'],
  }[sub];
  if (!allowed) throw new UsageError(RULES_USAGE);
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    const val = () => {
      if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw new UsageError(`${a} needs a value`);
      return rest[++i];
    };
    if (!a.startsWith('-')) {
      if (sub === 'disable' && opts.ruleId === null) { opts.ruleId = a; continue; }
      throw new UsageError(`unexpected argument for evoke rules ${sub}: ${a}`);
    }
    if (!allowed.includes(a)) throw new UsageError(`unknown flag for evoke rules ${sub}: ${a}`);
    if (a === '--json') opts.json = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--prune') opts.prune = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '-f' || a === '--file') opts.file = val();
    else if (a === '--source' && sub === 'list') opts.source = val();
    else if (a === '--filter') {
      const kv = val();
      const at = kv.indexOf('=');
      if (at < 1) throw new UsageError('--filter takes <payload.path>=<value>');
      const raw = kv.slice(at + 1);
      // Same scalar rules as evoke.yaml: integers and true/false are typed, everything else is a string.
      opts.flags.filter[kv.slice(0, at)] = /^-?(?:0|[1-9][0-9]{0,14})$/.test(raw) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw;
    } else {
      const key = { '--id': 'id', '--source': 'source', '--event': 'event', '--repo': 'repo', '--action-kind': 'actionKind', '--target': 'target', '--cmd': 'cmd', '--preset': 'preset' }[a];
      opts.flags[key] = val();
    }
  }
  if (sub === 'list' && opts.source !== null && !RULE_SOURCES.includes(opts.source)) throw new UsageError(`--source must be one of ${RULE_SOURCES.join(', ')}`);
  if ((sub === 'apply' || sub === 'validate') && !opts.file) throw new UsageError(`usage: evoke rules ${sub} -f <evoke.yaml>`);
  if (sub === 'disable' && !opts.ruleId) throw new UsageError('usage: evoke rules disable <rule_id>');
  if (sub === 'add') {
    for (const [k, flag] of [['id', '--id'], ['source', '--source'], ['event', '--event'], ['actionKind', '--action-kind']]) {
      if (opts.flags[k] == null) throw new UsageError(`evoke rules add needs ${flag}`);
    }
  }
  return opts;
}

function readRulesFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${err.code || err.message}`);
  }
  if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw new UsageError('rules file is too large');
  if (/^schema:\s*evoke\.fleet\/v1\s*$/m.test(text)) {
    const manifest = parseYaml(text);
    if (manifest.schema === FLEET_SCHEMA) return { ...expandFleet(file, manifest), fleet: true };
  }
  return { text, doc: parseRulesDocument(text) };
}

const actionLabel = (a) => (a ? [a.kind, a.target, a.preset, a.cmd].filter(Boolean).join(' ') : '');

async function runRules(cfg, opts, io) {
  switch (opts.sub) {
    case 'validate': {
      const { doc } = readRulesFile(opts.file);
      if (opts.json) emitJson(io, { ok: true, schema: doc.schema, rules: doc.rules });
      else io.out(`${opts.file}: ${doc.rules.length} rule${doc.rules.length === 1 ? '' : 's'} valid (${doc.schema})\n`);
      return 0;
    }
    case 'list': {
      const q = new URLSearchParams();
      if (opts.all) q.set('history', '1');
      if (opts.source) q.set('source', opts.source);
      const { data } = await request(cfg, 'GET', `/v1/rules${q.size ? `?${q}` : ''}`);
      if (opts.json) emitJson(io, data);
      else {
        io.out(formatTable(['rule_id', 'version', 'status', 'source', 'event', 'repo', 'action', 'created_at'],
          data.rules.map((r) => ({ ...r, rule_id: r.id, action: actionLabel(r.action) }))));
      }
      return 0;
    }
    case 'add': {
      const rule = ruleFromFlags(opts.flags);
      const { data } = await request(cfg, 'POST', '/v1/rules', { json: { rule } });
      if (opts.json) emitJson(io, data);
      else io.out(`rule ${data.rule_id} v${data.version} (${data.change})\n`);
      return 0;
    }
    case 'apply': {
      const { text, doc, fleet } = readRulesFile(opts.file);
      if (fleet && opts.prune) throw new UsageError('fleet apply cannot prune unrelated rules');
      const yamlSha = await sha256Hex(text);
      const { data } = await request(cfg, 'POST', '/v1/rules/apply', {
        json: { schema: doc.schema, rules: doc.rules, prune: opts.prune, dry_run: opts.dryRun, yaml_sha256: yamlSha },
      });
      if (opts.json) emitJson(io, data);
      else {
        const w = Math.max(0, ...data.changes.map((c) => c.rule_id.length));
        for (const c of data.changes) io.out(`  ${c.change.padEnd(9)} ${c.rule_id.padEnd(w)}  v${c.version}${c.from_version && c.from_version !== c.version ? ` (from v${c.from_version})` : ''}\n`);
        const sum = Object.entries(data.summary).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') || 'no rules';
        io.out(`${data.dry_run ? '(dry run) would append' : 'appended'} ${data.dry_run ? data.changes.filter((c) => c.change !== 'unchanged').length : data.appended} version(s): ${sum}\n`);
      }
      return 0;
    }
    case 'disable': {
      const { data } = await request(cfg, 'POST', `/v1/rules/${encodeURIComponent(opts.ruleId)}/disable`, { json: {} });
      if (opts.json) emitJson(io, data);
      else io.out(data.change === 'unchanged' ? `rule ${data.rule_id} already disabled at v${data.version}\n` : `rule ${data.rule_id} v${data.version} disabled (history kept)\n`);
      return 0;
    }
    default:
      throw new UsageError(RULES_USAGE);
  }
}

function emitJson(io, value) {
  io.out(`${JSON.stringify(value, null, 2)}\n`);
}

function runProfiles(argv, env, io) {
  const [action, ...flags] = argv;
  const usage = 'usage: evoke profiles list | show <name> [--profiles-file <file>] [--json]';
  let name;
  let file;
  let json = false;
  for (let i = 0; i < flags.length; i += 1) {
    const arg = flags[i];
    if (arg === '--json') json = true;
    else if (arg === '--profiles-file') {
      file = flags[++i];
      if (!file || file.startsWith('--')) throw new ProfileError('--profiles-file needs a value');
    } else if (action === 'show' && name === undefined && !arg.startsWith('-')) name = arg;
    else throw new ProfileError(usage);
  }
  if (action !== 'list' && (action !== 'show' || !name)) throw new ProfileError(usage);
  const { profiles } = loadProfiles({ file, env });
  if (action === 'list') {
    const names = [...profiles.keys()].sort();
    if (json) emitJson(io, names);
    else io.out(names.join('\n') + '\n');
    return 0;
  }
  const profile = getProfile(profiles, name);
  if (json) emitJson(io, profile);
  else io.out(formatTable(['field', 'value'], Object.entries(profile).map(([field, value]) => [field, JSON.stringify(value)])));
  return 0;
}

export const MAC_SYNC_SCRIPT = fileURLToPath(new URL('../scripts/install-mac-sync.sh', import.meta.url));

function emitLiveReport(io, report, path, json) {
  if (json) {
    emitJson(io, path ? { ...report, report_path: path } : report);
    return;
  }
  io.out(`${report.overall_status}${path ? ` — ${path}` : ''}\n`);
  for (const result of report.results) {
    io.out(`  ${result.surface_id} ${result.status}\n`);
    for (const failure of result.failures ?? []) {
      io.out(`    ${failure.viewport ? failure.viewport + ' ' : ''}${failure.message}\n`);
    }
    if (result.failure_summary) io.out(`    ${result.failure_summary}\n`);
  }
  for (const error of [report.record_error, report.alert_error].filter(Boolean)) io.err(`evoke: ${error}\n`);
  for (const attempt of report.triage ?? []) io.out(`  ${attempt.id} ${attempt.status}\n`);
}

function installMacSync(args, env, io) {
  for (const a of args) {
    if (!['--dry-run', '--uninstall', '--print'].includes(a)) throw new UsageError(`unknown flag for evoke sync --install-mac: ${a}`);
  }
  const res = spawnSync('bash', [MAC_SYNC_SCRIPT, ...args], { env, encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] });
  if (res.error) throw res.error;
  if (res.stdout) io.out(res.stdout);
  if (res.stderr) io.err(res.stderr);
  return res.status ?? 1;
}

async function runVerdict(cfg, args, io) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    io.out(`${VERDICT_HELP}\n`);
    return 0;
  }
  const opts = parseVerdictArgs(args);
  if (opts.sub === 'decks') {
    const data = await listVerdictDecks(cfg);
    if (opts.json) emitJson(io, data);
    else if (!data.decks.length) io.out('No Verdict decks.\n');
    else {
      for (const deck of data.decks) {
        const slug = deck.list ?? deck.id;
        const href = deck.href ? new URL(deck.href, cfg.verdictUrl).href : '—';
        io.out(`${deck.title} (${slug})  ${deck.kind}  ${deck.entries ?? deck.candidate_count ?? '—'} candidates  ${deck.unjudged ?? deck.unjudged_pairs ?? '—'} unjudged pairs  ${href}\n`);
      }
    }
  } else if (opts.sub === 'deck-create') {
    const data = await createVerdictDeck(cfg, { ...opts, blind: !opts.open });
    if (opts.json) emitJson(io, data);
    else io.out(`${data.list.title ?? opts.title} (${data.list.id ?? opts.id})  ${new URL(data.href, cfg.verdictUrl).href}\n`);
  } else {
    const data = await addVerdictCandidates(cfg, opts.deck, candidatesFromFlags(opts), { blind: !opts.open });
    if (opts.json) emitJson(io, data);
    else io.out(`Added ${data.count} candidate${data.count === 1 ? '' : 's'} to ${opts.deck}\n`);
  }
  return 0;
}

/** Run the CLI; returns the process exit code. */
export async function main(argv, { env = process.env, io = stdio } = {}) {
  const [verb, ...rest] = argv;
  const wantsJson = rest.includes('--json');
  try {
    const separator = rest.indexOf('--');
    const flags = separator < 0 ? rest : rest.slice(0, separator);
    rejectVerificationBypass(flags);
    const cfg = loadConfig(env);
    switch (verb) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(HELP);
        return verb === undefined ? 2 : 0;
      case '--version':
      case 'version':
        io.out(`${VERSION}\n`);
        return 0;
      case 'context': {
        const { values } = parseArgs({ args: rest, options: {
          top: { type: 'string', default: '8' }, out: { type: 'string' }, check: { type: 'string' },
          domain: { type: 'string' }, json: { type: 'boolean' },
        } });
        const context = await compileContext(cfg, { top: Number(values.top), out: values.out, env });
        const check = values.check && checkHtmlAgainstContext(readFileSync(values.check, 'utf8'), { domain: values.domain });
        if (values.json) emitJson(io, { context_digest: context.context_digest, ...context.metadata, ...check });
        else if (check) io.out((check.ok ? 'PASS' : check.violations.join('\n')) + '\n');
        else io.out(Object.values(context.files).join('\n') + context.context_digest + '\n');
        return check && !check.ok ? 1 : 0;
      }
      case 'run': {
        const opts = parseRunArgs(rest);
        const { exitCode, record, ack } = await executeRun(cfg, opts, io, env);
        if (opts.json || opts.dryRun) emitJson(io, opts.dryRun ? record : { ...record, output_text: undefined, ack: ack?.acked ?? false, queued: ack?.queued ?? null });
        return exitCode;
      }
      case 'reaper':
        return await runReaper(cfg, rest, env, io);
      case 'ship':
        return await ship(cfg, rest, env, io);
      case 'prove':
        return await prove(cfg, rest, env, io);
      case 'mirari-check':
        return await mirariGate(cfg, rest, env, io);
      case 'profiles':
        return runProfiles(rest, env, io);
      case 'put': {
        const opts = parsePutArgs(rest);
        const res = await putFile(cfg, opts);
        if (opts.json) emitJson(io, res);
        else io.out(`${res.sha256}  ${res.bytes} bytes  ${res.acked ? (res.verified ? 'stored (sha256 verified)' : 'stored (sha256 MISMATCH)') : res.queued ? `queued ${res.queued}` : `failed: ${res.error}`}\n`);
        return res.acked && res.verified ? 0 : res.queued ? 75 : 1;
      }
      case 'sql': {
        const opts = parseSqlArgs(rest);
        const guard = checkReadOnlySql(opts.query);
        if (!guard.ok) {
          if (opts.format === 'json') emitJson(io, { ok: false, error: `rejected: ${guard.reason}` });
          else io.err(`evoke sql: rejected (read-only): ${guard.reason}\n`);
          return 2;
        }
        const { data } = await request(cfg, 'POST', '/v1/sql', { json: { sql: guard.sql } });
        if (opts.format === 'json') emitJson(io, data);
        else io.out(formatTable(data.columns, data.rows));
        return 0;
      }
      case 'events': {
        const opts = parseEventsArgs(rest);
        if (opts.ack) {
          const { data } = await request(cfg, 'POST', `/v1/events/${encodeURIComponent(opts.ack)}/ack`, { json: {} });
          if (opts.json) emitJson(io, data);
          else io.out(`acked ${data.event_id} (seq ${data.seq})\n`);
          return 0;
        }
        const q = new URLSearchParams({ limit: String(opts.limit) });
        if (opts.since) q.set('since', opts.since);
        if (opts.type) q.set('type', opts.type);
        const { data } = await request(cfg, 'GET', `/v1/events?${q}`);
        if (opts.json) emitJson(io, data);
        else {
          io.out(formatTable(['seq', 'event_id', 'source', 'event_type', 'repo', 'acked_at', 'created_at'], data.events));
          io.out(`next: evoke events --since ${data.next_cursor}\n`);
        }
        return 0;
      }
      case 'council': {
        const opts = parseCouncilArgs(rest);
        const { exitCode, result } = await runCouncil(cfg, opts, io);
        if (opts.json || opts.dryRun) emitJson(io, result);
        else io.out(`${result.verdict}\n\ncouncil ${result.council_id} recorded=${result.recorded}\n`);
        return exitCode;
      }
      case 'verdict':
        return await runVerdict(cfg, rest, io);
      case 'evolve': {
        if (rest.length === 1 && ['--help', '-h'].includes(rest[0])) {
          io.out(`${EVOLVE_HELP}\n`);
          return 0;
        }
        const opts = parseEvolveArgs(rest);
        const { plan, recordId } = await evolve(cfg, opts);
        if (opts.json) emitJson(io, plan);
        else io.out(formatEvolution(plan, recordId));
        return 0;
      }
      case 'twincast':
      case 'duel': {
        const opts = parseTwincastArgs(rest);
        const { exitCode, result } = await runTwincast(cfg, opts, io, env);
        emitJson(io, result);
        return exitCode;
      }
      case 'cost':
        return await runCost(cfg, parseCostArgs(rest), env, io);
      case 'verify-live': {
        if (rest.length === 1 && ['--help', '-h'].includes(rest[0])) {
          io.out(`${VERIFY_LIVE_HELP}\n`);
          return 0;
        }
        const opts = parseVerifyLiveArgs(rest);
        const { report, path, exitCode } = await verifyLive(cfg, opts, env);
        emitLiveReport(io, report, path, opts.json);
        return exitCode;
      }
      case 'watchdog': {
        const opts = parseWatchdogArgs(rest, env);
        const { report, exitCode } = await runWatchdog(cfg, opts, env);
        emitLiveReport(io, report, null, opts.json);
        return exitCode;
      }
      case 'foundations': {
        const opts = parseFoundationsArgs(rest);
        const audit = await auditFoundations(cfg, opts, env);
        if (opts.json) emitJson(io, audit);
        else {
          const columns = ['Repository', 'Status', ...audit.foundations.map((f) => f.label)];
          io.out(formatTable(columns, audit.projects.map((p) => [p.repo, p.status, ...audit.foundations.map((f) => p.cells[f.id].status)])));
          if (!audit.ok) io.err(`evoke: ${audit.sources.github.reason}\n`);
          if (audit.audit_id) io.out(`Recorded audit ${audit.audit_id}\n`);
        }
        return audit.ok ? 0 : 1;
      }
      case 'rules': {
        const opts = parseRulesArgs(rest);
        return await runRules(cfg, opts, io);
      }
      case 'sync': {
        if (rest.includes('--install-mac')) return installMacSync(rest.filter((a) => a !== '--install-mac'), env, io);
        const opts = parseSyncArgs(rest);
        return await runSync(cfg, opts, io);
      }
      case 'import': {
        const opts = parseImportArgs(rest);
        const summary = await runImport(cfg, opts);
        emitJson(io, summary);
        return importExitCode(summary);
      }
      case 'outbox': {
        const flush = rest.includes('--flush');
        const res = flush ? await flushOutbox(cfg) : null;
        const items = listOutbox(cfg).map(({ id, label, attempts, last_error, created_at }) => ({ id, label, attempts, last_error, created_at }));
        if (wantsJson) emitJson(io, { flushed: res, pending: items });
        else io.out(`${res ? `sent ${res.sent}, dead ${res.dead}; ` : ''}${items.length} pending\n${items.map((i) => `  ${i.id}  ${i.label || ''}  attempts=${i.attempts}`).join('\n')}${items.length ? '\n' : ''}`);
        return items.length && flush ? 75 : 0;
      }
      default:
        throw new UsageError(`unknown command "${verb}". Run "evoke help".`);
    }
  } catch (err) {
    if (verb === 'verify-live' || verb === 'watchdog') {
      const error = err instanceof UsageError ? err.message : 'Runner could not complete the command or save evidence';
      if (wantsJson) emitJson(io, { ok: false, overall_status: 'RUNNER_ERROR', error });
      else io.err(`evoke: ${error}\n`);
      return 4;
    }
    const code = err instanceof UsageError || err instanceof RulesError || err instanceof ProfileError || /^(usage|unknown flag|unexpected argument|invalid|missing command|--)/.test(err.message) ? 2 : 1;
    if (wantsJson) emitJson(io, { ok: false, error: err.message, ...(err.details || {}) });
    else io.err(`evoke: ${err.message}\n`);
    return code;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
