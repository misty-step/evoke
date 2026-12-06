import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { request } from '../src/api.mjs';
import { calibratedCriticConfig, compileContext, checkHtmlAgainstContext, DEFAULT_VISUAL_CRITIC_SEAT, readContextDir } from '../src/context.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { startEdge, TEST_SECRETS } from './helpers/edge.mjs';
import { makeRemote } from './helpers/gitrepo.mjs';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'evoke-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function edgeConfig(t) {
  const edge = await startEdge();
  t.after(() => edge.close());
  return { url: edge.url, token: TEST_SECRETS.EVOKE_API_TOKEN };
}

async function tasteServer(t) {
  const headers = [];
  const paths = [];
  const rows = [
    { id: 'plain', title: 'Plain', rating: 1000, losses: 2, notes: ['More contrast'] },
    { id: 'star', title: 'Quiet', rating: 1700, wins: 3, losses: 1, notes: ['Keep rhythm'],
      media: { desktop: 'https://img.example/wide', mobile: 'https://img.example/narrow?X-Amz-Signature=private-value' } },
    { id: 'weak', rating: 900, bothWeak: 1 },
    { id: 'unjudged', rating: 1500, wins: 0, losses: 0 },
  ];
  const payloads = {
    '/api/duels': { id: 'test-comparison' },
    '/api/decks': { decks: [{ kind: 'ranking', id: 'page/default', list: 'page', lens: 'default' }] },
    '/api/export/taste.json': { votes: [{ list: 'page', left: 'weak', right: 'star', outcome: 'right', taste_note: 'Use warmth' }] },
    '/api/lists/page/lenses/default/rank?judge=all': { rows },
  };
  const server = createServer((req, res) => {
    headers.push(req.headers);
    paths.push(req.url);
    const data = payloads[req.url];
    res.writeHead(data ? 200 : 503).end(JSON.stringify(data ?? {}));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  return { verdictUrl: `http://127.0.0.1:${server.address().port}`, headers, paths, rows, payloads };
}

test('live bundle ranks judged candidates, includes all notes and routing, and round-trips UTF-8 bytes', async (t) => {
  const dir = await temp(t);
  const taste = await tasteServer(t);
  const cfg = { ...await edgeConfig(t), verdictUrl: taste.verdictUrl, verdictClientId: 'cf-client', verdictClientSecret: 'cf-secret' };
  const env = { EVOKE_SUPERCORTEX_DIR: dir };
  await mkdir(join(dir, 'taste/references'), { recursive: true });
  await writeFile(join(dir, 'taste/references/index.json'), JSON.stringify([{ name: 'My anchor', token: 'private-value' }]));
  await writeFile(join(dir, 'taste/owner-taste.md'), 'Use cf-secret. API_KEY=private-value\n' + '水'.repeat(8000));
  for (const [run_id, exit_code] of [['one', 0], ['two', 1]]) {
    await request(cfg, 'POST', '/v1/runs', { json: { run_id, exit_code, seat: 'test-model' } });
  }
  await request(cfg, 'POST', '/v1/events', { json: { source: 'evoke', event_id: 'pair.completed', event_type: 'duel.completed',
    payload: { duel_id: 'pair', arms: [{ arm: 'control', run_id: 'one' }, { arm: 'treatment', run_id: 'two' }] } } });
  await request(cfg, 'POST', '/v1/events', { json: { source: 'evoke', event_id: 'pair.judged', event_type: 'duel.judged',
    payload: { duel_id: 'pair', winner_arm: 'control' } } });
  const result = await compileContext(cfg, { top: 1, out: dir, env });
  assert.deepEqual(result.metadata.loved.map((r) => [r.id, r.wins, r.desktop, r.mobile]),
    [['star', 3, 'https://img.example/wide', 'https://img.example/narrow']]);
  assert.deepEqual(result.metadata.hated.map((r) => [r.id, r.bothWeak]), [['weak', 1]]);
  assert.match(result.files['taste-context.md'], /More contrast/);
  assert.match(result.files['taste-context.md'], /Use warmth/);
  assert.match(result.files['taste-context.md'], /My anchor/);
  assert.equal(Object.keys(result.metadata.routing).length, 6);
  assert.deepEqual(result.metadata.statistics, [{ model: 'test-model', runs: 2, passed: 1, wins: 1, pass_rate: 0.5 }]);
  assert.ok(taste.headers.every((h) => h['cf-access-client-secret'] === cfg.verdictClientSecret && !h.authorization));
  assert.doesNotMatch(JSON.stringify(result), /private-value|cf-secret|�/);
  assert.match(result.files['taste-context.md'], /\[REDACTED/);
  for (const [name, text] of Object.entries(result.files)) {
    assert.equal(await readFile(join(dir, name), 'utf8'), text);
    assert.ok(Buffer.byteLength(text) <= (name.startsWith('taste') ? 16000 : 12000));
  }
  const digest = 'sha256:' + createHash('sha256').update(JSON.stringify(Object.entries(result.files))).digest('hex');
  assert.equal(JSON.parse(await readFile(join(dir, 'context.json'))).context_digest, digest);
  assert.equal((await readContextDir(dir, cfg)).context_digest, digest);
  taste.rows.reverse();
  assert.equal((await compileContext(cfg, { top: 1, env })).context_digest, digest);
  delete taste.payloads['/api/export/taste.json'];
  const degraded = await compileContext(cfg, { env });
  assert.equal(degraded.metadata.sources.votes, 'unavailable');
  assert.equal(degraded.metadata.loved[0].id, 'star');
  assert.match(degraded.files['science-context.md'], /test-model/);
});

test('context CLI publishes the calibrated visual critic in JSON and science Markdown', async (t) => {
  const dir = await temp(t);
  const env = isolatedEnv({ VERDICT_URL: '' });
  t.after(() => rm(dirname(env.EVOKE_STATE_DIR), { recursive: true, force: true }));
  const result = await runCli(['context', '--out', dir, '--json'], env);
  assert.equal(result.code, 0, result.stderr);
  const critic = result.json.calibrated_critic;
  assert.equal(DEFAULT_VISUAL_CRITIC_SEAT, 'claude-fable-5-2');
  assert.deepEqual(critic, calibratedCriticConfig());
  assert.equal(critic.seat, DEFAULT_VISUAL_CRITIC_SEAT);
  assert.match(result.json.routing[critic.seat], /default pixel and visual taste critic/i);
  assert.equal(critic.harness, 'claude-code');
  assert.equal(critic.effort, 'default');
  assert.match(critic.rubric, /evoke context \+ ibelick\/extract-taste/);
  assert.match(critic.evidence, /192 .*held-out blind judgments across 16 Phaedrus Verdict decks/);
  assert.match(critic.evidence, /13 of 16 \(81\.2%\) in 58\.9s/);
  const science = await readFile(join(dir, 'science-context.md'), 'utf8');
  assert.ok(science.includes(`${critic.seat} (${critic.harness}, ${critic.effort}) with ${critic.rubric}`));
  assert.ok(science.includes(critic.evidence));
});

test('both twincast VMs read the same context and six-line prompt header, including without an operator prompt', async (t) => {
  const cfg = await edgeConfig(t);
  const remote = makeRemote();
  t.after(() => rm(remote.base, { recursive: true, force: true }));
  const taste = await tasteServer(t);
  const env = isolatedEnv({ EVOKE_URL: cfg.url, EVOKE_API_TOKEN: cfg.token, EVOKE_GIT_BASE: remote.base, VERDICT_URL: taste.verdictUrl });
  t.after(() => rm(dirname(env.EVOKE_STATE_DIR), { recursive: true, force: true }));
  const args = ['twincast', '--repo', 'acme/example@v1.0', '--vary', 'model', '--control', 'first', '--treatment', 'second',
    '--hypothesis', 'Different builders improve clarity', '--json'];
  const script = [
    'set -eu',
    'test "$EVOKE_TASTE_CONTEXT" = "$HOME/.evoke/taste-context.md"',
    'test "$EVOKE_SCIENCE_CONTEXT" = "$HOME/.evoke/science-context.md"',
    'grep -q "Hard Anti-Slop Laws" "$EVOKE_TASTE_CONTEXT"',
    'grep -q "6-Seat Frontier Routing Law" "$EVOKE_SCIENCE_CONTEXT"',
    'grep -Fxq "# Injected Eval & Taste Context" "$EVOKE_PROMPT_FILE"',
    'grep -Fq \'$EVOKE_TASTE_CONTEXT\' "$EVOKE_PROMPT_FILE"',
    'grep -Fq \'$EVOKE_SCIENCE_CONTEXT\' "$EVOKE_PROMPT_FILE"',
    'grep -Fq "live: star" "$EVOKE_PROMPT_FILE"',
    'test "$(grep -c . "$EVOKE_PROMPT_FILE")" = 6',
    'echo "$EVOKE_CONTEXT_DIGEST"',
  ].join('\n');
  const raw = await runCli([...args, '--no-context', '--dry-run', '--', script], env);
  assert.equal(raw.json.context_digest, null);
  assert.deepEqual(taste.paths, []);
  const plan = await runCli([...args, '--dry-run', '--', script], env);
  assert.match(plan.json.context_digest, /^sha256:[a-f0-9]{64}$/);
  taste.paths.length = 0;
  const pair = await runCli([...args, '--', script], env);
  assert.equal(pair.code, 0, pair.stderr);
  for (const path of ['/api/decks', '/api/export/taste.json', '/api/lists/page/lenses/default/rank?judge=all']) {
    assert.equal(taste.paths.filter((p) => p === path).length, 1, path);
  }
  assert.equal(pair.json.context_digest, plan.json.context_digest);
  const { data } = await request(cfg, 'GET', '/v1/runs');
  assert.equal(data.runs.length, 2);
  for (const run of data.runs) {
    assert.equal(run.context_digest, pair.json.context_digest);
    assert.equal(run.meta.context_digest, run.context_digest);
    assert.equal(run.output_text.trim(), run.context_digest);
  }
  const dir = await temp(t);
  const saved = await runCli(['context', '--out', dir, '--json'], env);
  for (const flags of [['--context-dir', dir], ['--with-context']]) {
    const run = await runCli(['run', 'acme/example@v1.0', ...flags, '--dry-run', '--', 'true'], env);
    assert.equal(run.json.context_digest, saved.json.context_digest);
    assert.match(run.json.steps[0], /--file .evoke\/taste-context.md/);
  }
});

test('Worker insert, immutable replay and reads honor direct, metadata-only and legacy digests', async (t) => {
  const cfg = await edgeConfig(t);
  const digest = 'sha256:' + 'b'.repeat(64);
  for (const [run_id, fields, expected] of [['direct', { context_digest: digest, meta: { context_digest: 'legacy' } }, digest],
    ['fallback', { meta: { context_digest: digest } }, digest], ['legacy', {}, null]]) {
    const post = (body) => request(cfg, 'POST', '/v1/runs', { json: { run_id, ...body } });
    assert.equal((await post(fields)).data.context_digest, expected);
    assert.equal((await post({ context_digest: 'changed' })).data.context_digest, expected);
    assert.equal((await request(cfg, 'GET', '/v1/runs/' + run_id)).data.context_digest, expected);
  }
  assert.equal((await request(cfg, 'GET', '/v1/runs')).data.runs.filter((r) => r.context_digest === digest).length, 2);
});

test('HTML gate applies CSS to heading siblings and scopes copy and navigation rules', () => {
  const eyebrow = '<style>.tiny{font-size:13.5px;letter-spacing:.1em}</style><p class=tiny style="text-transform: uppercase">Current</p>';
  const cases = [
    [eyebrow + '<h1>Find water leaks</h1>', '', false],
    [eyebrow + '<p>Contact us</p>', '', true],
    ['<main style="column-rule:1px solid">Columns</main>', '', false],
    ['<div style="display:grid;grid-template-columns:1fr 1fr"><p style="border-left:1px solid">Left</p><p style="border-left:1px solid">Right</p></div>', '', false],
    ['<a class=cta>Start your free trial today</a>', '', false],
    ['<header>Vol. 2 / Issue 5</header>', '', false],
    ['<p>Unlock <em>the power</em></p>', '', false],
    ['<section>$7,500 for a 14-day trial</section>', 'mistystep.io', false],
    ['<nav><a>Jake’s Field</a></nav>', 'starvingplumbers.com', false],
    ['<p>Upkeep</p><nav>Book service</nav>', 'starvingplumbers.com', true],
    ['<script>"supercharge"</script><h1>Find water leaks</h1><button>Book service</button>', '', true],
  ];
  for (const [html, domain, ok] of cases) assert.equal(checkHtmlAgainstContext(html, { domain }).ok, ok, html);
});

test('CLI --check returns JSON and exits 1 on scoped violations and 0 after correction', async (t) => {
  const file = join(await temp(t), 'landing.html');
  const args = ['context', '--check', file, '--domain', 'starvingplumbers.com', '--json'];
  for (const [label, code] of [['Upkeep', 1], ['Knowledge compounds.', 1], ['Like a misty step', 1], ['Book service', 0]]) {
    await writeFile(file, `<nav><a>${label}</a></nav>`);
    const r = await runCli(args);
    assert.equal(r.code, code, r.stdout);
    assert.equal(r.json.ok, code === 0);
  }
});

test('unreachable Verdict and Record retain the standing laws and all six seats', async () => {
  const offline = 'http://127.0.0.1:9';
  const ctx = await compileContext({ verdictUrl: offline, url: offline, token: 'test-token', timeoutMs: 100 });
  assert.deepEqual(Object.values(ctx.metadata.sources), Array(4).fill('unavailable'));
  assert.match(ctx.files['taste-context.md'], /slop.cc/);
  assert.match(ctx.files['science-context.md'], /claude-opus-5-5/);
  assert.match(ctx.context_digest, /^sha256:[a-f0-9]{64}$/);
});
