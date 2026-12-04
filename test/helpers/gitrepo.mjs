// Build a real bare Git remote laid out as <base>/<owner>/<repo>.git, so
// EVOKE_GIT_BASE=<base> makes `acme/example@ref` resolve against it.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'evoke test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'evoke test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

/**
 * Returns { base, bare, commits: { main1, main2, feature }, tagObject }.
 *   main:      main1 -> main2 (HEAD)
 *   feature:   main1 -> feature
 *   v1.0:      annotated tag -> main1
 *   v1.0-tag:  annotated tag -> annotated tag v1.0 (double peel)
 *   light:     lightweight tag -> main2
 *   main (tag) annotated tag named like the branch -> feature (git prefers tags)
 */
export function makeRemote({ owner = 'acme', repo = 'example', ambiguous = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'evoke-git-'));
  const bare = join(base, owner, `${repo}.git`);
  mkdirSync(join(base, owner), { recursive: true });
  git(base, 'init', '-q', '--bare', '-b', 'main', bare);
  const work = join(base, 'work');
  git(base, 'init', '-q', '-b', 'main', work);
  writeFileSync(join(work, 'package.json'), '{"name":"example","scripts":{"test":"echo ok"}}\n');
  writeFileSync(join(work, 'README.md'), '# example\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'first');
  const main1 = git(work, 'rev-parse', 'HEAD');
  git(work, 'tag', '-a', 'v1.0', '-m', 'release 1.0');
  git(work, '-c', 'advice.nestedTag=false', 'tag', '-a', 'v1.0-tag', '-m', 'tag of a tag', 'v1.0');
  git(work, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(work, 'feature.txt'), 'feature\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'feature');
  const feature = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', 'main');
  writeFileSync(join(work, 'README.md'), '# example\n\nsecond\n');
  git(work, 'commit', '-q', '-am', 'second');
  const main2 = git(work, 'rev-parse', 'HEAD');
  git(work, 'tag', 'light');
  if (ambiguous) git(work, 'tag', '-a', 'feature-tag', '-m', 'x', 'feature');
  git(work, 'remote', 'add', 'origin', bare);
  git(work, 'push', '-q', 'origin', 'main', 'feature', '--tags');
  const tagObject = git(work, 'rev-parse', 'v1.0');
  return { base, bare, work, commits: { main1, main2, feature }, tagObject };
}
