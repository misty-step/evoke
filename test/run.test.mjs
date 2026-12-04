import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evidenceStatus, LineScrubber, parseTranscript, parseRunArgs, commandString } from '../src/run.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { makeRemote } from './helpers/gitrepo.mjs';
import { startEdge, TEST_SECRETS } from './helpers/edge.mjs';

let remote;
let edge;
before(async () => {
  remote = makeRemote();
  edge = await startEdge();
});
after(async () => {
  await edge.close();
  rmSync(remote.base, { recursive: true, force: true });
});

function envFor(extra = {}) {
  const env = isolatedEnv({
    EVOKE_GIT_BASE: remote.base,
    EVOKE_URL: edge.url,
    EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN,
    FAKE_BOAT_LOG_URL: edge.url,
    ...extra,
  });
  mkdirSync(env.FAKE_BOAT_ROOT, { recursive: true });
  return env;
}

const fakeGh = () => `ghp_${'Rn4'.repeat(12)}`;

test('evidence_status is independent of exit_code', () => {
  assert.equal(evidenceStatus({ record: false, artifacts: [] }), 'none');
  assert.equal(evidenceStatus({ record: true, artifacts: [] }), 'unverified');
  assert.equal(evidenceStatus({ record: true, collectError: 'scp failed', artifacts: [] }), 'failed');
  assert.equal(evidenceStatus({ record: true, artifacts: [{ acked: true, verified: true }] }), 'verified');
  assert.equal(evidenceStatus({ record: true, artifacts: [{ acked: true, verified: false }] }), 'failed');
  assert.equal(evidenceStatus({ record: true, artifacts: [{ acked: false, queued: 'q1' }] }), 'unverified');
});

test('run argument parsing is strict', () => {
  assert.throws(() => parseRunArgs(['acme/example']), /missing command/);
  assert.throws(() => parseRunArgs(['acme/example', '--ttl', '5', '--', 'x']), /--ttl/);
  assert.throws(() => parseRunArgs(['acme/example', '--model', 'x', '--', 'x']), /unknown flag/);
  assert.throws(() => parseRunArgs(['acme/example', '--seat', 'a b', '--', 'x']), /--seat/);
  const o = parseRunArgs(['acme/example@v1', '--record', '--skills', 'a, b', '--', 'npm', 'test']);
  assert.deepEqual([o.spec, o.record, o.skills, o.cmd], ['acme/example@v1', true, ['a', 'b'], ['npm', 'test']]);
  assert.equal(commandString(['echo', "it's", 'a b']), `echo 'it'\\''s' 'a b'`);
});

test('live output is scrubbed line by line, including multi-line PEM blocks', () => {
  let out = '';
  const s = new LineScrubber((x) => { out += x; });
  const gh = fakeGh();
  s.push(`token ${gh.slice(0, 10)}`);
  s.push(`${gh.slice(10)}\n-----BEGIN PRIVATE KEY-----\nMIIabc\n`);
  s.push('def\n-----END PRIVATE KEY-----\nafter\n__EVOKE_END__ exit=0 head=unknown\n');
  s.end();
  assert.equal(out, 'token [REDACTED:github_token]\n[REDACTED:pem_private_key]\nafter\n');
  const t = parseTranscript(`setup\n__EVOKE_BEGIN__\nhello\n__EVOKE_END__ exit=4 head=${'a'.repeat(40)}\n`);
  assert.deepEqual([t.started, t.exitCode, t.headSha, t.body], [true, 4, 'a'.repeat(40), 'hello']);
});

test('evoke run: clones base_sha in the VM, records evidence, ACKs before teardown', async () => {
  const env = envFor();
  const skillsDir = join(env.EVOKE_STATE_DIR, '..', 'skills');
  mkdirSync(join(skillsDir, 'tdd'), { recursive: true });
  writeFileSync(join(skillsDir, 'tdd', 'SKILL.md'), '# tdd\nwrite the test first\n');
  env.EVOKE_SKILLS_DIR = skillsDir;
  const gh = fakeGh();
  const cmd = [
    'set -e',
    'test -f package.json',
    `echo "leaking ${gh} on purpose"`,
    'echo "HOME_TOKEN_PRESENT=${EVOKE_API_TOKEN:-no}"',
    'printf "%s %s" "$EVOKE_RUN_ID" "$EVOKE_BASE_SHA" > "$EVOKE_OUT/meta.txt"',
    `echo "secret ${gh}" > "$EVOKE_OUT/notes.log"`,
    'printf "\\x89PNG\\r\\n" > "$EVOKE_OUT/shot.png"',
    'test -f "$EVOKE_SKILLS_DIR/tdd/SKILL.md"',
  ].join('\n');
  const r = await runCli(['run', 'acme/example@v1.0', '--record', '--seat', 'fable', '--skills', 'tdd', '--json', '--', cmd], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.includes(gh), false, 'live stream is scrubbed');
  const rec = r.json;
  assert.equal(rec.ack, true);
  assert.equal(rec.exit_code, 0);
  assert.equal(rec.evidence_status, 'verified');
  assert.equal(rec.base_sha, remote.commits.main1, 'annotated tag peeled to commit');
  assert.equal(rec.head_sha, remote.commits.main1, 'VM checked out exactly base_sha');
  assert.equal(rec.skill_hashes.tdd.length, 64);
  assert.equal(rec.artifacts.length, 3);
  assert.ok(rec.artifacts.every((a) => a.verified));

  const [row] = edge.env.DB.query('SELECT * FROM runs WHERE run_id = ?', rec.run_id);
  assert.equal(row.evidence_status, 'verified');
  assert.equal(row.seat, 'fable');
  assert.equal(row.output_text.includes(gh), false, 'stored transcript is scrubbed');
  assert.match(row.output_text, /HOME_TOKEN_PRESENT=no/, 'no API token injected into the VM');
  const notes = edge.env.DB.query("SELECT r2_key FROM artifacts WHERE filename = 'notes.log'")[0];
  assert.equal(new TextDecoder().decode(edge.env.BLOBS.objects.get(notes.r2_key).bytes), 'secret [REDACTED:github_token]\n');
  const meta = edge.env.DB.query("SELECT r2_key FROM artifacts WHERE filename = 'meta.txt'")[0];
  assert.equal(new TextDecoder().decode(edge.env.BLOBS.objects.get(meta.r2_key).bytes), `${rec.run_id} ${remote.commits.main1}`);
  assert.ok(edge.env.BLOBS.objects.has(row.transcript_key));

  const tl = edge.state.timeline;
  const postRun = tl.lastIndexOf('POST /v1/runs');
  const del = tl.findIndex((e, i) => i > tl.indexOf('boat:exec') && e.startsWith('boat:delete'));
  assert.ok(postRun !== -1 && del !== -1 && postRun < del, `run ACK must precede VM delete: ${tl.join(' | ')}`);
  assert.deepEqual(readdirSync(env.FAKE_BOAT_ROOT).filter((f) => f.startsWith('sbx_')), [], 'VM gone');
});

test('a green exit without evidence is recorded as unverified, not proved', async () => {
  const env = envFor();
  const r = await runCli(['run', 'acme/example@main', '--record', '--json', '--', 'echo all good'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.exit_code, 0);
  assert.equal(r.json.evidence_status, 'unverified');
  const plain = await runCli(['run', 'acme/example@main', '--json', '--', 'exit 3'], env);
  assert.equal(plain.code, 3, 'exit code propagates');
  assert.equal(plain.json.exit_code, 3);
  assert.equal(plain.json.evidence_status, 'none');
  assert.equal(plain.json.head_sha, remote.commits.main2);
});

test('edge outage: run lands in the outbox, VM is still deleted, flush delivers later', async () => {
  const env = envFor();
  edge.setDown(true);
  let r;
  try {
    r = await runCli(['run', 'acme/example@feature', '--json', '--', 'echo offline'], env);
  } finally {
    edge.setDown(false);
  }
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ack, false);
  assert.ok(r.json.queued);
  assert.match(r.stderr, /saved to outbox/);
  const log = readFileSync(join(env.FAKE_BOAT_ROOT, 'events.log'), 'utf8');
  assert.match(log, /^delete /m, 'VM deleted even though the edge was down');
  assert.equal(edge.env.DB.query('SELECT count(*) AS n FROM runs WHERE run_id = ?', r.json.run_id)[0].n, 0);
  const outbox = readdirSync(join(env.EVOKE_STATE_DIR, 'outbox')).filter((f) => f.endsWith('.json'));
  assert.equal(outbox.length, 2, 'transcript blob + run record queued');

  const flush = await runCli(['outbox', '--flush', '--json'], env);
  assert.equal(flush.code, 0, flush.stderr);
  assert.equal(flush.json.flushed.sent, 2);
  assert.deepEqual(flush.json.pending, []);
  const [row] = edge.env.DB.query('SELECT base_sha FROM runs WHERE run_id = ?', r.json.run_id);
  assert.equal(row.base_sha, remote.commits.feature);
});

test('boat failure before the VM exists never leaves a VM and exits non-zero', async () => {
  const env = envFor({ FAKE_BOAT_FAIL_NEW: '1' });
  const r = await runCli(['run', 'acme/example@main', '--', 'true'], env);
  assert.equal(r.code, 97);
  assert.match(r.stderr, /boat new failed/);
  const missing = await runCli(['run', 'acme/example@nope', '--', 'true'], envFor());
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /not found/);
});

test('evoke put uploads content-addressed and verifies the sha256 ACK', async () => {
  const env = envFor();
  const file = join(env.EVOKE_STATE_DIR, '..', 'walkthrough.mp4');
  writeFileSync(file, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
  const r = await runCli(['put', file, '--kind', 'video', '--run', 'run_x', '--json'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.verified, true);
  assert.equal(r.json.bytes, 8);
  const [a] = edge.env.DB.query('SELECT kind, run_id, filename FROM artifacts WHERE sha256 = ?', r.json.sha256);
  assert.deepEqual({ ...a }, { kind: 'video', run_id: 'run_x', filename: 'walkthrough.mp4' });
  const bad = await runCli(['put', file, '--kind', 'movie'], env);
  assert.equal(bad.code, 2);
});

test('evoke sql and evoke events work against the edge; writes are refused client-side', async () => {
  const env = envFor();
  const ok = await runCli(['sql', 'SELECT count(*) AS n FROM runs', '--json'], env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(ok.json.columns, ['n']);
  const table = await runCli(['sql', 'SELECT run_id FROM runs LIMIT 1', '--table'], env);
  assert.match(table.stdout, /run_id\n-+\n/);
  const before = edge.state.timeline.length;
  const bad = await runCli(['sql', 'DROP TABLE runs'], env);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /rejected/);
  assert.equal(edge.state.timeline.length, before, 'rejected before any request');

  const ev = await runCli(['events', '--json', '--limit', '10'], env);
  assert.equal(ev.code, 0, ev.stderr);
  assert.ok(Array.isArray(ev.json.events));
  if (ev.json.events.length) {
    const ack = await runCli(['events', '--ack', ev.json.events[0].event_id, '--json'], env);
    assert.equal(ack.json.ack, true);
  }
  const noToken = await runCli(['sql', 'SELECT 1'], envFor({ EVOKE_API_TOKEN: '' }));
  assert.equal(noToken.code, 1);
  assert.match(noToken.stderr, /EVOKE_API_TOKEN/);
});
