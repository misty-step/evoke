import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../src/cli.mjs';
import { FOUNDATIONS, auditFoundations } from '../src/foundations.mjs';
import { call, startEdge, makeEnv } from './helpers/edge.mjs';
import { isolatedEnv } from './helpers/cli.mjs';

const SHA = 'a'.repeat(40);
const DAY = 86_400_000;

function githubFixture(now) {
  const [site, health, gallery, cli, video, brand] = FOUNDATIONS;
  const receipt = (verdict, ageDays, version = 'v1') => ({ text: JSON.stringify({ schema: `mirari.receipt/${version}`, verdict,
    commit: SHA, recorded_at: new Date(now - ageDays * DAY).toISOString() }) });
  const read = {
    head: { name: 'main', target: { oid: SHA } },
    y: { text: `packages:
  - name: "foundations" # pinned
waivers:
  - intent_id: ${cli.unit}
    reason: "CLI incoming"
    review_by: 2099-12-01
  - intent_id: ${video.unit}
    reason: Old
    review_by: 2020-12-01
  - intent_id: ${brand.unit}
    reason: Waived but invalid receipt
    review_by: 2099-12-01` },
    lock: { text: '{}' }, gallery: { text: '{}' }, llms2: { text: '# Project' },
    f0: receipt('pass', 1, 'v2'), f1: receipt('fail', 1), f2: receipt('pass', 31), f4: receipt('pass', 1), f5: { text: '{' },
  };
  return { read, statuses: { [site.id]: 'PASS', [health.id]: 'FAIL', [gallery.id]: 'STALE', [cli.id]: 'WAIVED', [video.id]: 'FAIL', [brand.id]: 'FAIL', 'secret-hygiene': 'FAIL' } };
}

test('CLI audits all requested repos in one GraphQL call and records the Overmind matrix shape', async (t) => {
  const edge = await startEdge();
  t.after(() => edge.close());
  assert.equal((await call(edge.env, 'GET', '/v1/foundations/latest')).status, 404);
  const originalFetch = globalThis.fetch;
  const calls = [];
  const fixture = githubFixture(Date.now());
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    if (url !== 'https://api.github.com/graphql') return originalFetch(url, opts);
    calls.push({ query: JSON.parse(opts.body).query, method: opts.method, auth: opts.headers.authorization });
    return Response.json({ data: { r0: fixture.read, r1: null, r2: { y: { text: 'packages:\n  - name: another' } } }, errors: [{ path: ['r1'] }] });
  });
  const env = isolatedEnv({ EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN, EVOKE_URL: edge.url, GH_TOKEN: 'graphql-fixture-token' });
  let output = '';
  const code = await main(['foundations', 'audit', '--repos', 'team/example,team/private,team/no-package', '--record', '--json'], {
    env, io: { out: (s) => { output += s; } },
  });
  assert.equal(code, 0, output);
  const audit = JSON.parse(output);
  assert.equal(audit.audit_id, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].auth, 'Bearer graphql-fixture-token');
  assert.equal((calls[0].query.match(/object\(expression:/g) || []).length, 3 * 14);
  for (const path of ['mirari.yaml', '.mirari/packages.lock', 'gallery/manifest.json', 'llms.txt', 'public/llms.txt', 'site/llms.txt', 'docs/llms.txt', ...FOUNDATIONS.map((f) => `.mirari/receipts/${f.unit}.json`)]) {
    assert.ok(calls[0].query.includes(`"HEAD:${path}"`), path);
  }
  const [adopted, missing, unwired] = audit.projects;
  assert.deepEqual(Object.fromEntries(Object.entries(adopted.cells).map(([id, cell]) => [id, cell.status])), fixture.statuses);
  assert.equal(adopted.cells['headless-agent-cli'].reason, 'CLI incoming · through 2099-12-01');
  assert.match(adopted.cells['video-walkthrough-proof'].reason, /Waiver expired/);
  assert.equal(adopted.cells['public-website'].url, `https://github.com/team/example/blob/${SHA}/.mirari/receipts/${FOUNDATIONS[0].unit}.json`);
  assert.deepEqual(adopted.evidence, { mirari_yaml: true, foundations_vendored: true, packages_lock: true, gallery_manifest: true, llms_txt: ['site/llms.txt'] });
  assert.deepEqual([adopted.status, missing.status, unwired.status], ['FAIL', 'UNWIRED', 'UNWIRED']);
  assert.deepEqual(audit.counts, { PASS: 1, FAIL: 4, WAIVED: 1, STALE: 1, UNWIRED: 14 });
  assert.equal((await call(edge.env, 'GET', '/v1/foundations/latest', { token: null })).status, 401);
  const latest = async () => (await call(edge.env, 'GET', '/v1/foundations/latest')).json();
  assert.deepEqual(await latest(), audit);
  const archived = await call(edge.env, 'POST', '/v1/foundations/audits', { body: { ...audit, audited_at: '2020-01-01T22:00:00Z' } });
  assert.equal(archived.status, 201);
  assert.deepEqual(await latest(), audit);
});

test('unconfigured or failed GitHub reads mark all cells and never overwrite latest', async () => {
  const opts = { repos: ['team/example'], record: true };
  const unreachable = { url: 'http://127.0.0.1:9', token: 'fixture' };
  const unwired = await auditFoundations(unreachable, opts, { PATH: '/nonexistent' }, () => assert.fail('unexpected request'));
  assert.equal(unwired.ok, false);
  assert.equal(unwired.counts.UNWIRED, 7);
  const stale = await auditFoundations(unreachable, opts, { GH_TOKEN: 'fixture' }, () => new Response(null, { status: 429 }));
  assert.equal(stale.ok, false);
  assert.equal(stale.counts.STALE, 7);
  assert.match(stale.sources.github.reason, /HTTP 429/);
  assert.equal((await call(makeEnv(), 'POST', '/v1/foundations/audits', { body: { audited_at: 'invalid' } })).status, 400);
});
