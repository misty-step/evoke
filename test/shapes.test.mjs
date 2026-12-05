import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FRONTIER_SEATS, FRONTIER_EFFORT, parseCouncilArgs } from '../src/council.mjs';
import { diffArms, parseArmSpec, parseDuelArgs, validateDuel } from '../src/duel.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { makeRemote } from './helpers/gitrepo.mjs';
import { startEdge, TEST_SECRETS } from './helpers/edge.mjs';

const EXPECTED_SEATS = [
  ['claude-fable-5-2', 'high'],
  ['gpt-6.2-astra', 'high'],
  ['gemini-4-carbon-high', 'high'],
];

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

// ---------------------------------------------------------------- council

test('council roster is a frozen Frontier constant at effort high', () => {
  assert.deepEqual(FRONTIER_SEATS.map((s) => [s.model, s.effort]), EXPECTED_SEATS);
  assert.equal(FRONTIER_EFFORT, 'high');
  assert.ok(Object.isFrozen(FRONTIER_SEATS));
  assert.ok(FRONTIER_SEATS.every(Object.isFrozen));
  assert.throws(() => { FRONTIER_SEATS[0].model = 'haiku'; }, TypeError);
  assert.throws(() => { FRONTIER_SEATS.push({}); }, TypeError);
});

test('council --dry-run --json shows the three blind seats and a Frontier chair', async () => {
  const r = await runCli(['council', '--question', 'Ship v0.1 today?', '--dry-run', '--json'], isolatedEnv());
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.seats.map((s) => [s.model, s.effort]), EXPECTED_SEATS);
  assert.ok(r.json.seats.every((s) => s.blind === true));
  assert.deepEqual([r.json.chair.model, r.json.chair.effort], ['claude-fable-5-2', 'high']);
  const astra = await runCli(['council', '--question', 'x', '--chair', 'astra', '--dry-run', '--json'], isolatedEnv());
  assert.equal(astra.json.chair.model, 'gpt-6.2-astra');
});

test('council rejects every model/effort override fail-closed', async () => {
  const attempts = [
    ['--model', 'claude-haiku-5-5'],
    ['--model=gpt-5.4-mini'],
    ['--effort', 'low'],
    ['--reasoning-effort', 'minimal'],
    ['--provider', 'pi'],
    ['--seat', 'haiku'],
    ['--tier', 'cheap'],
    ['--fast'],
    ['--chair', 'carbon'],
    ['--chair', 'haiku'],
    ['--frobnicate'],
  ];
  for (const extra of attempts) {
    const r = await runCli(['council', '--question', 'x', '--dry-run', '--json', ...extra], isolatedEnv());
    assert.equal(r.code, 2, `${extra.join(' ')} must exit 2`);
    assert.equal(r.json.ok, false);
    assert.doesNotMatch(r.stdout, /"seats"/);
  }
  assert.throws(() => parseCouncilArgs(['--question', 'x', '--model', 'y']), /hardcoded/);
  assert.throws(() => parseCouncilArgs([]), /usage/);
});

test('council runs 3 blind seats + chair on one VM and records papers + verdict', async () => {
  const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN, FAKE_BOAT_LOG_URL: edge.url });
  mkdirSync(env.FAKE_BOAT_ROOT, { recursive: true });
  const r = await runCli(['council', '--question', 'Is the scrubber sufficient?', '--json'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.recorded, true);
  const id = r.json.council_id;
  const rows = edge.env.DB.query('SELECT run_id, kind, seat, meta_json FROM runs WHERE group_id = ? ORDER BY run_id', id);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((x) => x.kind).sort(), ['council_paper', 'council_paper', 'council_paper', 'council_verdict']);
  const models = rows.filter((x) => x.kind === 'council_paper').map((x) => JSON.parse(x.meta_json).model).sort();
  assert.deepEqual(models, ['claude-fable-5-2', 'gemini-4-carbon-high', 'gpt-6.2-astra']);
  const log = readFileSync(join(env.FAKE_BOAT_ROOT, 'events.log'), 'utf8').trim().split('\n');
  assert.equal(log.filter((l) => l.startsWith('new')).length, 1, 'one VM');
  assert.equal(log.filter((l) => l.startsWith('prompt')).length, 4, '3 seats + chair');
  assert.ok(log.at(-1).startsWith('delete'), 'VM deleted last');
  const ev = edge.env.DB.query("SELECT event_type FROM events WHERE event_type = 'council.verdict'");
  assert.equal(ev.length, 1);
});

// ------------------------------------------------------------------ duel

test('arm specs parse from key=value or JSON and normalize skills', () => {
  assert.deepEqual(parseArmSpec('cmd=npm test,skills=b+a', 'a'), { cmd: 'npm test', skills: ['a', 'b'] });
  assert.deepEqual(parseArmSpec('cmd=echo a,b,seat=fable', 'a'), { cmd: 'echo a,b', seat: 'fable' });
  assert.deepEqual(parseArmSpec('{"cmd":"npm test","skills":["x"]}', 'a'), { cmd: 'npm test', skills: ['x'] });
  assert.throws(() => parseArmSpec('model=haiku,cmd=x', 'a'), /unknown key/);
  assert.throws(() => parseArmSpec('seat=fable', 'a'), /needs cmd/);
  assert.throws(() => parseArmSpec('{bad json', 'a'), /JSON/);
});

test('validateDuel enforces diff_count == 1 on exactly the declared factor', () => {
  const a = { cmd: 'npm test', skills: ['tdd'] };
  assert.deepEqual(validateDuel({ vary: 'skills', a, b: { cmd: 'npm test', skills: ['tdd-v2'] } }).diff_count, 1);
  assert.throws(() => validateDuel({ vary: 'skills', a, b: { ...a } }), /identical/);
  assert.throws(() => validateDuel({ vary: 'skills', a, b: { cmd: 'npm run x', skills: ['y'] } }), /2 factors/);
  assert.throws(() => validateDuel({ vary: 'seat', a, b: { cmd: 'npm test', skills: ['y'] } }), /--vary is "seat"/);
  assert.throws(() => validateDuel({ vary: 'skills,seat', a, b: a }), /exactly one/);
  assert.throws(() => validateDuel({ vary: 'model', a, b: a }), /one of/);
  // Order of skills is not a difference.
  assert.deepEqual(diffArms({ cmd: 'x', skills: ['a', 'b'] }, parseArmSpec('cmd=x,skills=b+a', 'b')), []);
});

test('duel CLI: multi-factor and identical arms exit non-zero; one factor succeeds', async () => {
  const env = isolatedEnv({ EVOKE_GIT_BASE: remote.base });
  const base = ['duel', '--repo', 'acme/example@v1.0', '--dry-run', '--json'];
  const multi = await runCli([...base, '--vary', 'skills', '--a', 'cmd=npm test,skills=tdd', '--b', 'cmd=npm run lint,skills=tdd-v2'], env);
  assert.equal(multi.code, 2);
  assert.equal(multi.json.diff_count, 2);
  const same = await runCli([...base, '--vary', 'seat', '--a', 'cmd=npm test,seat=fable', '--b', 'cmd=npm test,seat=fable'], env);
  assert.equal(same.code, 2);
  assert.equal(same.json.diff_count, 0);
  const wrong = await runCli([...base, '--vary', 'cmd', '--a', 'cmd=npm test,seat=fable', '--b', 'cmd=npm test,seat=astra'], env);
  assert.equal(wrong.code, 2);
  const unknown = await runCli([...base, '--vary', 'seat', '--a', 'cmd=x,seat=a', '--b', 'cmd=x,seat=b', '--model', 'haiku'], env);
  assert.equal(unknown.code, 2);

  const ok = await runCli([...base, '--vary', 'seat', '--a', 'cmd=npm test,seat=fable', '--b', 'cmd=npm test,seat=astra', '--judge', 'frontier'], env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.diff_count, 1);
  assert.equal(ok.json.base_sha, remote.commits.main1, 'one identical peeled base_sha');
  assert.equal(ok.json.judge, 'frontier');
  assert.match(ok.json.duel_id, /^duel_/);
  assert.throws(() => parseDuelArgs(['--repo', 'a/b', '--vary', 'seat', '--a', 'cmd=x,seat=1', '--b', 'cmd=x,seat=2', '--judge', 'llm']), /--judge/);
});

test('duel alias runs legacy specs on separate VMs at one base_sha with a shared duel_id', async () => {
  const env = isolatedEnv({ EVOKE_GIT_BASE: remote.base, EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN, FAKE_BOAT_LOG_URL: edge.url });
  mkdirSync(env.FAKE_BOAT_ROOT, { recursive: true });
  const armCmd = (word) => `cmd=echo ${word} > "$EVOKE_OUT/answer.txt"; git rev-parse HEAD`;
  const r = await runCli(['duel', '--repo', 'acme/example@main', '--vary', 'cmd', '--a', armCmd('alpha'), '--b', armCmd('beta'), '--json'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /deprecat|alias/i);
  const rows = edge.env.DB.query('SELECT run_id, base_sha, head_sha, evidence_status, meta_json, duel_id FROM runs WHERE duel_id = ? ORDER BY run_id', r.json.duel_id);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((x) => JSON.parse(x.meta_json).blind_label), ['X', 'Y']);
  for (const row of rows) {
    assert.equal(row.base_sha, remote.commits.main2);
    assert.equal(row.head_sha, remote.commits.main2);
    assert.equal(row.evidence_status, 'verified');
  }
  const log = readFileSync(join(env.FAKE_BOAT_ROOT, 'events.log'), 'utf8');
  assert.equal(log.match(/^new /gm).length, 2, 'two disposable VMs');
  assert.equal(log.match(/^delete /gm).length, 2, 'both torn down');
  const ready = edge.env.DB.query("SELECT payload_json FROM events WHERE event_type = 'duel.ready'");
  assert.equal(JSON.parse(ready.at(-1).payload_json).duel_id, r.json.duel_id);
  // The unblinding key stays local; only its commitment is in the Record.
  const key = JSON.parse(readFileSync(join(env.EVOKE_STATE_DIR, 'duels', `${r.json.duel_id}.json`), 'utf8'));
  assert.equal(key.commitment, r.json.blind_commitment);
});
