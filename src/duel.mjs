// `evoke duel`: two blind arms that differ in exactly one factor.
//
// diff_count == 1 is enforced fail-closed: --vary must name one factor, and
// --a / --b must differ on that factor and nothing else. Both arms start from
// the same resolved base_sha and are recorded under one shared duel_id, ready
// for `verdict` to judge.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newId, sha256Hex, toHex } from './hash.mjs';
import { resolveRemoteRef } from './git.mjs';
import { executeRun } from './run.mjs';
import { request } from './api.mjs';
import { UsageError } from './council.mjs';

export const DUEL_FACTORS = Object.freeze(['cmd', 'seat', 'skills', 'prompt']);
export const JUDGES = Object.freeze(['human', 'frontier']);

/**
 * Parse an arm spec: either JSON (`{"cmd":"npm test","skills":["tdd"]}`) or
 * `key=value` pairs separated by commas (`cmd=npm test,skills=tdd+lint`).
 * A comma only starts a new pair when it is followed by a known `key=`, so
 * commands may contain commas.
 */
export function parseArmSpec(text, label) {
  if (typeof text !== 'string' || text.trim() === '') throw new UsageError(`--${label} needs an arm spec`);
  let obj;
  const t = text.trim();
  if (t.startsWith('{')) {
    try {
      obj = JSON.parse(t);
    } catch (err) {
      throw new UsageError(`--${label} is not valid JSON: ${err.message}`);
    }
  } else {
    obj = {};
    const keys = DUEL_FACTORS.join('|');
    for (const part of t.split(new RegExp(`,(?=\\s*(?:${keys})\\s*=)`))) {
      const eq = part.indexOf('=');
      if (eq === -1) throw new UsageError(`--${label}: expected key=value, got "${part}"`);
      const k = part.slice(0, eq).trim();
      if (k in obj) throw new UsageError(`--${label}: duplicate key "${k}"`);
      obj[k] = part.slice(eq + 1).trim();
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new UsageError(`--${label} must be an object`);
  for (const k of Object.keys(obj)) {
    if (!DUEL_FACTORS.includes(k)) throw new UsageError(`--${label}: unknown key "${k}" (allowed: ${DUEL_FACTORS.join(', ')})`);
  }
  return normalizeArm(obj, label);
}

function normalizeArm(obj, label) {
  const arm = {};
  for (const k of DUEL_FACTORS) {
    if (obj[k] == null || obj[k] === '') continue;
    if (k === 'skills') {
      const list = Array.isArray(obj[k]) ? obj[k] : String(obj[k]).split(/[+|]/);
      const set = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))].sort();
      if (set.length) arm.skills = set;
    } else {
      if (typeof obj[k] !== 'string') throw new UsageError(`--${label}: "${k}" must be a string`);
      arm[k] = obj[k];
    }
  }
  if (!arm.cmd) throw new UsageError(`--${label}: every arm needs cmd=...`);
  return arm;
}

/** Factors on which two normalized arms differ. */
export function diffArms(a, b) {
  return DUEL_FACTORS.filter((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null));
}

/**
 * Enforce diff_count == 1 on exactly the declared factor. Throws UsageError
 * (exit 2) for identical arms, multi-factor arms, or a mismatched --vary.
 */
export function validateDuel({ vary, a, b }) {
  if (!vary || /[,\s+]/.test(vary)) throw new UsageError('--vary must name exactly one factor', { diff_count: null });
  if (!DUEL_FACTORS.includes(vary)) throw new UsageError(`--vary must be one of: ${DUEL_FACTORS.join(', ')}`, { diff_count: null });
  const differing = diffArms(a, b);
  const details = { diff_count: differing.length, differing, vary };
  if (differing.length === 0) throw new UsageError('arms are identical (diff_count == 0); a duel needs exactly one difference', details);
  if (differing.length > 1) throw new UsageError(`arms differ on ${differing.length} factors (${differing.join(', ')}); a duel needs diff_count == 1`, details);
  if (differing[0] !== vary) throw new UsageError(`arms differ on "${differing[0]}" but --vary is "${vary}"`, details);
  return details;
}

export function parseDuelArgs(argv) {
  const opts = { repo: null, vary: null, a: null, b: null, judge: 'human', dryRun: false, json: false, ttl: 3600 };
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const val = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new UsageError(`${flag} needs a value`);
      return argv[++i];
    };
    const once = (k) => {
      if (k in raw) throw new UsageError(`${flag} given twice`);
      raw[k] = val();
    };
    if (flag === '--repo') once('repo');
    else if (flag === '--vary') once('vary');
    else if (flag === '--a') once('a');
    else if (flag === '--b') once('b');
    else if (flag === '--judge') once('judge');
    else if (flag === '--ttl') once('ttl');
    else if (flag === '--dry-run') opts.dryRun = true;
    else if (flag === '--json') opts.json = true;
    else throw new UsageError(`unknown flag for evoke duel: ${arg}`);
  }
  for (const k of ['repo', 'vary', 'a', 'b']) {
    if (!raw[k]) throw new UsageError('usage: evoke duel --repo <owner/repo@ref> --vary <factor> --a <spec> --b <spec> [--judge human|frontier] [--dry-run] [--json]');
  }
  opts.repo = raw.repo;
  opts.vary = raw.vary;
  opts.a = parseArmSpec(raw.a, 'a');
  opts.b = parseArmSpec(raw.b, 'b');
  if (raw.judge) opts.judge = raw.judge;
  if (!JUDGES.includes(opts.judge)) throw new UsageError(`--judge must be one of: ${JUDGES.join(', ')}`);
  if (raw.ttl) opts.ttl = Number(raw.ttl);
  if (!Number.isInteger(opts.ttl) || opts.ttl < 60 || opts.ttl > 86_400) throw new UsageError('--ttl must be an integer between 60 and 86400');
  opts.check = validateDuel(opts);
  return opts;
}

function blindAssignment() {
  const r = new Uint8Array(1);
  crypto.getRandomValues(r);
  return r[0] % 2 === 0 ? { X: 'a', Y: 'b' } : { X: 'b', Y: 'a' };
}

export async function runDuel(cfg, opts, io) {
  const duelId = opts.duelId || newId('duel');
  let resolved = null;
  let resolveError = null;
  try {
    resolved = await resolveRemoteRef(opts.repo, { gitBase: cfg.gitBase });
  } catch (err) {
    if (!opts.dryRun) throw err;
    resolveError = err.message;
  }
  const mapping = blindAssignment();
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const salt = toHex(saltBytes);
  const commitment = await sha256Hex(`${duelId}:${mapping.X}:${mapping.Y}:${salt}`);
  const arms = ['X', 'Y'].map((label) => ({ label, spec: opts[mapping[label]] }));
  const summary = {
    duel_id: duelId,
    repo: opts.repo,
    base_sha: resolved?.base_sha || null,
    resolved_ref: resolved?.resolved_ref || null,
    vary: opts.vary,
    diff_count: opts.check.diff_count,
    judge: opts.judge,
    blind_commitment: commitment,
  };

  if (opts.dryRun) {
    return {
      exitCode: 0,
      result: {
        dry_run: true,
        ...summary,
        ...(resolveError ? { resolve_error: resolveError } : {}),
        arms: { a: opts.a, b: opts.b },
        steps: [
          'resolve base_sha once (git ls-remote, tags peeled)',
          'evoke run arm X and arm Y in parallel, each on its own disposable Boat VM at the same base_sha',
          `POST /v1/runs x2 (kind duel_arm, duel_id ${duelId}); POST /v1/events duel.ready`,
          `judge: ${opts.judge} via verdict, on blinded outputs X/Y`,
        ],
      },
    };
  }

  // Keep the unblinding key locally; only its commitment goes to the Record.
  const dir = join(cfg.stateDir, 'duels');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${duelId}.json`), JSON.stringify({ duel_id: duelId, mapping, salt, commitment, a: opts.a, b: opts.b }, null, 2), { mode: 0o600 });

  const results = await Promise.all(arms.map(({ label, spec }) => executeRun(cfg, {
    spec: opts.repo,
    resolved,
    cmd: [spec.cmd],
    seat: spec.seat || `arm-${label}`,
    skills: spec.skills || [],
    prompt: spec.prompt || null,
    record: true,
    ttl: opts.ttl,
    duelId,
    kind: 'duel_arm',
    runId: `${duelId}.${label}`,
    meta: { blind_label: label, vary: opts.vary, judge: opts.judge, blind_commitment: commitment, ...(spec.prompt ? { prompt: spec.prompt } : {}) },
  }, { out: (s) => io.err(`[${label}] ${s}`), err: (s) => io.err(`[${label}] ${s}`) })));

  await request(cfg, 'POST', '/v1/events', {
    json: { event_type: 'duel.ready', source: 'evoke', event_id: `${duelId}.ready`, repo: opts.repo, payload: { ...summary, arms: arms.map((a, i) => ({ label: a.label, run_id: results[i].record?.run_id })) } },
  }).catch((err) => io.err(`evoke: could not post duel.ready event: ${err.message}\n`));

  return {
    exitCode: results.every((r) => r.exitCode === 0) ? 0 : 1,
    result: {
      ...summary,
      arms: arms.map((a, i) => ({
        label: a.label,
        run_id: results[i].record?.run_id,
        exit_code: results[i].record?.exit_code,
        evidence_status: results[i].record?.evidence_status,
        recorded: Boolean(results[i].ack?.acked),
      })),
    },
  };
}
