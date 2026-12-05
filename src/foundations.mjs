import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { request } from './api.mjs';
import { UsageError } from './errors.mjs';

// Keep the cell names, status precedence and receipt age in sync with Overmind's
// worker/src/cloud/foundations.mjs so the Matrix can render these snapshots.
export const FOUNDATIONS = [
  { id: 'public-website', kind: 'constraints', label: 'Public website' },
  { id: 'health-and-observability', kind: 'invariants', label: 'Health & observability' },
  { id: 'living-visual-gallery', kind: 'stories', label: 'Living visual gallery' },
  { id: 'headless-agent-cli', kind: 'constraints', label: 'Headless agent CLI' },
  { id: 'video-walkthrough-proof', kind: 'invariants', label: 'Video walkthrough proof' },
  { id: 'brand-alignment', kind: 'constraints', label: 'Brand alignment' },
  { id: 'secret-hygiene', kind: 'invariants', label: 'Secret hygiene' },
].map((foundation) => ({ ...foundation, unit: `foundations/${foundation.kind}/${foundation.id}` }));

const DEFAULT_REPOS = ['verdict', 'evoke', 'mirari', 'overmind', 'spellbook', 'scry', 'misty-step'].map((name) => `misty-step/${name}`);
const LLMS_PATHS = ['llms.txt', 'public/llms.txt', 'site/llms.txt', 'docs/llms.txt'];
const STATES = ['PASS', 'FAIL', 'WAIVED', 'STALE', 'UNWIRED'];
const STALE_DAYS = 30;
const SCHEMA = 'evoke.foundations.audit/v1';
const DAY_MS = 86_400_000;

function clip(value, max) {
  const text = value == null ? '' : String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// The Matrix reads only package adoption and waivers from this manifest.
function parseMirariYaml(text) {
  const manifest = { adopted: false, waivers: new Map() };
  if (typeof text !== 'string') return manifest;
  let section;
  let waiver;
  const flush = () => {
    if (waiver?.intent_id) manifest.waivers.set(waiver.intent_id, waiver);
    waiver = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trimEnd();
    const top = /^([a-z_]+):/.exec(line);
    if (top) {
      flush();
      section = top[1];
      continue;
    }
    const item = /^\s*-\s+([a-z_]+):\s*(.*)$/.exec(line);
    const field = item ?? /^\s+([a-z_]+):\s*(.*)$/.exec(line);
    if (!field) continue;
    const [, key, rawValue] = field;
    const value = rawValue.trim().replace(/^["']|["']$/g, '');
    if (section === 'packages' && key === 'name' && value === 'foundations') manifest.adopted = true;
    if (section === 'waivers') {
      if (item) {
        flush();
        waiver = {};
      }
      if (waiver) waiver[key] = value;
    }
  }
  flush();
  return manifest;
}

function judgeCell(waiver, receiptText, now) {
  const today = new Date(now).toISOString().slice(0, 10);
  if (waiver && /^\d{4}-\d{2}-\d{2}$/.test(waiver.review_by || '') && waiver.review_by < today) {
    return { status: 'FAIL', reason: `Waiver expired ${waiver.review_by}` };
  }
  let receipt;
  if (receiptText) {
    try { receipt = JSON.parse(receiptText); } catch { receipt = null; }
    // The pinned Mirari CLI emits v2, which keeps the Matrix's v1 status fields.
    if (!['mirari.receipt/v1', 'mirari.receipt/v2'].includes(receipt?.schema)) return { status: 'FAIL', reason: 'Receipt is not a valid Mirari receipt' };
  }
  const recorded = Date.parse(receipt?.recorded_at || '');
  const old = Number.isFinite(recorded) && now - recorded > STALE_DAYS * DAY_MS;
  if (receipt?.verdict === 'pass' && !old) {
    const commit = /^[a-f0-9]{40}$/.test(receipt.commit || '') ? ` at ${receipt.commit.slice(0, 7)}` : '';
    return { status: 'PASS', reason: `Receipt passed${commit}`, checkedAt: receipt.recorded_at };
  }
  if (waiver) {
    return { status: 'WAIVED', reason: clip(`${waiver.reason || 'Waived'}${waiver.review_by ? ` · through ${waiver.review_by}` : ''}`, 200) };
  }
  if (receipt?.verdict === 'pass') {
    return { status: 'STALE', reason: `Receipt older than ${STALE_DAYS} days; Overmind does not re-hash its ground`, checkedAt: receipt.recorded_at };
  }
  if (receipt?.verdict === 'fail') return { status: 'FAIL', reason: 'Latest receipt failed', checkedAt: receipt.recorded_at };
  return { status: 'FAIL', reason: 'Unproved: no receipt committed' };
}

const receiptPath = (foundation) => `.mirari/receipts/${foundation.unit}.json`;

export function foundationsQuery(repos) {
  const blob = (key, path) => `${key}: object(expression: ${JSON.stringify(`HEAD:${path}`)}) { ... on Blob { text } }`;
  const files = [blob('y', 'mirari.yaml'), blob('lock', '.mirari/packages.lock'), blob('gallery', 'gallery/manifest.json'),
    ...FOUNDATIONS.map((f, i) => blob(`f${i}`, receiptPath(f))),
    ...LLMS_PATHS.map((path, i) => blob(`llms${i}`, path)),
  ].join(' ');
  return `query EvokeFoundations { ${repos.map((repo, i) => {
    const [owner, name] = repo.split('/');
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
      head: defaultBranchRef { name target { oid } } ${files}
    }`;
  }).join(' ')} }`;
}

function readProject(repo, node, source, now) {
  const repoUrl = `https://github.com/${repo}`;
  const hasYaml = typeof node?.y?.text === 'string';
  const { adopted, waivers } = parseMirariYaml(node?.y?.text);
  const commit = /^[a-f0-9]{40}$/.test(node?.head?.target?.oid || '') ? node.head.target.oid : null;
  const cells = Object.fromEntries(FOUNDATIONS.map((foundation, i) => {
    let cell;
    if (source.status !== 'OK') cell = { status: source.status, reason: source.reason, source: 'none' };
    else if (!node) cell = { status: 'UNWIRED', reason: 'GitHub could not read this repository with the configured token', source: 'github' };
    else if (!adopted) cell = { status: 'UNWIRED', reason: hasYaml ? 'mirari.yaml does not vendor the foundations package' : 'No mirari.yaml at HEAD: foundations not adopted', source: 'github' };
    else cell = {
      ...judgeCell(waivers.get(foundation.unit), node[`f${i}`]?.text, now),
      source: 'github', url: `${repoUrl}/blob/${commit || 'HEAD'}/${receiptPath(foundation)}`,
    };
    return [foundation.id, cell];
  }));
  const status = ['FAIL', 'STALE', 'UNWIRED', 'WAIVED', 'PASS'].find((s) => Object.values(cells).some((cell) => cell.status === s));
  return {
    repo, name: repo.split('/')[1], repoUrl, head: commit?.slice(0, 7) ?? null, commit,
    branch: clip(node?.head?.name, 80), status, cells,
    evidence: {
      mirari_yaml: hasYaml, foundations_vendored: adopted, packages_lock: typeof node?.lock?.text === 'string',
      gallery_manifest: typeof node?.gallery?.text === 'string',
      llms_txt: LLMS_PATHS.filter((_, i) => typeof node?.[`llms${i}`]?.text === 'string'),
    },
  };
}

export function parseFoundationsArgs([action, ...args]) {
  if (action !== 'audit') throw new UsageError('usage: evoke foundations audit [--repos owner/repo,...] [--record] [--json]');
  let values;
  try {
    ({ values } = parseArgs({ args, options: { repos: { type: 'string' }, record: { type: 'boolean' }, json: { type: 'boolean' } } }));
  } catch (err) { throw new UsageError(err.message); }
  const repos = values.repos === undefined ? DEFAULT_REPOS : [...new Set(values.repos.split(',').map((repo) => repo.trim().toLowerCase()))];
  if (repos.some((repo) => !/^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/.test(repo))) throw new UsageError('--repos needs a comma-separated list of owner/repo names');
  return { repos, record: values.record, json: values.json };
}

function githubToken(env) {
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (token) return token;
  const result = spawnSync('gh', ['auth', 'token', '--hostname', 'github.com'], { env, encoding: 'utf8', timeout: 5000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

async function githubReads(token, repos, timeout, fetcher) {
  const response = await fetcher('https://api.github.com/graphql', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout || 30_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'evoke-foundations' },
    body: JSON.stringify({ query: foundationsQuery(repos) }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (!body?.data || !repos.every((_, i) => Object.hasOwn(body.data, `r${i}`))) throw new Error('incomplete GraphQL data');
  // GitHub reports missing repositories as null plus a GraphQL error. A field
  // failure within a readable repository would make receipt state ambiguous.
  if (body.errors?.some((error) => error.path?.length !== 1 || body.data[error.path[0]] !== null)) throw new Error('GraphQL field read failed');
  return body.data;
}

export async function auditFoundations(cfg, opts, env = process.env, fetcher = fetch, now = Date.now()) {
  const token = githubToken(env);
  const at = new Date(now).toISOString();
  const github = { source: 'github', status: 'UNWIRED', reason: 'Set GH_TOKEN or run gh auth login to read GitHub', fetchedAt: null, ageSeconds: null };
  let reads;
  if (token) {
    try {
      reads = await githubReads(token, opts.repos, cfg.timeoutMs, fetcher);
      Object.assign(github, { status: 'OK', reason: null, fetchedAt: at, ageSeconds: 0 });
    } catch (err) {
      Object.assign(github, { status: 'STALE', reason: `GitHub read failed (${err.message})` });
    }
  }
  const projects = opts.repos.map((repo, i) => readProject(repo, reads?.[`r${i}`], github, now));
  const counts = Object.fromEntries(STATES.map((state) => [state, 0]));
  for (const project of projects) for (const cell of Object.values(project.cells)) counts[cell.status] += 1;
  const snapshot = { ok: github.status === 'OK', schema: SCHEMA, audited_at: at, foundations: FOUNDATIONS, projects, counts, sources: { github } };
  if (opts.record && snapshot.ok) {
    const { data } = await request(cfg, 'POST', '/v1/foundations/audits', { json: snapshot });
    snapshot.audit_id = data.audit_id;
  }
  return snapshot;
}
