import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, makeEnv, startEdge } from './helpers/edge.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { loadConfig } from '../src/config.mjs';
import { parseVerifyLiveArgs } from '../src/verify-live.mjs';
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

test('watchdog records all eight registry surfaces and requests both browser viewports on a full tick', async (t) => {
  const edge = await startEdge();
  t.after(() => edge.close());
  const cfg = { url: edge.url, token: edge.env.EVOKE_API_TOKEN };
  const opts = parseWatchdogArgs(['run', '--surfaces', 'all', '--record']);
  const { report, exitCode } = await runWatchdog(cfg, opts, {}, { verify: async (_cfg, { surfaces, mobile }) => {
    assert.equal(mobile, true);
    assert.equal(surfaces.length, 8);
    return { report: { results: surfaces.map(({ id }) => ({ surface_id: id, status: 'PASS', failures: [] })) } };
  } });
  assert.equal(exitCode, 0);
  assert.equal(report.recorded, true);
  const snapshot = await (await call(edge.env, 'GET', STATUS)).json();
  assert.equal(Object.keys(snapshot.surfaces).length, 8);
  assert.equal(snapshot.surfaces['upkeep-app'].status, 'PASS');
});

test('Upkeep Watchdog checks protected health, public navigation, assets and boot API with dedicated or fallback credentials',
  { timeout: 35_000 }, async (t) => {
    const calls = [];
    const dedicated = ['fixture-upkeep-id', 'fixture-upkeep-secret'];
    const fallback = ['fixture-overmind-id', 'fixture-overmind-secret'];
    const assets = {
      '/': ['text/html', `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="icon" href="/mark.svg" type="image/svg+xml"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/public.css">
        <header><nav></nav></header><main>Starving Plumbers</main><script type="module" src="/app.mjs"></script>`],
      '/healthz': ['application/json', '{}'],
      '/api/state': ['application/json', '{"tab":"Book service"}'],
      '/style.css': ['text/css', 'nav a { display: inline-block; padding: 8px; }'],
      '/mark.svg': ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>'],
      '/public.css': ['text/css', 'body { margin: 0; }'],
      '/app.mjs': ['text/javascript', `const { tab } = await (await fetch('/api/state')).json();
        const link = document.createElement('a'); link.href = '#intake'; link.textContent = tab;
        document.querySelector('header nav').append(link);`],
    };
    const site = createServer((req, res) => {
      const path = req.url;
      const pair = [req.headers['cf-access-client-id'], req.headers['cf-access-client-secret']];
      calls.push({ path, pair });
      const asset = assets[path];
      if (!asset) return res.writeHead(404).end();
      if (path !== '/public.css' && ![dedicated, fallback].some(([id, secret]) => id === pair[0] && secret === pair[1])) {
        return res.writeHead(403).end();
      }
      res.writeHead(200, { 'content-type': asset[0] }).end(asset[1]);
    });
    await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => site.close(resolve)));
    const opts = parseWatchdogArgs(['run', '--surfaces', 'upkeep-app']);
    assert.deepEqual(opts.surfaces[0].accessScopedPaths, ['/', '/api/', '/healthz']);
    const url = `http://127.0.0.1:${site.address().port}/`;
    opts.surfaces = parseVerifyLiveArgs(['--surface', 'upkeep-app', '--url', url, '--auth', 'cloudflare-access']).surfaces;
    const env = isolatedEnv({ CF_ACCESS_CLIENT_ID: 'verdict-id', CF_ACCESS_CLIENT_SECRET: 'verdict-secret',
      UPKEEP_ACCESS_CLIENT_ID: dedicated[0], UPKEEP_ACCESS_CLIENT_SECRET: dedicated[1],
      OVERMIND_ACCESS_CLIENT_ID: fallback[0], OVERMIND_ACCESS_CLIENT_SECRET: fallback[1] });
    t.after(() => rm(join(env.EVOKE_STATE_DIR, '..'), { recursive: true, force: true }));
    for (const [incoming, expected] of [[env, dedicated], [{ ...env, UPKEEP_ACCESS_CLIENT_SECRET: '' }, fallback]]) {
      calls.length = 0;
      const { report, exitCode } = await runWatchdog(loadConfig(incoming), opts, incoming, { wait: async () => {} });
      assert.equal(exitCode, 0, JSON.stringify(report.results));
      assert.equal(report.results[0].surface_id, 'upkeep-app');
      assert.deepEqual([...new Set(calls.map(({ path }) => path))].sort(), Object.keys(assets).sort());
      for (const { path, pair } of calls) assert.deepEqual(pair, path === '/public.css' ? [undefined, undefined] : expected, path);
    }
  });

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
  await post(tick(9, 'PASS', { results: [result('PASS', 'evoke-api')] }));
  const snapshot = await status();
  assert.equal(snapshot.latest_run.id, 'tick-9');
  assert.equal(snapshot.active_incidents.length, 2);
  assert.equal(snapshot.surfaces[SURFACE].status, 'BLIND_CREDENTIAL');
  assert.equal(snapshot.surfaces['evoke-api'].status, 'PASS');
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
