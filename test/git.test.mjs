import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { parseLsRemote, parseRepoSpec, resolveRemoteRef, selectRef } from '../src/git.mjs';
import { git, makeRemote } from './helpers/gitrepo.mjs';

let remote;
before(() => { remote = makeRemote(); });
after(() => rmSync(remote.base, { recursive: true, force: true }));

const resolve = (spec) => resolveRemoteRef(spec, { gitBase: remote.base });

test('parseRepoSpec defaults to HEAD and validates input', () => {
  assert.deepEqual(parseRepoSpec('acme/example'), { owner: 'acme', repo: 'example', ref: 'HEAD' });
  assert.deepEqual(parseRepoSpec('acme/example@v1.0'), { owner: 'acme', repo: 'example', ref: 'v1.0' });
  assert.deepEqual(parseRepoSpec('acme/example.git@refs/heads/main'), { owner: 'acme', repo: 'example', ref: 'refs/heads/main' });
  for (const bad of ['', 'acme', 'acme/example/extra', '../x/y', 'acme/..', 'acme/example@', 'acme/example@a..b', 'acme/example@-rf', 'acme/example@$(id)', 'acme/example@a b']) {
    assert.throws(() => parseRepoSpec(bad), /invalid|expected/, bad);
  }
});

test('resolves HEAD to the default branch commit', async () => {
  const r = await resolve('acme/example');
  assert.equal(r.base_sha, remote.commits.main2);
  assert.equal(r.ref_type, 'head');
});

test('resolves branches without any local checkout', async () => {
  const main = await resolve('acme/example@main');
  assert.equal(main.base_sha, remote.commits.main2);
  assert.equal(main.resolved_ref, 'refs/heads/main');
  assert.equal(main.ref_type, 'branch');
  const feature = await resolve('acme/example@feature');
  assert.equal(feature.base_sha, remote.commits.feature);
  const full = await resolve('acme/example@refs/heads/feature');
  assert.equal(full.base_sha, remote.commits.feature);
});

test('peels an annotated tag to its commit, never the tag object', async () => {
  const r = await resolve('acme/example@v1.0');
  assert.equal(r.base_sha, remote.commits.main1);
  assert.notEqual(r.base_sha, remote.tagObject, 'base_sha must not be the tag object');
  assert.equal(r.tag_object, remote.tagObject);
  assert.equal(r.peeled, true);
  assert.equal(r.ref_type, 'annotated_tag');
  assert.equal(git(remote.bare, 'cat-file', '-t', r.base_sha), 'commit');
  assert.equal(git(remote.bare, 'cat-file', '-t', remote.tagObject), 'tag');
});

test('peels a tag that points at another annotated tag all the way to a commit', async () => {
  const r = await resolve('acme/example@v1.0-tag');
  assert.equal(r.base_sha, remote.commits.main1);
  assert.equal(git(remote.bare, 'cat-file', '-t', r.base_sha), 'commit');
});

test('lightweight tags resolve directly to their commit', async () => {
  const r = await resolve('acme/example@light');
  assert.equal(r.base_sha, remote.commits.main2);
  assert.equal(r.peeled, false);
  assert.equal(r.ref_type, 'tag');
});

test('full commit SHAs pass through; unknown refs and repos fail closed', async () => {
  const sha = remote.commits.feature;
  assert.equal((await resolve(`acme/example@${sha}`)).base_sha, sha);
  await assert.rejects(resolve('acme/example@does-not-exist'), /not found/);
  await assert.rejects(resolve('acme/missing@main'), /ls-remote failed/);
});

test('selectRef follows git precedence and prefers peeled entries', () => {
  const refs = parseLsRemote([
    `${'a'.repeat(40)}\tHEAD`,
    `${'b'.repeat(40)}\trefs/heads/x`,
    `${'c'.repeat(40)}\trefs/tags/x`,
    `${'d'.repeat(40)}\trefs/tags/x^{}`,
    'garbage line',
  ].join('\n'));
  assert.equal(refs.size, 4);
  const hit = selectRef(refs, 'x');
  assert.equal(hit.resolved_ref, 'refs/tags/x');
  assert.equal(hit.base_sha, 'd'.repeat(40));
  assert.equal(selectRef(refs, 'refs/heads/x').base_sha, 'b'.repeat(40));
  assert.equal(selectRef(refs, 'nope'), null);
});

test('evoke run --dry-run reports the peeled commit through the CLI', () => {
  const out = execFileSync(process.execPath, ['bin/evoke.mjs', 'run', 'acme/example@v1.0', '--dry-run', '--seat', 'fable', '--', 'npm', 'test'], {
    env: { ...process.env, EVOKE_GIT_BASE: remote.base, EVOKE_API_TOKEN: '' },
    encoding: 'utf8',
  });
  const plan = JSON.parse(out);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.base_sha, remote.commits.main1);
  assert.equal(plan.meta.ref_type, 'annotated_tag');
  assert.equal(plan.seat, 'fable');
  assert.equal(plan.command, 'npm test');
  assert.match(plan.script, new RegExp(`checkout -q ${remote.commits.main1}`));
  assert.ok(plan.steps.some((s) => s.includes('new --type default --environment default --ttl 3600 --json')));
  assert.ok(!/EVOKE_API_TOKEN|GITHUB_TOKEN/.test(plan.script), 'no secrets injected into the VM');
});
