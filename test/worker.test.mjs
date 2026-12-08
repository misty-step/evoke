import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../worker/src/index.mjs';
import { hmacSha256Hex } from '../src/hash.mjs';
import { call, makeEnv, TEST_SECRETS } from './helpers/edge.mjs';

const SHA = 'a'.repeat(40);
const fakeGh = () => `ghp_${'Zq7'.repeat(12)}`;

async function body(res) {
  return res.json();
}

test('worker imports the one canonical scrubber, SQL guard, and crypto helpers', () => {
  const src = readFileSync(new URL('../worker/src/index.mjs', import.meta.url), 'utf8');
  assert.match(src, /from '\.\.\/\.\.\/src\/scrub\.mjs'/);
  assert.match(src, /from '\.\.\/\.\.\/src\/sqlguard\.mjs'/);
  assert.match(src, /from '\.\.\/\.\.\/src\/hash\.mjs'/);
  const toml = readFileSync(new URL('../worker/wrangler.toml', import.meta.url), 'utf8');
  for (const line of [
    'name = "evoke"', 'main = "src/index.mjs"', 'compatibility_date = "2026-11-01"', 'enabled = true',
    'binding = "DB"', 'database_name = "evoke-record"', 'database_id = "00000000-0000-0000-0000-000000000000"',
    'binding = "BLOBS"', 'bucket_name = "evoke-blobs"', 'directory = "../site"', 'binding = "ASSETS"',
    'run_worker_first = true', 'crons = ["30 8 * * *", "0 */6 * * *", "*/15 * * * *", "15 9 * * MON"]',
    'workers_dev = false', 'preview_urls = false',
    'ENVIRONMENT = "production"', 'SERVICE = "evoke"', 'RELEASE = "dev"',
  ]) assert.ok(toml.includes(line), line);
});

test('GET /healthz is public and reports D1', async () => {
  const env = makeEnv();
  const res = await call(env, 'GET', '/healthz', { token: null });
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { status: 'ok', service: 'evoke', environment: 'test', release: 'test', d1: 'ok' });
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const broken = makeEnv({ DB: { prepare: () => { throw new Error('down'); } } });
  const bad = await call(broken, 'GET', '/healthz', { token: null });
  assert.equal(bad.status, 503);
  assert.equal((await body(bad)).d1, 'error');
});

test('GET /api/health matches /healthz and is public', async () => {
  const env = makeEnv();
  const alias = await call(env, 'GET', '/api/health', { token: null });
  assert.equal(alias.status, 200);
  assert.deepEqual(await body(alias), await body(await call(env, 'GET', '/healthz', { token: null })));
  assert.equal((await call(env, 'HEAD', '/api/health', { token: null })).status, 200);
  assert.equal((await call(env, 'POST', '/api/health', { token: null })).status, 405);
});

test('API routes require the bearer token (constant-time compare)', async () => {
  const env = makeEnv();
  for (const [method, path] of [['POST', '/v1/runs'], ['GET', '/v1/runs'], ['POST', '/v1/sql'], ['GET', '/v1/events'], ['POST', '/v1/events'], ['POST', '/v1/blobs'], ['POST', '/v1/transcripts'], ['POST', '/v1/events/1/ack'],
    ['GET', '/v1/rules'], ['POST', '/v1/rules'], ['POST', '/v1/rules/apply'], ['POST', '/v1/rules/x/disable'], ['GET', '/v1/dispatches']]) {
    assert.equal((await call(env, method, path, { token: null, body: method === 'POST' ? {} : undefined })).status, 401, `${method} ${path} no token`);
    assert.equal((await call(env, method, path, { token: 'wrong', body: method === 'POST' ? {} : undefined })).status, 401, `${method} ${path} wrong token`);
    assert.equal((await call(env, method, path, { token: `${TEST_SECRETS.EVOKE_API_TOKEN}x`, body: method === 'POST' ? {} : undefined })).status, 401);
  }
  const unconfigured = makeEnv({ EVOKE_API_TOKEN: '' });
  assert.equal((await call(unconfigured, 'GET', '/v1/runs', { token: 'anything' })).status, 503, 'fail closed without a server token');
});

test('GET /v1/watchdog/status reports incidents and latest surface counts for Overmind', async () => {
  const env = makeEnv();
  const passing = await call(env, 'POST', '/v1/watchdog/runs', { body: {
    id: 'watchdog-pass',
    checked_at: '2020-01-01T00:00:00Z',
    results: [{ surface_id: 'evoke-api', status: 'PASS', initial_status: 'PASS' }],
  } });
  assert.equal(passing.status, 201);
  const failing = await call(env, 'POST', '/v1/watchdog/runs', { body: {
    id: 'watchdog-failure',
    checked_at: '2020-01-01T00:01:00Z',
    results: [{
      surface_id: 'verdict-app', status: 'OPEN_RED', initial_status: 'OPEN_RED',
      confirmation_status: 'OPEN_RED', failure_summary: 'HTTP 503',
    }],
  } });
  assert.equal(failing.status, 201);

  await env.DB.prepare(`INSERT INTO watchdog_incidents
    (id, surface_id, status, kind, first_seen_at, last_seen_at, failure_summary)
    VALUES ('retired', 'evoke-public', 'OPEN_RED', 'OPEN_RED', '2020-01-01', '2020-01-01', 'HTTP 503')`).run();
  const res = await call(env, 'GET', '/v1/watchdog/status');
  assert.equal(res.status, 200);
  const { active_incidents, incidents, live, surfaces, total } = await body(res);
  assert.equal(active_incidents.length, 1);
  assert.equal(active_incidents[0].surface_id, 'verdict-app');
  assert.deepEqual(incidents, active_incidents);
  assert.equal(live, 1);
  assert.equal(live, Object.values(surfaces).filter((surface) => surface?.status === 'PASS').length);
  assert.equal(total, Object.keys(surfaces).length);
  assert.ok(Object.values(surfaces).includes(null));
});

test('POST /v1/runs scrubs, stores, indexes in FTS5, and is idempotent', async () => {
  const env = makeEnv();
  const gh = fakeGh();
  const run = {
    run_id: 'run_t1', repo: 'acme/example', ref: 'main', base_sha: SHA, head_sha: SHA, command: `GITHUB_TOKEN=${gh} npm test`,
    seat: 'fable', skill_hashes: { tdd: 'b'.repeat(64) }, exit_code: 0, evidence_status: 'none', wall_ms: 1234,
    output_text: `printed ${gh} then flakiness resolved`, host: 'host-a',
  };
  const res = await call(env, 'POST', '/v1/runs', { body: run });
  assert.equal(res.status, 201);
  const data = await body(res);
  assert.deepEqual([data.ok, data.ack, data.run_id, data.duplicate], [true, true, 'run_t1', false]);
  assert.equal(data.redactions, 2);
  const [row] = env.DB.query('SELECT * FROM runs');
  assert.equal(row.command, 'GITHUB_TOKEN=[REDACTED:env_secret] npm test');
  assert.equal(row.output_text.includes(gh), false);
  assert.equal(JSON.parse(row.skill_hashes_json).tdd, 'b'.repeat(64));
  const fts = env.DB.query("SELECT kind, ref_id, repo FROM record_fts WHERE record_fts MATCH 'flaky'");
  assert.deepEqual(fts, [{ kind: 'run', ref_id: 'run_t1', repo: 'acme/example' }], 'porter stemming: flaky ~ flakiness');
  assert.equal(env.DB.query(`SELECT count(*) AS n FROM record_fts WHERE body LIKE '%${gh}%'`)[0].n, 0);

  const again = await call(env, 'POST', '/v1/runs', { body: { ...run, exit_code: 1 } });
  assert.equal(again.status, 200);
  assert.equal((await body(again)).duplicate, true);
  assert.equal(env.DB.query('SELECT exit_code FROM runs')[0].exit_code, 0, 'immutable');

  const list = await body(await call(env, 'GET', '/v1/runs?repo=acme/example&limit=5'));
  assert.equal(list.runs.length, 1);
  assert.equal(list.runs[0].skill_hashes.tdd, 'b'.repeat(64));
  const one = await body(await call(env, 'GET', '/v1/runs/run_t1'));
  assert.equal(one.run_id, 'run_t1');
  assert.equal((await call(env, 'GET', '/v1/runs/nope')).status, 404);
});

test('POST /v1/runs validates input and never trusts a "verified" claim', async () => {
  const env = makeEnv();
  assert.equal((await call(env, 'POST', '/v1/runs', { body: { run_id: 'bad id!' } })).status, 400);
  assert.equal((await call(env, 'POST', '/v1/runs', { body: { run_id: 'r1', base_sha: 'main' } })).status, 400);
  assert.equal((await call(env, 'POST', '/v1/runs', { body: { run_id: 'r1', evidence_status: 'proved' } })).status, 400);
  assert.equal((await call(env, 'POST', '/v1/runs', { body: 'not json' })).status, 400);
  const claim = await body(await call(env, 'POST', '/v1/runs', { body: { run_id: 'r2', exit_code: 0, evidence_status: 'verified', artifact_urls: [`https://x/v1/blobs/${'c'.repeat(64)}`] } }));
  assert.equal(claim.evidence_status, 'unverified');
  const stored = env.DB.query("SELECT evidence_status, meta_json FROM runs WHERE run_id = 'r2'")[0];
  assert.equal(stored.evidence_status, 'unverified');
  assert.match(JSON.parse(stored.meta_json).evidence_downgraded, /0\/1/);

  // With the artifact actually stored, "verified" stands.
  const up = await body(await call(env, 'POST', '/v1/blobs', { body: new TextEncoder().encode('frame'), headers: { 'content-type': 'image/png', 'x-evoke-kind': 'screenshot' } }));
  const ok = await body(await call(env, 'POST', '/v1/runs', { body: { run_id: 'r3', exit_code: 0, evidence_status: 'verified', artifact_urls: [`https://x/v1/blobs/${up.sha256}`] } }));
  assert.equal(ok.evidence_status, 'verified');
});

test('POST/GET /v1/blobs is content-addressed in R2, scrubbing text', async () => {
  const env = makeEnv();
  const bytes = new Uint8Array([0, 1, 2, 3, 255]);
  const res = await call(env, 'POST', '/v1/blobs', { body: bytes, headers: { 'content-type': 'video/mp4', 'x-evoke-kind': 'video', 'x-evoke-filename': 'walk.mp4', 'x-evoke-run': 'run_1' } });
  assert.equal(res.status, 201);
  const data = await body(res);
  const expected = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  assert.equal(data.sha256, expected);
  assert.equal(data.r2_key, `blobs/sha256/${expected}`);
  assert.equal(data.bytes, 5);
  assert.ok(env.BLOBS.objects.has(data.r2_key));
  const again = await body(await call(env, 'POST', '/v1/blobs', { body: bytes, headers: { 'content-type': 'video/mp4' } }));
  assert.equal(again.sha256, expected);
  assert.equal(env.BLOBS.objects.size, 1, 'deduplicated');
  const get = await call(env, 'GET', `/v1/blobs/${expected}`);
  assert.equal(get.status, 200);
  assert.deepEqual(new Uint8Array(await get.arrayBuffer()), bytes);
  assert.equal(get.headers.get('content-type'), 'video/mp4');
  assert.equal((await call(env, 'GET', `/v1/blobs/${'0'.repeat(64)}`)).status, 404);
  assert.equal((await call(env, 'GET', '/v1/blobs/../../etc')).status, 404);

  const gh = fakeGh();
  const text = await body(await call(env, 'POST', '/v1/blobs', { body: new TextEncoder().encode(`log line ${gh}\n`), headers: { 'content-type': 'text/plain' } }));
  assert.equal(text.redactions, 1);
  const stored = new TextDecoder().decode(env.BLOBS.objects.get(text.r2_key).bytes);
  assert.equal(stored, 'log line [REDACTED:github_token]\n');
  assert.equal((await call(env, 'POST', '/v1/blobs', { body: new Uint8Array(), headers: { 'content-type': 'text/plain' } })).status, 400);
  assert.equal((await call(env, 'POST', '/v1/blobs', { body: bytes, headers: { 'x-evoke-kind': 'virus' } })).status, 400);
});

test('POST /v1/transcripts scrubs, indexes, and acks idempotently', async () => {
  const env = makeEnv();
  const gh = fakeGh();
  const t = { host: 'host-a', harness: 'claude', session_id: 's-1', seq_start: 0, seq_end: 120, content_text: `user: deploy with ${gh}\nassistant: refactoring the reconciler`, blob_key: 'blobs/sha256/x' };
  const res = await call(env, 'POST', '/v1/transcripts', { body: t });
  assert.equal(res.status, 201);
  const data = await body(res);
  assert.deepEqual([data.ok, data.ack, data.redactions], [true, true, 1]);
  assert.match(data.transcript_id, /^tr_[0-9a-f]{32}$/);
  const dup = await call(env, 'POST', '/v1/transcripts', { body: t });
  assert.equal(dup.status, 200);
  assert.equal((await body(dup)).duplicate, true);
  assert.equal(env.DB.query('SELECT count(*) AS n FROM transcripts')[0].n, 1);
  assert.equal(env.DB.query("SELECT ref_id FROM record_fts WHERE record_fts MATCH 'reconciler'")[0].ref_id, data.transcript_id);
  assert.equal(env.DB.query('SELECT content_text FROM transcripts')[0].content_text.includes(gh), false);
  assert.equal((await call(env, 'POST', '/v1/transcripts', { body: { ...t, seq_end: -1 } })).status, 400);
  assert.equal((await call(env, 'POST', '/v1/transcripts', { body: { ...t, host: '../x' } })).status, 400);
});

test('POST /v1/sql runs read-only queries and rejects writes and stacking', async () => {
  const env = makeEnv();
  await call(env, 'POST', '/v1/runs', { body: { run_id: 'run_sql', repo: 'acme/example', exit_code: 0, command: 'npm run migrate', output_text: 'migrations applied' } });
  const res = await call(env, 'POST', '/v1/sql', { body: { sql: "SELECT run_id, exit_code FROM runs WHERE repo = 'acme/example'" } });
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { columns: ['run_id', 'exit_code'], rows: [['run_sql', 0]], row_count: 1, truncated: false });
  const fts = await body(await call(env, 'POST', '/v1/sql', { body: { sql: "SELECT kind, ref_id FROM record_fts WHERE record_fts MATCH 'migration'" } }));
  assert.deepEqual(fts.rows, [['run', 'run_sql']]);
  const cte = await body(await call(env, 'POST', '/v1/sql', { body: { sql: 'WITH r AS (SELECT * FROM runs) SELECT count(*) AS n FROM r' } }));
  assert.deepEqual(cte.rows, [[1]]);
  const plan = await call(env, 'POST', '/v1/sql', { body: { sql: 'EXPLAIN QUERY PLAN SELECT * FROM runs WHERE run_id = 1' } });
  assert.equal(plan.status, 200);

  for (const sql of ['DELETE FROM runs', 'DROP TABLE runs', 'SELECT 1; DROP TABLE runs', "UPDATE runs SET exit_code = 1", 'PRAGMA table_list', "ATTACH 'x' AS y", 'INSERT INTO events (event_id, source, event_type) VALUES (1,1,1)', 'WITH x AS (SELECT 1) DELETE FROM runs']) {
    const r = await call(env, 'POST', '/v1/sql', { body: { sql } });
    assert.equal(r.status, 400, sql);
    assert.match((await body(r)).error, /^rejected:/, sql);
  }
  assert.equal(env.DB.query('SELECT count(*) AS n FROM runs')[0].n, 1, 'nothing was mutated');
  const broken = await call(env, 'POST', '/v1/sql', { body: { sql: 'SELECT * FROM no_such_table' } });
  assert.equal(broken.status, 400);
  assert.match((await body(broken)).error, /query failed/);
});

async function signed(env, provider, payload, headers, secret) {
  const raw = JSON.stringify(payload);
  const sig = await hmacSha256Hex(secret, raw);
  return { raw, sig };
}

test('GitHub webhook: valid X-Hub-Signature-256 accepted, bad or missing rejected', async () => {
  const env = makeEnv();
  const payload = { action: 'opened', repository: { full_name: 'acme/example' }, pull_request: { number: 7 } };
  const { raw, sig } = await signed(env, 'github', payload, {}, TEST_SECRETS.GITHUB_WEBHOOK_SECRET);
  const ok = await call(env, 'POST', '/v1/webhooks/github', { token: null, body: raw, headers: { 'x-hub-signature-256': `sha256=${sig}`, 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1' } });
  assert.equal(ok.status, 200);
  const d = await body(ok);
  assert.equal(d.event_type, 'pull_request.opened');
  assert.equal(d.event_id, 'github:d-1');
  assert.equal(d.source, 'git', 'GitHub deliveries are the unified "git" source');
  for (const bad of [`sha256=${'0'.repeat(64)}`, sig.slice(0, -1), '', `sha256=${sig.toUpperCase()}x`]) {
    const r = await call(env, 'POST', '/v1/webhooks/github', { token: null, body: raw, headers: { 'x-hub-signature-256': bad, 'x-github-event': 'pull_request' } });
    assert.equal(r.status, 401, bad);
  }
  const tampered = await call(env, 'POST', '/v1/webhooks/github', { token: null, body: raw.replace('opened', 'closed'), headers: { 'x-hub-signature-256': `sha256=${sig}`, 'x-github-event': 'pull_request' } });
  assert.equal(tampered.status, 401);
  const redelivery = await body(await call(env, 'POST', '/v1/webhooks/github', { token: null, body: raw, headers: { 'x-hub-signature-256': `sha256=${sig}`, 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1' } }));
  assert.equal(redelivery.duplicate, true);
  assert.equal(env.DB.query('SELECT count(*) AS n FROM events')[0].n, 1);
  const noSecret = makeEnv({ GITHUB_WEBHOOK_SECRET: '' });
  assert.equal((await call(noSecret, 'POST', '/v1/webhooks/github', { token: null, body: raw, headers: { 'x-hub-signature-256': `sha256=${sig}` } })).status, 503);
});

test('Sentry webhook verifies Sentry-Hook-Signature', async () => {
  const env = makeEnv();
  const payload = { action: 'created', data: { issue: { id: '1', title: 'TypeError in run' } } };
  const { raw, sig } = await signed(env, 'sentry', payload, {}, TEST_SECRETS.SENTRY_WEBHOOK_SECRET);
  const ok = await call(env, 'POST', '/v1/webhooks/sentry', { token: null, body: raw, headers: { 'sentry-hook-signature': sig, 'sentry-hook-resource': 'issue', 'request-id': 'req-9' } });
  assert.equal(ok.status, 200);
  const s = await body(ok);
  assert.deepEqual([s.source, s.event_type], ['sentry', 'issue.created']);
  const bad = await call(env, 'POST', '/v1/webhooks/sentry', { token: null, body: raw, headers: { 'sentry-hook-signature': await hmacSha256Hex('wrong-secret', raw), 'sentry-hook-resource': 'issue' } });
  assert.equal(bad.status, 401);
});

test('Scry webhook records feedback.created and it is readable via /v1/events', async () => {
  const env = makeEnv();
  const gh = fakeGh();
  const payload = { type: 'feedback.created', id: 'fb_42', repo: 'acme/example', feedback: { text: `the duel page is great, token ${gh}` } };
  const { raw, sig } = await signed(env, 'scry', payload, {}, TEST_SECRETS.SCRY_WEBHOOK_SECRET);
  const bad = await call(env, 'POST', '/v1/webhooks/scry', { token: null, body: raw, headers: { 'x-scry-signature': `sha256=${await hmacSha256Hex('nope', raw)}` } });
  assert.equal(bad.status, 401);
  assert.equal(env.DB.query('SELECT count(*) AS n FROM events')[0].n, 0, 'rejected before any write');
  const ok = await call(env, 'POST', '/v1/webhooks/scry', { token: null, body: raw, headers: { 'x-scry-signature': `sha256=${sig}` } });
  assert.equal(ok.status, 200);
  const events = await body(await call(env, 'GET', '/v1/events?type=feedback.created'));
  assert.equal(events.events.length, 1);
  const [e] = events.events;
  assert.deepEqual([e.source, e.event_type, e.event_id, e.repo], ['feedback', 'feedback.created', 'scry:fb_42', 'acme/example']);
  assert.equal(JSON.stringify(e.payload).includes(gh), false, 'webhook payloads are scrubbed');
  assert.equal(env.DB.query("SELECT ref_id FROM record_fts WHERE record_fts MATCH 'duel'")[0].ref_id, 'scry:fb_42');
  const notJson = 'not json';
  const r = await call(env, 'POST', '/v1/webhooks/scry', { token: null, body: notJson, headers: { 'x-scry-signature': await hmacSha256Hex(TEST_SECRETS.SCRY_WEBHOOK_SECRET, notJson) } });
  assert.equal(r.status, 400);
});

test('/v1/events paginates by cursor and acks by event_id or seq', async () => {
  const env = makeEnv();
  for (let i = 0; i < 5; i += 1) {
    await call(env, 'POST', '/v1/events', { body: { event_type: i % 2 ? 'duel.ready' : 'council.verdict', event_id: `e${i}`, payload: { i } } });
  }
  const p1 = await body(await call(env, 'GET', '/v1/events?limit=2'));
  assert.deepEqual(p1.events.map((e) => e.seq), [1, 2]);
  assert.equal(p1.next_cursor, 2);
  assert.equal(p1.has_more, true);
  const p2 = await body(await call(env, 'GET', `/v1/events?since=${p1.next_cursor}&limit=2`));
  assert.deepEqual(p2.events.map((e) => e.seq), [3, 4]);
  const p3 = await body(await call(env, 'GET', `/v1/events?since=${p2.next_cursor}&limit=2`));
  assert.deepEqual(p3.events.map((e) => e.seq), [5]);
  const p4 = await body(await call(env, 'GET', `/v1/events?since=${p3.next_cursor}`));
  assert.deepEqual([p4.events.length, p4.next_cursor], [0, 5]);
  const typed = await body(await call(env, 'GET', '/v1/events?type=duel.ready'));
  assert.deepEqual(typed.events.map((e) => e.event_id), ['evoke:e1', 'evoke:e3']);
  const prefix = await body(await call(env, 'GET', '/v1/events?type=council.*'));
  assert.equal(prefix.events.length, 3);

  const ack = await body(await call(env, 'POST', '/v1/events/evoke:e1/ack'));
  assert.equal(ack.seq, 2);
  assert.ok(ack.acked_at);
  const again = await body(await call(env, 'POST', '/v1/events/2/ack'));
  assert.equal(again.acked_at, ack.acked_at, 'ack is idempotent');
  const pending = await body(await call(env, 'GET', '/v1/events?pending=1'));
  assert.equal(pending.events.length, 4);
  assert.equal((await call(env, 'POST', '/v1/events/nope/ack')).status, 404);
  assert.equal((await call(env, 'POST', '/v1/events', { body: { event_type: 'bad type!' } })).status, 400);
  for (const source of ['github', 'git', 'sentry', 'scry', 'feedback', 'clock', 'schedule']) {
    const spoof = await call(env, 'POST', '/v1/events', { body: { event_type: 'push', event_id: 'x', source } });
    assert.equal(spoof.status, 400, `clients cannot spoof the ${source} source`);
  }
  assert.equal((await call(env, 'POST', '/v1/events', { body: { event_type: 'push', source: 'Bad Source' } })).status, 400);
  const mirari = await body(await call(env, 'POST', '/v1/events', { body: { event_type: 'proposal.created', event_id: 'p1', source: 'mirari' } }));
  assert.deepEqual([mirari.event_id, mirari.source], ['mirari:p1', 'mirari']);
});

test('scheduled() appends daily reflect, agy canary, and live watchdog clock events idempotently', async () => {
  const env = makeEnv();
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const t = Date.UTC(2026, 11, 4, 8, 30);
  await worker.scheduled({ cron: '30 8 * * *', scheduledTime: t }, env, ctx);
  await worker.scheduled({ cron: '0 */6 * * *', scheduledTime: t + 3600e3 }, env, ctx);
  await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: t }, env, ctx);
  await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: t }, env, ctx);
  await worker.scheduled({ cron: '30 8 * * *', scheduledTime: t }, env, ctx);
  await worker.scheduled({ cron: '* * * * *', scheduledTime: t }, env, ctx);
  await Promise.all(waits);
  const rows = env.DB.query('SELECT source, event_type, event_id FROM events ORDER BY seq');
  assert.deepEqual(rows.map((r) => r.event_type), ['clock.daily_reflect', 'clock.agy_canary', 'clock.live_watchdog']);
  assert.equal(rows[0].event_id, 'clock.daily_reflect:2026-12-04T08:30:00.000Z');
  assert.equal(rows[2].event_id, 'clock.live_watchdog:2026-12-04T08:30:00.000Z');
  assert.ok(rows.every((r) => r.source === 'clock'));
  assert.equal(env.DB.query("SELECT count(*) AS n FROM record_fts WHERE record_fts MATCH 'canary'")[0].n, 1);
});

test('site paths delegate to ASSETS with strict security headers', async () => {
  const env = makeEnv();
  const res = await call(env, 'GET', '/', { token: null });
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal((await call(env, 'GET', '/llms.txt', { token: null })).status, 200);
  const icon = await call(env, 'GET', '/favicon.ico', { token: null });
  assert.deepEqual([icon.status, icon.headers.get('location')], [301, '/logo-mark.svg'], 'no 404 for the browser favicon probe');
  assert.equal((await call(env, 'POST', '/', { token: null, body: {} })).status, 405);
  assert.equal((await call(env, 'GET', '/v1/nope')).status, 404);
  assert.equal((await call(env, 'GET', '/v1/webhooks/github', { token: null })).status, 405);
});
