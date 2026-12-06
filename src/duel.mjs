import { compileContext } from './context.mjs';
import { parseRunCost, RUN_COST_FLAGS } from './cost.mjs';
import { randomBytes } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newId, sha256Hex } from './hash.mjs';
import { resolveRemoteRef } from './git.mjs';
import { TWINCAST_BUILD_COMMAND, commandString, executeRun, prepareRunInputs, readPromptFile } from './run.mjs';
import { request } from './api.mjs';
import { enqueue, flushOutbox } from './outbox.mjs';
import {
  addVerdictCandidates, blindedHypothesis, deckSlug, initiativeDeck, postVerdictDuel, twincastCandidates, verdictPayload,
} from './verdict.mjs';
import { UsageError } from './errors.mjs';
import { scrub, scrubValue } from './scrub.mjs';

export const TWINCAST_FACTORS = Object.freeze(['skill', 'mcp', 'model', 'effort', 'prompt']);
export const JUDGES = Object.freeze(['human', 'frontier', 'verdict:human', 'verdict:frontier']);
const ALIASES = new Map([
  ...[...TWINCAST_FACTORS, 'cmd'].map((key) => [key, key]),
  ['skills', 'skill'], ['mcps', 'mcp'], ['seat', 'model'], ['reasoning', 'effort'], ['prompt_style', 'prompt'],
]);
const LEGACY_FACTORS = ['cmd', 'seat', 'skills', 'prompt'];
const ROLES = ['control', 'treatment'];

function normalizeFactor(factor, value, label) {
  if (['skill', 'skills', 'mcp'].includes(factor)) {
    const list = typeof value === 'string' ? value.split(/[+,|]/) : value ?? [];
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
      throw new UsageError(`--${label}: "${factor}" must be a string or a list of strings`);
    }
    return [...new Set(list.map((item) => item.trim()).filter(Boolean))].sort();
  }
  if (value != null && typeof value !== 'string') throw new UsageError(`--${label}: "${factor}" must be a string`);
  return value?.trim() || null;
}

function parseSpec(text, label, vary) {
  const legacy = vary === undefined;
  const keys = legacy ? LEGACY_FACTORS : [...ALIASES.keys()];
  const t = text?.trim();
  if (!t) throw new UsageError(`--${label} needs an arm spec`);
  let entries;
  if (t.startsWith('{') || t.startsWith('[')) {
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      throw new UsageError(`--${label} is not valid JSON`);
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new UsageError(`--${label} must be a JSON object`);
    entries = Object.entries(obj);
  } else if (legacy || /^[\w-]+\s*=/.test(t)) {
    // Commas inside a value are literal unless followed by another key.
    const separator = legacy ? new RegExp(`,(?=\\s*(?:${keys.join('|')})\\s*=)`) : /,(?=\s*[\w-]+\s*=)/;
    entries = t.split(separator).map((part) => {
      const eq = part.indexOf('=');
      if (eq === -1) throw new UsageError(`--${label}: expected key=value`);
      return [part.slice(0, eq).trim(), part.slice(eq + 1)];
    });
  } else {
    entries = [[vary, t]];
  }

  const arm = {};
  for (const [key, value] of entries) {
    if (!keys.includes(key)) throw new UsageError(`--${label}: unknown key "${key}"`);
    const factor = legacy ? key : ALIASES.get(key);
    if (Object.hasOwn(arm, factor)) throw new UsageError(`--${label}: duplicate factor "${factor}"`);
    arm[factor] = normalizeFactor(factor, value, label);
  }
  return arm;
}

export function parseArmSpec(text, label) {
  const arm = parseSpec(text, label);
  if (!arm.cmd) throw new UsageError(`--${label}: every arm needs cmd=...`);
  return Object.fromEntries(Object.entries(arm).filter(([, value]) => value && value.length));
}

export function diffArms(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((key) => JSON.stringify(a[key] ?? null) !== JSON.stringify(b[key] ?? null));
}

function checkDifference(vary, control, treatment) {
  const differing = diffArms(control, treatment);
  const details = { diff_count: differing.length, differing, vary };
  if (differing.length === 0) throw new UsageError('arms are identical (diff_count == 0); a twincast needs exactly one difference', details);
  if (differing.length > 1) throw new UsageError(`arms differ on ${differing.length} factors (${differing.join(', ')}); a twincast needs diff_count == 1`, details);
  if (differing[0] !== vary) throw new UsageError(`arms differ on "${differing[0]}" but --vary is "${vary}"`, details);
  return details;
}

function checkVary(vary, allowed) {
  if (!vary || /[,\s+]/.test(vary)) throw new UsageError('--vary must name exactly one factor', { diff_count: null });
  if (!allowed.includes(vary)) throw new UsageError(`--vary must be one of: ${allowed.join(', ')}`, { diff_count: null });
}

// Keep the original programmatic validator for callers using legacy specs.
export function validateDuel({ vary, a, b }) {
  checkVary(vary, LEGACY_FACTORS);
  return checkDifference(vary, a, b);
}

const PROMPT_FILE_EXT = /\.(?:md|markdown|txt)$/i;

/**
 * Resolve a prompt factor that names a file. `@path` always reads the file
 * (and fails closed if it is missing or empty); a bare value is read only
 * when it ends in .md/.markdown/.txt and an existing regular file has that
 * path. Anything else stays a literal inline prompt.
 */
export function resolvePromptValue(value, label) {
  if (typeof value !== 'string' || !value) return { prompt: value ?? null, file: null };
  let file = null;
  if (value.startsWith('@')) {
    file = value.slice(1).trim();
    if (!file) throw new UsageError(`--${label}: "@" needs a file path`);
  } else if (PROMPT_FILE_EXT.test(value) && !/\n/.test(value)) {
    try {
      if (statSync(value).isFile()) file = value;
    } catch {
      file = null;
    }
  }
  if (!file) return { prompt: value, file: null };
  try {
    return { prompt: readPromptFile(file), file };
  } catch (err) {
    throw new UsageError(`--${label}: ${err.message}`);
  }
}

const ARM_FLAGS = new Map([['--a', 'control'], ['--control', 'control'], ['--b', 'treatment'], ['--treatment', 'treatment']]);
const SHARED_FLAGS = new Map([
  ['--skill', 'skill'], ['--skills', 'skill'], ['--mcp', 'mcp'],
  ['--seat', 'model'], ['--effort', 'effort'],
  ['--prompt', 'prompt'], ['--prompt_style', 'prompt'],
]);
const VALUE_FLAGS = new Map([
  ['--repo', 'repo'], ['--vary', 'vary'], ['--hypothesis', 'hypothesis'], ['--judge', 'judge'],
  ['--deck', 'deck'], ['--deck-title', 'deckTitle'],
  ['--profile', 'profile'], ['--profiles-file', 'profilesFile'], ['--ttl', 'ttl'], ['--env', 'env'],
]);

export function rejectVerificationBypass(flags) {
  const flag = flags.find(arg => /^--(?:skip-verify|solo-reason)(?:=|$)/.test(arg));
  if (flag) throw new UsageError(`${flag.split('=')[0]} was removed with build escape hatches. Agent builds must use ${TWINCAST_BUILD_COMMAND} (or evoke duel).`);
}

export function parseTwincastArgs(argv) {
  const dd = argv.indexOf('--');
  const flags = dd === -1 ? argv : argv.slice(0, dd);
  rejectVerificationBypass(flags);
  const cmd = dd === -1 ? [] : argv.slice(dd + 1);
  const opts = { judge: 'human', dryRun: false, json: false, record: false, ttl: null, envKeys: [], commands: {} };
  const shared = { cmd: cmd.length ? commandString(cmd).trim() : null, skill: [], mcp: [], model: null, effort: null, prompt: null };
  const raw = new Map();
  for (let i = 0; i < flags.length; i += 1) {
    const arg = flags[i];
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (eq === -1 && ['--dry-run', '--json', '--record', '--no-context'].includes(flag)) {
      if (flag === '--no-context') opts.noContext = true;
      if (flag === '--dry-run') opts.dryRun = true;
      if (flag === '--json') opts.json = true;
      if (flag === '--record') opts.record = true;
      continue;
    }
    const key = ARM_FLAGS.get(flag) || SHARED_FLAGS.get(flag) || VALUE_FLAGS.get(flag) || RUN_COST_FLAGS.get(flag);
    if (!key) throw new UsageError(`unknown flag for evoke twincast: ${flag}`);
    if (eq === -1 && (i + 1 >= flags.length || flags[i + 1].startsWith('--'))) throw new UsageError(`${flag} needs a value`);
    const value = eq === -1 ? flags[++i] : arg.slice(eq + 1);
    if (key === 'env') {
      opts.envKeys.push(value);
      continue;
    }
    if (raw.has(key)) throw new UsageError(`${flag} given twice`);
    raw.set(key, { value, flag });
  }
  for (const key of ['repo', 'vary', ...ROLES]) {
    if (!raw.get(key)?.value.trim()) throw new UsageError(`evoke twincast needs --${key}`);
  }
  const get = (key) => raw.get(key)?.value.trim();
  const legacyAliases = raw.get('control').flag === '--a' && raw.get('treatment').flag === '--b';
  const legacy = legacyAliases && dd === -1;
  opts.legacy = legacy;
  for (const [flag, field] of RUN_COST_FLAGS) {
    if (raw.has(field)) (opts.cost ??= {})[field] = parseRunCost(flag, get(field));
  }
  opts.repo = get('repo');
  opts.vary = get('vary');
  opts.variedFactor = ALIASES.get(opts.vary);
  checkVary(opts.vary, [...ALIASES.keys()].filter((key) => key !== 'cmd' || legacy));
  opts.judge = get('judge') ?? opts.judge;
  if (!JUDGES.includes(opts.judge)) throw new UsageError(`--judge must be one of: ${JUDGES.join(', ')}`);
  opts.hypothesis = get('hypothesis') ?? (legacy || (legacyAliases && opts.dryRun) ? `Changing ${opts.variedFactor} affects the result.` : '');
  if (!opts.hypothesis) throw new UsageError('evoke twincast needs a non-empty --hypothesis');
  if (raw.has('deck')) opts.deck = deckSlug(get('deck'));
  if (raw.has('deckTitle')) {
    if (!opts.deck) throw new UsageError('--deck-title requires --deck');
    opts.deckCreate = initiativeDeck({ id: opts.deck, title: get('deckTitle') });
  }
  opts.profile = get('profile');
  opts.profilesFile = get('profilesFile');
  if (raw.has('ttl')) {
    opts.ttl = Number(get('ttl'));
    if (!Number.isInteger(opts.ttl) || opts.ttl < 60 || opts.ttl > 86_400) throw new UsageError('--ttl must be an integer between 60 and 86400');
  }
  for (const [key, item] of raw) {
    if (SHARED_FLAGS.has(item.flag)) shared[key] = normalizeFactor(key, item.value, item.flag.slice(2));
  }
  if (shared.prompt) {
    const flag = raw.get('prompt').flag;
    ({ prompt: shared.prompt, file: opts.sharedPromptFile } = resolvePromptValue(shared.prompt, flag.slice(2)));
  }
  opts.promptFiles = {};
  for (const role of ROLES) {
    const { flag, value } = raw.get(role);
    const spec = parseSpec(value, flag.slice(2), opts.variedFactor);
    if (spec.prompt) {
      const resolved = resolvePromptValue(spec.prompt, flag.slice(2));
      spec.prompt = resolved.prompt;
      if (resolved.file) opts.promptFiles[role] = resolved.file;
    } else if (opts.sharedPromptFile && !Object.hasOwn(spec, 'prompt')) {
      opts.promptFiles[role] = opts.sharedPromptFile;
    }
    opts[role] = { ...shared, ...spec };
    if (!opts[role].cmd) throw new UsageError(`--${role}: supply a command after -- or set cmd in the arm spec`);
    opts.commands[role] = spec.cmd ? [spec.cmd] : cmd;
  }
  opts.check = checkDifference(opts.variedFactor, opts.control, opts.treatment);
  return opts;
}

function cleanFactors(factors, redact = scrub) {
  return Object.fromEntries(Object.entries(factors).map(([key, value]) => [
    key, Array.isArray(value) ? value.map((name) => redact(name).text) : value == null ? null : redact(value).text,
  ]));
}

function legacySpec(factors) {
  const { cmd, model: seat, skill: skills, prompt } = factors;
  return { cmd, ...(seat && { seat }), ...(skills.length && { skills }), ...(prompt && { prompt }) };
}

function saveBlindKey(cfg, duelId, key) {
  const dir = join(cfg.stateDir, 'duels');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${duelId}.json`), JSON.stringify({ duel_id: duelId, ...key }, null, 2), { mode: 0o600 });
}

async function postEvent(cfg, result, type, io) {
  const item = {
    method: 'POST', path: '/v1/events', label: `${type} ${result.duel_id}`,
    json: { event_type: type, source: 'evoke', event_id: `${result.duel_id}.${type.split('.')[1]}`, repo: result.repo, payload: result },
  };
  try {
    const res = await request(cfg, item.method, item.path, { json: item.json });
    if (!res.ack || res.data?.ack !== true) throw new Error('missing event acknowledgement');
  } catch (err) {
    if (err.retryable === false && err.status) io.err(`evoke: Record rejected ${type} (HTTP ${err.status})\n`);
    else {
      enqueue(cfg, item);
      io.err(`evoke: ${type} saved to outbox\n`);
    }
  }
}

async function registerDuel(cfg, completed, results) {
  if (!cfg.verdictUrl) return { status: 'unwired', reason: 'VERDICT_URL is unset' };
  const item = {
    destination: 'verdict', method: 'POST', path: '/api/duels',
    label: `Verdict registration ${completed.duel_id}`, json: await verdictPayload(completed, results),
  };
  try {
    const { data } = await postVerdictDuel(cfg, item.json);
    return { status: 'registered', duel_id: data.id };
  } catch (err) {
    if (err.retryable === false) return { status: 'rejected', reason: err.message };
    const queued = enqueue(cfg, item);
    return { status: 'queued', reason: err.message, outbox_id: queued.id };
  }
}

async function registerDeck(cfg, opts, completed, results) {
  const deck = opts.deck;
  if (!cfg.verdictUrl) return { status: 'unwired', deck, reason: 'VERDICT_URL is unset' };
  try {
    const candidates = twincastCandidates(completed, results);
    if (randomBytes(1)[0] & 1) candidates.reverse();
    const { count } = await addVerdictCandidates(cfg, deck, candidates, { create: opts.deckCreate });
    return { status: 'registered', deck, count };
  } catch (err) {
    return { status: err instanceof UsageError || err.retryable === false ? 'rejected' : 'failed', deck, reason: err.message };
  }
}

export async function runTwincast(cfg, opts, io, env = process.env) {
  if (opts.variedFactor === 'mcp' && !opts.profile) throw new UsageError('--vary mcp requires --profile');
  const duelId = opts.duelId || newId('duel');
  let resolved = null;
  let resolveError = null;
  try {
    resolved = await resolveRemoteRef(opts.repo, { gitBase: cfg.gitBase });
  } catch (err) {
    if (!opts.dryRun) throw err;
    resolveError = scrub(err.message).text;
  }

  const context = opts.noContext ? null : await compileContext(cfg, { env });
  const summary = {
    context_digest: context?.context_digest ?? null,
    duel_id: duelId, repo: opts.repo, base_sha: resolved?.base_sha ?? null, resolved_ref: resolved?.resolved_ref ?? null,
    hypothesis: scrub(opts.hypothesis).text, vary: opts.vary, varied_factor: opts.variedFactor,
    ...(opts.deck && { deck: opts.deck }),
    diff_count: opts.check.diff_count, judge: opts.judge, profile: opts.profile ?? null, run_kind: 'build',
  };

  const labels = randomBytes(1)[0] & 1 ? ['Y', 'X'] : ['X', 'Y'];
  let legacyKey;
  if (opts.legacy) {
    const mapping = { [labels[0]]: 'a', [labels[1]]: 'b' };
    const salt = randomBytes(16).toString('hex');
    const commitment = await sha256Hex(`${duelId}:${mapping.X}:${mapping.Y}:${salt}`);
    legacyKey = { mapping, salt, commitment };
    summary.blind_commitment = commitment;
  }
  if (opts.dryRun) {
    const arms = Object.fromEntries(ROLES.map((role) => [role, cleanFactors(opts[role])]));
    return {
      exitCode: 0,
      result: {
        dry_run: true, ...summary,
        ...(opts.cost ? { cost_per_arm: scrubValue(opts.cost).value } : {}),
        ...(resolveError ? { resolve_error: resolveError } : {}),
        ...(Object.keys(opts.promptFiles ?? {}).length ? { prompt_files: opts.promptFiles } : {}),
        arms: opts.legacy ? { a: legacySpec(arms.control), b: legacySpec(arms.treatment) } : arms,
        steps: [
          'Resolve one base SHA and run both arms in parallel in separate Boat VMs.',
          'Record both build runs with the shared duel_id.',
          opts.deck ? 'Collect visual artifacts and submit both arms to the Verdict deck, then post duel.completed.'
            : 'Register blind results with Verdict if configured, then post duel.completed to the Record.',
        ],
      },
    };
  }

  const arms = ROLES.map((role, i) => ({
    role, label: opts.legacy ? labels[i] : role,
    run: {
      spec: opts.repo, resolved, context, cmd: opts.commands[role], seat: opts[role].model,
      model: opts[role].model, effort: opts[role].effort, skills: opts[role].skill, mcps: opts[role].mcp, prompt: opts[role].prompt,
      profile: opts.profile, profilesFile: opts.profilesFile, envKeys: opts.envKeys, cost: opts.cost,
      record: Boolean(opts.deck) || opts.record || opts.legacy, verdictMedia: Boolean(opts.deck), ttl: opts.ttl, duelId, kind: 'duel_arm', runKind: 'build', flushPending: false,
      runId: opts.legacy ? `${duelId}.${labels[i]}` : newId('run'),
    },
  }));

  // Prepare both before booting either VM. Profile defaults can mask an
  // apparent difference, for example when both arms already load a skill.
  const inputs = await Promise.all(arms.map(({ run }) => prepareRunInputs(cfg, run, env)));
  const otherHashes = new Map(inputs[1].skills.map(({ name, sha256 }) => [name, sha256]));
  const changedSkills = new Set(inputs[0].skills.filter(({ name, sha256 }) => otherHashes.has(name) && otherHashes.get(name) !== sha256).map(({ name }) => name));
  const effective = arms.map(({ role }, i) => ({
    ...opts[role],
    skill: inputs[i].skills.map(({ name, sha256 }) => changedSkills.has(name) ? `${name}@${sha256}` : name).sort(),
    mcp: Object.keys(inputs[i].scoped?.mcp.mcpServers ?? {}).sort(),
    prompt: opts[role].prompt ? inputs[i].redact(opts[role].prompt).text : null,
  }));
  checkDifference(opts.variedFactor, ...effective);
  for (const { redact } of inputs) summary.hypothesis = redact(summary.hypothesis).text;
  const factors = effective.map((map, i) => {
    const { redact } = inputs[i];
    return cleanFactors({ ...map, cmd: commandString(arms[i].run.cmd.map((arg) => redact(arg).text)) }, redact);
  });

  if (cfg.verdictUrl && !opts.deck) blindedHypothesis(summary.hypothesis, summary.varied_factor, factors);

  await flushOutbox(cfg).catch(() => {});
  const results = await Promise.all(arms.map(async ({ role, label, run }, i) => {
    const write = (s) => io.err(`[${label}] ${s}`);
    try {
      return await executeRun(cfg, {
        ...run,
        meta: {
          arm: role, hypothesis: summary.hypothesis, varied_factor: opts.variedFactor,
          factors: factors[i], judge: opts.judge,
          ...(opts.legacy ? { blind_label: label, vary: opts.vary, blind_commitment: legacyKey.commitment } : {}),
        },
      }, { out: write, err: write }, env, inputs[i]);
    } catch (err) {
      write(`evoke: ${inputs[i].redact(err.message).text}\n`);
      return { exitCode: 1, record: null, ack: null };
    }
  }));

  const mapping = randomBytes(1)[0] & 1 ? { A: 'treatment', B: 'control' } : { A: 'control', B: 'treatment' };
  const salt = randomBytes(16).toString('hex');
  const commitment = await sha256Hex(`${duelId}:${mapping.A}:${mapping.B}:${salt}`);
  const completed = {
    ...summary, blind_commitment: legacyKey?.commitment ?? commitment,
    arms: arms.map(({ role, label }, i) => {
      const { record, ack, exitCode } = results[i];
      return {
        arm: role, label, factors: factors[i], run_id: record?.run_id ?? null,
        exit_code: record?.exit_code ?? exitCode, head_sha: record?.head_sha ?? null,
        evidence_status: record?.evidence_status ?? null, artifact_urls: record?.artifact_urls ?? [],
        transcript_key: record?.transcript_key ?? null, recorded: Boolean(ack?.acked), queued: Boolean(ack?.queued),
      };
    }),
  };
  const slots = { mapping, salt, commitment };
  const key = legacyKey
    ? { ...legacyKey, a: legacySpec(factors[0]), b: legacySpec(factors[1]), verdict_slots: slots }
    : slots;
  saveBlindKey(cfg, duelId, { ...key, runs: Object.fromEntries(completed.arms.map((arm) => [arm.arm, arm.run_id])) });
  completed.verdict_registration = opts.deck ? await registerDeck(cfg, opts, completed, results)
    : await registerDuel(cfg, completed, results);
  if (opts.legacy) {
    const ready = { ...summary, arms: completed.arms.map(({ label, run_id }) => ({ label, run_id })).sort((a, b) => a.label.localeCompare(b.label)) };
    await postEvent(cfg, ready, 'duel.ready', io);
  }
  await postEvent(cfg, completed, 'duel.completed', io);
  const registered = !opts.deck || completed.verdict_registration.status === 'registered';
  return { exitCode: registered && results.every((r) => r.exitCode === 0) ? 0 : 1, result: completed };
}

export { TWINCAST_FACTORS as DUEL_FACTORS, parseTwincastArgs as parseDuelArgs, runTwincast as runDuel };
