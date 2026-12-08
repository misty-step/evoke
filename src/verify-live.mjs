import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { UsageError } from './errors.mjs';
import { scrub } from './scrub.mjs';
import { postRunRecord, uploadBlob } from './run.mjs';
import { OVERMIND_JOURNEY, isCockpitResponse, runOvermindCockpitJourney } from './overmind-journey.mjs';
import { VERDICT_STAGE, verifyVerdictJourney } from './verdict-journey.mjs';
import { EXIT, SURFACES, overallStatus } from './surfaces.mjs';

const TIMEOUT = 15_000;
const VIEWPORTS = [{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }];
const DEFAULT_ACCESS = ['CF_ACCESS', 'ARTIFACTS_ACCESS'];
const UPKEEP_ACCESS = ['UPKEEP_ACCESS', 'OVERMIND_ACCESS'];
const ACCESS_SUFFIXES = ['CLIENT_ID', 'CLIENT_SECRET'];
// Chrome reports favicon requests as `other`.
const ACCESS_ASSET_TYPES = ['script', 'stylesheet', 'font', 'image', 'manifest', 'other'];
const ASSET_PATH = /\.(?:[cm]?js|css|map|woff2?|ttf|otf|eot|avif|gif|ico|jpe?g|png|svg|webp|webm|mp4)(?:\/|$)/i;
const API_PATH = /^\/api\//;
const MEDIA_API_PATH = /^\/api\/(?:(?:cockpit\/)?verdict\/)?media(?:\/|$)/;
const VERDICT_JOURNEY = 'verdict-open-queue';
const JOURNEYS = [VERDICT_JOURNEY, OVERMIND_JOURNEY];

export const VERIFY_LIVE_HELP = `  evoke verify-live [--surface <id> [--url <url>] | --url <url> | --all]
                    [--journey <name>] [--expect-release <sha>]
                    [--auth cloudflare-access] [--mobile] [--out <dir>] [--record] [--json]
      --journey <name>       Run ${JOURNEYS.join(' or ')} on a single surface or URL.
      --surface <id> --url <url>  Use the registered checks and journey at an override URL.
                            Cross-origin overrides use public access unless --auth is set.`;

export function readFlagValue(args, i) {
  const value = args[i + 1];
  if (!value || value.startsWith('--')) throw new UsageError(`${args[i]} needs a value`);
  return value;
}

export function parseVerifyLiveArgs(args) {
  const opts = {};
  const valued = { '--surface': 'surface', '--url': 'url', '--journey': 'journey',
    '--expect-release': 'expectRelease', '--auth': 'auth', '--out': 'out' };
  const switches = { '--all': 'all', '--mobile': 'mobile', '--record': 'record', '--json': 'json' };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (Object.hasOwn(valued, flag)) opts[valued[flag]] = readFlagValue(args, i++);
    else if (Object.hasOwn(switches, flag)) opts[switches[flag]] = true;
    else throw new UsageError(`unknown flag for evoke verify-live: ${flag}`);
  }
  if (opts.all && (opts.surface || opts.url)) {
    throw new UsageError('--all cannot be combined with --surface or --url');
  }
  if (opts.journey && !JOURNEYS.includes(opts.journey)) {
    throw new UsageError(`unknown journey "${opts.journey}"; available journeys: ${JOURNEYS.join(', ')}`);
  }
  if (opts.journey && !opts.surface && !opts.url) throw new UsageError('--journey requires --surface or --url');
  if (opts.auth && opts.auth !== 'cloudflare-access') throw new UsageError('--auth must be cloudflare-access');
  if (opts.expectRelease && !/^[0-9a-f]{7,64}$/i.test(opts.expectRelease)) {
    throw new UsageError('--expect-release needs a Git SHA');
  }
  const registered = opts.surface && SURFACES.find(({ id }) => id === opts.surface);
  if (opts.surface && !registered) throw new UsageError('unknown surface ID');
  if (opts.url) {
    let url;
    try { url = new URL(opts.url); } catch { throw new UsageError('--url must be an HTTP(S) URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new UsageError('--url must be an HTTP(S) URL without embedded credentials');
    }
    const known = registered || SURFACES.find((surface) => {
      const base = new URL(surface.url);
      return base.origin === url.origin && (base.pathname === url.pathname || base.pathname + '/' === url.pathname);
    });
    opts.surfaces = [known ? {
      ...known, url: url.href,
      ...(known.apiOnly ? { health: url.pathname, accessScopedPaths: [url.pathname] } : {}),
      auth: new URL(known.url).origin === url.origin ? known.auth : 'public',
    } : {
      id: 'custom', url: url.href, readySelector: 'main', auth: 'public',
      ...(opts.expectRelease ? { health: '/healthz' } : {}),
    }];
  } else if (registered) {
    opts.surfaces = [registered];
  } else {
    opts.surfaces = SURFACES;
    opts.mobile = true;
  }
  if (opts.journey) opts.surfaces = opts.surfaces.map((surface) => ({ ...surface, journey: opts.journey }));
  if (opts.auth) {
    // Registry surfaces keep their own auth policy in a full sweep.
    if (opts.surfaces.length > 1) throw new UsageError('--auth requires a single surface or URL');
    opts.surfaces = opts.surfaces.map((surface) => ({
      ...surface, auth: opts.auth,
      accessScopedPaths: surface.accessScopedPaths ?? [new URL(surface.url).pathname, '/api/'],
    }));
  }
  return opts;
}

function credentials(surface, env) {
  if (surface.auth !== 'cloudflare-access') return null;
  const prefixes = surface.id === 'upkeep-app' ? UPKEEP_ACCESS
    : new URL(surface.url).hostname === 'overmind.mistystep.io' ? ['CF_ACCESS', 'OVERMIND_ACCESS', 'ARTIFACTS_ACCESS']
      : DEFAULT_ACCESS;
  for (const prefix of prefixes) {
    const [id, secret] = ACCESS_SUFFIXES.map((suffix) => env[`${prefix}_${suffix}`]);
    if (id && secret) {
      return { 'cf-access-client-id': id, 'cf-access-client-secret': secret };
    }
  }
  return null;
}

function redactor(env, cfg) {
  const access = [...DEFAULT_ACCESS, ...UPKEEP_ACCESS]
    .flatMap((prefix) => ACCESS_SUFFIXES.map((suffix) => env[`${prefix}_${suffix}`]));
  const secrets = [...access, cfg.token].filter(Boolean);
  return (value) => {
    let text = String(value);
    for (const secret of secrets) {
      for (const form of new Set([secret, encodeURIComponent(secret)])) text = text.replaceAll(form, '[REDACTED]');
    }
    return scrub(text).text.slice(0, 500);
  };
}

function displayUrl(value, clean, withOrigin = false) {
  try {
    const { origin, pathname } = new URL(value);
    return clean((withOrigin ? origin : '') + pathname);
  } catch {
    return '(invalid URL)';
  }
}

function accessLogin(url, base) {
  try {
    const { hostname, pathname } = new URL(url, base);
    return /(^|\.)cloudflareaccess\.com$/i.test(hostname) || pathname.startsWith('/cdn-cgi/access/login');
  } catch {
    return false;
  }
}

function scopedHeaders(surface, headers, url, resourceType) {
  if (!headers || surface.auth !== 'cloudflare-access') return undefined;
  const { pathname, origin } = new URL(url);
  if (origin !== new URL(surface.url).origin) return undefined;
  if (ACCESS_ASSET_TYPES.includes(resourceType) && scopeIncludes(surface.accessScopedAssets, pathname)) return headers;
  const isApi = pathname.startsWith('/api/');
  const isApiMedia = isApi && ['image', 'media'].includes(resourceType);
  if (!isApiMedia && ASSET_PATH.test(pathname)) return undefined;
  if (!['document', 'probe'].includes(resourceType) && !isApiMedia && !(isApi && ['xhr', 'fetch'].includes(resourceType))) return undefined;
  return scopeIncludes(surface.accessScopedPaths, pathname) ? headers : undefined;
}

function scopeIncludes(paths, pathname) {
  return paths?.some((path) => path === pathname ||
    (path !== '/' && path.endsWith('/') && (pathname === path.slice(0, -1) || pathname.startsWith(path))));
}

function authDenied(status, requestedToken) {
  return requestedToken && (status === 401 || status === 403);
}

async function probeEndpoint(surface, check, headers, add) {
  const url = new URL(check.path, surface.url);
  const auth = scopedHeaders(surface, headers, url.href, 'probe');
  try {
    const response = await fetch(url, { headers: auth, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) });
    const target = response.headers.get('location');
    if ((target && accessLogin(target, url.href)) || authDenied(response.status, auth)) {
      add(check.kind, `${check.path} denied by Access (HTTP ${response.status})`, 'BLIND_CREDENTIAL');
    } else if (response.status !== 200) {
      add(check.kind, `HTTP ${response.status} ${check.path}`);
    } else if (check.json || check.release) {
      const body = await response.json().catch(() => null);
      if (check.release && body?.release !== check.release) {
        add(check.kind, `${check.path} expected release ${check.release}, got ${typeof body?.release === 'string' ? body.release : '(missing)'}`);
      } else if (check.json && (!body || typeof body !== 'object' || Array.isArray(body))) {
        add(check.kind, `${check.path} did not return a JSON object`);
      }
    }
    if (!response.bodyUsed) await response.body?.cancel();
  } catch (error) {
    endpointError(error, check.path, check.kind, add);
  }
}

function endpointError(error, path, kind, add) {
  const code = error.cause?.code || error.name;
  add(kind, `${path} could not be reached (${code})`, 'RUNNER_ERROR');
}

export function inspectLandmark({ selector, minText, minChildren, viewportWidth, allowNavigationLandmark, overlaySelector }) {
  const visible = (el) => {
    if (!el?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const navigation = 'nav, [role="navigation"]';
  const chrome = '[hidden], [aria-hidden="true"], script, style, template';
  const main = document.querySelector(selector);
  const activeOverlay = overlaySelector
    ? [...document.querySelectorAll(overlaySelector)].find(visible) : null;
  const overlay = !visible(main) ? activeOverlay : null;
  const landmark = overlay ?? main;
  const overlayContainer = activeOverlay?.closest('dialog') ?? activeOverlay;
  const nav = allowNavigationLandmark ? landmark?.closest(navigation) : null;
  const content = (element) => {
    const containingNav = element.closest(navigation);
    return !element.closest(chrome) && (!containingNav || containingNav === nav) && visible(element);
  };
  let text = '';
  let children = 0;
  if (landmark && visible(landmark)) {
    const walker = document.createTreeWalker(landmark, NodeFilter.SHOW_TEXT);
    while (walker.nextNode() && text.length < minText) {
      const node = walker.currentNode;
      if (!node.textContent.trim() || !content(node.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (range.getBoundingClientRect().width) text += node.textContent.trim();
    }
    children = [...landmark.querySelectorAll('img, svg, video, canvas, iframe, input, textarea, select, progress, meter')]
      .filter(content).length;
  }
  return {
    height: landmark?.getBoundingClientRect().height ?? 0,
    hydrated: text.length >= minText || children >= minChildren,
    found: Boolean(landmark),
    ...(overlay ? { overlay: true } : {}),
    // The document image collection includes images inside the active dialog.
    badImages: [...document.images].filter((img) => {
      if (!visible(img) || (img.complete && img.naturalWidth > 0)) return false;
      const deferred = img.loading === 'lazy' && img.getBoundingClientRect().top >= window.innerHeight
        && !img.complete && img.naturalWidth === 0;
      return !deferred;
    })
      .map((img) => img.currentSrc || img.src),
    overflow: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0,
      overlayContainer?.scrollWidth ?? 0, activeOverlay?.scrollWidth ?? 0) - Math.min(innerWidth, viewportWidth),
  };
}

function watchNetwork(page, surface, headers, add, clean) {
  const origin = new URL(surface.url).origin;
  const pending = new Set();
  const isMediaApi = (request) => {
    for (let hop = request; hop; hop = hop.redirectedFrom()) {
      if (MEDIA_API_PATH.test(new URL(hop.url()).pathname)) return true;
    }
    return false;
  };
  const sameOrigin = (request) => new URL(request.url()).origin === origin;
  const diagnosticPath = (request) => displayUrl(request.url(), clean);
  page.on('request', (request) => { if (sameOrigin(request)) pending.add(request); });
  page.on('requestfinished', (request) => pending.delete(request));
  page.on('requestfailed', (request) => {
    pending.delete(request);
    if (!sameOrigin(request) || request.failure()?.errorText === 'net::ERR_ABORTED') return;
    if (request.resourceType() !== 'document') {
      add('network', `Failed ${request.resourceType()} ${diagnosticPath(request)} (${request.failure()?.errorText})`);
    }
  });
  page.on('response', (response) => {
    const request = response.request();
    const journeyMedia = surface.journey === VERDICT_JOURNEY && isMediaApi(request);
    if (!sameOrigin(request) && !journeyMedia) return;
    if (response.headers()['content-type']?.startsWith('text/event-stream')) pending.delete(request);
    const { pathname } = new URL(request.url());
    const api = API_PATH.test(pathname);
    const target = response.headers().location;
    const redirect = response.status() >= 300 && response.status() < 400 && target;
    const denied = authDenied(response.status(), scopedHeaders(surface, headers, request.url(), request.resourceType()));
    if (journeyMedia && response.status() >= 400) {
      add('journey-media', `HTTP ${response.status()} ${diagnosticPath(request)} (${request.resourceType()})`);
    } else if (denied || ((request.resourceType() === 'document' || api || scopeIncludes(surface.accessScopedAssets, pathname))
      && redirect && accessLogin(target, request.url()))) {
      add('access', `Access rejected ${diagnosticPath(request)} (HTTP ${response.status()})`, 'BLIND_CREDENTIAL');
    } else if (response.status() >= 400) {
      add('http', `HTTP ${response.status()} ${diagnosticPath(request)} (${request.resourceType()})`);
    }
  });
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const location = message.location().url;
      add('console', `console.error${location ? ' at ' + displayUrl(location, clean) : ''}`);
    }
  });
  page.on('pageerror', () => add('pageerror', 'Uncaught page error'));
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = frame.url();
    if (accessLogin(url)) add('access', 'Document redirected to Cloudflare Access login', 'BLIND_CREDENTIAL');
    else if (/^https?:/.test(url) && new URL(url).origin !== origin) {
      add('document', `Unexpected cross-origin redirect to ${displayUrl(url, clean, true)}`);
    }
  });
  return pending;
}

export async function installRouting(page, surface, headers, add, isClosing = () => false) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const auth = scopedHeaders(surface, headers, request.url(), request.resourceType());
    if (!auth) return route.continue().catch(() => {});
    // continue({ headers }) would propagate credentials to redirect targets.
    // Send one authenticated hop and let Chrome follow any redirect itself.
    let response;
    try {
      const requestHeaders = Object.fromEntries(
        Object.entries(await request.allHeaders()).filter(([name]) => !name.startsWith(':')),
      );
      const options = {
        headers: { ...requestHeaders, ...auth },
        maxRedirects: 0, maxRetries: 0, timeout: TIMEOUT - 1_000,
      };
      response = await route.fetch(options);
      // Playwright routes only the first hop of a navigation. The Verdict mount
      // redirects the queue to /app, which also needs the service token.
      if (surface.journey === VERDICT_JOURNEY && request.resourceType() === 'document'
          && request.method() === 'GET' && response.status() === 308) {
        const location = response.headers().location;
        const target = location && URL.parse(location, request.url());
        if (target?.pathname === '/app' && scopedHeaders(surface, headers, target.href, 'document')) {
          await response.dispose();
          response = await route.fetch({ ...options, url: target.href });
        }
      }
      await route.fulfill({ response });
    } catch (err) {
      if (isClosing() || page.isClosed() || /Target .* closed|already handled|aborted|disposed/i.test(err?.message)) return;
      add('access_transport', 'Authenticated request could not be completed', 'RUNNER_ERROR');
      await route.abort().catch(() => {});
    } finally {
      await response?.dispose().catch(() => {});
    }
  });
}

async function settle(pending, probe) {
  const start = Date.now();
  let idleSince = start;
  let state;
  while (Date.now() - start < 8_000) {
    state = await probe();
    if (pending.size) idleSince = Date.now();
    if (state.hydrated && !state.badImages.length && Date.now() - idleSince >= 700) break;
    await sleep(100);
  }
  return state;
}

async function visit(browser, surface, viewport, headers, out, add, clean) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    ...(viewport.name === 'mobile' ? { isMobile: true, hasTouch: true } : {}),
    serviceWorkers: 'block',
  });
  let closing = false;
  let page;
  try {
    page = await context.newPage();
    page.setDefaultTimeout(TIMEOUT);
    let mediaFailed = false;
    const fail = (kind, message, status) => {
      if (kind === 'journey-media') mediaFailed = true;
      add(kind, message, status, viewport.name);
    };
    if (surface.journey === VERDICT_JOURNEY) {
      await page.exposeBinding('__evokeReportStageMediaError', () => {
        fail('journey-media', 'Verdict Judge stage contains broken media');
      });
      await page.addInitScript((stageSelector) => {
        const loadedFrames = globalThis.__evokeLoadedStageFrames = new WeakMap();
        document.addEventListener('load', ({ target }) => {
          if (target instanceof HTMLIFrameElement && target.closest(stageSelector)) {
            loadedFrames.set(target, target.src);
          }
        }, true);
        document.addEventListener('error', (event) => {
          if (event.target instanceof Element && event.target.matches('img, video')
              && event.target.closest(stageSelector)) {
            globalThis.__evokeReportStageMediaError().catch(() => {});
          }
        }, true);
      }, VERDICT_STAGE);
    }
    await page.exposeBinding('__evokeReportCsp', (_source, directive) => {
      if (typeof directive === 'string') fail('csp', `CSP violation (${directive})`);
    });
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        globalThis.__evokeReportCsp(event.effectiveDirective).catch(() => {});
      });
    });
    const pending = watchNetwork(page, surface, headers, fail, clean);
    await installRouting(page, surface, headers, fail, () => closing);
    const origin = new URL(surface.url).origin;
    let cockpit;
    if (surface.journey === OVERMIND_JOURNEY) {
      page.on('response', (response) => {
        if (!cockpit && isCockpitResponse(response, origin)) cockpit = response;
      });
    }
    let response;
    try {
      response = await page.goto(surface.url, {
        waitUntil: surface.journey ? 'domcontentloaded' : 'load', timeout: TIMEOUT,
      });
    } catch (error) {
      const netError = /net::[A-Z_]+/.exec(error.message)?.[0];
      const network = !netError || !/ERR_(ABORTED|TOO_MANY_REDIRECTS|INVALID_RESPONSE)$/.test(netError);
      fail('document', `Navigation failed (${netError || error.name})`, network ? 'RUNNER_ERROR' : 'OPEN_RED');
    }
    const finalUrl = page.url();
    if (response && !accessLogin(finalUrl)) {
      if (response.status() !== 200) fail('document', `Document HTTP ${response.status()} ${displayUrl(response.url(), clean)}`);
    }
    const takeReading = () => page.evaluate(inspectLandmark, {
      selector: surface.readySelector,
      minText: surface.minLandmarkText ?? 1,
      minChildren: surface.minLandmarkChildren ?? 1,
      viewportWidth: viewport.width,
      allowNavigationLandmark: surface.allowNavigationLandmark,
      overlaySelector: surface.journey === VERDICT_JOURNEY ? VERDICT_STAGE : undefined,
    });
    const reached = response?.status() === 200 && finalUrl !== 'about:blank' && !accessLogin(finalUrl);
    let journeyPassed = reached;
    if (reached && surface.journey) {
      journeyPassed = new URL(finalUrl).origin === origin;
      if (journeyPassed && surface.journey === VERDICT_JOURNEY) {
        journeyPassed = await verifyVerdictJourney(page, surface.readySelector, pending, fail, () => mediaFailed);
      }
      if (journeyPassed && surface.journey === OVERMIND_JOURNEY) {
        journeyPassed = await runOvermindCockpitJourney(page, { cockpitResponse: () => cockpit, fail });
      }
    }
    if (journeyPassed && surface.journey !== OVERMIND_JOURNEY) {
      const { found, height, hydrated, badImages, overflow, overlay } = surface.journey === VERDICT_JOURNEY
        ? await takeReading() : await settle(pending, takeReading);
      if (surface.publicNavSelector) {
        const links = await page.locator(surface.publicNavSelector).allInnerTexts();
        if (!links.some(label => label.trim())) fail('landmark', 'Missing public header navigation');
        if (/upkeep|admin org agent|jake['’]s field/i.test(links.join(' '))) fail('landmark', 'Staff navigation on public storefront');
      }
      const landmark = overlay ? 'Judge stage' : `<${surface.readySelector}>`;
      if (!found) fail('landmark', `Missing ${landmark} landmark`);
      else {
        if (!hydrated) fail('landmark', `Blank ${landmark} landmark: no rendered text or content`);
        const minHeight = surface.minLandmarkHeight ?? 80;
        if (height < minHeight) fail('landmark', `${landmark} landmark height ${Math.round(height)}px is below ${minHeight}px`);
      }
      for (const image of badImages) fail('image', `Visible image failed to decode: ${displayUrl(image, clean)}`);
      if (overflow > 1) fail('overflow', `Horizontal overflow by ${overflow}px`);
      if (pending.size) fail('network', 'Same-origin boot requests did not settle');
    }
    const filename = `${surface.id}-${viewport.name}.png`;
    const secrets = Object.entries(headers ?? {})
      .filter(([name]) => /secret|token|authorization/i.test(name))
      .map(([, value]) => value);
    const documentFrames = page.frames().filter((frame) => !/^(?:about:blank|chrome-error:)/.test(frame.url()));
    const reflected = secrets.length && (await Promise.all(documentFrames.map((frame) => frame.content())))
      .some((html) => secrets.some((value) => html.includes(value)));
    if (reflected) {
      fail('access', 'Access credential reflected in the document; evidence capture blocked', 'BLIND_CREDENTIAL');
      return null;
    }
    await page.screenshot({ path: join(out, filename), timeout: 5_000 });
    return filename;
  } finally {
    closing = true;
    try {
      // Page routes are registered separately from context routes.
      await page?.unrouteAll({ behavior: 'ignoreErrors' });
      await context.unrouteAll({ behavior: 'ignoreErrors' });
    } finally {
      await context.close();
    }
  }
}

export async function launchChrome(env) {
  // Playwright's diagnostics can print request headers. Initialize it only
  // after disabling diagnostics, even if the caller exported DEBUG=pw:*.
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  delete process.env.PWDEBUGIMPL;
  const { chromium } = await import('playwright');
  const keys = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'DISPLAY', 'XAUTHORITY',
    'XDG_RUNTIME_DIR', 'WAYLAND_DISPLAY'];
  const browserEnv = {
    ...Object.fromEntries(keys.filter((key) => env[key]).map((key) => [key, env[key]])),
    // A locked desktop keyring can block Chrome startup past TIMEOUT.
    DBUS_SESSION_BUS_ADDRESS: '/dev/null',
  };
  return chromium.launch({
    channel: 'chrome',
    ...(env.EVOKE_CHROME_EXECUTABLE ? { executablePath: env.EVOKE_CHROME_EXECUTABLE } : {}),
    headless: env.EVOKE_CHROME_HEADED !== '1',
    args: ['--disable-features=UseFreedesktopSecretKeyProvider,DbusSecretPortal'],
    env: browserEnv,
    timeout: TIMEOUT,
  });
}

async function checkSurface(browser, surface, opts, out, headers, clean) {
  const failures = [];
  const statuses = new Set();
  const screenshots = [];
  const add = (kind, message, status = 'OPEN_RED', viewport = undefined) => {
    statuses.add(status);
    const safe = clean(message);
    if (!failures.some((old) => old.kind === kind && old.message === safe && old.viewport === viewport) && failures.length < 60) {
      failures.push({ kind, message: safe, status, ...(viewport ? { viewport } : {}) });
    }
  };
  const requiresAccess = surface.auth === 'cloudflare-access';
  if (requiresAccess && !headers) add('access', 'Cloudflare Access service token is missing or incomplete', 'BLIND_CREDENTIAL');
  if (opts.expectRelease && !surface.health) add('health', 'Expected release cannot be verified without a health endpoint');
  const checks = [
    ...(surface.health ? [{ path: surface.health, kind: 'health', release: opts.expectRelease, json: surface.apiOnly }] : []),
    ...(surface.extraChecks ?? []).map((check) => ({ ...check, kind: 'extra' })),
  ];
  await Promise.all([
    ...checks.map((check) => probeEndpoint(surface, check, headers, add)),
    ...(surface.apiOnly ? [] : opts.mobile ? VIEWPORTS : VIEWPORTS.slice(0, 1)).map(async (viewport) => {
      if (!browser) return;
      try {
        const screenshot = await visit(browser, surface, viewport, requiresAccess ? headers : null, out, add, clean);
        if (screenshot) screenshots.push(screenshot);
      } catch {
        add('browser', 'Chrome could not complete the viewport or save evidence', 'RUNNER_ERROR', viewport.name);
      }
    }),
  ]);
  const browserFailed = !surface.apiOnly && !browser;
  if (browserFailed) add('browser', 'Google Chrome could not start', 'RUNNER_ERROR');
  // Authentication failures make browser symptoms from the denied session inconclusive.
  // Independent health and extra-endpoint failures remain visible in the report.
  const status = browserFailed ? 'RUNNER_ERROR' : statuses.has('BLIND_CREDENTIAL') ? 'BLIND_CREDENTIAL' : overallStatus(failures);
  return { surface_id: surface.id, url: displayUrl(surface.url, clean, true), status, failures, screenshots: screenshots.sort() };
}

async function recordReport(cfg, report, out) {
  const artifactUrls = [];
  for (const filename of ['verify-live-report.json', ...report.results.flatMap(({ screenshots }) => screenshots)]) {
    const screenshot = filename.endsWith('.png');
    const blob = await uploadBlob(cfg, {
      bytes: await readFile(join(out, filename)), filename, runId: report.id,
      kind: screenshot ? 'screenshot' : 'blob', contentType: screenshot ? 'image/png' : 'application/json',
    });
    if (!blob.acked || !blob.verified) throw new Error('Artifact upload did not receive a verified acknowledgement');
    artifactUrls.push(blob.url);
  }
  const ack = await postRunRecord(cfg, {
    run_id: report.id, repo: 'misty-step/evoke', kind: 'verify-live', command: 'evoke verify-live',
    exit_code: EXIT[report.overall_status], evidence_status: 'verified', artifact_urls: artifactUrls,
    wall_ms: report.duration_ms, created_at: report.checked_at, meta: { run_kind: 'verify' },
  });
  if (!ack.acked) throw new Error('Run record did not receive an acknowledgement');
}

export async function verifyLive(cfg, opts, env = process.env) {
  const started = Date.now();
  const id = `verify_live_${randomUUID()}`;
  const out = resolve(opts.out ?? (env.EVOKE_OUT ? join(env.EVOKE_OUT, id) : join(cfg.stateDir, 'verify-live', id)));
  const clean = redactor(env, cfg);
  await mkdir(out, { recursive: true, mode: 0o700 });
  const browser = opts.surfaces.every(({ apiOnly }) => apiOnly) ? null : await launchChrome(env).catch(() => null);
  const results = [];
  try {
    // Limit the number of simultaneous Chrome contexts even on a full sweep.
    for (let i = 0; i < opts.surfaces.length; i += 3) {
      results.push(...await Promise.all(opts.surfaces.slice(i, i + 3)
        .map((surface) => checkSurface(browser, surface, opts, out, credentials(surface, env), clean))));
    }
  } finally {
    await browser?.close().catch(() => {});
  }
  const report = {
    schema: 'evoke.verify_live/v1', id, checked_at: new Date(started).toISOString(),
    duration_ms: Date.now() - started, overall_status: overallStatus(results), results,
  };
  const path = join(out, 'verify-live-report.json');
  await writeFile(path, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  if (opts.record) {
    try {
      await recordReport(cfg, report, out);
    } catch {
      report.record_error = 'Could not record verified live evidence';
      report.overall_status = 'RUNNER_ERROR';
      await writeFile(path, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    }
  }
  return { report, path, exitCode: EXIT[report.overall_status] };
}
