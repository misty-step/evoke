import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evidenceStatus, LineScrubber, parseTranscript, parseRunArgs, commandString, buildRunScript, packStage } from '../src/run.mjs';
import { createBoat, PULL_CHUNK_BYTES } from '../src/boat.mjs';
import { FAKE_BOAT, isolatedEnv, runCli } from './helpers/cli.mjs';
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
  assert.equal(o.depth, 1);
  assert.throws(() => parseRunArgs(['acme/example', '--depth', '1.5', '--', 'x']), /--depth/);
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
  const r = await runCli(['run', 'acme/example@v1.0', '--record', '--seat', 'fable', '--skills', 'tdd', '--cost-usd', '0.25', '--credits-used', '2', '--cost-source', 'test-seat',
    '--cost-detail', '{"prompt_tokens":300}', '--json', '--', cmd], env);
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
  assert.deepEqual([row.cost_usd, row.credits_used, row.cost_source, JSON.parse(row.cost_detail_json)],
    [0.25, 2, 'test-seat', { prompt_tokens: 300 }]);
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

test('run commands can read unset model and effort as empty strings under nounset', async () => {
  const env = envFor();
  const command = '[[ -z "$EVOKE_MODEL" && -z "$EVOKE_EFFORT" ]]';
  const result = await runCli(['run', 'acme/example@main', '--json', '--', command], env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.exit_code, 0);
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

/** A fake-boat sandbox with a populated home, driven in-process via createBoat. */
async function withFakeSandbox(fn, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'evoke-pull-test-'));
  const id = 'sbx_pulltest';
  const home = join(root, id, 'home');
  mkdirSync(home, { recursive: true });
  const saved = {};
  const env = { FAKE_BOAT_ROOT: root, ...extraEnv };
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    return await fn({ boat: createBoat({ boatBin: FAKE_BOAT }), id, home, root });
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
}

const pullDirs = () => readdirSync('/tmp').filter((f) => f.startsWith('.evoke-pull-'));

test('copyFrom pulls a directory in chunks over boat exec --json, verifies it, and cleans up the VM', async () => {
  const before = pullDirs();
  await withFakeSandbox(async ({ boat, id, home, root }) => {
    const src = join(home, 'out');
    mkdirSync(join(src, 'nested', 'deeper'), { recursive: true });
    const big = randomBytes(PULL_CHUNK_BYTES * 2); // incompressible: base64 spans >= 3 chunks
    writeFileSync(join(src, 'nested', 'deeper', 'big.bin'), big);
    writeFileSync(join(src, 'notes.txt'), 'hello from the VM\n');
    const dest = join(root, 'local-out');
    const res = await boat.copyFrom(id, src, dest);
    assert.ok(res.chunks >= 3, `expected a multi-chunk pull, got ${res.chunks}`);
    assert.deepEqual(readFileSync(join(dest, 'nested', 'deeper', 'big.bin')), big);
    assert.equal(readFileSync(join(dest, 'notes.txt'), 'utf8'), 'hello from the VM\n');
    const log = readFileSync(join(root, 'events.log'), 'utf8');
    assert.equal((log.match(/--json cat$/gm) || []).length, res.chunks, 'one boat exec --json cat per chunk');
    assert.match(log, /--json rm$/m, 'VM temp dir removed');
    assert.doesNotMatch(log, /^scp /m, 'no SSH/scp');
  });
  assert.deepEqual(pullDirs(), before, '/tmp/.evoke-pull-* cleaned up');
});

test('copyFrom: empty dir yields an empty local dir; missing dir and truncated chunks fail closed', async () => {
  const before = pullDirs();
  await withFakeSandbox(async ({ boat, id, home, root }) => {
    mkdirSync(join(home, 'empty'));
    const dest = join(root, 'empty-local');
    assert.deepEqual(await boat.copyFrom(id, join(home, 'empty'), dest), { chunks: 0, bytes: 0 });
    assert.deepEqual(readdirSync(dest), []);
    await assert.rejects(boat.copyFrom(id, join(home, 'nope'), join(root, 'x')), /no such directory/);
  });
  await withFakeSandbox(async ({ boat, id, home, root }) => {
    mkdirSync(join(home, 'out'));
    writeFileSync(join(home, 'out', 'big.bin'), randomBytes(PULL_CHUNK_BYTES));
    await assert.rejects(boat.copyFrom(id, join(home, 'out'), join(root, 'dest')), /truncated/);
    assert.match(readFileSync(join(root, 'events.log'), 'utf8'), /--json rm$/m, 'cleanup runs even on failure');
  }, { FAKE_BOAT_TRUNCATE_AT: '1000' });
  assert.deepEqual(pullDirs(), before);
});

test('copyFrom: a local mkdirSync failure still removes the VM temp chunks', async () => {
  const before = pullDirs();
  await withFakeSandbox(async ({ boat, id, home, root }) => {
    mkdirSync(join(home, 'out'));
    writeFileSync(join(home, 'out', 'data.bin'), randomBytes(PULL_CHUNK_BYTES));
    writeFileSync(join(root, 'not-a-dir'), 'x');
    // A path under a regular file: mkdirSync(..., { recursive: true }) throws ENOTDIR.
    await assert.rejects(boat.copyFrom(id, join(home, 'out'), join(root, 'not-a-dir', 'dest')), /ENOTDIR/);
    const log = readFileSync(join(root, 'events.log'), 'utf8');
    assert.doesNotMatch(log, /--json cat$/m, 'failed before reading any chunk');
    assert.match(log, /--json rm$/m, 'VM temp dir removed even though the local mkdir failed');
  });
  assert.deepEqual(pullDirs(), before, '/tmp/.evoke-pull-* cleaned up');
});

test('evoke run --dry-run --prompt lists the prompt upload in the boat new step', async () => {
  const env = envFor();
  const work = join(env.EVOKE_STATE_DIR, '..', 'dry-inputs');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'task.md'), 'do the thing\n');
  const r = await runCli(['run', 'acme/example@main', '--dry-run', '--json', '--prompt', join(work, 'task.md'), '--', 'true'], env);
  assert.equal(r.code, 0, r.stderr);
  const newStep = r.json.steps.find((s) => s.includes(' new --type '));
  assert.match(newStep, /--file \.evoke\/prompt\.md=<prompt>/);
  assert.match(r.json.script, /EVOKE_PROMPT_FILE/);
  const plain = await runCli(['run', 'acme/example@main', '--dry-run', '--json', '--', 'true'], env);
  assert.doesNotMatch(plain.json.steps.find((s) => s.includes(' new --type ')), /prompt\.md/);
  assert.equal(existsSync(join(env.FAKE_BOAT_ROOT, 'events.log')), false, 'dry run never calls boat');
});

test('--prompt and --stage parse strictly and fail closed on missing inputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evoke-args-'));
  try {
    const prompt = join(dir, 'task.md');
    writeFileSync(prompt, 'do the thing\n');
    mkdirSync(join(dir, 'stage'));
    const o = parseRunArgs(['acme/example', '--prompt', prompt, '--stage', join(dir, 'stage'), '--', 'true']);
    assert.equal(o.prompt, 'do the thing\n');
    assert.equal(o.stage, join(dir, 'stage'));
    assert.throws(() => parseRunArgs(['acme/example', '--prompt', join(dir, 'missing.md'), '--', 'true']), /--prompt file not found/);
    assert.throws(() => parseRunArgs(['acme/example', '--prompt', join(dir, 'stage'), '--', 'true']), /--prompt must be a file/);
    writeFileSync(join(dir, 'blank.md'), '  \n');
    assert.throws(() => parseRunArgs(['acme/example', '--prompt', join(dir, 'blank.md'), '--', 'true']), /--prompt file is empty/);
    assert.throws(() => parseRunArgs(['acme/example', '--stage', join(dir, 'missing'), '--', 'true']), /--stage directory not found/);
    assert.throws(() => parseRunArgs(['acme/example', '--stage', prompt, '--', 'true']), /--stage must be a directory/);
    assert.throws(() => parseRunArgs(['acme/example', '--prompt']), /--prompt needs a value/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildRunScript unpacks the stage before the command; packStage enforces its size limit', async () => {
  const args = { runId: 'run_x', repo: 'acme/example', url: 'https://example.invalid/r.git', baseSha: 'a'.repeat(40), ref: 'main', command: 'true', outDir: '/tmp/o' };
  const plain = buildRunScript(args);
  assert.doesNotMatch(plain, /EVOKE_STAGE_DIR|EVOKE_PROMPT_FILE/);
  const script = buildRunScript({ ...args, stage: true, prompt: true });
  assert.match(script, /^export EVOKE_STAGE_DIR="\$HOME\/\.evoke\/stage"$/m);
  assert.match(script, /^export EVOKE_PROMPT_FILE="\$HOME\/\.evoke\/prompt\.md"$/m);
  const unpack = script.indexOf('mkdir -p "$EVOKE_STAGE_DIR" && tar -C "$EVOKE_STAGE_DIR" -xzf "$HOME/.evoke/stage.tar.gz"');
  assert.ok(unpack !== -1 && unpack < script.indexOf('__EVOKE_BEGIN__'), 'stage unpacked before the command');

  const dir = mkdtempSync(join(tmpdir(), 'evoke-stage-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'noise.bin'), randomBytes(64 * 1024));
    const ok = await packStage(join(dir, 'src'), join(dir, 'ok.tgz'));
    assert.equal(ok.sha256.length, 64);
    assert.ok(ok.bytes > 64 * 1024);
    await assert.rejects(packStage(join(dir, 'src'), join(dir, 'big.tgz'), { maxBytes: 1024 }), /over the 1024-byte limit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evoke run --prompt --stage: prompt (scrubbed) and stage land in the VM before the command runs', async () => {
  const env = envFor();
  const work = join(env.EVOKE_STATE_DIR, '..', 'inputs');
  mkdirSync(join(work, 'stage', 'sub'), { recursive: true });
  writeFileSync(join(work, 'stage', 'sub', 'fixture.txt'), 'staged-fixture-ok\n');
  writeFileSync(join(work, 'stage', 'top.json'), '{"n":1}\n');
  const gh = fakeGh();
  writeFileSync(join(work, 'task.md'), `PROMPT-BODY-OK\ntoken ${gh}\n`);
  const cmd = [
    'set -e',
    'test -f package.json',
    'cat "$EVOKE_STAGE_DIR/sub/fixture.txt"',
    'test -f "$EVOKE_STAGE_DIR/top.json"',
    'cat "$EVOKE_PROMPT_FILE"',
    'cp "$EVOKE_STAGE_DIR/top.json" "$EVOKE_OUT/top.json"',
  ].join('\n');
  const r = await runCli(['run', 'acme/example@main', '--record', '--prompt', join(work, 'task.md'), '--stage', join(work, 'stage'), '--json', '--', cmd], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.exit_code, 0);
  assert.equal(r.json.evidence_status, 'verified');
  assert.deepEqual(r.json.artifacts.map((a) => a.filename), ['top.json']);
  assert.equal(r.json.meta.prompt_sha256.length, 64);
  assert.equal(r.json.meta.stage.sha256.length, 64);
  assert.ok(r.json.meta.stage.bytes > 0);
  assert.equal(r.stderr.includes(gh), false);
  const [row] = edge.env.DB.query('SELECT output_text FROM runs WHERE run_id = ?', r.json.run_id);
  assert.match(row.output_text, /staged-fixture-ok/);
  assert.match(row.output_text, /PROMPT-BODY-OK\ntoken \[REDACTED:github_token\]/, 'prompt uploaded scrubbed');
  assert.deepEqual(readdirSync(env.FAKE_BOAT_ROOT).filter((f) => f.startsWith('sbx_')), [], 'VM gone');
});

test('evoke run with a missing --prompt or --stage exits 2 and never boots a VM', async () => {
  const env = envFor();
  const missingPrompt = await runCli(['run', 'acme/example@main', '--prompt', join(env.EVOKE_STATE_DIR, 'nope.md'), '--', 'true'], env);
  assert.equal(missingPrompt.code, 2);
  assert.match(missingPrompt.stderr, /--prompt file not found/);
  const missingStage = await runCli(['run', 'acme/example@main', '--stage', join(env.EVOKE_STATE_DIR, 'nope'), '--json', '--', 'true'], env);
  assert.equal(missingStage.code, 2);
  assert.match(missingStage.json.error, /--stage directory not found/);
  assert.equal(existsSync(join(env.FAKE_BOAT_ROOT, 'events.log')), false, 'no boat call at all');
});

test('evoke run --depth 0 exposes full history to the job', async () => {
  const result = await runCli(['run', 'acme/example@main', '--depth', '0', '--json', '--',
    'test "$(git rev-parse --is-shallow-repository)" = false && git rev-parse HEAD^'], envFor());
  assert.equal(result.code, 0, result.stderr);
});
