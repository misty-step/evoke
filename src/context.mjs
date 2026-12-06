import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { laws } from './context-check.mjs';
import { request } from './api.mjs';
import { loadConfig } from './config.mjs';
import { UsageError } from './errors.mjs';
import { sha256Hex } from './hash.mjs';
import { scrub, scrubValue } from './scrub.mjs';
import { getVerdictStandings, getVerdictTasteVotes, listVerdictDecks } from './verdict.mjs';

const anchors = ['slop.cc', 'overmind-c01', 'scry-polish-s06', 'upkeep-cc-u01'];
export const DEFAULT_VISUAL_CRITIC_SEAT = 'claude-fable-5-2';

export function calibratedCriticConfig() {
  return {
    seat: DEFAULT_VISUAL_CRITIC_SEAT,
    harness: 'claude-code',
    effort: 'default',
    rubric: 'evoke context + ibelick/extract-taste structural craft rubric',
    evidence: 'The 2026-12-06 Critic Calibration Meta-Eval covered 192 strictly leak-free held-out blind judgments across 16 Phaedrus Verdict decks. ' +
      'Fable agreed with Phaedrus on 13 of 16 (81.2%) in 58.9s. ' +
      'claude-opus-5-5 reached 68.8%, gemini-4-neon-high 68.8% in 169.6s, and gpt-6.2-astra 62.5%. Unanchored raw critics averaged 56.2%.',
  };
}

const routing = {
  [DEFAULT_VISUAL_CRITIC_SEAT]: 'Default pixel and visual taste critic',
  'claude-opus-5-5': 'Secondary cold cross-family code and architecture verifier',
  'gemini-4-carbon-high': 'Secondary cold cross-family code and architecture verifier',
  'gemini-4-neon-high': 'Natural copywriting and synthesis',
  'gpt-6.2-astra': 'Combinatorial and clean-room engineering (medium/high)',
  'gpt-6.2-sol': 'Fast UI construction (medium)',
};
const limits = { 'taste-context.md': 16_000, 'science-context.md': 12_000 };
const unique = (values) => [...new Set(values.filter(Boolean))].sort();
const array = (value) => Array.isArray(value) ? value : [];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function compact(text, max) {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  let end = max - 5;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end) + '…\n';
}

function cleaner(cfg) {
  const secrets = [cfg.token, cfg.verdictClientSecret, cfg.verdictClientId].filter(Boolean);
  return (value) => {
    let text = String(value ?? '').toWellFormed().replaceAll('\0', '');
    for (const secret of secrets) text = text.replaceAll(secret, '[REDACTED]');
    return scrub(text);
  };
}

function mediaUrl(href, base) {
  if (typeof href !== 'string' || !href.trim()) return null;
  try {
    const url = new URL(href, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    // Signed media links are credentials. Keep the durable path for reference.
    for (const key of [...url.searchParams.keys()]) {
      if (/token|secret|signature|credential|api[_-]?key|^sig$|^x-amz-|^x-goog-/i.test(key)) url.searchParams.delete(key);
    }
    return url.href;
  } catch { return null; }
}

async function rankings(cfg) {
  const { decks } = await listVerdictDecks(cfg);
  const results = await Promise.allSettled(decks.filter((d) => d?.kind === 'ranking').map(async (d) => {
    const { rows } = await getVerdictStandings(cfg, d.list ?? d.id, d.lens);
    return rows.map((r) => ({
      deck: d.id, id: r.id, title: r.title ?? '', elo: r.rating ?? r.elo,
      wins: r.wins ?? 0, losses: r.losses ?? 0, bothWeak: r.bothWeak ?? 0,
      desktop: mediaUrl(r.media?.desktop ?? r.media?.desktop_dark, cfg.verdictUrl), mobile: mediaUrl(r.media?.mobile, cfg.verdictUrl),
      notes: unique([...array(r.notes), r.taste_note].filter((n) => typeof n === 'string')),
    }));
  }));
  return {
    rows: results.flatMap((r) => r.status === 'fulfilled' ? r.value : []),
    unavailable: results.filter((r) => r.status === 'rejected').length,
  };
}

async function localTaste(env, name, parse) {
  const roots = [env.EVOKE_SUPERCORTEX_DIR, join(env.HOME || homedir(), 'chief/supercortex'),
    resolve('../supercortex'), fileURLToPath(new URL('../../supercortex/', import.meta.url))];
  for (const root of roots.filter(Boolean)) {
    try { return parse(await readFile(join(root, 'taste', name), 'utf8')); } catch { /* try next checkout */ }
  }
  return null;
}

async function recentDuels(cfg) {
  const sql = "SELECT payload_json FROM events WHERE event_type IN ('duel.completed','duel.judged','duel.settled') ORDER BY seq DESC LIMIT 200";
  const { data } = await request(cfg, 'POST', '/v1/sql', { json: { sql } });
  return data.rows.flatMap(([raw]) => {
    try { return [JSON.parse(raw)]; } catch { return []; }
  });
}

function statistics(runs, duels) {
  const seats = new Map();
  function seat(name) {
    if (!seats.has(name)) seats.set(name, { model: name, runs: 0, passed: 0, wins: 0 });
    return seats.get(name);
  }
  const models = new Map();
  for (const run of runs) {
    const model = run?.meta?.factors?.model || run?.model || run?.seat;
    if (typeof model !== 'string' || !model) continue;
    models.set(run.run_id, model);
    if (!Number.isInteger(run.exit_code)) continue;
    const counts = seat(model);
    counts.runs++;
    if (run.exit_code === 0) counts.passed++;
  }
  // A later judgment can name a role while the earlier completion holds its model.
  const armsByDuel = new Map();
  for (const duel of duels) {
    if (duel?.duel_id && Array.isArray(duel.arms) && duel.arms.length && !armsByDuel.has(duel.duel_id)) {
      armsByDuel.set(duel.duel_id, duel.arms);
    }
  }
  const counted = new Set();
  for (const duel of duels) {
    if (!duel || counted.has(duel.duel_id)) continue;
    const winner = duel.winner_arm ?? duel.winner;
    const arm = array(armsByDuel.get(duel.duel_id)).find((a) => a &&
      ((duel.winner_run_id && a.run_id === duel.winner_run_id) || (winner && a.arm === winner)));
    const model = duel.winner_model || arm?.factors?.model || models.get(duel.winner_run_id ?? arm?.run_id);
    if (typeof model === 'string' && model) {
      seat(model).wins++;
      counted.add(duel.duel_id);
    }
  }
  return [...seats.values()].sort((a, b) => compare(a.model, b.model)).map((s) => ({
    ...s, pass_rate: s.runs ? Number((s.passed / s.runs).toFixed(3)) : null,
  }));
}

// Hash the ordered, named UTF-8 documents. Identical mounts reproduce the digest offline.
async function bundle(files) {
  return { files, context_digest: 'sha256:' + await sha256Hex(JSON.stringify(Object.entries(files))) };
}

export async function readContextDir(dir, cfg) {
  const files = {};
  for (const [name, max] of Object.entries(limits)) {
    const bytes = await readFile(join(dir, name));
    if (bytes.includes(0) || bytes.length > max) throw new UsageError(`Invalid text context file: ${name}`);
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    files[name] = compact(cleaner(cfg)(value).text, max);
  }
  return bundle(files);
}

export async function compileContext(cfg = loadConfig(), { top = 8, out, env = process.env } = {}) {
  if (!Number.isSafeInteger(top) || top < 1) throw new UsageError('--top needs a positive integer');
  const status = {};
  async function source(key, enabled, fetch, fallback) {
    status[key] = enabled ? 'available' : 'unconfigured';
    if (enabled) {
      try { return await fetch(); } catch { status[key] = 'unavailable'; }
    }
    return fallback;
  }
  const [rank, votes, runs, duels, references, owner] = await Promise.all([
    source('standings', cfg.verdictUrl, () => rankings(cfg), { rows: [] }),
    source('votes', cfg.verdictUrl, () => getVerdictTasteVotes(cfg), []),
    source('runs', cfg.token, async () => {
      const { data } = await request(cfg, 'GET', '/v1/runs?limit=200');
      if (!Array.isArray(data.runs)) throw new Error('Invalid run list');
      return data.runs;
    }, []),
    source('duels', cfg.token, () => recentDuels(cfg), []),
    localTaste(env, 'references/index.json', JSON.parse),
    localTaste(env, 'owner-taste.md', (s) => s),
  ]);
  if (rank.unavailable) status.standings = 'partial';
  const tie = (a, b) => compare(a.deck, b.deck) || compare(a.id, b.id);
  const loved = rank.rows.filter((r) => r.wins > 0).sort((a, b) => b.elo - a.elo || tie(a, b)).slice(0, top);
  const hated = rank.rows.filter((r) => r.losses > 0 || r.bothWeak > 0).sort((a, b) => a.elo - b.elo || tie(a, b)).slice(0, top);
  const notes = unique([...rank.rows.flatMap((r) => r.notes.map((n) => `${r.deck}/${r.id}: ${n}`)),
    ...votes.filter((v) => typeof v?.taste_note === 'string').map((v) =>
      `${[v.list, v.lens, v.duel, v.left, v.right, v.outcome].filter(Boolean).join(' / ')}: ${v.taste_note}`)]);
  const metadata = scrubValue({ sources: status, loved, hated, notes, references, owner, anchors, laws, routing,
    calibrated_critic: calibratedCriticConfig(), statistics: statistics(runs, duels) }, cleaner(cfg)).value;
  const section = (title, rows, max) => `\n## ${title}\n` + compact(rows.map((s) => '- ' + s).join('\n') + '\n', max);
  const candidates = (rows) => rows.map((r) => [
    `${r.deck}/${r.id} — ${r.title} (Elo ${r.elo}, ${r.wins}W/${r.losses}L, bothWeak ${r.bothWeak})`,
    r.desktop && `Desktop: ${r.desktop}`, r.mobile && `Mobile: ${r.mobile}`, ...r.notes,
  ].filter(Boolean).join(' · '));
  const liveAnchors = metadata.loved.slice(0, 3).map((r) => r.id).join(', ');
  const anchorLine = `Loved anchors: ${anchors.join(', ')}${liveAnchors ? '; live: ' + liveAnchors : ''}`;
  const taste = '# Taste context\n\n## Hard Anti-Slop Laws\n' + laws.map((s) => '- ' + s).join('\n') +
    `\n${anchorLine}\n` +
    section('Top loved', candidates(metadata.loved), 3400) + section('Bottom hated', candidates(metadata.hated), 2700) +
    section('Owner vote and candidate notes', metadata.notes, 4900) +
    section('Aesthetic references', references ? [JSON.stringify(metadata.references)] : [], 2000) +
    section('Owner taste', owner ? [metadata.owner] : [], 2000);
  const critic = metadata.calibrated_critic;
  const science = '# Science context\n' + section('6-Seat Frontier Routing Law',
    Object.entries(routing).map(([m, role]) => `${m}: ${role}`), 2000) +
    section('Calibrated visual critic', [
      `${critic.seat} (${critic.harness}, ${critic.effort}) with ${critic.rubric}`,
      critic.evidence,
    ], 2000) +
    section('Recent Record results', metadata.statistics.map((s) =>
      `${s.model}: ${s.passed}/${s.runs} runs passed, pass rate ${s.pass_rate ?? 'unknown'}, ${s.wins} duel wins`), 11000);
  const compiled = await bundle({ 'taste-context.md': compact(taste, limits['taste-context.md']),
    'science-context.md': compact(science, limits['science-context.md']) });
  if (out) {
    await mkdir(out, { recursive: true });
    for (const [name, text] of Object.entries(compiled.files)) await writeFile(join(out, name), text, 'utf8');
    await writeFile(join(out, 'context.json'), JSON.stringify({ context_digest: compiled.context_digest, ...metadata }, null, 2) + '\n');
  }
  return { ...compiled, metadata };
}

export function contextPreamble(context) {
  const anchorLine = /^Loved anchors: .{1,512}$/m.exec(context.files['taste-context.md'])?.[0];
  return [
    '# Injected Eval & Taste Context',
    'Read $EVOKE_TASTE_CONTEXT before building or critiquing.',
    'Use $EVOKE_SCIENCE_CONTEXT for seat routing and recent evals.',
    anchorLine ?? `Loved anchors: ${anchors.join(', ')}`,
    'Hard Anti-Slop Laws: no uppercase eyebrows, broadsheet grids, banned copy or staff nav leaks.',
    'Use one crisp hero promise and 2–3 word CTAs.',
  ].join('\n') + '\n\n';
}

export { checkHtmlAgainstContext } from './context-check.mjs';
