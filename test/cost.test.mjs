import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { main } from '../src/cli.mjs';
import { parseCostArgs } from '../src/cost.mjs';
import { call, makeEnv, startEdge } from './helpers/edge.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';

const migration = (name) => readFileSync(new URL(`../worker/migrations/${name}.sql`, import.meta.url), 'utf8');

test('0003 adds telemetry and audits without changing existing runs', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(migration('0001_init'));
  db.exec(migration('0002_rules'));
  db.exec("INSERT INTO runs (run_id, kind, output_text) VALUES ('old', 'run', 'record before telemetry')");
  db.exec(migration('0003_cost_telemetry'));
  assert.deepEqual({ ...db.prepare('SELECT output_text, cost_usd, credits_used, cost_source, cost_detail_json FROM runs').get() }, {
    output_text: 'record before telemetry', cost_usd: null, credits_used: null, cost_source: null, cost_detail_json: null,
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM record_fts WHERE record_fts MATCH 'telemetry'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM foundations_audits').get().n, 0);
  db.close();
});

test('cost upserts are scoped to provider and generation and preserve billed USD during estimated sync', async () => {
  const env = makeEnv();
  const post = (body, options) => call(env, 'POST', '/v1/costs', { body, ...options });
  const base = { provider: 'one', model: 'image', generation_id: 'g1', cost_usd: 2, estimated: true, prompt_tokens: 300, images_generated: 1 };
  assert.equal((await post(base, { token: null })).status, 401);
  assert.equal((await post({ ...base, images_generated: 1.5 })).status, 400);
  assert.equal((await post({ ...base, cost_usd: '1' })).status, 400);
  const first = await post(base);
  assert.equal(first.status, 201);
  const original = await first.json();
  const billed = await post({ ...base, cost_usd: 3, estimated: false, credits_used: 7, run_id: 'run-1', repo: 'misty-step/evoke' });
  assert.equal(billed.status, 200);
  assert.equal((await billed.json()).id, original.id);
  const retry = await (await post({ ...base, completion_tokens: 90 })).json();
  assert.deepEqual([retry.id, retry.cost_usd, retry.credits_used, retry.estimated, retry.run_id, retry.repo, retry.created_at, retry.completion_tokens],
    [original.id, 3, 7, false, 'run-1', 'misty-step/evoke', original.created_at, 90]);
  assert.equal((await post({ ...base, provider: 'two' })).status, 201);
  assert.equal((await post({ ...base, generation_id: null })).status, 201);
  assert.equal((await post({ ...base, generation_id: null })).status, 201);
  assert.equal(env.DB.query('SELECT COUNT(*) AS n FROM cost_events')[0].n, 4);
});

test('cost summary combines run totals and unpriced or unlinked events with UTC windowing', async () => {
  const env = makeEnv();
  const today = `${new Date().toISOString().slice(0, 10)}T01:00:00.000Z`;
  const run = (body) => call(env, 'POST', '/v1/runs', { body: { created_at: today, ...body } });
  const cost = (body) => call(env, 'POST', '/v1/costs', { body: { provider: 'studio', model: 'design', created_at: today, ...body } });
  assert.equal((await run({ run_id: 'priced', repo: 'owner/repo', cost_usd: 5, credits_used: 4, cost_source: 'studio', cost_detail: { provider_api_key: 'secret-for-test' } })).status, 201);
  assert.equal((await run({ run_id: 'unpriced', repo: 'owner/repo' })).status, 201);
  assert.equal((await run({ run_id: 'free', cost_usd: 0 })).status, 201);
  assert.equal((await run({ run_id: 'bad', cost_usd: -1 })).status, 400);
  assert.equal((await cost({ run_id: 'priced', cost_usd: 3, prompt_tokens: 32, images_generated: 3 })).status, 201);
  assert.equal((await cost({ run_id: 'unpriced', cost_usd: 2, prompt_tokens: 8, images_generated: 2 })).status, 201);
  assert.equal((await cost({ run_id: 'absent', cost_usd: 1 })).status, 201);
  assert.equal((await cost({ cost_usd: 4, created_at: '2020-01-02T03:04:05Z' })).status, 201);
  const { cost_usd, credits_used, cost_source, cost_detail } = await (await call(env, 'GET', '/v1/runs/priced')).json();
  assert.deepEqual([cost_usd, credits_used, cost_source], [5, 4, 'studio']);
  assert.match(cost_detail.provider_api_key, /REDACTED/);
  const result = await (await call(env, 'GET', '/v1/costs/summary?days=1&daily_cap_usd=7')).json();
  assert.deepEqual([result.today_usd, result.window_usd, result.all_time_usd, result.today_count, result.window_count], [8, 8, 12, 4, 4]);
  assert.equal(result.cap_exceeded, true);
  assert.equal((await (await call(env, 'GET', '/v1/costs/summary?daily_cap_usd=8')).json()).cap_exceeded, false);
  assert.equal((await (await call(env, 'GET', '/v1/costs/summary')).json()).window_days, 30);
  assert.deepEqual(result.by_provider[0], { provider: 'studio', count: 3, cost_usd: 8, credits_used: 4, prompt_tokens: 40, completion_tokens: null, images_generated: 5 });
  assert.equal(result.by_repo.find(({ repo }) => repo === 'owner/repo').cost_usd, 7);
  assert.equal(result.recent.find(({ id }) => id === 'priced').source, 'run');
  assert.equal((await call(env, 'POST', '/v1/sql', { body: { sql: 'SELECT cost_usd FROM cost_events' } })).status, 200);
});

test('CLI cost log and summary expose usage and cap status from the Record', async (t) => {
  const edge = await startEdge();
  t.after(() => edge.close());
  const env = isolatedEnv({ EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN, EVOKE_URL: edge.url });
  const log = await runCli(['cost', 'log', '--provider', 'example', '--model', 'v1', '--cost-usd', '2.5', '--credits-used', '4', '--images', '2', '--prompt-tokens', '30', '--completion-tokens', '40', '--json'], env);
  assert.equal(log.code, 0, log.stderr);
  assert.deepEqual([log.json.cost_usd, log.json.credits_used, log.json.images_generated, log.json.prompt_tokens, log.json.completion_tokens], [2.5, 4, 2, 30, 40]);
  const summary = await runCli(['cost', 'summary', '--days', '7', '--daily-cap', '2', '--json'], env);
  assert.equal(summary.code, 1);
  assert.deepEqual([summary.json.window_days, summary.json.today_usd, summary.json.cap_exceeded], [7, 2.5, true]);
});

test('CLI TryJuice sync only lists completed usage, stores its estimate and checks the daily cap', async (t) => {
  const edge = await startEdge();
  t.after(() => edge.close());
  const originalFetch = globalThis.fetch;
  const providerRequests = [];
  const today = `${new Date().toISOString().slice(0, 10)}T01:00:00.000Z`;
  const usage = { prompt_tokens: 1000, completion_tokens: 2000, images_generated: 2 };
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    if (!String(url).startsWith('https://api.tryjuice.ai/')) return originalFetch(url, opts);
    providerRequests.push([url, opts.method, opts.headers.authorization, opts.redirect]);
    return Response.json({ data: [
      { id: 'completed-today', status: 'completed', completed_at: today, model: 'juice-1', usage },
      { id: 'older', status: 'completed', completed_at: '2020-01-02T01:00:00Z', model: 'juice-1', usage },
      { id: 'pending', status: 'pending' },
    ], next_cursor: 'older-page' });
  });
  const env = isolatedEnv({ EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN, EVOKE_URL: edge.url,
    JUICE_API_KEY: 'fixture-key', EVOKE_JUICE_IMAGE_USD_EACH: '0.5' });
  async function sync(env, cap) {
    let output = '';
    const code = await main(['cost', 'sync-juice', '--daily-cap', cap, '--json'], { env, io: { out: (s) => { output += s; } } });
    return [code, JSON.parse(output)];
  }
  const [missingCode, missing] = await sync({ ...env, JUICE_API_KEY: '' }, '1');
  assert.equal(missingCode, 2);
  assert.match(missing.error, /Set JUICE_API_KEY/);
  assert.equal(providerRequests.length, 0);
  const [code, synced] = await sync(env, '1');
  assert.equal(code, 1);
  assert.deepEqual([synced.synced, synced.page_has_more, synced.today_estimated_usd, synced.total_estimated_usd, synced.cap_exceeded], [2, true, 1.11, 2.22, true]);
  const [retryCode, retry] = await sync(env, '10');
  assert.equal(retryCode, 0);
  assert.deepEqual([retry.today_usd, retry.all_time_usd, retry.cap_exceeded], [1.11, 2.22, false]);
  assert.deepEqual(providerRequests, Array(2).fill(['https://api.tryjuice.ai/v1/generations?limit=50', 'GET', 'Bearer fixture-key', 'error']));
  const rows = edge.env.DB.query('SELECT * FROM cost_events');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].estimated, 1);
  assert.equal(JSON.parse(rows[0].meta_json).rate_card.image_usd_each, 0.5);
});

test('Linen prices a design count or accepts an explicit charge', () => {
  const args = ['log', '--provider', 'linen', '--model', 'linen-design'];
  const estimate = parseCostArgs([...args, '--designs', '3']).event;
  assert.equal(estimate.cost_usd, 0.57);
  assert.equal(estimate.estimated, true);
  assert.deepEqual(estimate.meta, { designs: 3, usd_per_design: 0.19 });
  const billed = parseCostArgs([...args, '--designs', '1', '--cost-usd', '0.25']).event;
  assert.equal(billed.cost_usd, 0.25);
  assert.equal(billed.estimated, false);
  assert.deepEqual(billed.meta, { designs: 1 });
  assert.equal(parseCostArgs([...args, '--cost-usd', '0']).event.cost_usd, 0);
  for (const value of ['-1', '1.5', 'Infinity', ' ']) {
    assert.throws(() => parseCostArgs([...args, '--designs=' + value]), /non-negative safe integer/);
  }
  assert.throws(() => parseCostArgs(['log', '--provider', 'tryjuice', '--model', 'image', '--designs', '1']), /requires --provider linen/);
});

test('CLI logs Linen at $0.19 and summarizes it alongside TryJuice without provider calls', async (t) => {
  const edge = await startEdge();
  t.after(() => edge.close());
  const env = isolatedEnv({ EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN, EVOKE_URL: edge.url });
  const log = await runCli(['cost', 'log', '--provider', 'linen', '--model', 'linen-design', '--designs', '1'], env);
  assert.equal(log.code, 0, log.stderr);
  assert.match(log.stdout, /linen  \$0\.19 estimated/);
  const juice = await runCli(['cost', 'log', '--provider', 'tryjuice', '--model', 'fixture', '--cost-usd', '1'], env);
  assert.equal(juice.code, 0, juice.stderr);
  const summary = await runCli(['cost', 'summary', '--json'], env);
  assert.equal(summary.code, 0, summary.stderr);
  assert.deepEqual(summary.json.by_provider.map(({ provider, cost_usd }) => [provider, cost_usd]), [
    ['tryjuice', 1], ['linen', 0.19],
  ]);
  assert.deepEqual(summary.json.recent.find(({ provider }) => provider === 'linen').meta, {
    designs: 1, usd_per_design: 0.19,
  });
  const human = await runCli(['cost', 'summary'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /linen  \$0\.19 \(1\)/);
});
