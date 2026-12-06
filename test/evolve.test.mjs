import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseEvolveArgs, planEvolution } from '../src/evolve.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { call, startEdge } from './helpers/edge.mjs';

const args = ['--deck', 'landing', '--feedback', 'Simplify visual hierarchy. Make typography more confident.'];
const rows = [
  { id: 'old', rating: 1800, media: {} },
  { id: 'second', rating: 1590, provenance: { lineage: { generation: 2 } }, media: {}, notes: ['Memorable palette'] },
  { id: 'lower', rating: 1450, lineage: { generation: 2 } },
  { id: 'first', rating: 1610, provenance: { lineage: { generation: 2, origin: 'mutation', parent_id: 'old' } },
    media: { desktop: '/api/media?url=fixture' }, notes: ['Clear navigation'] },
];

test('evolution promotes the latest generation by Elo and deterministically plans focused briefs', () => {
  const opts = parseEvolveArgs(args);
  const plan = planEvolution(opts, { rows });
  assert.deepEqual(planEvolution(opts, { rows: [...rows].reverse() }), plan);
  assert.deepEqual([plan.deck, plan.from_generation, plan.to_generation, plan.feedback], ['landing', 2, 3, args[3]]);
  assert.deepEqual(plan.survivors, [
    { origin: 'survivor', generation: 3, parent_id: 'first', elo: 1610, media: rows[3].media, note: 'Living baseline champion from Gen 2' },
    { origin: 'survivor', generation: 3, parent_id: 'second', elo: 1590, media: {}, note: 'Living baseline champion from Gen 2' },
  ]);
  assert.equal(plan.mutations.length, 3);
  for (const { origin, generation, parent_id, brief } of plan.mutations) {
    assert.deepEqual({ origin, generation, parent_id }, { origin: 'mutation', generation: 3, parent_id: 'first' });
    assert.match(brief, /Change only .+ Advance only after it beats the surviving baselines head-to-head/);
  }
  assert.match(plan.mutations[0].brief, /visual hierarchy.*Clear navigation/);
  assert.match(plan.mutations[1].brief, /typography.*Memorable palette/);
  assert.equal(new Set(plan.mutations.map(({ brief }) => /Change only (.*?) to address/.exec(brief)[1])).size, 3);
  assert.deepEqual(plan.wildcards.map(({ origin, generation, parent_id }) => ({ origin, generation, parent_id })),
    Array(2).fill({ origin: 'wildcard', generation: 3, parent_id: null }));
  assert.match(plan.wildcards[0].brief, /ImageGen.*different family.*orthogonal/);
  assert.match(plan.wildcards[0].brief, /beats the surviving baselines head-to-head/);
  assert.notEqual(plan.wildcards[0].brief, plan.wildcards[1].brief);
});

test('explicit targets, older candidates, empty decks and zero counts retain deterministic lineage', () => {
  const old = [{ id: 'b', elo: 1500 }, { id: 'a', elo: 1500 }];
  const overwrite = planEvolution(parseEvolveArgs([...args, '--generation', '2', '--mutations', '0', '--wildcards', '0']),
    { rows: [...rows, ...old] });
  assert.deepEqual([overwrite.from_generation, overwrite.to_generation], [1, 2]);
  assert.deepEqual(overwrite.survivors.map(({ parent_id }) => parent_id), ['old', 'a']);
  assert.deepEqual(overwrite.mutations, []);
  assert.deepEqual(overwrite.wildcards, []);
  const tied = planEvolution(parseEvolveArgs(args), { rows: old });
  assert.equal(tied.to_generation, 2);
  assert.deepEqual(tied.survivors.map(({ parent_id }) => parent_id), ['a', 'b']);
  const text = planEvolution(parseEvolveArgs([...args, '--generation', '1']), { rows: [], list: { meta: { kind: 'text' } } });
  assert.deepEqual([text.from_generation, text.to_generation, text.survivors, text.mutations], [0, 1, [], []]);
  assert.match(text.wildcards[0].brief, /different language model family/);
  for (const flags of [['--generation', '0'], ['--mutations', '1.5'], ['--wildcards=-1'], ['--feedback', ' ']]) {
    assert.throws(() => parseEvolveArgs([...args, ...flags]), { name: 'UsageError' });
  }
});

test('evolve CLI reads the default Verdict lens and only persists an acknowledged apply', async (t) => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ method: req.method, path: req.url, headers: req.headers });
    const body = req.url === '/api/decks/landing' ? { kind: 'ranking', list: 'landing', lens: 'design' }
      : req.url === '/api/lists/landing/lenses/design/rank?judge=all' ? { rows } : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const edge = await startEdge();
  t.after(() => edge.close());
  const env = isolatedEnv({ VERDICT_URL: `http://127.0.0.1:${server.address().port}`,
    EVOKE_URL: edge.url, EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN,
    CF_ACCESS_CLIENT_ID: 'verdict-client', CF_ACCESS_CLIENT_SECRET: 'verdict-secret' });
  t.after(() => rmSync(dirname(env.EVOKE_STATE_DIR), { recursive: true, force: true }));
  const cli = (extra, overrides) => runCli(['evolve', ...args, ...extra], { ...env, ...overrides });
  const list = async () => (await (await call(edge.env, 'GET', '/v1/events?type=evoke.evolution.planned')).json()).events;

  const preview = await cli(['--json'], { EVOKE_API_TOKEN: '' });
  assert.equal(preview.code, 0, preview.stderr || preview.stdout);
  const dryRun = await cli(['--apply', '--dry-run', '--json']);
  assert.equal(dryRun.code, 0, dryRun.stderr || dryRun.stdout);
  assert.deepEqual(dryRun.json, preview.json);
  assert.deepEqual(await list(), []);
  assert.equal((await cli(['--apply', '--json'], { EVOKE_API_TOKEN: '' })).code, 1);
  for (let i = 0; i < 2; i += 1) {
    const applied = await cli(['--apply', '--json']);
    assert.equal(applied.code, 0, applied.stderr || applied.stdout);
    assert.deepEqual(applied.json, preview.json);
  }
  const events = await list();
  assert.equal(events.length, 1);
  assert.match(events[0].event_id, /^evoke:evolution:[a-f0-9]{64}$/);
  assert.deepEqual(events[0].payload, preview.json);
  const terminal = await cli([]);
  assert.match(terminal.stdout, /landing · Gen 2 → Gen 3/);
  assert.match(terminal.stdout, /Survivor first \(1610 Elo\)/);
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), Array.from({ length: 6 }, () => [
    ['GET', '/api/decks/landing'], ['GET', '/api/lists/landing/lenses/design/rank?judge=all'],
  ]).flat());
  for (const { headers } of calls) {
    assert.equal(headers.authorization, undefined);
    assert.equal(headers['cf-access-client-id'], 'verdict-client');
    assert.equal(headers['cf-access-client-secret'], 'verdict-secret');
  }
});
