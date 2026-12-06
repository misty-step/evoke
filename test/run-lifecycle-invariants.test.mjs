import assert from 'node:assert/strict';
import test from 'node:test';
import { call, makeEnv } from './helpers/edge.mjs';
import { reapLeases } from '../worker/src/lifecycle.mjs';

const edges = {
  absent: ['queued'], queued: ['running', 'failed'], running: ['completed', 'failed', 'expired'],
  completed: ['settled'], failed: ['settled'], expired: ['settled'], settled: [],
};

async function transition(env, run_id, action, fields) {
  const response = await call(env, 'POST', '/v1/run-lifecycle', { body: { run_id, action, ...fields } });
  assert.equal(response.status, 200);
  return response.json();
}

test('replays and races preserve legal edges, a single settlement, and committed spend', async () => {
  const env = makeEnv();
  const media = await call(env, 'POST', '/v1/blobs', { body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
    headers: { 'content-type': 'video/webm', 'x-evoke-kind': 'video' } });
  assert.equal(media.status, 201);
  const { sha256 } = await media.json();
  let seed = 1266;
  function pick(max) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * max);
  }
  for (let trace = 0; trace < 25; trace += 1) {
    const id = `run-${trace}`;
    const debit = new Map();
    const dispatch = () => transition(env, id, 'dispatchRun', { builder_family: 'builder' });
    const claims = () => transition(env, id, 'claimSandbox', { lease_ms: 60_000 });
    const concurrentDispatches = await Promise.all([dispatch(), dispatch()]);
    assert.equal(concurrentDispatches.filter(result => result.changed).length, 1);
    let prior = 'queued';
    let settlements = 0;
    let settledAt;
    const commands = [
      ['claimSandbox', { lease_ms: 60_000 }],
      ['completeBuild', { ok: true }],
      ['completeBuild', { ok: false }],
      ['dispatchColdVerifier', { verifier_family: 'builder' }],
      ['dispatchColdVerifier', { verifier_family: 'cold' }],
      ['completeVerification', { verifier_family: 'cold', ok: true, walkthrough_sha256: sha256 }],
      ['completeVerification', { verifier_family: 'builder', ok: true, walkthrough_sha256: sha256 }],
      ['settleRun'],
      ['cancelRun'],
      ['dispatchRun', { builder_family: 'different' }],
    ];
    if (trace % 2 === 0) {
      const results = await Promise.all([claims(), claims()]);
      assert.equal(results.filter(result => result.changed).length, 1);
      prior = 'running';
    }
    for (let i = 0; i < 30; i += 1) {
      const [action, fields] = commands[pick(commands.length)];
      const { run, changed } = await transition(env, id, action, fields);
      if (run.phase !== prior) {
        assert.ok(edges[prior].includes(run.phase), `${prior} -> ${run.phase}`);
        assert.equal(run.previous_phase, prior);
      }
      if (action === 'settleRun' && changed) {
        settlements += 1;
        settledAt = run.settled_at;
      }
      assert.equal(run.builder_family, 'builder');
      assert.ok(settlements <= 1);
      assert.equal(run.settled_at, settledAt ?? null);
      if (run.verification_passed) {
        assert.equal(run.verifier_family, 'cold');
        assert.notEqual(run.builder_family, run.verifier_family);
      }
      prior = run.phase;
      const operation_id = `op-${pick(5)}`;
      const amount_microusd = pick(100);
      const result = await transition(env, id, 'recordCostDebit', { operation_id, amount_microusd });
      assert.equal(result.changed, !debit.has(operation_id));
      if (!debit.has(operation_id)) debit.set(operation_id, amount_microusd);
    }
    const ledger = await (await call(env, 'GET', `/v1/run-lifecycle/${id}/debits`)).json();
    assert.equal(ledger.debits.length, debit.size);
    for (const row of ledger.debits) assert.equal(row.amount_microusd, debit.get(row.operation_id));
    assert.equal(ledger.total_microusd, String([...debit.values()].reduce((a, b) => a + b, 0)));
  }
});

test('the reaper commits a terminal receipt before replayed completion or settlement', async () => {
  const env = makeEnv();
  await transition(env, 'expired', 'dispatchRun', { builder_family: 'builder' });
  const { run } = await transition(env, 'expired', 'claimSandbox', { lease_ms: 60_000 });
  await reapLeases(env.DB, run.lease_until);
  await reapLeases(env.DB, run.lease_until + 1);
  const completed = await transition(env, 'expired', 'completeBuild', { ok: true });
  assert.equal(completed.changed, false);
  assert.equal(completed.run.phase, 'expired');
  assert.equal(completed.run.receipt, 'lease_expired');
  const settled = await transition(env, 'expired', 'settleRun');
  assert.equal(settled.run.phase, 'settled');
  assert.equal(settled.run.receipt, 'lease_expired');
  assert.equal((await transition(env, 'expired', 'settleRun')).changed, false);
});

test('promotion debt is durable, replayable without extending its TTL, and resolvable', async () => {
  const env = makeEnv();
  const body = { repo: 'misty-step/evoke', commit: 'a'.repeat(40), stage: 'deploy', reason: 'restore service' };
  const open = async body => call(env, 'POST', '/v1/promotion-debts', { body });
  assert.equal((await open({ ...body, reason: ' ' })).status, 400);
  const started = Date.now();
  const response = await open(body);
  assert.equal(response.status, 201);
  const debt = await response.json();
  assert.ok(Date.parse(debt.expires_at) >= started + 86_400_000);
  assert.deepEqual(await (await open(body)).json(), debt);
  const events = env.DB.query('SELECT event_type, payload_json FROM events');
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, 'debt.opened');
  assert.equal(JSON.parse(events[0].payload_json).debt_id, debt.debt_id);
  const { reason, ...scope } = body;
  assert.equal((await open({ ...scope, stage: 'merge', resolve: debt.debt_id })).status, 404);
  assert.equal((await open({ ...scope, resolve: debt.debt_id })).status, 200);
  assert.equal((await open(body)).status, 409);
  assert.equal(env.DB.query("SELECT COUNT(*) AS n FROM events WHERE event_type = 'debt.resolved'")[0].n, 1);
});
