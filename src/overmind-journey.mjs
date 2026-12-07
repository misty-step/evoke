import { setTimeout as sleep } from 'node:timers/promises';

export const OVERMIND_JOURNEY = 'overmind-cockpit';
const SOURCES = ['verdict', 'evoke', 'watchdog'];
const BRAUN_FEED_PATH = '/api/cockpit/feed';
const LEGACY_FEED = {
  scope: '[data-slot="feed-items"]', cards: '.feed-card[data-type="verdict_deck"]',
  title: '.feed-title', previews: '.feed-card img', sources: SOURCES,
};
const BRAUN_QUEUE = {
  scope: '[data-panel="feed"] #needs', cards: '.feed-card[data-type]', title: '.feed-title',
};
const BRAUN_GALLERY = {
  scope: '[data-slot="verdict"]', cards: '.deck-card:not(.is-lastgood *)',
  title: '.deck-title', previews: '.deck-card:not(.is-lastgood *) img',
};
const JUDGE = 'dialog.judge[open]';

export function isCockpitResponse(response, origin) {
  const url = new URL(response.url());
  return url.origin === origin && response.request().method() === 'GET'
    && ['/api/cockpit', '/api/cockpit/now', BRAUN_FEED_PATH].includes(url.pathname);
}

function cockpitIssue(data, braun) {
  if (data?.freshness === 'stale') return 'Overmind cockpit returned a stale snapshot';
  const feed = braun ? data : data?.feed;
  if (!Array.isArray(feed?.items)) return 'Overmind cockpit JSON is missing Action Feed items';
  const sources = [feed.sources, data.health?.sources].filter(Array.isArray).flat();
  for (const name of SOURCES) {
    const reports = sources.filter((source) => source?.source === name);
    if (!reports.length || reports.some(({ status }) => status !== 'OK')) {
      return `Overmind cockpit JSON does not report a healthy ${name} source`;
    }
  }
  if (data.watchdog?.stale === true) return 'Overmind cockpit returned stale Watchdog data';
  if (!braun && !feed.items.some((item) => item?.type === 'verdict_deck' && item.title?.trim?.())) {
    return 'Overmind cockpit JSON returned 0 Elo Deck cards';
  }
  return null;
}

function inspectView({ scope, cards, title, previews, sources = [], emptyText }) {
  const visible = (el) => el?.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const view = document.querySelector(scope);
  if (!view || view.closest('[aria-busy="true"]')) return {};
  const empty = view.querySelector('[data-slot="feed-empty"]');
  const pills = sources.length ? [...document.querySelectorAll('[data-sources="now"] .src')].filter(visible) : [];
  return {
    titled: [...view.querySelectorAll(`${cards} ${title}`)].some((el) => visible(el) && el.innerText.trim()),
    empty: visible(empty) && empty.innerText.trim() === emptyText,
    missingSource: sources.find((name) => !pills.some((pill) =>
      pill.querySelector('b')?.innerText.trim().toLowerCase() === name && pill.dataset.s === 'OK')),
    preview: previews && [...view.querySelectorAll(previews)]
      .some((img) => visible(img) && img.complete && img.naturalWidth > 0),
    overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
      - Math.min(innerWidth, document.documentElement.clientWidth),
  };
}

function judgeTrigger(page, { scope, cards, title }, name) {
  return page.locator(`${scope} ${cards}:visible`)
    .filter({ has: page.locator(`${title}:visible`).filter({ hasText: /\S/ }) })
    .getByRole('button', { name, exact: true }).first();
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
      || dialog.querySelector(`.judge-switch button[data-side="${side}"], .judge-switch button[aria-label="${side}"]`)?.getAttribute('aria-pressed') !== 'true') {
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
  let braun = false;
  let queue;
  let trigger = judgeTrigger(page, LEGACY_FEED, /^Judge inline(?:\s*→)?$/i);
  const feedIssue = await until(deadline, async () => {
    const response = cockpitResponse();
    if (response && !reading) {
      reading = true;
      braun = new URL(response.url()).pathname === BRAUN_FEED_PATH;
      if (!response.ok()) apiIssue = `Overmind cockpit request returned HTTP ${response.status()}`;
      else response.json().then((data) => {
        queue = data;
        apiIssue = cockpitIssue(data, braun);
      })
        .catch(() => { apiIssue = 'Overmind cockpit response did not contain valid JSON'; });
    }
    if (apiIssue === undefined) return 'Overmind Action Feed did not receive /api/cockpit JSON';
    if (apiIssue) return null;
    if (braun) {
      const emptyText = queue.healthy === false ? 'No pending actions confirmed.' : `All clear · ${queue.live}/${queue.total} Live`;
      const state = await page.evaluate(inspectView, { ...BRAUN_QUEUE, emptyText });
      if (queue.items.length && !state.titled) return 'Overmind Feed Needs You did not render any queued actions';
      if (!queue.items.length && !state.empty) return `Overmind Feed Needs You did not show the empty state: ${emptyText}`;
      if (state.overflow > 2) return 'Overmind Action Feed has horizontal overflow';
      return null;
    }
    const state = await page.evaluate(inspectView, LEGACY_FEED);
    if (!state.titled || !await trigger.isVisible()) return 'Overmind Action Feed rendered 0 Elo Deck cards with a title and Judge inline trigger';
    if (state.missingSource) return `Overmind Action Feed is missing a healthy ${state.missingSource} source pill`;
    if (!state.preview) return 'Overmind Action Feed has no decoded preview image';
    if (state.overflow > 2) return 'Overmind Action Feed has horizontal overflow';
    return null;
  });
  if (apiIssue || feedIssue) return reject(apiIssue || feedIssue);

  const click = async (target, message) => {
    try {
      await target.click({ timeout: timeoutMs });
      return true;
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      return reject(message);
    }
  };
  if (braun) {
    const verdict = page.locator('#tab-verdict');
    if (!await click(verdict, 'Overmind Verdict navigation could not be clicked')) return false;
    trigger = judgeTrigger(page, BRAUN_GALLERY, 'Judge A ↔ B');
    const galleryIssue = await until(Date.now() + timeoutMs, async () => {
      const state = await page.evaluate(inspectView, BRAUN_GALLERY);
      if (!state.titled || !await trigger.isVisible()) return 'Overmind Verdict gallery rendered 0 deck cards with a title and Judge A ↔ B trigger';
      if (!state.preview) return 'Overmind Verdict gallery has no decoded preview image';
      if (state.overflow > 2) return 'Overmind Verdict gallery has horizontal overflow';
      return null;
    });
    if (galleryIssue) return reject(galleryIssue);
  }

  if (!await click(trigger, 'Overmind Judge inline trigger could not be clicked')) return false;
  const dialog = page.locator(JUDGE);
  for (const [index, side] of ['A', 'B', 'A'].entries()) {
    if (index) {
      let button = dialog.locator(`.judge-switch button[data-side="${side}"], .judge-switch button[aria-label="${side}"]`).first();
      if (!await button.count()) {
        button = dialog.locator('.judge-switch button').filter({ hasText: new RegExp(`^${side}(?:\\b|\\s|·)`) }).first();
      }
      if (!await click(button, `Overmind inline Judge candidate ${side} toggle could not be clicked`)) return false;
    }
    const issue = await until(Date.now() + timeoutMs,
      () => page.evaluate(inspectJudge, { selector: JUDGE, side }));
    if (issue) return reject(issue);
  }
  return true;
}
