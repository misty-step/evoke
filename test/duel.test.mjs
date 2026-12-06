import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseTwincastArgs } from '../src/duel.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { makeRemote } from './helpers/gitrepo.mjs';
import { startEdge, TEST_SECRETS } from './helpers/edge.mjs';

const REPO = 'acme/example@v1.0';
const HYPOTHESIS = 'A revised brief improves the quality of the answer.';
const TWINCAST = ['twincast', '--repo', REPO, '--hypothesis', HYPOTHESIS, '--json'];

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

function setup(t, extra = {}) {
  const env = isolatedEnv({
    EVOKE_GIT_BASE: remote.base,
    EVOKE_URL: edge.url,
    EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN,
    FAKE_BOAT_LOG_URL: edge.url,
    CF_ACCESS_CLIENT_ID: '',
    CF_ACCESS_CLIENT_SECRET: '',
    ...extra,
  });
  if (!Object.hasOwn(extra, 'VERDICT_URL')) delete env.VERDICT_URL;
  t.after(() => rmSync(dirname(env.EVOKE_STATE_DIR), { recursive: true, force: true }));
  return env;
}

function runRows(duelId) {
  return edge.env.DB.query('SELECT * FROM runs WHERE duel_id = ?', duelId).map((row) => ({ ...row, meta: JSON.parse(row.meta_json) }));
}

function completedEvent(duelId) {
  const [event] = edge.env.DB.query('SELECT * FROM events WHERE event_id = ?', `evoke:${duelId}.completed`);
  assert.equal(event.event_type, 'duel.completed');
  assert.equal(event.source, 'evoke');
  assert.equal(event.repo, 'acme/example');
  return JSON.parse(event.payload_json);
}

async function mockVerdict(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && ['/api/decks', '/api/export/taste.json'].includes(req.url)) {
      res.end(JSON.stringify(req.url === '/api/decks' ? { decks: [] } : { votes: [] }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ method: req.method, path: req.url, headers: req.headers, body });
    const [status, response] = reply(requests.at(-1));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test('help advertises twincast, and duel is a silent alias for the same plan', async (t) => {
  const env = setup(t);
  const help = await runCli(['--help'], env);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^  evoke twincast --repo/m);
  assert.match(help.stdout, /--vary <model\|reasoning\|prompt\|skill\|mcp>/);
  assert.doesNotMatch(help.stdout, /--solo-reason|--kind <build/);
  assert.match(help.stdout, /--action-kind <run\|council\|twincast>/);
  assert.doesNotMatch(help.stdout, /evoke duel|^\s+--(?:profile|env) /m);

  const args = [...TWINCAST.slice(1), '--dry-run', '--vary', 'reasoning', '--control', 'low', '--treatment', 'high', '--', 'true'];
  const plans = [];
  for (const verb of ['twincast', 'duel']) {
    const result = await runCli([verb, ...args], env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    const { duel_id, ...plan } = result.json;
    assert.match(duel_id, /^duel_/);
    assert.equal(plan.diff_count, 1);
    plans.push(plan);
  }
  assert.deepEqual(plans[0], plans[1]);
});

test('twincast rejects identical arms, confounders, and a mismatched declared factor before execution', async (t) => {
  const env = setup(t);
  const attempts = [
    [
      ['--vary', 'model', '--control', 'seat=claude,skills=lint+animate+lint', '--treatment', '{"model":"claude","skill":["animate","lint"]}'],
      /identical/, [],
    ],
    [
      ['--vary', 'model', '--control', 'seat=claude,skills=animate,effort=high', '--treatment', 'model=gpt,skill=lint,effort=low'],
      /3 factors.*skill, model, effort/, ['skill', 'model', 'effort'],
    ],
    [
      ['--vary', 'effort', '--control', '{"model":"claude","effort":"high"}', '--treatment', '{"model":"gpt","effort":"high"}'],
      /differ on "model" but --vary is "effort"/, ['model'],
    ],
  ];
  for (const [args, error, differing] of attempts) {
    const result = await runCli([...TWINCAST, ...args, '--', 'true'], env);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.json.error, error);
    assert.equal(result.json.diff_count, differing.length);
    assert.deepEqual(result.json.differing, differing);
  }
  assert.equal(existsSync(env.FAKE_BOAT_ROOT), false);
});

test('twincast requires a hypothesis and one supported vary factor', async (t) => {
  const env = setup(t);
  for (const hypothesis of [[], ['--hypothesis', '   ']]) {
    const result = await runCli(['twincast', '--repo', REPO, '--json', '--dry-run', ...hypothesis,
      '--vary', 'prompt', '--control', 'short', '--treatment', 'long', '--', 'true'], env);
    assert.equal(result.code, 2);
    assert.match(result.json.error, /^evoke twincast needs a non-empty --hypothesis$/);
  }
  for (const vary of ['cmd', 'model,prompt', 'other']) {
    assert.throws(() => parseTwincastArgs([...TWINCAST.slice(1), '--vary', vary, '--control', 'a', '--treatment', 'b', '--', 'true']), /--vary/);
  }
  assert.throws(() => parseTwincastArgs([...TWINCAST.slice(1), '--vary', 'model', '--control', 'seat=one,model=two',
    '--treatment', 'three', '--', 'true']), /duplicate factor "model"/);
  assert.throws(() => parseTwincastArgs([...TWINCAST.slice(1), '--vary', 'model', '--control', 'seat=one,provider=two',
    '--treatment', 'three', '--', 'true']), /unknown key "provider"/);
});

test('varying MCP without a profile fails in both dry runs and real runs', async (t) => {
  const env = setup(t);
  const args = [...TWINCAST, '--vary', 'mcp', '--control', 'search', '--treatment', 'catalog'];
  for (const flags of [[], ['--dry-run']]) {
    const result = await runCli([...args, ...flags, '--', 'true'], env);
    assert.equal(result.code, 2, result.stderr);
    assert.deepEqual(result.json, { ok: false, error: '--vary mcp requires --profile' });
  }
  assert.equal(existsSync(env.FAKE_BOAT_ROOT), false);
});

test('shared flags merge with arm overrides and modern aliases use the same factor map', () => {
  const plan = parseTwincastArgs([...TWINCAST.slice(1), '--vary', 'model', '--a', 'claude', '--b', 'seat=gpt,skills=animate+lint',
    '--skills', 'lint,animate,lint', '--effort', 'high', '--prompt', 'Keep the limit, max=3', '--', 'npm', 'test']);
  assert.equal(plan.legacy, false);
  assert.deepEqual(plan.control, {
    cmd: 'npm test', skill: ['animate', 'lint'], mcp: [], model: 'claude', effort: 'high', prompt: 'Keep the limit, max=3',
  });
  assert.deepEqual(plan.treatment, { ...plan.control, model: 'gpt' });
  assert.deepEqual(plan.check.differing, ['model']);
});

const experiments = [
  { factor: 'skill', alias: 'skills', control: 'first', treatment: 'second', expected: [['first'], ['second']],
    command: 'for f in "$EVOKE_SKILLS_DIR"/*/SKILL.md; do cat "$f"; done', output: ['Skill one loaded', 'Skill two loaded'] },
  { factor: 'mcp', alias: 'mcp', control: '{"mcp":["search"]}', treatment: 'catalog', expected: [['search'], ['catalog']],
    command: 'node -e \'console.log(Object.keys(require(process.env.EVOKE_MCP_FILE).mcpServers).join(","))\'',
    output: ['search', 'catalog'] },
  { factor: 'model', alias: 'seat', control: 'seat=claude-opus-5-5,skills=first', treatment: '{"model":"gpt-6.2-sol","skill":["first"]}',
    expected: ['claude-opus-5-5', 'gpt-6.2-sol'], command: 'test "$EVOKE_MODEL" = "$EVOKE_SEAT" && echo "$EVOKE_MODEL"',
    output: ['claude-opus-5-5', 'gpt-6.2-sol'] },
  { factor: 'effort', alias: 'reasoning', control: 'low', treatment: 'high', expected: ['low', 'high'],
    command: 'echo "$EVOKE_EFFORT"', output: ['low', 'high'] },
  { factor: 'prompt', alias: 'prompt_style', control: 'structured-spec', treatment: 'high-bitrate-dump',
    expected: ['structured-spec', 'high-bitrate-dump'], command: 'tail -n1 "$EVOKE_PROMPT_FILE"',
    output: ['structured-spec', 'high-bitrate-dump'] },
];

for (const { factor, alias, control, treatment, expected, command, output } of experiments) {
  test(`one ${factor} difference reaches the run engine and Record`, async (t) => {
    const env = setup(t, { EVOKE_SKILLS_DIR: join(remote.base, 'skills') });
    mkdirSync(env.EVOKE_SKILLS_DIR, { recursive: true });
    writeFileSync(join(env.EVOKE_SKILLS_DIR, 'first.md'), 'Skill one loaded');
    writeFileSync(join(env.EVOKE_SKILLS_DIR, 'second.md'), 'Skill two loaded');
    mkdirSync(env.EVOKE_CONFIG_DIR, { recursive: true });
    writeFileSync(join(env.EVOKE_CONFIG_DIR, 'profiles.yaml'), JSON.stringify({
      profiles: { comparison: { default_ttl: 180 } },
      mcp_servers: { search: { url: 'https://search.example.com/mcp' }, catalog: { url: 'https://catalog.example.com/mcp' } },
    }));
    const args = [...TWINCAST, '--vary', alias, '--control', control, '--treatment', treatment, '--profile', 'comparison', '--', command];
    const plan = await runCli([...args.slice(0, -2), '--dry-run', ...args.slice(-2)], env);
    assert.equal(plan.code, 0, plan.stderr);
    assert.equal(plan.json.diff_count, 1);
    assert.equal(plan.json.varied_factor, factor);
    assert.equal(existsSync(env.FAKE_BOAT_ROOT), false);

    const r = await runCli(args, env);
    assert.equal(r.code, 0, r.stderr || r.stdout);
    assert.equal(r.json.diff_count, 1);
    assert.equal(r.json.varied_factor, factor);
    const rows = runRows(r.json.duel_id).sort((a, b) => a.meta.arm.localeCompare(b.meta.arm));
    assert.deepEqual(rows.map(({ meta }) => meta.factors[factor]), expected);
    assert.deepEqual(rows.map(({ output_text }) => output_text.trim()), output);
    assert.ok(rows.every(({ meta }) => meta.ttl === 180 && meta.profile === 'comparison' && meta.run_kind === 'build'));
  });
}

test('profile defaults that erase the only difference fail closed before either VM starts', async (t) => {
  const env = setup(t, { EVOKE_SKILLS_DIR: join(remote.base, 'skills') });
  mkdirSync(env.EVOKE_SKILLS_DIR, { recursive: true });
  writeFileSync(join(env.EVOKE_SKILLS_DIR, 'common.md'), 'Shared skill');
  mkdirSync(env.EVOKE_CONFIG_DIR, { recursive: true });
  writeFileSync(join(env.EVOKE_CONFIG_DIR, 'profiles.yaml'), JSON.stringify({ profiles: { shared: { skills: ['common'] } } }));
  const r = await runCli([...TWINCAST, '--vary', 'skill', '--control', '{"skills":[]}', '--treatment', 'common',
    '--profile', 'shared', '--', 'true'], env);
  assert.equal(r.code, 2);
  assert.equal(r.json.diff_count, 0);
  assert.equal(existsSync(env.FAKE_BOAT_ROOT), false);
});

test('twincast resolves a peeled base once, runs both arms concurrently and registers blind results over HTTP', async (t) => {
  const hypothesis = 'More context makes the answer easier to follow.';
  let postedBeforeRegistration;
  const verdict = await mockVerdict(t, () => {
    const [row] = edge.env.DB.query('SELECT count(*) AS n FROM runs WHERE json_extract(meta_json, \'$.hypothesis\') = ?', hypothesis);
    postedBeforeRegistration = row.n;
    return [201, { id: 'verdict-match' }];
  });
  const credentials = { CF_ACCESS_CLIENT_ID: 'local-client-id', CF_ACCESS_CLIENT_SECRET: 'local-client-secret' };
  const env = setup(t, { VERDICT_URL: `${verdict.url}/`, ...credentials });
  const dir = dirname(env.EVOKE_STATE_DIR);
  const gitBin = join(dir, 'bin');
  mkdirSync(gitBin);
  const gitWrapper = join(gitBin, 'git');
  const realGit = process.env.PATH.split(':').map((path) => join(path, 'git')).find(existsSync);
  writeFileSync(gitWrapper, `#!/bin/bash\nif [[ "$1" == ls-remote ]]; then echo resolve >> "${dir}/git.log"; fi\nexec "${realGit}" "$@"\n`, { mode: 0o700 });
  env.PATH = `${gitBin}:${env.PATH}`;

  // Both fake VMs must reach this barrier before either can finish.
  const gate = join(dir, 'gate');
  mkdirSync(gate);
  const command = [
    'set -e',
    `touch "${gate}/$EVOKE_RUN_ID"`,
    `for ((i = 0; i < 250; i++)); do\n  arrivals=("${gate}"/*)\n  (( \${#arrivals[@]} == 2 )) && break\n  sleep 0.02\ndone`,
    '(( ${#arrivals[@]} == 2 ))',
    'printf "A complete answer.\\n" | tee "$EVOKE_OUT/answer.txt"',
    'printf "Provenance: %s %s\\n" "$EVOKE_BASE_SHA" "$EVOKE_PROMPT_FILE"',
  ].join('\n');
  const r = await runCli(['twincast', '--repo', REPO, '--hypothesis', hypothesis, '--json', '--vary', 'prompt', '--control', 'brief', '--treatment', 'expanded',
    '--judge', 'verdict:frontier', '--record', '--ttl', '120', '--cost-usd=0.25', '--credits-used', '2',
    '--cost-source', 'test-seat', '--cost-detail', '{"images_generated":2}', '--', command], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  const { duel_id: id, blind_commitment: commitment } = r.json;
  assert.match(id, /^duel_/);
  assert.equal(r.json.diff_count, 1);
  assert.equal(readFileSync(join(dir, 'git.log'), 'utf8'), 'resolve\n');
  assert.equal(r.json.base_sha, remote.commits.main1);
  assert.deepEqual(r.json.verdict_registration, { status: 'registered', duel_id: 'verdict-match' });
  assert.deepEqual(completedEvent(id), r.json);
  const rows = runRows(id);
  assert.deepEqual(rows.map((row) => row.meta.arm).sort(), ['control', 'treatment']);
  assert.equal(new Set(rows.map(({ meta }) => meta.sandbox)).size, 2);
  for (const row of rows) {
    assert.deepEqual([row.cost_usd, row.credits_used, row.cost_source, JSON.parse(row.cost_detail_json)],
      [0.25, 2, 'test-seat', { images_generated: 2 }]);
    assert.equal(row.base_sha, remote.commits.main1);
    assert.equal(row.head_sha, row.base_sha);
    assert.equal(row.duel_id, id);
    assert.equal(row.meta.hypothesis, hypothesis);
    assert.equal(row.meta.varied_factor, 'prompt');
    assert.equal(row.meta.judge, 'verdict:frontier');
    assert.equal(row.meta.factors.prompt, row.meta.arm === 'control' ? 'brief' : 'expanded');
    assert.equal(row.evidence_status, 'verified');
    assert.equal(row.meta.run_kind, 'build');
    assert.equal(row.meta.ttl, 120);
    assert.deepEqual(r.json.arms.find((arm) => arm.run_id === row.run_id).factors, row.meta.factors);
  }
  const keyFile = join(env.EVOKE_STATE_DIR, 'duels', `${id}.json`);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  const { mapping, salt } = JSON.parse(readFileSync(keyFile, 'utf8'));
  assert.deepEqual(Object.keys(mapping), ['A', 'B']);
  assert.deepEqual(Object.values(mapping).sort(), ['control', 'treatment']);
  assert.equal(createHash('sha256').update(`${id}:${mapping.A}:${mapping.B}:${salt}`).digest('hex'), commitment);

  assert.equal(verdict.requests.length, 1);
  assert.equal(postedBeforeRegistration, 2);
  const [req] = verdict.requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.path, '/api/duels');
  assert.equal(req.headers['cf-access-client-id'], credentials.CF_ACCESS_CLIENT_ID);
  assert.equal(req.headers['cf-access-client-secret'], credentials.CF_ACCESS_CLIENT_SECRET);
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.body.lane, 'frontier_agent');
  assert.equal(req.body.base_sha, remote.commits.main1);
  assert.equal(req.body.varied_factor, 'prompt');
  assert.deepEqual(req.body.arm_a_manifest.factors, { prompt: 'brief' });
  assert.deepEqual(req.body.arm_b_manifest.factors, { prompt: 'expanded' });
  for (const arm of [req.body.arm_a_manifest, req.body.arm_b_manifest]) {
    assert.equal(arm.payload.body, 'A complete answer.');
    assert.doesNotMatch(JSON.stringify(arm.payload), /brief|expanded|Provenance|control|treatment/);
  }
  const exposed = [r.stdout, r.stderr, JSON.stringify(rows), JSON.stringify(req.body)].join('\n');
  for (const value of [...Object.values(credentials), salt]) assert.ok(!exposed.includes(value));
});

test('unwired Verdict is recorded honestly and both build arms succeed', async (t) => {
  const env = setup(t);
  const r = await runCli([...TWINCAST, '--vary', 'effort', '--control', 'low', '--treatment', 'high', '--', 'echo done'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.verdict_registration, { status: 'unwired', reason: 'VERDICT_URL is unset' });
  assert.deepEqual(completedEvent(r.json.duel_id).verdict_registration, r.json.verdict_registration);
  assert.equal(runRows(r.json.duel_id).length, 2);
  assert.ok(r.json.arms.every((arm) => arm.recorded && arm.evidence_status === 'none'));
});

test('Twincast records runner-only human arms without posting or queueing a Verdict duel', async (t) => {
  const verdict = await mockVerdict(t, () => [201, { id: 'unexpected' }]);
  const env = setup(t, { VERDICT_URL: verdict.url });
  const result = await runCli([...TWINCAST, '--vary', 'effort', '--control', 'low', '--treatment', 'high',
    '--', `echo '{"exitCode":0,"type":"exit"}'`], env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.verdict_registration.status, 'rejected');
  assert.match(result.json.verdict_registration.reason, /human arm A.*raw runner output/);
  assert.equal(verdict.requests.length, 0);
  assert.deepEqual(completedEvent(result.json.duel_id), result.json);
});

test('a Verdict outage queues registration independently of the Record and retries without persisting credentials', async (t) => {
  let available = false;
  const secret = 'never-copy-this-header-to-disk';
  const verdict = await mockVerdict(t, () => available ? [201, { id: 'retry-ok' }] : [503, { error: secret }]);
  const env = setup(t, { VERDICT_URL: verdict.url, CF_ACCESS_CLIENT_SECRET: secret });
  const r = await runCli([...TWINCAST, '--vary', 'effort', '--control', 'low', '--treatment', 'high', '--', 'echo done'], env);
  assert.equal(r.code, 0, r.stderr);
  const status = r.json.verdict_registration;
  assert.equal(status.status, 'queued');
  assert.equal(status.reason, 'Verdict returned HTTP 503');
  assert.deepEqual(completedEvent(r.json.duel_id).verdict_registration, status);
  assert.equal(runRows(r.json.duel_id).length, 2);
  const pending = readFileSync(join(env.EVOKE_STATE_DIR, 'outbox', `${status.outbox_id}.json`), 'utf8');
  assert.ok(![pending, r.stdout, r.stderr].some((value) => value.includes(secret)));

  available = true;
  const retry = await runCli(['outbox', '--flush', '--json'], env);
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(retry.json.flushed.sent, 1);
  assert.equal(verdict.requests.length, 2);
  assert.deepEqual(verdict.requests[0].body, verdict.requests[1].body);
  assert.equal(verdict.requests[1].headers['cf-access-client-secret'], secret);
});

test('a failed arm still produces a completed experiment with both run records', async (t) => {
  const env = setup(t);
  const r = await runCli([...TWINCAST, '--vary', 'prompt', '--control', 'pass', '--treatment', 'fail',
    '--', 'if [[ $(tail -n1 "$EVOKE_PROMPT_FILE") == fail ]]; then exit 7; fi'], env);
  assert.equal(r.code, 1, r.stderr);
  assert.deepEqual(r.json.arms.map((arm) => [arm.exit_code, arm.recorded]), [[0, true], [7, true]]);
  assert.equal(runRows(r.json.duel_id).length, 2);
  assert.deepEqual(completedEvent(r.json.duel_id), r.json);
});

test('the removed --solo-reason flag fails fast with Twincast guidance', async (t) => {
  const env = setup(t);
  for (const args of [
    ['run', REPO, '--kind', 'build', '--solo-reason', 'urgent fix'],
    ['run', REPO, '--kind', 'verify', '--solo-reason'],
    ['twincast', '--solo-reason=urgent fix'],
  ]) {
    const r = await runCli([...args, '--json', '--', 'true'], env);
    assert.equal(r.code, 2);
    assert.match(r.json.error, /^--solo-reason was removed with build escape hatches\./);
    assert.match(r.json.error, /Agent builds must use evoke twincast --vary <model\|reasoning\|prompt\|skill> \(or evoke duel\)/);
  }
  assert.equal(existsSync(env.FAKE_BOAT_ROOT), false);
});

test('evoke run rejects build dispatch and dry runs before preparing inputs', async (t) => {
  const env = setup(t);
  for (const args of [[], [REPO, '--prompt', '/missing/prompt.md', '--', 'true'], [REPO, '--dry-run', '--', 'true']]) {
    const r = await runCli(['run', '--json', '--kind', 'build', ...args], env);
    assert.equal(r.code, 2);
    assert.match(r.json.error, /^Agent builds must use evoke twincast --vary <model\|reasoning\|prompt\|skill>\.$/);
  }
  assert.equal(existsSync(env.FAKE_BOAT_ROOT), false);
  assert.equal((await runCli(['run', REPO, '--kind', 'invalid', '--', 'true'], env)).code, 2);
});

test('evoke run --kind verify and the other non-build kinds still record single runs', async (t) => {
  const env = setup(t);
  for (const kind of ['verify', 'deploy', 'scout', 'canary', 'ops', null]) {
    const kindFlag = kind ? ['--kind', kind] : [];
    const r = await runCli(['run', REPO, '--json', ...kindFlag, '--', 'test', '--solo-reason', '=', '--solo-reason'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.ack, true);
    assert.equal(r.json.meta.run_kind, kind ?? 'ops');
    const [row] = edge.env.DB.query('SELECT duel_id, meta_json FROM runs WHERE run_id = ?', r.json.run_id);
    assert.equal(row.duel_id, null);
    assert.equal(JSON.parse(row.meta_json).run_kind, kind ?? 'ops');
  }
});

test('a Twincast adds exactly two build records with one differing factor', async (t) => {
  const env = setup(t);
  const countBuilds = () => edge.env.DB.query("SELECT COUNT(*) AS n FROM runs WHERE json_extract(meta_json, '$.run_kind') = 'build'")[0].n;
  const before = countBuilds();
  const duel = await runCli([...TWINCAST, '--vary', 'reasoning', '--control', 'low', '--treatment', 'high', '--', 'true'], env);
  assert.equal(duel.code, 0, duel.stderr);
  assert.equal(duel.json.diff_count, 1);
  const [control, treatment] = duel.json.arms;
  assert.deepEqual([control.factors.effort, treatment.factors.effort], ['low', 'high']);
  assert.deepEqual(treatment.factors, { ...control.factors, effort: 'high' });
  assert.equal(countBuilds() - before, 2);
  const query = await runCli(['sql', `SELECT COUNT(duel_id) AS duel_build_runs, COUNT(*) AS build_runs,
    100.0 * COUNT(duel_id) / COUNT(*) AS coverage_pct FROM runs
    WHERE json_extract(meta_json, '$.run_kind') = 'build'
      AND duel_id = '${duel.json.duel_id}'`, '--json'], env);
  assert.equal(query.code, 0, query.stderr);
  assert.deepEqual(query.json.columns, ['duel_build_runs', 'build_runs', 'coverage_pct']);
  assert.deepEqual(query.json.rows, [[2, 2, 100]]);
});

test('twincast records visual evidence and batches both arms into one initiative deck', async (t) => {
  const verdict = await mockVerdict(t, ({ path, body }) => path === '/api/lists'
    ? [200, { list: body, lens: {}, href: '/app/judge/landing/default', rank_href: '/app/rank/landing' }]
    : [201, { items: body.candidates, count: body.candidates.length }]);
  const env = setup(t, { VERDICT_URL: verdict.url });
  const base = [...TWINCAST, '--vary', 'model', '--control', 'claude-test', '--treatment', 'gemini-test',
    '--deck', 'landing', '--cost-usd', '0.19'];
  const command = [
    'printf "%s light" "$EVOKE_MODEL" > "$EVOKE_OUT/desktop-light.png"',
    'printf "%s dark" "$EVOKE_MODEL" > "$EVOKE_OUT/desktop-dark.png"',
    'printf "%s phone" "$EVOKE_MODEL" > "$EVOKE_OUT/mobile.png"',
    'printf "%s video" "$EVOKE_MODEL" > "$EVOKE_OUT/walkthrough.mp4"',
    'printf \'%s\' \'{"preview_url":"https://assets.example/preview.html","images":["https://assets.example/%2563odex.png"]}\' > "$EVOKE_OUT/verdict-media.json"',
    'printf "A calm editorial composition by %s.\n" "$EVOKE_MODEL"',
  ].join('\n');
  const result = await runCli([...base, '--deck-title', 'Editorial landing', '--', command], env);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.deepEqual(result.json.verdict_registration, { status: 'registered', deck: 'landing', count: 2 });
  assert.deepEqual(completedEvent(result.json.duel_id), result.json);
  assert.deepEqual(verdict.requests.map(({ path }) => path), ['/api/lists', '/api/lists/landing/items']);
  assert.deepEqual(verdict.requests[0].body, { id: 'landing', title: 'Editorial landing',
    question: 'Which is better?', kind: 'visual', blind: true });
  const { candidates } = verdict.requests[1].body;
  assert.equal(new Set(candidates.map(({ id }) => id)).size, 2);
  assert.deepEqual(candidates.map(({ provenance }) => provenance.model).sort(), ['claude-test', 'gemini-test']);
  for (const { provenance, ...visible } of candidates) {
    assert.equal(provenance.cost_usd, 0.19);
    const arm = result.json.arms.find(({ run_id }) => run_id === provenance.run_id);
    assert.ok(arm.recorded);
    assert.equal(arm.evidence_status, 'verified');
    for (const slot of ['desktop', 'desktop_dark', 'mobile', 'video']) assert.ok(arm.artifact_urls.includes(visible.media[slot]));
    assert.equal(new Set(Object.values(visible.media)).size, 5);
    assert.equal(visible.media.preview_url, 'https://assets.example/preview.html');
    assert.doesNotMatch(JSON.stringify(visible), /claude|gemini|codex|%2563|control|treatment/i);
  }

  const existing = await runCli([...base, '--', command], env);
  assert.equal(existing.code, 0, existing.stderr);
  assert.equal(verdict.requests.length, 3);
  assert.equal(verdict.requests[2].path, '/api/lists/landing/items');

  const missing = await runCli([...base, '--deck-title', 'Editorial landing', '--', 'echo No screenshots'], env);
  assert.equal(missing.code, 1, missing.stdout);
  assert.equal(missing.json.verdict_registration.status, 'rejected');
  assert.match(missing.json.verdict_registration.reason, /blind-safe visual artifacts/);
  assert.equal(verdict.requests.length, 3);
});
