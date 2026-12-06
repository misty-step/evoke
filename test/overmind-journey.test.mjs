import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { CLIENT_ID, CLIENT_SECRET } from './helpers/live-site.mjs';
import { launchChrome, parseVerifyLiveArgs } from '../src/verify-live.mjs';
import { isCockpitResponse, runOvermindCockpitJourney } from '../src/overmind-journey.mjs';

const title = 'Editorial landing';
const sources = ['verdict', 'evoke', 'watchdog'];
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="navy"/></svg>';

function fixture(mode) {
  const pills = sources.filter((source) => mode !== 'missing-pill' || source !== 'watchdog')
    .map((source) => `<li class="src" data-s="OK"><b>${source}</b> live</li>`).join('');
  const card = mode === 'empty-dom' ? '' : `<article class="feed-card" data-type="verdict_deck">
    <h2 class="feed-title">${title}</h2><button id="open">Judge inline →</button>
    <img width="160" height="100" src="api/cockpit/media/${mode === 'broken-preview' ? 'broken' : 'cover'}.svg" alt="">
  </article>`;
  const layer = (side) => `<div class="judge-layer" data-side="${side}">
    ${mode === 'poster' && side === 'B' ? '<video width="160" height="100" poster="api/cockpit/media/B.svg"></video>'
      : `<img src="api/cockpit/media/${mode === 'broken-judge' && side === 'B' ? 'broken' : side}.svg" alt="">`}
  </div>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="icon" href="data:,">
    <style>
      html, body { margin: 0 }
      .judge { position: fixed; inset: 0; width: 100%; height: ${mode === 'short' ? '50vh' : '100dvh'};
        max-width: none; max-height: none; margin: 0; padding: 0; border: 0; overflow: hidden }
      .judge-stage, .judge-layer { position: absolute; inset: 0 }
      .judge-layer:not([data-active="true"]) { visibility: hidden }
      .judge-switch { position: absolute; top: 0; left: 0 }
    </style>
    <main><h1>Action Feed</h1><ul data-sources="now"></ul>
    <div data-slot="feed-items"><p>Loading…</p></div></main>
    <script>
      async function load() {
        await (await fetch('api/cockpit/now?part=core')).json();
        await new Promise(resolve => setTimeout(resolve, 120));
        document.querySelector('[data-sources]').innerHTML = ${JSON.stringify(pills)};
        document.querySelector('[data-slot="feed-items"]').innerHTML = ${JSON.stringify(card)};
        document.querySelector('#open')?.addEventListener('click', () => {
          if (${mode === 'no-judge'}) return;
          document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(
            `<dialog class="judge"><div class="judge-stage">${layer('A')}${layer('B')}
              ${mode === 'overflow' ? '<div style="width: 200vw; height: 10px"></div>' : ''}
            </div><div class="judge-switch">
              <button aria-label="A">A</button><button aria-label="B">B</button>
            </div></dialog>`
          )});
          const dialog = document.querySelector('dialog');
          const select = side => {
            for (const layer of dialog.querySelectorAll('.judge-layer')) layer.dataset.active = layer.dataset.side === side;
            for (const button of dialog.querySelectorAll('button')) button.setAttribute('aria-pressed', button.textContent === side);
          };
          for (const button of dialog.querySelectorAll('button')) {
            button.onclick = () => {
              if (${mode === 'no-toggle'}) return;
              select(button.textContent);
              if (${mode === 'console'} && button.textContent === 'B') console.error('toggle console failure');
              if (${mode === 'pageerror'} && button.textContent === 'B') throw new Error('toggle page failure');
            };
          }
          select('A');
          dialog.showModal();
        });
      }
      load();
    </script>`;
}

async function startCockpit(t, mode) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req);
    const path = new URL(req.url, 'http://localhost').pathname.slice(1);
    if (path === 'api/cockpit/now' || path === 'api/health') {
      const feedSources = sources.map((source) => ({
        source, status: mode === 'stale-source' && source === 'verdict' ? 'STALE' : 'OK',
      }));
      const data = { feed: { sources: feedSources, items: mode === 'blank-api' ? [] : [{ type: 'verdict_deck', title }] } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    } else if (path.startsWith('api/cockpit/media/')) {
      res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(path.endsWith('/broken.svg') ? 'broken' : svg);
    } else {
      res.writeHead(200, { 'content-type': 'text/html' }).end(fixture(mode));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

test('Overmind semantic journey checks rendered feed, decoded previews, and both Judge sides in Chrome', { timeout: 45_000 }, async (t) => {
  const browser = await launchChrome(process.env);
  t.after(() => browser.close());
  for (const [mode, diagnostic] of [
    ['clean', null],
    ['poster', null],
    ['blank-api', /JSON returned 0 Elo Deck/],
    ['empty-dom', /rendered 0 Elo Deck/],
    ['stale-source', /JSON does not report a healthy verdict/],
    ['missing-pill', /healthy watchdog source pill/],
    ['broken-preview', /no decoded preview image/],
    ['no-judge', /stage did not open/],
    ['short', /does not fill the viewport/],
    ['overflow', /horizontal overflow/],
    ['broken-judge', /candidate B has no decoded visual media/],
    ['no-toggle', /did not activate candidate B/],
  ]) {
    await t.test(mode, async (t) => {
      const { origin } = await startCockpit(t, mode);
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      try {
        let cockpit;
        page.on('response', (response) => {
          if (isCockpitResponse(response, origin)) cockpit = response;
        });
        await page.goto(origin);
        const failures = [];
        const passed = await runOvermindCockpitJourney(page, {
          cockpitResponse: () => cockpit, fail: (kind, message) => failures.push({ kind, message }), timeoutMs: 1_000,
        });
        assert.equal(passed, !diagnostic, JSON.stringify(failures));
        if (diagnostic) {
          assert.equal(failures.length, 1);
          assert.match(failures[0].message, diagnostic);
        } else {
          assert.equal(await page.locator('.judge-layer[data-active="true"]').getAttribute('data-side'), 'A');
        }
      } finally {
        await page.close();
      }
    });
  }
});

test('verify-live scopes Access credentials and reports Overmind journey failures as OPEN_RED', { timeout: 55_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evoke-overmind-journey-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(parseVerifyLiveArgs(['--surface', 'overmind-app']).surfaces[0].journey, 'overmind-cockpit');
  const env = isolatedEnv({ CF_ACCESS_CLIENT_ID: CLIENT_ID, CF_ACCESS_CLIENT_SECRET: CLIENT_SECRET });
  const { origin, requests } = await startCockpit(t, 'clean');
  const results = await Promise.all(['clean', 'blank-api', 'console', 'pageerror', 'broken-preview', 'no-judge'].map(async (mode) => {
    const url = mode === 'clean' ? origin : (await startCockpit(t, mode)).origin;
    return runCli(['verify-live', '--surface', 'overmind-app', '--url', url, '--auth', 'cloudflare-access',
      '--out', join(dir, mode), '--json', ...(mode === 'clean' ? ['--mobile'] : [])], env);
  }));
  assert.equal(results[0].code, 0, results[0].stdout + results[0].stderr);
  assert.equal(results[0].json.overall_status, 'PASS');
  for (const [index, diagnostic] of [
    [1, /JSON returned 0 Elo Deck/], [2, /console.error/], [3, /Uncaught page error/],
    [4, /no decoded preview image/], [5, /stage did not open/],
  ]) {
    const run = results[index];
    assert.equal(run.code, 2, run.stdout + run.stderr);
    assert.equal(run.json.overall_status, 'OPEN_RED');
    assert.match(run.stdout, diagnostic);
  }
  for (const path of ['/', '/api/cockpit/now?part=core', '/api/cockpit/media/B.svg']) {
    assert.ok(requests.some((req) => req.url === path && req.headers['cf-access-client-secret'] === CLIENT_SECRET), path);
  }
  assert.ok(requests.every((req) => req.method === 'GET'));
});
