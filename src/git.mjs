// Remote Git ref resolution with zero local checkout.
//
// `owner/repo@ref` is resolved with `git ls-remote` against the remote. Annotated
// tags are peeled (`refs/tags/<name>^{}`) so base_sha is always a commit SHA.

import { spawn } from 'node:child_process';

const NAME_RE = /^[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** Parse `owner/repo[@ref]`; ref defaults to HEAD. */
export function parseRepoSpec(spec) {
  if (typeof spec !== 'string' || spec.trim() === '') throw new Error('expected <owner/repo@ref>');
  const at = spec.indexOf('@');
  const slug = at === -1 ? spec : spec.slice(0, at);
  const ref = at === -1 ? 'HEAD' : spec.slice(at + 1);
  const parts = slug.split('/');
  if (parts.length !== 2 || !parts.every((p) => NAME_RE.test(p) && p !== '.' && p !== '..')) {
    throw new Error(`invalid repository "${slug}" (expected owner/repo)`);
  }
  if (!/^[A-Za-z0-9._/+-]{1,255}$/.test(ref) || /\.\.|^[-/.]|\/\/|\.lock$|\/$/.test(ref)) {
    throw new Error(`invalid ref "${ref}"`);
  }
  return { owner: parts[0], repo: parts[1].replace(/\.git$/, ''), ref };
}

export function repoUrl(gitBase, owner, repo) {
  return `${gitBase.replace(/\/+$/, '')}/${owner}/${repo}.git`;
}

function git(args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`git ${args[0]} failed (${code}): ${err.trim().split('\n').pop() || 'unknown error'}`));
    });
  });
}

/** Parse `git ls-remote` output into a Map(refname -> sha). */
export function parseLsRemote(text) {
  const refs = new Map();
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{40}|[0-9a-f]{64})\t(\S+)$/.exec(line.trim());
    if (m) refs.set(m[2], m[1]);
  }
  return refs;
}

/**
 * Pick the commit for `ref` from ls-remote output, following git's own
 * disambiguation order (refs/<ref>, refs/tags/<ref>, refs/heads/<ref>) and
 * always preferring the peeled `^{}` entry for tags.
 */
export function selectRef(refs, ref) {
  const candidates = ref === 'HEAD'
    ? ['HEAD']
    : ref.startsWith('refs/')
      ? [ref]
      : [`refs/${ref}`, `refs/tags/${ref}`, `refs/heads/${ref}`, `refs/remotes/${ref}`];
  for (const name of candidates) {
    if (!refs.has(name)) continue;
    const peeled = refs.get(`${name}^{}`);
    if (peeled) return { resolved_ref: name, base_sha: peeled, peeled: true, tag_object: refs.get(name) };
    return { resolved_ref: name, base_sha: refs.get(name), peeled: false };
  }
  return null;
}

/**
 * Resolve `owner/repo@ref` to an exact commit SHA without cloning.
 * @param {string} spec
 * @param {{ gitBase?: string, timeoutMs?: number }} [opts]
 */
export async function resolveRemoteRef(spec, { gitBase = 'https://github.com', timeoutMs } = {}) {
  const { owner, repo, ref } = parseRepoSpec(spec);
  const url = repoUrl(gitBase, owner, repo);
  if (SHA_RE.test(ref)) {
    return { owner, repo, ref, url, resolved_ref: ref, base_sha: ref, peeled: false, ref_type: 'commit' };
  }
  const refs = parseLsRemote(await git(['ls-remote', '--', url], { timeoutMs }));
  const hit = selectRef(refs, ref);
  if (!hit) throw new Error(`ref "${ref}" not found on ${owner}/${repo}`);
  const ref_type = hit.resolved_ref === 'HEAD'
    ? 'head'
    : hit.resolved_ref.startsWith('refs/tags/')
      ? hit.peeled ? 'annotated_tag' : 'tag'
      : 'branch';
  return { owner, repo, ref, url, ...hit, ref_type };
}
