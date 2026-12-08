import { setTimeout as sleep } from 'node:timers/promises';

export const VERDICT_STAGE = '#stage, [data-judge-stage], .judge-stage';
const OPEN_DECK = 'article[data-deck]:not(.is-done) a.deck-link[href^="/app/judge/"], article.deck-card:not(.is-done) a[href^="/app/judge/"], li.deck-card a[href^="/app/judge/"], [data-deck] a[href^="/app/judge/"]';
const OPEN_JUDGE_DIALOG = 'dialog.judge[open], dialog[open]:has(.judge-stage)';
const POLL_MS = 100;
const TIMEOUT_MS = 20_000;

export function verdictContentCounts(text) {
  return [
    ['Build comparison', /Build\s+comparison/gi],
    ['Build result', /Build\s+result/gi],
    ['runner exitCode JSON', /"exitCode"\s*:/g],
    ['runner exit JSON', /"type"\s*:\s*"exit"/g],
  ].map(([label, pattern]) => [label, [...text.matchAll(pattern)].length]);
}

function inspectVerdict({ mainSelector, stageSelector, deckSelector, dialogSelector }) {
  const visible = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const main = document.querySelector(mainSelector);
  const visibleStage = (root) => [...(root?.querySelectorAll(stageSelector) ?? [])].find(visible);
  const stage = visibleStage(main) ?? visibleStage(document);
  const chips = document.querySelectorAll('.taste-chip, [aria-label="Critique tags"] :is(button, [role="button"], .pill)');
  const stageVisible = Boolean(stage);
  const media = stage ? [...stage.querySelectorAll('img, video, iframe[src]')].filter(visible) : [];
  const broken = (el) => {
    if (el instanceof HTMLImageElement) return el.complete && (!el.currentSrc || el.naturalWidth === 0);
    if (el instanceof HTMLVideoElement) {
      return el.error || el.networkState === HTMLMediaElement.NETWORK_NO_SOURCE
        || !el.querySelector('source[src]') && !el.getAttribute('src') && !el.currentSrc;
    }
    return false;
  };
  const ready = (el) => {
    if (el instanceof HTMLImageElement) return el.complete && el.naturalWidth > 0;
    if (el instanceof HTMLVideoElement) {
      return el.currentSrc && el.readyState >= HTMLMediaElement.HAVE_METADATA && el.videoWidth > 0;
    }
    return el.getAttribute('src')?.trim() && el.src !== 'about:blank'
      && globalThis.__evokeLoadedStageFrames?.get(el) === el.src;
  };
  return {
    text: document.body?.innerText ?? '',
    noisyTags: stageVisible && [...chips].some(visible),
    stageVisible,
    openDialog: Boolean(document.querySelector(dialogSelector)),
    textPair: stageVisible && stage.querySelectorAll('[data-side]').length >= 2 && media.length === 0,
    broken: media.some(broken),
    mediaReady: media.length > 0 && media.every(ready),
    links: main ? [...new Set([...main.querySelectorAll(deckSelector)].filter(visible)
      .filter((link) => !link.closest('[aria-busy="true"], .is-done') && link.origin === location.origin).map((link) => link.href))] : [],
  };
}

export async function verifyVerdictJourney(page, mainSelector, pending, fail, hasMediaFailure) {
  const deadline = Date.now() + TIMEOUT_MS;
  const visited = new Set();
  let idleSince = Date.now();
  let inspectingDeck = false;
  while (Date.now() < deadline) {
    let state;
    try {
      state = await page.evaluate(inspectVerdict, {
        mainSelector, stageSelector: VERDICT_STAGE, deckSelector: OPEN_DECK, dialogSelector: OPEN_JUDGE_DIALOG,
      });
    } catch (error) {
      if (!/Execution context was destroyed|Cannot find context|most likely because of a navigation/i.test(error.message)) throw error;
      idleSince = Date.now();
      await sleep(POLL_MS);
      continue;
    }
    const violations = verdictContentCounts(state.text).filter(([, count]) => count > 0);
    for (const [label, count] of violations) fail('journey-content', `Verdict rendered "${label}" (${count}; expected 0)`);
    if (state.noisyTags) fail('journey-content', 'Verdict rendered preloaded Critique tags on the Judge view');
    if (state.broken) fail('journey-media', 'Verdict Judge stage contains broken media');
    if (violations.length || state.noisyTags || state.broken || hasMediaFailure()) return false;
    if (pending.size || !state.mediaReady) idleSince = Date.now();
    if (Date.now() - idleSince >= 700) return true;

    if (!state.stageVisible && !inspectingDeck) {
      const next = state.links.find((url) => !visited.has(url));
      if (next) {
        visited.add(next);
        const links = await page.locator(OPEN_DECK).all();
        for (const link of links) {
          if (await link.evaluate((el) => el.href) !== next) continue;
          try {
            await link.click({ timeout: Math.max(1, deadline - Date.now()) });
          } catch (error) {
            if (error.name !== 'TimeoutError') throw error;
            fail('journey', 'Verdict open deck link could not be opened');
            return false;
          }
          inspectingDeck = true;
          break;
        }
      }
    } else if (inspectingDeck && state.textPair && !pending.size) {
      try {
        if (state.openDialog) {
          await page.keyboard.press('Escape');
          await page.locator(OPEN_JUDGE_DIALOG).waitFor({ state: 'detached', timeout: Math.max(1, deadline - Date.now()) });
        } else {
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()) });
        }
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        fail('journey', 'Verdict could not return to the open queue after the text deck');
        return false;
      }
      inspectingDeck = false;
    }
    await sleep(POLL_MS);
  }
  fail('journey-media', 'Verdict open queue did not reach a Judge stage with usable visual media');
  return false;
}
