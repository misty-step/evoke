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

function fixture(mode, braun) {
  const pills = sources.filter((source) => mode !== 'missing-pill' || source !== 'watchdog')
    .map((source) => `<li class="src" data-s="OK"><b>${source}</b> live</li>`).join('');
  const cover = `<img width="160" height="100" src="api/cockpit/media/${mode === 'broken-preview' ? 'broken' : 'cover'}.svg" alt="">`;
  const card = mode === 'empty-dom' ? '' : `<article class="feed-card" data-type="verdict_deck">
    <h2 class="feed-title">${title}</h2><button id="open">Judge inline →</button>${cover}
  </article>`;
  const gallery = mode === 'empty-gallery' ? '<p>No decks reported.</p>' : `
    <ul class="${mode === 'stale-gallery' ? 'is-lastgood' : 'deck-grid'}"><li class="deck-card" data-deck="editorial">
      ${cover}<h3 class="deck-title">${title}</h3><button id="open">Judge A ↔ B</button>
    </li></ul>`;
  const rail = ['Feed', 'Projects', 'Mirari', 'Evoke', 'Verdict']
    .map((name) => `<button class="tab" role="tab" id="tab-${name.toLowerCase()}" data-tip="${name}"><span>${name}</span></button>`).join('');
  const layer = (side) => `<div class="judge-layer" data-side="${side}">
    ${mode === 'poster' && side === 'B' ? '<video width="160" height="100" poster="api/cockpit/media/B.svg"></video>'
      : `<img src="api/cockpit/media/${mode === 'broken-judge' && side === 'B' ? 'broken' : side}.svg" alt="">`}
  </div>`;
  const switchButtons = braun
    ? '<button data-side="A">A <span>· Heron</span></button><button data-side="B">B <span>· Osprey</span></button>'
    : '<button aria-label="A">A</button><button aria-label="B">B</button>';
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="icon" href="data:,">
    <style>
      html, body { margin: 0 }
      .judge { position: fixed; inset: 0; width: 100%; height: ${mode === 'short' ? '50vh' : '100dvh'};
        max-width: none; max-height: none; margin: 0; padding: 0; border: 0; overflow: hidden }
      .judge-stage, .judge-layer { position: absolute; inset: 0 }
      .judge-layer:not([data-active="true"]) { visibility: hidden }
      .judge-switch { position: absolute; top: 0; left: 0 }
      @media (min-width: 761px) {
        .tab > span { position: absolute; clip-path: inset(50%) }
        .tab::after { content: attr(data-tip); opacity: 0 }
      }
    </style>
    ${braun ? `
      <nav><div role="tablist">${rail}</div></nav>
      <main>
        <section data-panel="feed"><h1>Feed</h1>
          <section id="needs" aria-label="Needs You" aria-busy="true">
            <div data-slot="feed-items"></div>
            <p data-slot="feed-empty" hidden></p>
          </section>
        </section>
        <section data-panel="verdict" hidden><h1>Decks</h1>
          <div data-slot="verdict" aria-busy="true"><p>Reading Verdict…</p></div>
        </section>
      </main>` : `
      <main><h1>Action Feed</h1><ul data-sources="now"></ul>
      <div data-slot="feed-items"><p>Loading…</p></div></main>`}
    <script>
      async function load() {
        const path = ${JSON.stringify(braun ? 'api/cockpit/feed' : 'api/cockpit/now?part=core')};
        const data = await (await fetch(path)).json();
        await new Promise(resolve => setTimeout(resolve, 120));
        const list = document.querySelector('[data-slot="feed-items"]');
        if (${braun}) {
          document.querySelector('#needs').removeAttribute('aria-busy');
          const empty = document.querySelector('[data-slot="feed-empty"]');
          if (data.items?.length && ${mode !== 'empty-queue'}) {
            list.innerHTML = '<article class="feed-card" data-type="approval"><h2 class="feed-title">Approve a run</h2></article>';
          } else {
            empty.hidden = false;
            empty.textContent = ${mode === 'empty-dom'} ? 'The action queue is unavailable.'
              : data.healthy ? 'All clear · ' + data.live + '/' + data.total + ' Live' : 'No pending actions confirmed.';
          }
          document.querySelector('#tab-verdict').addEventListener('click', async () => {
            if (${mode === 'dead-nav'}) return;
            document.querySelector('[data-panel="feed"]').hidden = true;
            document.querySelector('[data-panel="verdict"]').hidden = false;
            await (await fetch('api/cockpit/verdict')).json();
            await new Promise(resolve => setTimeout(resolve, 120));
            const decks = document.querySelector('[data-slot="verdict"]');
            decks.innerHTML = ${JSON.stringify(gallery)};
            decks.removeAttribute('aria-busy');
            bindJudge();
          });
        } else {
          document.querySelector('[data-sources]').innerHTML = ${JSON.stringify(pills)};
          list.innerHTML = ${JSON.stringify(card)};
          bindJudge();
        }
      }
      function bindJudge() {
        document.querySelector('#open')?.addEventListener('click', () => {
          if (${mode === 'no-judge'}) return;
          document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(
            `<dialog class="judge"><div class="judge-stage">${layer('A')}${layer('B')}
              ${mode === 'overflow' ? '<div style="width: 200vw; height: 10px"></div>' : ''}
            </div><div class="judge-switch">
              ${switchButtons}
            </div></dialog>`
          )});
          const dialog = document.querySelector('dialog');
          const select = side => {
            dialog.dataset.sides = (dialog.dataset.sides || '') + side;
            for (const layer of dialog.querySelectorAll('.judge-layer')) layer.dataset.active = layer.dataset.side === side;
            for (const button of dialog.querySelectorAll('button')) {
              button.setAttribute('aria-pressed', (button.dataset.side ?? button.getAttribute('aria-label')) === side);
            }
          };
          for (const button of dialog.querySelectorAll('button')) {
            button.onclick = () => {
              if (${mode === 'no-toggle'}) return;
              const side = button.dataset.side ?? button.getAttribute('aria-label');
              select(side);
              if (${mode === 'console'} && side === 'B') console.error('toggle console failure');
              if (${mode === 'pageerror'} && side === 'B') throw new Error('toggle page failure');
            };
          }
          select('A');
          dialog.showModal();
        });
      }
      load();
    </script>`;
}

async function startCockpit(t, mode, { braun = false } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req);
    const path = new URL(req.url, 'http://localhost').pathname.slice(1);
    if (path === 'api/cockpit/feed') {
      const feedSources = ['inbox', ...sources].map((source) => ({
        source, status: mode === 'stale-source' && source === 'watchdog' ? 'STALE' : 'OK',
      }));
      const data = {
        sources: feedSources, healthy: mode !== 'confirmed-empty', live: mode === 'confirmed-empty' ? 8 : 9, total: 9,
        ...(mode !== 'blank-api' && { items: ['queued', 'empty-queue'].includes(mode) ? [{ type: 'approval' }] : [] }),
      };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    } else if (path === 'api/cockpit/verdict') {
      const decks = { source: 'verdict', status: 'OK', data: { items: [{ id: 'editorial', title }] } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ decks }));
    } else if (path === 'api/cockpit/now' || path === 'api/health') {
      const feedSources = sources.map((source) => ({
        source, status: mode === 'stale-source' && source === 'verdict' ? 'STALE' : 'OK',
      }));
      const data = { feed: { sources: feedSources, items: mode === 'blank-api' ? [] : [{ type: 'verdict_deck', title }] } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    } else if (path.startsWith('api/cockpit/media/')) {
      res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(path.endsWith('/broken.svg') ? 'broken' : svg);
    } else {
      res.writeHead(200, { 'content-type': 'text/html' }).end(fixture(mode, braun));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

test('Overmind semantic journey checks rendered feed, decoded previews, and both Judge sides in Chrome', { timeout: 75_000 }, async (t) => {
  const browser = await launchChrome(process.env);
  t.after(() => browser.close());
  const legacyCases = [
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
  ];
  const braunCases = [
    ['clean', null],
    ['confirmed-empty', null],
    ['queued', null],
    ['blank-api', /JSON is missing Action Feed items/],
    ['stale-source', /JSON does not report a healthy watchdog/],
    ['empty-dom', /did not show the empty state: All clear/],
    ['empty-queue', /did not render any queued actions/],
    ['dead-nav', /Verdict gallery rendered 0 deck cards/],
    ['empty-gallery', /Verdict gallery rendered 0 deck cards/],
    ['stale-gallery', /Verdict gallery rendered 0 deck cards/],
    ['broken-preview', /Verdict gallery has no decoded preview image/],
    ['short', /does not fill the viewport/],
    ['broken-judge', /candidate B has no decoded visual media/],
    ['no-toggle', /did not activate candidate B/],
  ];
  for (const [braun, cases] of [[false, legacyCases], [true, braunCases]]) {
    for (const [mode, diagnostic] of cases) {
      await t.test(`${braun ? 'Braun Rail' : 'legacy'} ${mode}`, async (t) => {
        const { origin, requests } = await startCockpit(t, mode, { braun });
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        try {
          let cockpit;
          page.on('response', (response) => {
            if (!cockpit && isCockpitResponse(response, origin)) cockpit = response;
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
            assert.equal(await page.locator('dialog.judge[open]').getAttribute('data-sides'), 'ABA');
            assert.equal(await page.locator('.judge-layer[data-active="true"]').getAttribute('data-side'), 'A');
            if (braun) {
              assert.equal(await page.locator('[data-sources="now"] .src').count(), 0);
              assert.ok(requests.some((req) => req.url === '/api/cockpit/verdict'));
            }
            assert.ok(requests.every((req) => req.method === 'GET'));
          }
        } finally {
          await page.close();
        }
      });
    }
  }
});

test('verify-live scopes Access credentials and reports Overmind journey failures as OPEN_RED', { timeout: 55_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evoke-overmind-journey-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(parseVerifyLiveArgs(['--surface', 'overmind-app']).surfaces[0].journey, 'overmind-cockpit');
  const env = isolatedEnv({ CF_ACCESS_CLIENT_ID: CLIENT_ID, CF_ACCESS_CLIENT_SECRET: CLIENT_SECRET });
  const { origin, requests } = await startCockpit(t, 'clean');
  const braun = await startCockpit(t, 'clean', { braun: true });
  const results = await Promise.all(['clean', 'braun', 'blank-api', 'console', 'pageerror', 'broken-preview', 'no-judge'].map(async (mode) => {
    const url = mode === 'clean' ? origin : mode === 'braun' ? braun.origin : (await startCockpit(t, mode)).origin;
    return runCli(['verify-live', '--surface', 'overmind-app', '--url', url, '--auth', 'cloudflare-access',
      '--out', join(dir, mode), '--json', ...(['clean', 'braun'].includes(mode) ? ['--mobile'] : [])], env);
  }));
  for (const run of results.slice(0, 2)) {
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.equal(run.json.overall_status, 'PASS');
  }
  for (const [index, diagnostic] of [
    [2, /JSON returned 0 Elo Deck/], [3, /console.error/], [4, /Uncaught page error/],
    [5, /no decoded preview image/], [6, /stage did not open/],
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
  for (const path of ['/api/cockpit/feed', '/api/cockpit/verdict', '/api/cockpit/media/B.svg']) {
    assert.ok(braun.requests.some((req) => req.url === path && req.headers['cf-access-client-secret'] === CLIENT_SECRET), path);
  }
  assert.ok(braun.requests.every((req) => req.method === 'GET'));
});
