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
import { verdictContentCounts, verifyVerdictJourney } from '../src/verdict-journey.mjs';

test('canonical registry holds the active surfaces and a full sweep checks both viewports', () => {
  const { surfaces, mobile } = parseVerifyLiveArgs(['--all']);
  assert.equal(mobile, true);
  assert.deepEqual(surfaces.map(({ id }) => id), [
    'verdict-app', 'overmind-app', 'upkeep-app', 'scry-public', 'evoke-api',
    'spellbook-public', 'auth-public', 'mistystep-public',
  ]);
  const verdict = surfaces.find(({ id }) => id === 'verdict-app');
  assert.equal(verdict.url, 'https://overmind.mistystep.io/app');
  assert.equal(verdict.auth, 'cloudflare-access');
  assert.deepEqual(verdict.accessScopedPaths, ['/verdict/', '/app/', '/api/', '/']);
  assert.equal(verdict.journey, 'verdict-open-queue');
  assert.equal(verdict.health, '/verdict/healthz');
  assert.equal(surfaces.find(({ id }) => id === 'evoke-api').apiOnly, true);
  assert.equal(surfaces.find(({ id }) => id === 'auth-public').extraChecks[0].path,
    '/api/auth/.well-known/openid-configuration');
  assert.throws(() => parseVerifyLiveArgs(['--all', '--url', 'http://localhost']), /cannot be combined/);
});

test('verify-live validates journeys and keeps registered checks on URL overrides', () => {
  const url = 'http://localhost/preview';
  assert.throws(() => parseVerifyLiveArgs(['--url', url, '--journey', 'unknown']), /unknown journey/);
  assert.throws(() => parseVerifyLiveArgs(['--all', '--journey', 'verdict-open-queue']), /requires --surface or --url/);
  assert.throws(() => parseVerifyLiveArgs(['--surface', 'unknown', '--url', url]), /unknown surface ID/);
  const { surfaces: [override] } = parseVerifyLiveArgs(['--surface', 'verdict-app', '--url', url]);
  assert.deepEqual(override, {
    ...parseVerifyLiveArgs(['--surface', 'verdict-app']).surfaces[0], url, auth: 'public',
  });
});

test('Evoke authenticates the mounted health probe and SQL endpoint', async (t) => {
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    if (req.headers['cf-access-client-id'] !== CLIENT_ID || req.headers['cf-access-client-secret'] !== CLIENT_SECRET) {
      return res.writeHead(403).end();
    }
    if (req.url === '/evoke/v1/sql' && req.headers.authorization !== 'Bearer record-token') {
      return res.writeHead(401).end();
    }
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(
      req.url === '/evoke/v1/sql' ? { columns: ['value'], rows: [{ value: 1 }], row_count: 1 } : { release: RELEASE },
    ));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = isolatedEnv({
    CF_ACCESS_CLIENT_ID: CLIENT_ID, CF_ACCESS_CLIENT_SECRET: CLIENT_SECRET,
    OVERMIND_ACCESS_CLIENT_ID: CLIENT_ID, OVERMIND_ACCESS_CLIENT_SECRET: CLIENT_SECRET,
    EVOKE_URL: `http://127.0.0.1:${server.address().port}/evoke`,
    EVOKE_API_TOKEN: 'record-token',
    EVOKE_CHROME_EXECUTABLE: '/nonexistent/chrome',
  });
  t.after(() => Promise.all([
    new Promise((resolve) => server.close(resolve)),
    rm(join(env.EVOKE_STATE_DIR, '..'), { recursive: true, force: true }),
  ]));
  const url = `${env.EVOKE_URL}/healthz`;
  const result = await runCli(['verify-live', '--surface', 'evoke-api', '--url', url,
    '--auth', 'cloudflare-access', '--expect-release', RELEASE, '--mobile', '--json'], env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(result.json.results[0].screenshots, []);
  const sql = await runCli(['sql', 'SELECT 1 AS value', '--json'],
    { ...env, CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' });
  assert.equal(sql.code, 0, sql.stdout + sql.stderr);
  assert.deepEqual(sql.json.rows, [{ value: 1 }]);
  assert.deepEqual(paths, ['/evoke/healthz', '/evoke/v1/sql']);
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
  const surface = { url, auth: 'cloudflare-access', accessScopedPaths: ['/app', '/api/'],
    accessScopedAssets: ['/manifest.webmanifest'] };
  let handler;
  await installRouting({ route: async (_pattern, routeHandler) => { handler = routeHandler; } },
    surface, auth, (_kind, message) => assert.fail(message));

  for (const [path, resourceType, expected] of [
    ['/api/cockpit/media/foo/bar.png', 'image', auth],
    ['/api/cockpit/media/foo/bar.mp4', 'media', auth],
    ['/manifest.webmanifest', 'manifest', auth],
    ['/other.webmanifest', 'manifest', undefined],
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

test('authenticated routing suppresses teardown failures and reports live transport failures', async (t) => {
  const url = 'https://overmind.example/app';
  const auth = { 'cf-access-client-id': CLIENT_ID, 'cf-access-client-secret': CLIENT_SECRET };
  const surface = { url, auth: 'cloudflare-access', accessScopedPaths: ['/api/'] };
  for (const [name, closing, closed, message, report] of [
    ['teardown started', true, false, 'socket hang up', false],
    ['page closed', false, true, 'socket hang up', false],
    ['target closed', false, false, 'Target page, context or browser has been closed', false],
    ['route already handled', false, false, 'Route is already handled', false],
    ['navigation aborted', false, false, 'Navigation aborted', false],
    ['response disposed', false, false, 'Response disposed', false],
    ['live network failure', false, false, 'socket hang up', true],
    ['live timeout', false, false, 'Timeout 9000ms exceeded', true],
  ]) {
    await t.test(name, async () => {
      const started = Promise.withResolvers();
      const fetch = Promise.withResolvers();
      const findings = [];
      let aborts = 0;
      let handler;
      let isClosing = false;
      let isClosed = false;
      const page = {
        isClosed: () => isClosed,
        route: async (_pattern, callback) => { handler = callback; },
      };
      await installRouting(page, surface, auth, (...finding) => findings.push(finding), () => isClosing);
      const handling = handler({
        request: () => ({
          url: () => new URL('/api/cockpit/now?part=summary', url).href,
          resourceType: () => 'fetch',
          allHeaders: async () => ({}),
        }),
        fetch: () => {
          started.resolve();
          return fetch.promise;
        },
        abort: async () => { aborts++; },
      });
      await started.promise;
      isClosing = closing;
      isClosed = closed;
      fetch.reject(new Error(`${message}: ${CLIENT_SECRET}`));
      await handling;
      assert.deepEqual(findings, report
        ? [['access_transport', 'Authenticated request could not be completed', 'RUNNER_ERROR']]
        : []);
      assert.equal(aborts, Number(report));
    });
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

test('Verdict content scan counts each marker across whitespace and ignores ordinary prose', () => {
  assert.deepEqual(verdictContentCounts('Build\ncomparison Build Comparison BUILD RESULT {"exitCode" :0, "type": "exit"}')
    .map(([, count]) => count), [2, 1, 1, 1]);
  assert.ok(verdictContentCounts('Compare two designs and leave a critique note.').every(([, count]) => count === 0));
});

test('Verdict retries navigation context errors and reports a back navigation timeout', async () => {
  const url = 'https://verdict.example/app/judge/duels/text';
  const states = [
    new Error('Execution context was destroyed'),
    new Error('Cannot find context with specified id'),
    new Error('Evaluation failed, most likely because of a navigation'),
    { text: '', links: [url] },
    { text: '', stageVisible: true, textPair: true },
  ];
  const failures = [];
  const page = {
    evaluate: async () => {
      const state = states.shift();
      if (state instanceof Error) throw state;
      return state;
    },
    locator: () => ({ all: async () => [{ evaluate: async () => url, click: async () => {} }] }),
    goBack: async () => { throw Object.assign(new Error('Navigation timed out'), { name: 'TimeoutError' }); },
  };
  const passed = await verifyVerdictJourney(page, 'main', new Set(), (...failure) => failures.push(failure), () => false);
  assert.equal(passed, false);
  assert.deepEqual(failures, [['journey', 'Verdict could not return to the open queue after the text deck']]);
});

test('Chrome CLI exercises the Verdict open queue and rejects junk, critique pills, and broken arms', { timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evoke-verdict-journey-'));
  const requests = [];
  const duel = '/app/judge/duels/';
  const initiative = '/app/judge/mirari-landing/';
  const svg = (right) => `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100">
    <rect width="160" height="100" fill="${right ? '#713cf0' : '#007a73'}"/>
    <text x="20" y="58" fill="white" font-size="24">${right ? 'Studio B' : 'Studio A'}</text>
  </svg>`;
  const cases = [
    ['clean', '', ''],
    ['async', '', ''],
    ['comparison', '', '<article>Build Comparison</article>', 'Build comparison'],
    ['result', '<h1 style="text-transform: uppercase">Build result</h1>', '', 'Build result'],
    ['json', '', '<pre>{"exitCode":0,"type":"exit"}</pre>', 'runner exit'],
    ['pills', '', '<form aria-label="Taste signal"><input aria-label="Taste note"><div aria-label="Critique tags"><button class="taste-chip">Brand fit</button></div></form>', 'Critique tags'],
    ['broken', '', '', 'broken media'],
    ['http', '', '', 'HTTP 404 /api/media/http'],
    ['initiative-clean', '', ''],
    ['initiative-broken', '', '', 'broken media'],
    ['native-clean', '', ''],
    ['native-text-first', '', ''],
    ['native-live-code', '', ''],
    ['native-broken', '', '', 'broken media'],
    ['native-pills', '', '<div aria-label="Critique tags"><button>Brand fit</button></div>', 'Critique tags'],
    ['native-bad-image', '', '<img width="40" height="40" src="/broken-icon">', 'Visible image failed to decode'],
    ['native-overflow', '', '<div style="width: 200vw">Wide Judge content</div>', 'Horizontal overflow'],
    ['native-verdict-http', '', '', 'HTTP 404 /api/verdict/media/'],
    ['native-cockpit-http', '', '', 'HTTP 404 /api/cockpit/verdict/media/'],
  ];
  const mediaPath = (mode) => mode === 'native-cockpit-http' ? '/api/cockpit/verdict/media'
    : mode.startsWith('native-') ? '/api/verdict/media' : '/api/media';
  let fixture = cases[0];
  const server = createServer((req, res) => {
    const authorized = req.headers['cf-access-client-id'] === CLIENT_ID
      && req.headers['cf-access-client-secret'] === CLIENT_SECRET;
    requests.push([req.method, req.url, authorized]);
    const [mode, queue, judge] = fixture;
    const focused = mode.startsWith('initiative-');
    const native = mode.startsWith('native-');
    const nativeTextFirst = mode === 'native-text-first';
    const textDeck = focused ? initiative + 'copy' : duel + 'text';
    const visualDeck = focused ? initiative + 'default' : duel + 'visual';
    if (req.url === '/healthz' || req.url === '/verdict/healthz') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, release: RELEASE }));
    }
    if (req.url === '/verdict/app') {
      return authorized ? res.writeHead(308, { location: '/app' }).end() : res.writeHead(403).end();
    }
    if (req.url === '/app.js') {
      return res.writeHead(authorized ? 200 : 403, { 'content-type': 'text/javascript' }).end('import "/judge.js";');
    }
    if (req.url === '/judge.js') {
      return res.writeHead(authorized ? 200 : 403, { 'content-type': 'text/javascript' }).end('');
    }
    if (req.url === '/broken-icon') {
      return res.writeHead(200, { 'content-type': 'image/svg+xml' }).end('invalid SVG');
    }
    if (req.url === '/live-preview') {
      return res.writeHead(200, { 'content-type': 'text/html' }).end(svg(false));
    }
    if (req.url.startsWith(mediaPath(mode) + '/')) {
      const body = mode.endsWith('broken') && req.url.endsWith('/right') ? 'invalid SVG' : svg(req.url.endsWith('/right'));
      return res.writeHead(mode.endsWith('http') ? 404 : 200, { 'content-type': 'image/svg+xml' }).end(body);
    }
    const asyncClick = mode === 'async'
      ? ' onclick="event.preventDefault(); const a = this; setTimeout(() => location.href = a.href, 95)"' : '';
    const card = (id) => `<article data-deck="duel/${id}"><a class="deck-link" href="${duel}${id}"${asyncClick}>Open ${id} duel</a></article>`;
    const nativeCard = (path, label) => `<li class="deck-card"><a href="${path}">${label}</a></li>`;
    const cards = focused
      ? `<article class="deck-card" data-deck="mirari-landing/copy"><a href="${textDeck}">Judge copy →</a></article>
         <article class="deck-card" data-deck="mirari-landing/default"><a class="deck-link" href="${visualDeck}">Judge →</a></article>`
      : native ? `<ul>${nativeTextFirst ? nativeCard(textDeck, 'Judge copy →') : ''}${nativeCard(visualDeck, 'Judge visuals →')}</ul>`
        : card('text') + card('visual');
    const image = (side) => `<article data-side="${side}"><img width="160" height="100" src="${mediaPath(mode)}/${mode}/${side}" alt="${side} design"></article>`;
    const textStage = '<article data-side="left">Left copy</article><article data-side="right">Right copy</article>';
    const visualStage = mode === 'native-live-code'
      ? '<iframe title="Candidate live preview" sandbox="allow-scripts" src="/live-preview"></iframe>'
      : image('left') + image('right');
    const stage = req.url === textDeck ? textStage : visualStage;
    const page = req.url === '/app'
      ? `<section class="queue" aria-busy="true">Loading your decks…</section><script>
          setTimeout(() => { document.querySelector('.queue').outerHTML = ${JSON.stringify(queue + cards)}; }, 250);
        </script>`
      : `<section class="judge"><h1>Which design works better?</h1><div id="stage">${stage}</div>${req.url === visualDeck ? judge : ''}</section>`;
    const overlay = native && req.url === '/app'
      ? `<script type="module" src="/app.js"></script>
         <dialog class="judge" style="position:fixed;inset:0;box-sizing:border-box;width:100%;height:100%;max-width:none;max-height:none;margin:0;padding:0;border:0;overflow:hidden"></dialog>
         <script>
           const dialog = document.querySelector('dialog');
           let textDeckClosed = false;
           dialog.addEventListener('close', () => { textDeckClosed = true; });
           document.querySelector('main').addEventListener('click', (event) => {
             const link = event.target.closest('a');
             if (!link) return;
             event.preventDefault();
             if (link.pathname === ${JSON.stringify(textDeck)}) {
               dialog.innerHTML = ${JSON.stringify(`<div class="judge-stage">${textStage}</div>`)};
             } else {
               if (${nativeTextFirst} && !textDeckClosed) return;
               dialog.innerHTML = ${JSON.stringify(`<div class="judge-stage">${visualStage}</div>${judge}`)};
             }
             dialog.showModal();
           });
         </script>` : '';
    res.writeHead(200, { 'content-type': 'text/html' }).end(
      `<!doctype html><meta name="viewport" content="width=device-width"><main style="min-height:180px">${page}</main>${overlay}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => Promise.all([new Promise((resolve) => server.close(resolve)), rm(dir, { recursive: true, force: true })]));
  const url = `http://127.0.0.1:${server.address().port}/app`;
  const env = isolatedEnv({ CF_ACCESS_CLIENT_ID: CLIENT_ID, CF_ACCESS_CLIENT_SECRET: CLIENT_SECRET });
  for (const scenario of cases) {
    fixture = scenario;
    const [mode, , , diagnostic] = scenario;
    await t.test(mode, async () => {
      requests.length = 0;
      const focused = mode.startsWith('initiative-');
      const native = mode.startsWith('native-');
      const registered = mode === 'clean' || mode === 'result' || focused || native;
      const mobile = mode === 'clean' || mode === 'native-clean';
      const args = registered ? ['--surface', 'verdict-app', '--url', native ? url : new URL('/verdict/app', url).href, '--auth', 'cloudflare-access']
        : ['--url', url, '--journey', 'verdict-open-queue'];
      const run = await runCli(['verify-live', ...args, '--json', '--out', join(dir, mode),
        ...(mobile ? ['--mobile'] : [])], env);
      assert.equal(run.code, diagnostic ? 2 : 0, run.stdout + run.stderr);
      const report = run.json;
      assert.equal(report.overall_status, diagnostic ? 'OPEN_RED' : 'PASS');
      if (registered) {
        for (const path of ['/verdict/healthz', '/app', ...(native ? ['/app.js', '/judge.js'] : ['/verdict/app'])]) {
          assert.ok(requests.some(([, actual, authorized]) => path === actual && authorized), path);
        }
      }
      const failures = report.results[0].failures.map(({ message }) => message).join('\n');
      if (diagnostic) assert.ok(failures.includes(diagnostic), failures);
      if (mode.endsWith('http')) assert.ok(report.results[0].failures.some(({ kind, message }) =>
        kind === 'journey-media' && message.includes(diagnostic)), failures);
      if (mode === 'json') assert.match(failures, /runner exitCode JSON[\s\S]*runner exit JSON/);
      if (focused) {
        const judgePaths = requests.map(([, path]) => path).filter((path) => path.startsWith('/app/judge/'));
        assert.deepEqual(judgePaths, [initiative + 'copy', initiative + 'default']);
      }
      if (native) assert.ok(requests.every(([, path]) => !path.startsWith('/app/judge/')));
      if (!diagnostic) {
        assert.deepEqual(report.results[0].screenshots, registered
          ? ['verdict-app-desktop.png', ...(mobile ? ['verdict-app-mobile.png'] : [])] : ['custom-desktop.png']);
        for (const screenshot of report.results[0].screenshots) {
          assert.ok((await readFile(join(dir, mode, screenshot))).length > 0);
        }
        if (!focused && !native) {
          assert.ok(requests.some(([, path]) => path === duel + 'text'));
          assert.ok(requests.some(([, path]) => path === duel + 'visual'));
        }
        const media = mode === 'native-live-code' ? '/live-preview' : `${mediaPath(mode)}/${mode}/right`;
        assert.ok(requests.some(([, path]) => path === media));
        assert.ok(requests.every(([method]) => method === 'GET'));
      }
    });
  }
});
