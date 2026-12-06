import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { request } from './api.mjs';
import { UsageError } from './errors.mjs';
import { sha256Hex } from './hash.mjs';
import { parseYaml } from './rules.mjs';

const exec = promisify(execFile);
const WINDOW_MS = 45 * 86_400_000;
const dispositions = ['Dissolve', 'Consolidate', 'Rewrite', 'Renew'];

export function sunsetPlan(registry, failureCounts, at) {
  if (registry?.schema !== 'evoke.sunset/v1' || !Array.isArray(registry.entries)) {
    throw new Error('fleet/sunset.yaml requires evoke.sunset/v1 and an entries list');
  }
  const ids = new Set();
  const paths = new Set();
  return registry.entries.flatMap(entry => {
    const { id, kind, path, expires, disposition } = entry ?? {};
    const deadline = typeof expires === 'string' ? Date.parse(expires) : NaN;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(id) || ids.has(id)
        || !['rule', 'skill', 'decision'].includes(kind)
        || typeof path !== 'string' || !/^[\w.][\w./-]*$/.test(path)
        || path.split('/').some(part => !part || ['.', '..', '.git'].includes(part.toLowerCase()))
        || path === 'fleet/sunset.yaml' || path.startsWith('fleet/sunset-reviews/')
        || paths.has(path) || Object.keys(entry).some(key => !['id', 'kind', 'path', 'expires', 'disposition'].includes(key))
        || !Number.isFinite(deadline)
        || new Date(deadline).toISOString().slice(0, 10) !== expires
        || (disposition !== undefined && !dispositions.includes(disposition))) {
      throw new Error(`invalid or duplicate sunset entry ${id ?? ''}`);
    }
    ids.add(id);
    paths.add(path);
    if (deadline > at) return [];
    const failures = failureCounts.get(id) ?? 0;
    return [{ ...entry, failures, disposition: disposition ?? (failures ? 'Rewrite' : 'Dissolve') }];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

async function failureCounts(cfg, repo, since, until) {
  // The repo is validated before it reaches this query. IDs come from recorded
  // failure traces, so unrelated failures cannot keep an entry alive.
  const { data } = await request(cfg, 'POST', '/v1/sql', { json: { sql: `
    SELECT j.value AS id, COUNT(DISTINCT r.run_id) AS failures
    FROM runs r, json_each(r.meta_json, '$.governance_ids') j
    WHERE r.repo = '${repo}' AND r.exit_code <> 0 AND j.type = 'text'
      AND julianday(r.created_at) >= julianday('${since}')
      AND julianday(r.created_at) <= julianday('${until}')
    GROUP BY j.value LIMIT 1000` } });
  if (data.rows.length === 1000) throw new Error('sunset evidence exceeds the query limit');
  return new Map(data.rows);
}

function proposal(repo, plan, since, until) {
  return [
    `# Quintessence review for ${repo}`, '',
    `Failure traces from ${since} through ${until} (UTC).`, '',
    'Expired entries with no disposition or linked failure traces default to Dissolve.',
    'Consolidate and Rewrite require reviewers to supply the replacement before merging.',
    ...dispositions.flatMap(disposition => [
      '', `## ${disposition}`, '',
      ...plan.filter(entry => entry.disposition === disposition).map(entry =>
        `- \`${entry.id}\` (${entry.kind}), \`${entry.path}\`, expired ${entry.expires}, ${entry.failures} linked failures`),
    ]),
    '',
  ].join('\n');
}

async function openProposal(env, remote, repo, base, head, plan, registry, body, at) {
  const decisions = plan.map(({ id, path, expires, disposition }) => [id, path, expires, disposition]);
  const branch = `evoke/sunset-${(await sha256Hex(JSON.stringify([base, decisions]))).slice(0, 16)}`;
  const gh = args => exec('gh', args, { env });
  const prs = await gh(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'all', '--json', 'url']);
  const existing = JSON.parse(prs.stdout)[0];
  if (existing) return existing.url;

  const temp = await mkdtemp(join(tmpdir(), 'evoke-sunset-'));
  const checkout = join(temp, 'checkout');
  const git = (args, cwd = checkout) => exec('git', args, { cwd, env });
  let added = false;
  try {
    const bodyFile = join(temp, 'proposal.md');
    await writeFile(bodyFile, body);
    const draft = plan.some(entry => ['Rewrite', 'Consolidate'].includes(entry.disposition));
    const createPr = async () => {
      const { stdout } = await gh(['pr', 'create', '--repo', repo, '--base', base, '--head', branch,
        '--title', 'Review expired rules, skills, and decisions', '--body-file', bodyFile,
        ...(draft ? ['--draft'] : [])]);
      return stdout.trim();
    };
    const ref = `refs/heads/${branch}`;
    const remoteBranch = async () => Boolean((await git(['ls-remote', '--heads', remote, ref], temp)).stdout.trim());
    if (await remoteBranch()) return await createPr();
    await git(['worktree', 'add', '--detach', checkout, head], process.cwd());
    added = true;
    const report = `fleet/sunset-reviews/${branch.split('/')[1]}.md`;
    await mkdir(join(checkout, 'fleet/sunset-reviews'), { recursive: true });
    await writeFile(join(checkout, report), body);
    await git(['add', '--', report]);
    const changes = new Map(plan.map(entry => [entry.id, entry.disposition]));
    const dissolved = plan.filter(entry => entry.disposition === 'Dissolve');
    for (const entry of dissolved) await git(['--literal-pathspecs', 'rm', '--', entry.path]);
    if (dissolved.length || plan.some(entry => entry.disposition === 'Renew')) {
      const expires = new Date(at + WINDOW_MS).toISOString().slice(0, 10);
      const entries = registry.entries.filter(entry => changes.get(entry.id) !== 'Dissolve').map(entry => {
        if (changes.get(entry.id) !== 'Renew') return entry;
        const { disposition, ...renewed } = entry;
        return { ...renewed, expires };
      });
      // JSON is a YAML subset. Use block mapping for the schema and one flow mapping per entry.
      const content = entries.length
        ? `schema: evoke.sunset/v1\nentries:\n${entries.map(entry =>
          `  - { ${Object.entries(entry).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(', ')} }\n`).join('')}`
        : 'schema: evoke.sunset/v1\nentries: []\n';
      await writeFile(join(checkout, 'fleet/sunset.yaml'), content);
      await git(['add', '--', 'fleet/sunset.yaml']);
    }
    await git(['commit', '-m', 'Review expired rules, skills, and decisions']);
    try {
      await git(['push', remote, `HEAD:${ref}`]);
    } catch (error) {
      if (!(await remoteBranch())) throw error;
    }
    return await createPr();
  } finally {
    try {
      if (added) await git(['worktree', 'remove', '--force', checkout], process.cwd());
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}

export async function runReaper(cfg, args, env, io) {
  const [repoFlag, repo, baseFlag, base, open, ...rest] = args;
  if (repoFlag !== '--repo' || !/^[\w-]+\/[\w-]+$/.test(repo ?? '')
      || baseFlag !== '--base' || !/^[\w][\w./-]*$/.test(base ?? '')
      || (open !== undefined && open !== '--open-pr') || rest.length) {
    throw new UsageError('usage: evoke reaper --repo <owner/repo> --base <branch> [--open-pr]');
  }
  const git = async args => (await exec('git', args, { env })).stdout;
  // Inspect the named repo's base, including when a dispatcher supplied a detached checkout.
  const remote = `${cfg.gitBase}/${repo}.git`;
  await git(['fetch', '--no-tags', remote, `refs/heads/${base}`]);
  const head = (await git(['rev-parse', 'FETCH_HEAD'])).trim();
  if (!(await git(['ls-tree', '--name-only', head, '--', 'fleet/sunset.yaml'])).trim()) {
    io.out(`No sunset registry in ${repo}@${head}\n`);
    return 0;
  }
  const registry = parseYaml(await git(['show', `${head}:fleet/sunset.yaml`]));
  const at = Date.now();
  const since = new Date(at - WINDOW_MS).toISOString();
  const until = new Date(at).toISOString();
  const expired = sunsetPlan(registry, new Map(), at);
  if (!expired.length) {
    io.out(`No expired sunset entries in ${repo}\n`);
    return 0;
  }
  const plan = sunsetPlan(registry, await failureCounts(cfg, repo, since, until), at);
  const body = proposal(repo, plan, since, until);
  io.out(open ? `${await openProposal(env, remote, repo, base, head, plan, registry, body, at)}\n` : body);
  return 0;
}
