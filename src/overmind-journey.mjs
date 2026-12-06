import { setTimeout as sleep } from 'node:timers/promises';

export const OVERMIND_JOURNEY = 'overmind-cockpit';
const SOURCES = ['verdict', 'evoke', 'watchdog'];
const FEED = '[data-slot="feed-items"]';
const DECK = '.feed-card[data-type="verdict_deck"]';
const JUDGE = 'dialog.judge[open]';
const TRIGGER = /^Judge inline(?:\s*→)?$/i;

export function isCockpitResponse(response, origin) {
  const url = new URL(response.url());
  return url.origin === origin && response.request().method() === 'GET'
    && (url.pathname === '/api/cockpit' || url.pathname === '/api/cockpit/now');
}

function cockpitIssue(data) {
  if (data?.freshness === 'stale') return 'Overmind cockpit returned a stale snapshot';
  if (!Array.isArray(data?.feed?.items)) return 'Overmind cockpit JSON is missing Action Feed items';
  const sources = [data.feed.sources, data.health?.sources].filter(Array.isArray).flat();
  for (const name of SOURCES) {
    const reports = sources.filter((source) => source?.source === name);
    if (!reports.length || reports.some(({ status }) => status !== 'OK')) {
      return `Overmind cockpit JSON does not report a healthy ${name} source`;
    }
  }
  if (data.watchdog?.stale === true) return 'Overmind cockpit returned stale Watchdog data';
  if (!data.feed.items.some((item) => item?.type === 'verdict_deck' && item.title?.trim?.())) {
    return 'Overmind cockpit JSON returned 0 Elo Deck cards';
  }
  return null;
}

function inspectFeed({ feedSelector, deckSelector, sources }) {
  const visible = (el) => el?.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const feed = document.querySelector(feedSelector);
  if (feed?.closest('[aria-busy="true"]')) return { titled: false };
  const titled = [...(feed?.querySelectorAll(deckSelector) ?? [])].some((card) => {
    const title = card.querySelector('.feed-title');
    return visible(title) && title.innerText.trim();
  });
  const pills = [...document.querySelectorAll('[data-sources="now"] .src')].filter(visible);
  return {
    titled,
    missingSource: sources.find((name) => !pills.some((pill) =>
      pill.querySelector('b')?.innerText.trim().toLowerCase() === name && pill.dataset.s === 'OK')),
    preview: [...(feed?.querySelectorAll('.feed-card img') ?? [])]
      .some((img) => visible(img) && img.complete && img.naturalWidth > 0),
    overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
      - Math.min(innerWidth, document.documentElement.clientWidth),
  };
}

function inspectJudge({ selector, side }) {
  const dialog = document.querySelector(selector);
  const stage = dialog?.querySelector('.judge-stage');
  if (!stage?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
    return 'Overmind inline Judge stage did not open';
  }
  const viewportWidth = Math.min(innerWidth, document.documentElement.clientWidth);
  if (Math.max(document.documentElement.scrollWidth, document.body.scrollWidth, dialog.scrollWidth, stage.scrollWidth) > viewportWidth + 2) {
    return 'Overmind inline Judge stage has horizontal overflow';
  }
  const { x, y, width, height } = stage.getBoundingClientRect();
  if (Math.abs(x) > 2 || Math.abs(y) > 2 || Math.abs(width - viewportWidth) > 2 || Math.abs(height - innerHeight) > 2) {
    return 'Overmind inline Judge stage does not fill the viewport (100dvh)';
  }
  const layer = stage.querySelector(`.judge-layer[data-side="${side}"][data-active="true"]`);
  if (!layer || stage.querySelectorAll('.judge-layer[data-active="true"]').length !== 1
      || dialog.querySelector(`.judge-switch button[aria-label="${side}"]`)?.getAttribute('aria-pressed') !== 'true') {
    return `Overmind inline Judge did not activate candidate ${side}`;
  }
  const media = [...layer.querySelectorAll('img, video')].filter((el) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
  const ready = media.some((el) => {
    if (el instanceof HTMLImageElement) return el.complete && el.naturalWidth > 0;
    if (el.error) return false;
    if (el.readyState >= HTMLMediaElement.HAVE_METADATA && el.videoWidth > 0) return true;
    if (!el.poster) return false;
    // A poster URL alone does not establish that the video has a usable visual.
    const posters = globalThis[Symbol.for('evoke.overmind.posters')] ??= new Map();
    if (!posters.has(el.poster)) {
      const image = new Image();
      image.src = el.poster;
      posters.set(el.poster, image);
    }
    const image = posters.get(el.poster);
    return image.complete && image.naturalWidth > 0;
  });
  if (!ready) {
    return `Overmind inline Judge candidate ${side} has no decoded visual media`;
  }
  return null;
}

async function until(deadline, inspect) {
  let issue;
  do {
    issue = await inspect();
    if (!issue || Date.now() >= deadline) return issue;
    await sleep(Math.min(100, deadline - Date.now()));
  } while (true);
}

export async function runOvermindCockpitJourney(page, {
  cockpitResponse, fail, timeoutMs = 15_000,
}) {
  const reject = (message) => {
    fail('journey', message);
    return false;
  };
  const deadline = Date.now() + timeoutMs;
  let apiIssue;
  let reading = false;
  const trigger = page.locator(`${FEED} ${DECK}:visible`)
    .filter({ has: page.locator('.feed-title:visible').filter({ hasText: /\S/ }) })
    .getByRole('button', { name: TRIGGER }).first();
  const feedIssue = await until(deadline, async () => {
    const response = cockpitResponse();
    if (response && !reading) {
      reading = true;
      if (!response.ok()) apiIssue = `Overmind cockpit request returned HTTP ${response.status()}`;
      else response.json().then((data) => { apiIssue = cockpitIssue(data); })
        .catch(() => { apiIssue = 'Overmind cockpit response did not contain valid JSON'; });
    }
    if (apiIssue === undefined) return 'Overmind Action Feed did not receive /api/cockpit JSON';
    if (apiIssue) return null;
    const state = await page.evaluate(inspectFeed, { feedSelector: FEED, deckSelector: DECK, sources: SOURCES });
    if (!state.titled || !await trigger.isVisible()) return 'Overmind Action Feed rendered 0 Elo Deck cards with a title and Judge inline trigger';
    if (state.missingSource) return `Overmind Action Feed is missing a healthy ${state.missingSource} source pill`;
    if (!state.preview) return 'Overmind Action Feed has no decoded preview image';
    if (state.overflow > 2) return 'Overmind Action Feed has horizontal overflow';
    return null;
  });
  if (apiIssue || feedIssue) return reject(apiIssue || feedIssue);

  const dialog = page.locator(JUDGE);
  const click = async (target, message) => {
    try {
      await target.click({ timeout: timeoutMs });
      return true;
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      return reject(message);
    }
  };
  if (!await click(trigger, 'Overmind Judge inline trigger could not be clicked')) return false;
  for (const [index, side] of ['A', 'B', 'A'].entries()) {
    if (index && !await click(dialog.locator('.judge-switch').getByRole('button', { name: side, exact: true }),
      `Overmind inline Judge candidate ${side} toggle could not be clicked`)) return false;
    const issue = await until(Date.now() + timeoutMs,
      () => page.evaluate(inspectJudge, { selector: JUDGE, side }));
    if (issue) return reject(issue);
  }
  return true;
}
