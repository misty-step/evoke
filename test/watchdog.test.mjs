import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, makeEnv, startEdge } from './helpers/edge.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { parseWatchdogArgs, runWatchdog } from '../src/watchdog.mjs';

const SURFACE = 'verdict-app';
const STATUS = '/v1/watchdog/status';
const RUNS = '/v1/watchdog/runs';
const BASE = Date.now() - 24 * 60 * 60_000;

function result(status, surface_id = SURFACE) {
  const confirm = ['OPEN_RED', 'BLIND_CREDENTIAL'].includes(status);
  return {
    surface_id, status, initial_status: status,
    ...(confirm ? { confirmation_status: status, failure_summary: 'HTTP 401 /app-kit.js' } : {}),
  };
}

function tick(step, status, extra = {}) {
  return { id: `tick-${step}`, checked_at: new Date(BASE + step * 60_000).toISOString(),
    duration_ms: 21, results: [result(status)], ...extra };
}

test('Worker opens only confirmed incidents and requires two consecutive clean ticks', async () => {
  const env = makeEnv();
  const post = (body) => call(env, 'POST', RUNS, { body });
  const status = async () => (await call(env, 'GET', STATUS)).json();
  assert.equal((await call(env, 'GET', STATUS, { token: null })).status, 401);
  assert.equal((await call(env, 'POST', RUNS, { body: tick(0, 'PASS'), token: null })).status, 401);
  assert.equal((await status()).stale, true);
  assert.equal((await post(tick(0, 'OPEN_RED', { results: [{ ...result('OPEN_RED'), confirmation_status: 'PASS' }] }))).status, 400);

  const first = await post(tick(1, 'OPEN_RED', { triage_cooldown_min: 120 }));
  assert.equal(first.status, 201);
  const opened = (await first.json()).opened_incidents[0];
  assert.equal(opened.status, 'OPEN_RED');
  assert.match(opened.triage_run_id, /^triage:/);
  assert.equal((await post(tick(1, 'OPEN_RED'))).status, 200);
  assert.equal((await post(tick(1, 'PASS'))).status, 409);

  assert.equal((await post(tick(3, 'PASS'))).status, 201);
  assert.equal((await post(tick(3, 'PASS'))).status, 200);
  assert.equal((await post(tick(2, 'PASS'))).status, 201, 'stores delayed history');
  assert.equal((await status()).active_incidents[0].consecutive_passes, 1, 'late and duplicate ticks cannot resolve');
  await post(tick(4, 'UNCONFIRMED'));
  assert.equal((await status()).active_incidents[0].consecutive_passes, 0);
  await post(tick(5, 'PASS'));
  assert.equal((await status()).active_incidents[0].status, 'OPEN_RED');
  await post(tick(6, 'PASS'));
  assert.deepEqual((await status()).active_incidents, []);
  const resolved = env.DB.query('SELECT status, consecutive_passes, resolved_at FROM watchdog_incidents')[0];
  assert.deepEqual(resolved, { status: 'RESOLVED', consecutive_passes: 2, resolved_at: tick(6, 'PASS').checked_at });

  const reopened = await (await post(tick(7, 'OPEN_RED', { triage_cooldown_min: 120 }))).json();
  assert.equal(reopened.opened_incidents[0].triage_run_id, null);
  const blind = await (await post(tick(8, 'BLIND_CREDENTIAL'))).json();
  assert.equal(blind.opened_incidents[0].kind, 'BLIND_CREDENTIAL');
  await post(tick(9, 'PASS', { results: [result('PASS', 'evoke-public')] }));
  const snapshot = await status();
  assert.equal(snapshot.latest_run.id, 'tick-9');
  assert.equal(snapshot.active_incidents.length, 2);
  assert.equal(snapshot.surfaces[SURFACE].status, 'BLIND_CREDENTIAL');
  assert.equal(snapshot.surfaces['evoke-public'].status, 'PASS');
  assert.equal(snapshot.surfaces['scry-public'], null);
  assert.equal(snapshot.stale, true);
});

test('watchdog re-probes once at five seconds, records confirmed reds and alerts once per incident', async (t) => {
  const edge = await startEdge();
  const dir = await mkdtemp(join(tmpdir(), 'evoke-watchdog-'));
  t.after(() => Promise.all([edge.close(), rm(dir, { recursive: true, force: true })]));
  const cfg = { url: edge.url, token: edge.env.EVOKE_API_TOKEN, stateDir: dir };
  const path = join(dir, 'alerts.jsonl');
  const opts = parseWatchdogArgs(['run', '--surfaces', SURFACE, '--record', '--alert-log', path,
    '--triage-cmd', 'inspect-only'], {});
  const waits = [];
  const checked = [];
  const wakes = [];
  let outcomes = ['OPEN_RED', 'PASS'];
  const deps = {
    verify: async (_cfg, verifyOpts) => {
      assert.equal(verifyOpts.surfaces[0].journey, 'verdict-open-queue');
      checked.push(verifyOpts.surfaces.map(({ id }) => id));
      const status = outcomes.shift();
      return { path: '/test/verify-live-report.json', report: { results: [{
        surface_id: SURFACE, status, failures: status === 'PASS' ? [] : [{ message: 'HTTP 401 /app-kit.js' }],
      }] } };
    },
    wait: async (ms) => { waits.push(ms); },
    wake: async (command, incident) => {
      wakes.push({ command, incident });
      return { id: incident.triage_run_id, status: 'completed' };
    },
  };
  const flap = await runWatchdog(cfg, opts, {}, deps);
  assert.equal(flap.report.overall_status, 'UNCONFIRMED');
  assert.equal(flap.report.recorded, true);
  assert.deepEqual(flap.report.opened_incidents, []);
  await assert.rejects(readFile(path), { code: 'ENOENT' });

  outcomes = ['OPEN_RED', 'OPEN_RED'];
  const red = await runWatchdog(cfg, opts, {}, deps);
  assert.equal(red.exitCode, 2);
  assert.equal(red.report.opened_incidents.length, 1);
  assert.equal(wakes[0].command, 'inspect-only');

  outcomes = ['OPEN_RED', 'OPEN_RED'];
  const repeat = await runWatchdog(cfg, opts, {}, deps);
  assert.equal(repeat.exitCode, 2);
  assert.deepEqual(repeat.report.opened_incidents, []);
  assert.equal(wakes.length, 1);
  assert.deepEqual(waits, [5000, 5000, 5000]);
  assert.deepEqual(checked, Array.from({ length: 6 }, () => [SURFACE]));
  const lines = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'CRITICAL');

  const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: cfg.token });
  const sql = await runCli(['sql', 'SELECT (SELECT COUNT(*) FROM watchdog_runs), (SELECT COUNT(*) FROM watchdog_incidents)', '--json'], env);
  assert.deepEqual(sql.json.rows, [[3, 1]]);
  const snapshot = await (await fetch(edge.url + STATUS, { headers: { authorization: `Bearer ${cfg.token}` } })).json();
  assert.equal(snapshot.stale, false);
});

test('watchdog reports an unauthenticated run and preserves its confirmed-red alert locally', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evoke-watchdog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'alerts.jsonl');
  const opts = parseWatchdogArgs(['run', '--surfaces', SURFACE, '--record', '--alert-log', path], {});
  const run = await runWatchdog({}, opts, {}, {
    verify: async () => ({ report: { results: [{ ...result('OPEN_RED'), failures: [{ message: 'Blank <main>' }] }] } }),
    wait: async () => {},
  });
  assert.equal(run.exitCode, 4);
  assert.equal(run.report.recorded, false);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).recorded, false);
});
