import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, verify } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { canonicalJson } from '../src/rules.mjs';
import worker from '../worker/src/index.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { startEdge } from './helpers/edge.mjs';
import { git, makeRemote } from './helpers/gitrepo.mjs';

async function localEdge(t) {
  const edge = await startEdge();
  t.after(edge.close);
  return { edge, env: isolatedEnv({ EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN, EVOKE_URL: edge.url }) };
}

async function newCheckout(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'evoke-mirari-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  git(cwd, 'init', '-q');
  await writeFile(join(cwd, 'README.md'), '# Verification checkout\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'Initialize verification checkout');
  return cwd;
}

test('signed GitHub push emits and matches one normalized intent event under concurrent replay', async t => {
  const { edge, env } = await localEdge(t);
  const added = await runCli(['rules', 'apply', '-f', 'fleet/intent-proof.yaml'], env);
  assert.equal(added.code, 0, added.stderr);
  const push = {
    repository: { full_name: 'misty-step/evoke' }, ref: 'refs/heads/master',
    before: 'a'.repeat(40), after: 'b'.repeat(40),
    commits: [{ modified: ['DESIGN.md', 'src/ignored.mjs'], removed: ['intent/retired.md'] }],
    head_commit: { added: ['intent/new.md'], modified: ['DESIGN.md'] },
  };
  async function send(payload, delivery) {
    const body = JSON.stringify(payload);
    const signature = createHmac('sha256', edge.env.GITHUB_WEBHOOK_SECRET).update(body).digest('hex');
    const response = await fetch(`${edge.url}/v1/webhooks/github`, { method: 'POST', body,
      headers: { 'x-hub-signature-256': `sha256=${signature}`, 'x-github-delivery': delivery, 'x-github-event': 'push' } });
    assert.equal(response.status, 200);
    return response.json();
  }
  const replies = await Promise.all([send(push, 'push-1'), send(push, 'push-1')]);
  assert.equal(replies.filter(result => result.intent.duplicate).length, 1);
  assert.equal(replies.flatMap(result => result.intent.dispatches).length, 1);
  const unrelated = await send({ ...push, commits: [{ added: ['src/new.mjs'] }], head_commit: null }, 'push-2');
  assert.equal(unrelated.intent, undefined);
  const events = await runCli(['events', '--type', 'mirari.intent.changed', '--json'], env);
  assert.equal(events.json.events.length, 1);
  assert.deepEqual(events.json.events[0].payload.paths, ['DESIGN.md', 'intent/new.md', 'intent/retired.md']);
  assert.deepEqual(edge.env.DB.query('SELECT rule_id, status FROM rule_dispatches'),
    [{ rule_id: 'evoke-mirari-intent-proof', status: 'queued' }]);
});

test('fleet rules validate and apply six independent weekly dispatches', async t => {
  const { edge, env } = await localEdge(t);
  const args = ['-f', 'fleet/repos.yaml', '--json'];
  const validated = await runCli(['rules', 'validate', ...args], env);
  assert.equal(validated.code, 0, validated.stderr);
  assert.equal(validated.json.rules.length, 6);
  assert.equal(new Set(validated.json.rules.map(rule => rule.action.target)).size, 6);
  assert.ok(validated.json.rules.some(rule => rule.action.target === 'misty-step/supercortex@main'));
  for (let i = 0; i < 2; i += 1) {
    const applied = await runCli(['rules', 'apply', ...args], env);
    assert.equal(applied.code, 0, applied.stderr);
  }
  const pending = [];
  for (let i = 0; i < 2; i += 1) {
    await worker.scheduled({ cron: '15 9 * * MON', scheduledTime: Date.UTC(2026, 11, 7, 9, 15) },
      edge.env, { waitUntil: promise => pending.push(promise) });
  }
  await Promise.all(pending);
  assert.equal(edge.env.DB.query("SELECT COUNT(*) AS n FROM rule_dispatches WHERE status = 'queued'")[0].n, 6);
  assert.equal(edge.env.DB.query('SELECT COUNT(*) AS n FROM rule_versions')[0].n, 6);
});

test('CLI gauntlet runs repo checks and writes an Ed25519-verifiable bundle with R2 video', async t => {
  const { edge, env } = await localEdge(t);
  const cwd = await newCheckout(t);
  for (const path of ['package.json', 'specs', 'src', 'worker/src', 'worker/migrations']) {
    await cp(resolve(path), join(cwd, path), { recursive: true });
  }
  await mkdir(join(cwd, 'test'));
  for (const path of ['test/helpers', 'test/run-lifecycle-invariants.test.mjs']) {
    await cp(resolve(path), join(cwd, path), { recursive: true });
  }
  await writeFile(join(cwd, '.gitignore'), 'node_modules\n');
  await symlink(resolve('node_modules'), join(cwd, 'node_modules'), 'dir');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'Copy actual formal and property checks');
  const commit = git(cwd, 'rev-parse', 'HEAD');
  const runner = join(tmpdir(), `evoke-verifier-${commit}-${process.pid}.mjs`);
  t.after(() => rm(runner, { force: true }));
  const video = 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAH6EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggHk7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECPQAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYjbg7cUVhGKNJyBACK1nIN1bmSIgQCGhVZfVlA5g4EBI+ODhB3NZQDgibCBILqBIJqBAhJUw2dAgHNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjAuMTYuMTAwc3PaY8CLY8WI24O3FFYRijRnyKVFo4dFTkNPREVSRIeYTGF2YzYwLjMxLjEwMiBsaWJ2cHgtdnA5Z8ihRaOIRFVSQVRJT05Eh5MwMDowMDowMS4wMDAwMDAwMDAAH0O2dbvngQCjoYEAAICCSYNCAAHwAfYAOCQcGEoAADBgAAAQ3//9WRWAAKOTgQH0AIYAQJKcAFAAAAMgAABDQBxTu2uRu4+zgQC3iveBAfGCAaTwgQM=';
  await writeFile(runner, `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
const [, , , repo, , commit, , video] = process.argv;
assert.equal(repo, 'misty-step/evoke');
assert.equal(process.env.EVOKE_VERIFIER_SK, undefined);
writeFileSync(video, Buffer.from('${video}', 'base64'));
console.log(JSON.stringify({ commit, verifier_family: 'cold', passed: true }));
`, { mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  Object.assign(env, { EVOKE_COLD_VERIFIER: runner, EVOKE_COLD_VERIFIER_FAMILY: 'cold',
    EVOKE_VERIFIER_SK: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const applied = await runCli(['rules', 'apply', '-f', 'fleet/intent-proof.yaml'], env);
  assert.equal(applied.code, 0, applied.stderr);
  const event = await fetch(`${edge.url}/v1/events`, {
    method: 'POST', headers: { authorization: `Bearer ${env.EVOKE_API_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'mirari', event_type: 'mirari.intent.changed', repo: 'misty-step/evoke',
      payload: { ref: 'refs/heads/master', deleted: false, after: commit } }),
  });
  assert.equal(event.status, 201);
  const { dispatches: [{ dispatch_id }] } = await event.json();
  const args = ['prove', '--repo', 'misty-step/evoke', '--builder-family', 'builder', '--commit', commit,
    '--dispatch-id', dispatch_id, '--verifier-family'];
  assert.equal((await runCli([...args, 'builder'], env, cwd)).code, 2);
  const proof = await runCli([...args, 'cold'], env, cwd);
  assert.equal(proof.code, 0, proof.stderr);
  const { signature, ...unsigned } = proof.json;
  assert.equal(unsigned.schema, 'mirari.proof/v2');
  assert.equal(unsigned.commit, commit);
  assert.equal(signature.algorithm, 'Ed25519');
  assert.ok(verify(null, Buffer.from(canonicalJson(unsigned)), publicKey, Buffer.from(signature.value, 'base64')));
  assert.equal(verify(null, Buffer.from(canonicalJson({ ...unsigned, commit: 'a'.repeat(40) })), publicKey,
    Buffer.from(signature.value, 'base64')), false);
  const storedVideo = await fetch(unsigned.walkthrough.url, { headers: { authorization: `Bearer ${env.EVOKE_API_TOKEN}` } });
  assert.equal(storedVideo.status, 200);
  assert.equal(createHash('sha256').update(Buffer.from(await storedVideo.arrayBuffer())).digest('hex'),
    unsigned.walkthrough.sha256);
  const [run] = edge.env.DB.query('SELECT phase, verification_passed, verification_sha256 FROM run_lifecycle');
  assert.deepEqual(run, { phase: 'settled', verification_passed: 1, verification_sha256: unsigned.walkthrough.sha256 });
  assert.equal(unsigned.run_id, dispatch_id);
  assert.deepEqual(edge.env.DB.query('SELECT run_id, status FROM rule_dispatches'),
    [{ run_id: dispatch_id, status: 'settled' }]);
});

test('gate fails closed when Mirari fails and only acknowledges break glass after debt creation', async t => {
  const { edge, env } = await localEdge(t);
  const cwd = await newCheckout(t);
  const args = ['mirari-check', '--repo', 'misty-step/evoke', '--stage', 'merge'];
  env.EVOKE_MIRARI_BIN = '/bin/false';
  assert.equal((await runCli(args, env, cwd)).code, 1);
  edge.setDown(true);
  assert.equal((await runCli([...args, '--break-glass', 'operational incident'], env, cwd)).code, 1);
  edge.setDown(false);
  const result = await runCli([...args, '--break-glass', 'operational incident'], env, cwd);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /BREAK GLASS debt:/);
  assert.equal(edge.env.DB.query("SELECT COUNT(*) AS n FROM events WHERE event_type = 'debt.opened'")[0].n, 1);
});

test('reaper groups expired entries using only recent, repo-scoped failure traces', async t => {
  const { edge, env } = await localEdge(t);
  const { base, bare, work } = makeRemote();
  t.after(() => rm(base, { force: true, recursive: true }));
  env.EVOKE_GIT_BASE = base;
  await mkdir(join(work, 'fleet'));
  await writeFile(join(work, 'fleet/sunset.yaml'), `schema: evoke.sunset/v1
entries:
  - { id: quiet, kind: decision, path: quiet.md, expires: 2020-01-01 }
  - { id: noisy, kind: rule, path: noisy.md, expires: 2020-01-01 }
  - { id: renewed, kind: skill, path: renewed.md, expires: 2020-01-01, disposition: Renew }
  - { id: active, kind: skill, path: active.md, expires: 2090-01-01 }
`);
  for (const id of ['quiet', 'noisy', 'renewed', 'active']) await writeFile(join(work, `${id}.md`), `# ${id}\n`);
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'Track sunset entries');
  git(work, 'push', '-q', bare, 'main');
  for (const [run_id, repo, exit_code, created_at, governance_ids] of [
    ['recent', 'acme/example', 1, new Date().toISOString(), ['noisy', 'noisy']],
    ['other', 'acme/other', 1, new Date().toISOString(), ['quiet']],
    ['passed', 'acme/example', 0, new Date().toISOString(), ['quiet']],
    ['old', 'acme/example', 1, '2020-01-01T00:00:00Z', ['quiet']],
  ]) {
    const response = await fetch(`${edge.url}/v1/runs`, { method: 'POST',
      headers: { authorization: `Bearer ${env.EVOKE_API_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ run_id, repo, exit_code, created_at, meta: { governance_ids } }) });
    assert.equal(response.status, 201);
  }
  const result = await runCli(['reaper', '--repo', 'acme/example', '--base', 'main'], env, work);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /## Dissolve\n\n- `quiet`.*0 linked failures/);
  assert.match(result.stdout, /## Rewrite\n\n- `noisy`.*1 linked failures/);
  assert.match(result.stdout, /## Renew\n\n- `renewed`/);
  assert.doesNotMatch(result.stdout, /`active`/);

  const shim = join(base, 'gh');
  const log = join(base, 'gh.log');
  await writeFile(shim, `#!/usr/bin/env node
const [,, group, action, ...args] = process.argv;
const { appendFileSync, existsSync } = require('node:fs');
if (group !== 'pr') process.exit(2);
if (action === 'list') {
  console.log(existsSync(${JSON.stringify(log)}) ? '[{"url":"https://github.test/acme/example/pull/42"}]' : '[]');
} else if (action === 'create' && args.includes('--draft')) {
  appendFileSync(${JSON.stringify(log)}, 'created\\n');
  console.log('https://github.test/acme/example/pull/42');
} else {
  process.exit(3);
}
`, { mode: 0o700 });
  const prEnv = { ...env, PATH: `${base}:${env.PATH}`, GIT_AUTHOR_NAME: 'Evoke Test',
    GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Evoke Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const proposal = ['reaper', '--repo', 'acme/example', '--base', 'main', '--open-pr'];
  const opened = await runCli(proposal, prEnv, work);
  assert.equal(opened.code, 0, opened.stderr);
  assert.match(opened.stdout, /pull\/42/);
  const branch = git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/evoke/*');
  assert.match(branch, /^refs\/heads\/evoke\/sunset-/);
  const files = git(bare, 'ls-tree', '-r', '--name-only', branch).split('\n');
  assert.ok(files.includes('noisy.md'));
  assert.ok(!files.includes('quiet.md'));
  assert.ok(files.some(path => path.startsWith('fleet/sunset-reviews/')));
  const updated = git(bare, 'show', `${branch}:fleet/sunset.yaml`);
  assert.doesNotMatch(updated, /quiet|Renew|2020-01-01.*renewed/);
  assert.equal((await runCli(proposal, prEnv, work)).stdout, opened.stdout);
});
