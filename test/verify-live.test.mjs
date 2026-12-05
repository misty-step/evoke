import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { runInNewContext } from 'node:vm';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { startEdge } from './helpers/edge.mjs';
import { CLIENT_ID, CLIENT_SECRET, RELEASE, startLiveSite } from './helpers/live-site.mjs';
import { inspectLandmark, installRouting, parseVerifyLiveArgs } from '../src/verify-live.mjs';

test('canonical registry holds all nine surfaces and a full sweep checks both viewports', () => {
  const { surfaces, mobile } = parseVerifyLiveArgs(['--all']);
  assert.equal(mobile, true);
  assert.deepEqual(surfaces.map(({ id }) => id), [
    'verdict-public', 'verdict-app', 'overmind-app', 'scry-public', 'evoke-public',
    'mirari-public', 'spellbook-public', 'auth-public', 'mistystep-public',
  ]);
  assert.deepEqual(surfaces[1].accessScopedPaths, ['/app', '/app/', '/api/']);
  assert.equal(surfaces[7].extraChecks[0].path, '/api/auth/.well-known/openid-configuration');
  assert.throws(() => parseVerifyLiveArgs(['--all', '--url', 'http://localhost']), /choose one/);
});

test('authenticated routing removes HTTP/2 pseudo-headers before fetching', async () => {
  const url = 'https://verdict.example/app';
  const auth = { 'cf-access-client-id': CLIENT_ID, 'cf-access-client-secret': CLIENT_SECRET };
  const surface = { url, auth: 'cloudflare-access', accessScopedPaths: ['/app'] };
  const response = { dispose: async () => {} };
  let fetched;
  const route = {
    request: () => ({
      url: () => url, resourceType: () => 'document',
      allHeaders: async () => ({
        ':authority': 'verdict.example', ':method': 'GET', ':path': '/app', ':scheme': 'https',
        accept: 'text/html',
      }),
    }),
    fetch: async (options) => { fetched = options; return response; },
    fulfill: async (options) => assert.equal(options.response, response),
  };
  await installRouting({ route: async (_pattern, handler) => handler(route) }, surface, auth,
    (_kind, message) => assert.fail(message));
  assert.deepEqual(fetched.headers, { accept: 'text/html', ...auth });
  assert.equal(fetched.maxRedirects, 0);
});

test('authenticated routing sends Access headers only to scoped API media and allowed request types', async () => {
  const url = 'https://overmind.example/app';
  const auth = { 'cf-access-client-id': CLIENT_ID, 'cf-access-client-secret': CLIENT_SECRET };
  const surface = { url, auth: 'cloudflare-access', accessScopedPaths: ['/app', '/api/'] };
  let handler;
  await installRouting({ route: async (_pattern, routeHandler) => { handler = routeHandler; } },
    surface, auth, (_kind, message) => assert.fail(message));

  for (const [path, resourceType, expected] of [
    ['/api/cockpit/media/foo/bar.png', 'image', auth],
    ['/api/cockpit/media/foo/bar.mp4', 'media', auth],
    ['/app-kit.js', 'script', undefined],
    ['/media/landing/hero.webp', 'image', undefined],
    ['/api/not-a-script.js', 'script', undefined],
  ]) {
    let sent;
    await handler({
      request: () => ({
        url: () => new URL(path, url).href,
        resourceType: () => resourceType,
        allHeaders: async () => ({}),
      }),
      continue: async () => {},
      fetch: async ({ headers }) => {
        sent = headers;
        return { dispose: async () => {} };
      },
      fulfill: async () => {},
    });
    assert.deepEqual(sent, expected, path);
  }
});

test('landmark inspection ignores deferred off-screen lazy images and flags broken images', () => {
  const image = (src, loading, top, complete) => ({
    src, loading, complete, naturalWidth: 0,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ top, width: 30, height: 30 }),
  });
  const reading = runInNewContext(`(${inspectLandmark})({ selector: 'main', viewportWidth: 800 })`, {
    innerWidth: 800,
    window: { innerHeight: 600 },
    document: {
      querySelector: () => null,
      documentElement: { scrollWidth: 800 },
      images: [
        image('/deferred.webp', 'lazy', 600, false),
        image('/eager.webp', 'eager', 600, false),
        image('/in-viewport.webp', 'lazy', 599, false),
        image('/broken.webp', 'lazy', 600, true),
      ],
    },
  });
  assert.deepEqual(Array.from(reading.badImages), ['/eager.webp', '/in-viewport.webp', '/broken.webp']);
});

test('Chrome allows the Access actor ID but blocks screenshot capture for a reflected secret in an iframe', { timeout: 25_000 }, async (t) => {
  const site = await startLiveSite();
  const dir = await mkdtemp(join(tmpdir(), 'evoke-verify-access-'));
  t.after(() => Promise.all([site.close(), rm(dir, { recursive: true, force: true })]));
  site.state.broken = false;
  const env = isolatedEnv({ CF_ACCESS_CLIENT_ID: CLIENT_ID, CF_ACCESS_CLIENT_SECRET: CLIENT_SECRET });
  const args = ['verify-live', '--url', site.url + '/app', '--auth', 'cloudflare-access', '--json'];

  site.state.mode = 'actor';
  const actor = await runCli([...args, '--out', join(dir, 'actor')], env);
  assert.equal(actor.code, 0, actor.stdout + actor.stderr);
  assert.deepEqual(actor.json.results[0].screenshots, ['custom-desktop.png']);

  site.state.mode = 'reflected-secret';
  const out = join(dir, 'secret');
  const reflected = await runCli([...args, '--out', out], env);
  assert.equal(reflected.code, 3, reflected.stdout + reflected.stderr);
  assert.equal(reflected.json.overall_status, 'BLIND_CREDENTIAL');
  assert.match(reflected.stdout, /Access credential reflected in the document/);
  assert.deepEqual(reflected.json.results[0].screenshots, []);
  await assert.rejects(readFile(join(out, 'custom-desktop.png')), { code: 'ENOENT' });
});

test('real Chrome catches the Verdict module 401 and blank main, then passes the repaired surface', { timeout: 45_000 }, async (t) => {
  const site = await startLiveSite();
  const edge = await startEdge();
  const dir = await mkdtemp(join(tmpdir(), 'evoke-verify-live-'));
  t.after(() => Promise.all([site.close(), edge.close(), rm(dir, { recursive: true, force: true })]));
  const env = isolatedEnv({
    EVOKE_URL: edge.url, EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN,
    CF_ACCESS_CLIENT_ID: CLIENT_ID, CF_ACCESS_CLIENT_SECRET: CLIENT_SECRET,
    DEBUG: 'pw:*', NODE_DEBUG: 'http,undici',
  });
  const baseArgs = ['verify-live', '--url', site.url + '/app', '--auth', 'cloudflare-access', '--expect-release', RELEASE, '--json'];
  const red = await runCli([...baseArgs, '--out', join(dir, 'red')], env);
  assert.equal(red.code, 2, red.stdout + red.stderr);
  assert.equal(red.json.overall_status, 'OPEN_RED');
  assert.match(red.stdout, /HTTP 401 \/app-kit\.js/);
  assert.match(red.stdout, /Blank <main> landmark/);
  for (const credential of [CLIENT_ID, CLIENT_SECRET]) {
    assert.ok(!(red.stdout + red.stderr).includes(credential), 'credentials stay out of debug output');
  }
  assert.equal(red.json.schema, 'evoke.verify_live/v1');
  const png = await readFile(join(dir, 'red', red.json.results[0].screenshots[0]));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const observed = (path) => site.state.requests.find((r) => r.path === path);
  assert.equal(observed('/app').secret, CLIENT_SECRET);
  for (const asset of ['/app.js', '/app-kit.js', '/app.css', '/mark.svg', '/healthz']) {
    assert.equal(observed(asset)?.secret, undefined, asset);
    assert.equal(observed(asset)?.id, undefined, asset);
    assert.equal(observed(asset)?.cookie, undefined, asset);
  }

  site.state.broken = false;
  const green = await runCli([...baseArgs, '--mobile', '--record', '--out', join(dir, 'green')], env);
  assert.equal(green.code, 0, green.stdout + green.stderr);
  assert.deepEqual(green.json.results[0].screenshots, ['custom-desktop.png', 'custom-mobile.png']);
  assert.equal(observed('/api/boot').secret, CLIENT_SECRET);
  assert.equal(edge.env.DB.query('SELECT evidence_status FROM runs')[0].evidence_status, 'verified');
  assert.equal(edge.env.DB.query('SELECT COUNT(*) AS n FROM artifacts')[0].n, 3);

  site.state.release = '0000000';
  const stale = await runCli(baseArgs, env);
  assert.equal(stale.code, 2, stale.stdout);
  assert.match(stale.stdout, /expected release/);
  site.state.release = RELEASE;

  site.state.mode = 'api-denied';
  const blindApi = await runCli(baseArgs, env);
  assert.equal(blindApi.code, 3, blindApi.stdout);
  assert.match(blindApi.stdout, /Access rejected \/api\/boot \(HTTP 403\)/);
});

test('Chrome treats an Access login redirect as blind and never forwards service tokens on redirects', { timeout: 35_000 }, async (t) => {
  const site = await startLiveSite();
  const headers = [];
  const other = createServer((req, res) => {
    headers.push(req.headers);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<main style="height:120px">Redirect target</main>');
  });
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  t.after(() => Promise.all([site.close(), new Promise((resolve) => other.close(resolve))]));
  const env = isolatedEnv({
    CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '',
    ARTIFACTS_ACCESS_CLIENT_ID: CLIENT_ID, ARTIFACTS_ACCESS_CLIENT_SECRET: CLIENT_SECRET,
  });
  const args = ['verify-live', '--url', site.url + '/app', '--auth', 'cloudflare-access', '--json'];
  site.state.mode = 'login';
  const blind = await runCli(args, env);
  assert.equal(blind.code, 3, blind.stdout + blind.stderr);
  assert.equal(blind.json.overall_status, 'BLIND_CREDENTIAL');
  assert.match(blind.stdout, /Access rejected \/app \(HTTP 302\)/);
  assert.equal(blind.json.results[0].screenshots.length, 1);
  assert.equal(site.state.requests.find(({ path }) => path === '/cdn-cgi/access/login').secret, undefined);

  site.state.mode = 'redirect';
  site.state.redirect = `http://127.0.0.1:${other.address().port}/outside`;
  const leaked = await runCli(args, env);
  assert.equal(leaked.code, 2, leaked.stdout);
  assert.ok(headers.length > 0);
  assert.ok(headers.every((h) => !h['cf-access-client-id'] && !h['cf-access-client-secret']));
  assert.ok(site.state.requests.some(({ path, secret }) => path === '/app' && secret === CLIENT_SECRET));
});

test('Chrome fails on console errors, uncaught exceptions, CSP violations, undecoded images, and overflow', { timeout: 25_000 }, async (t) => {
  const site = await startLiveSite();
  t.after(site.close);
  site.state.mode = 'violations';
  const run = await runCli(['verify-live', '--url', site.url + '/app', '--mobile', '--json'], isolatedEnv());
  assert.equal(run.code, 2, run.stdout);
  const flags = new Set(run.json.results[0].failures.map((failure) => failure.kind));
  for (const kind of ['console', 'pageerror', 'csp', 'image', 'overflow']) assert.ok(flags.has(kind), run.stdout);
});

test('real Chrome passes when the verifier inherits a D-Bus session address', { timeout: 25_000 }, async (t) => {
  const site = await startLiveSite();
  t.after(site.close);
  site.state.broken = false;
  const env = isolatedEnv({
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || 'unix:path=/run/user/1000/bus',
    CF_ACCESS_CLIENT_ID: CLIENT_ID, CF_ACCESS_CLIENT_SECRET: CLIENT_SECRET,
  });
  const run = await runCli(['verify-live', '--url', site.url + '/app', '--auth', 'cloudflare-access', '--json'], env);
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.equal(run.json.overall_status, 'PASS');
});

test('missing Chrome fails closed as runner error', async (t) => {
  const site = await startLiveSite();
  t.after(site.close);
  const run = await runCli(['verify-live', '--url', site.url + '/app', '--json'], isolatedEnv({ EVOKE_CHROME_EXECUTABLE: '/missing/chrome' }));
  assert.equal(run.code, 4, run.stdout);
  assert.equal(run.json.overall_status, 'RUNNER_ERROR');
});
