import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseRunCost } from './cost.mjs';
import { ApiError, request } from './api.mjs';
import { UsageError } from './errors.mjs';
import { sha256Hex } from './hash.mjs';

const PROVENANCE = /(?<![\p{L}\p{N}])(?:gpt(?:[-_ ]?\d+(?:\.\d+)*)?|claude|opus|fable|sonnet|haiku|gemini|grok|deepseek|llama|mistral|qwen|codex|agy|antigravity|juice-\d+)(?:[-_][a-z0-9]+(?:\.\d+)*)*(?![\p{L}\p{N}])|\b(?:open[\s_-]*ai|anthropic|deep[\s_-]*mind|google|tryjuice|xai)\b/giu;
const PRIVATE_TEXT = /\[REDACTED[^\]\n]*\]|[\w.%+-]+@[\w.-]+\.[a-z]{2,}|\b[a-f0-9]{40,64}\b|\bhttps?:\/\/[^\s<>()]+|(?:^|(?<=\s))(?:[.~]?\/|[a-z]:\\)\S+|\b[\w.-]+(?:[\\/][\w.-]+)+|\b[\w.-]+\.(?:jsonl?|ya?ml|toml|jsx?|tsx?|mjs|css|html?|md|txt|svg|png|webp|jpe?g|mp4|py|env)\b/gi;
const RAW_RUNNER = /"exitCode"\s*:|"type"\s*:\s*"exit"|"title"\s*:\s*"Build result"/i;
const LEGACY_PAYLOAD_ERROR = 'Each blinded payload needs a plain-text title and body.';
const IMAGE = /\.(?:png|webp|jpe?g)$/i;
const VIDEO = /\.mp4$/i;

function declaredPatterns(values) {
  return [...new Set(values.map((value) => String(value).normalize('NFKC')))]
    .map((value) => value.match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((tokens) => tokens.length)
    .sort((a, b) => b.join('').length - a.join('').length)
    .map((tokens) => new RegExp(
      `(?<![\\p{L}\\p{N}])${tokens.join('[\\s._/:@+\\p{Pd}]*')}(?![\\p{L}\\p{N}])`, 'giu',
    ));
}

function redactTerms(text, patterns) {
  for (const pattern of patterns) text = text.replace(pattern, ' ');
  return text.replace(PROVENANCE, ' ');
}

export function blindText(text, declared = []) {
  return redactTerms(text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(PRIVATE_TEXT, ' '), declaredPatterns(declared))
    .replace(/\s+/gu, ' ').replace(/\s+([,.;!?])/g, '$1').trim();
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function prose(text) {
  const clean = text.trim();
  return /\p{L}/u.test(clean) && parseJson(clean) === undefined
    && !/^(?:```|[\[{])/.test(clean) && !RAW_RUNNER.test(clean);
}

function outputProse(output) {
  let text = '';
  for (const line of output.split(/\r?\n/)) {
    const event = parseJson(line);
    if (event && ['stdout', 'stderr'].includes(event.type) && typeof event.data === 'string') {
      text += event.data;
    } else if (event === undefined && !RAW_RUNNER.test(line)) {
      text += `${line}\n`;
    }
  }
  return text.split(/\r?\n/).filter((line) => prose(line) &&
    !/^\s*(?:Provenance:|__EVOKE_|\[\.\.\.)/i.test(line)).join('\n');
}

function httpUrl(href) {
  if (typeof href !== 'string' || !/^https?:\/\//i.test(href)
    || href.length > 2048 || /[\\\u0000-\u0020]/.test(href)) return null;
  try {
    const url = new URL(href);
    if (!url.username && !url.password) return url;
  } catch { /* malformed URL */ }
  return null;
}

function safeUrl(href, patterns) {
  const url = httpUrl(href);
  if (!url) return null;
  try {
    const decoded = decodeURIComponent(url.href).normalize('NFKC').replace(/\p{Cf}/gu, '');
    if (redactTerms(decoded, patterns) === decoded
      && !/[?&#](?:token|api_key|access_token|client_secret)=/i.test(decoded)) return url;
  } catch { /* malformed encoding */ }
  return null;
}

function visualEvidence(arm, result, declared, focused = false) {
  const record = result?.record;
  const patterns = declaredPatterns(declared);
  const media = {};
  const links = new Map();
  function add(href, filename, slot) {
    const url = safeUrl(href, patterns);
    if (focused && !blindVisible(href, patterns)) return;
    if (!url || links.has(href) || links.size >= 12) return;
    const name = filename ?? url.pathname;
    if (focused && !slot && /\.html?$/i.test(name)) slot = 'preview_url';
    const kind = slot === 'preview_url' ? 'link' : VIDEO.test(name) ? 'video' : IMAGE.test(name) ? 'image' : null;
    if (!kind && !slot) return;
    const field = slot ?? (kind === 'video' ? 'video'
      : /(?:^|[\W_])mobile(?:[\W_]|$)/i.test(name) ? 'mobile'
        : /(?:^|[\W_])(?:desktop|light|dark)(?:[\W_]|$)/i.test(name) ? 'desktop' : 'images');
    if (focused && ['desktop', 'desktop_dark'].includes(field)) {
      const desktop = field === 'desktop_dark' || /(?:^|[\W_])dark(?:[\W_]|$)/i.test(name) ? 'desktop_dark' : 'desktop';
      if (!media[desktop]) media[desktop] = href;
      else (media.images ??= []).push(href);
    } else if (field === 'desktop' || field === 'images') (media[field] ??= []).push(href);
    else if (!media[field]) media[field] = href;
    else if (field === 'mobile') (media.images ??= []).push(href);
    const desktopLabel = /(?:^|[\W_])dark(?:[\W_]|$)/i.test(name) ? 'Desktop screenshot (dark)'
      : /(?:^|[\W_])light(?:[\W_]|$)/i.test(name) ? 'Desktop screenshot (light)' : 'Desktop screenshot';
    const label = { desktop: desktopLabel, desktop_dark: 'Desktop screenshot (dark)', mobile: 'Mobile screenshot', images: 'Screenshot',
      video: 'Walkthrough video', preview_url: 'Live preview' }[field];
    links.set(href, { href, label, kind: kind ?? (field === 'video' ? 'video' : 'image') });
  }
  for (const source of [arm, result, record, record?.meta]) {
    const explicit = source?.media;
    for (const slot of focused ? DECK_MEDIA : ['desktop', 'mobile', 'video', 'images', 'preview_url']) {
      const value = explicit?.[slot] ?? (slot === 'preview_url' ? source?.preview_url : undefined);
      for (const href of Array.isArray(value) ? value : [value]) add(href, undefined, slot);
    }
  }
  for (const artifact of record?.artifacts ?? []) {
    if (artifact?.acked === false || artifact?.verified === false) continue;
    const href = typeof artifact === 'string' ? artifact : artifact?.url ?? artifact?.href
      ?? record.artifact_urls?.find((url) => typeof url === 'string' && artifact?.sha256 && url.endsWith(`/${artifact.sha256}`));
    const filename = artifact?.filename;
    add(href, filename, artifact?.kind === 'preview' ? 'preview_url' : undefined);
  }
  if (!focused || !record?.artifacts?.length) {
    for (const href of record?.artifact_urls ?? []) add(href);
  }
  return links.size ? { media, links: [...links.values()] } : {};
}

function invalidArm(payload) {
  if (typeof payload?.title === 'string' && /^Build result$/i.test(payload.title.trim())) return true;
  if (RAW_RUNNER.test(JSON.stringify(payload ?? {}).replace(/\\"/g, '"'))) return true;
  const media = ['desktop', 'mobile', 'video', 'images', 'preview_url'].some((slot) => {
    const value = payload?.media?.[slot];
    return (Array.isArray(value) ? value : [value]).some(httpUrl);
  });
  return !media && ![payload?.body, payload?.summary].some((value) =>
    typeof value === 'string' && value.trim().split(/\r?\n/).every((line) => !line.trim() || prose(line)) && prose(blindText(value)));
}

function builderFamily(model = '') {
  if (/^(?:claude|anthropic)(?:[-/_:.]|$)/i.test(model)) return 'anthropic';
  if (/^(?:gpt|openai|o[134])(?:[-/_:.]|$)/i.test(model)) return 'openai';
  if (/^(?:gemini|google|deepmind)(?:[-/_:.]|$)/i.test(model)) return 'google';
  return 'unknown';
}

function declaredFactors(arms, variedFactor) {
  return arms.flatMap((factors) => Object.entries(factors)
    .filter(([key]) => key !== 'cmd' || key === variedFactor)
    .flatMap(([, value]) => value ?? []).filter(Boolean));
}

export function blindedHypothesis(hypothesis, variedFactor, arms) {
  const declared = declaredFactors(arms, variedFactor);
  const title = blindText(hypothesis ?? '', declared).slice(0, 160).trim();
  if ((title.match(/[\p{L}\p{N}]/gu) ?? []).length < 4) {
    throw new UsageError('Verdict hypothesis must contain at least four meaningful characters after provenance blinding.');
  }
  return title;
}

export async function verdictPayload(summary, results) {
  const arms = summary.arms.map(({ factors }) => factors);
  const title = blindedHypothesis(summary.hypothesis, summary.varied_factor, arms);
  const declared = declaredFactors(arms, summary.varied_factor);
  const lane = summary.judge.endsWith('frontier') ? 'frontier_agent' : 'human';
  const manifests = await Promise.all(summary.arms.map(async (arm, i) => {
    const factors = {};
    for (const [key, value] of Object.entries(arm.factors)) {
      if (key === 'cmd' && summary.varied_factor !== key) continue;
      if (value == null || value.length === 0) continue;
      const label = typeof value === 'string' ? value : JSON.stringify(value);
      factors[key] = label.length <= 120 ? label : `sha256:${await sha256Hex(label)}`;
    }
    const model = arm.factors.model;
    const output = results[i]?.record?.output_text ?? '';
    const evidence = visualEvidence(arm, results[i], declared);
    const body = blindText(outputProse(output), declared).slice(-2000).trim();
    // Verdict randomizes public slots. The title must not encode manifest order.
    const payload = { title: 'Candidate submission',
      body: prose(body) ? body : evidence.media ? 'Visual evidence is linked below.'
        : lane === 'frontier_agent' && Number.isInteger(arm.exit_code) ? `Execution finished with exit code ${arm.exit_code}.` : '',
      ...evidence };
    return {
      builder_family: builderFamily(model ?? ''),
      ...(model && model.length <= 120 ? { builder_model: model } : {}),
      factors,
      payload,
    };
  }));

  // Verdict treats manifest a as control for its paired statistics. Its API
  // assigns its own random public slots and keeps the manifests private.
  return {
    title, lane,
    varied_factor: summary.varied_factor, base_sha: summary.base_sha,
    arm_a_manifest: manifests[0], arm_b_manifest: manifests[1],
  };
}

function verdictRequest(cfg, method, path, json) {
  if (!cfg.verdictUrl) throw new ApiError('VERDICT_URL is unset');
  const headers = {};
  if (cfg.verdictClientId) headers['CF-Access-Client-Id'] = cfg.verdictClientId;
  if (cfg.verdictClientSecret) headers['CF-Access-Client-Secret'] = cfg.verdictClientSecret;
  return request({ url: cfg.verdictUrl, timeoutMs: cfg.timeoutMs }, method, path, {
    json, headers, auth: false, redirect: 'error',
  });
}

export async function postVerdictDuel(cfg, payload) {
  if (payload.lane === 'human') {
    for (const key of ['arm_a_manifest', 'arm_b_manifest']) {
      if (invalidArm(payload[key]?.payload)) {
        const error = new UsageError(`Verdict human ${key === 'arm_a_manifest' ? 'arm A' : 'arm B'} requires visual media URLs or human-readable prose and cannot contain raw runner output.`);
        error.retryable = false;
        throw error;
      }
    }
  }
  if (!cfg.verdictUrl) throw new ApiError('VERDICT_URL is unset');
  const send = (json) => verdictRequest(cfg, 'POST', '/api/duels', json);
  let res;
  try {
    try {
      res = await send(payload);
    } catch (err) {
      // Older Verdict servers reject structured payloads before creating the duel.
      const keys = ['arm_a_manifest', 'arm_b_manifest'];
      if (err.status !== 400 || err.data?.error !== LEGACY_PAYLOAD_ERROR
        || !keys.some((key) => payload[key]?.payload?.media)) throw err;
      const legacy = { ...payload };
      for (const key of keys) {
        const manifest = payload[key];
        const { media, links, ...copy } = manifest.payload;
        if (media) legacy[key] = { ...manifest, payload: { ...copy, links: links?.map(({ href }) => href) ?? [] } };
      }
      res = await send(legacy);
    }
  } catch (err) {
    // The response body and request details may contain credentials.
    throw new ApiError(err.status ? `Verdict returned HTTP ${err.status}` : 'Verdict is unreachable', {
      status: err.status, retryable: err.retryable,
    });
  }
  if (!res.ack || typeof res.data?.id !== 'string' || !/^[\w-]{1,128}$/.test(res.data.id)) {
    throw new ApiError('Verdict did not acknowledge the twincast');
  }
  return res;
}

const CANDIDATE_FIELDS = ['id', 'title', 'body', 'media', 'provenance', 'lineage'];
const PROVENANCE_FIELDS = ['label', 'engine', 'model', 'cost_usd', 'run_id', 'artifact_url'];
const LINEAGE_FIELDS = ['generation', 'parent_id', 'origin'];
const CANDIDATE_ID = /^[\w-]{1,128}$/;
const LINEAGE_ORIGINS = ['survivor', 'mutation', 'wildcard'];
const LINEAGE_SPOILER = /(?<![\p{L}\p{N}])(?:survivors?|mutations?|wild[\s_-]*cards?|gen(?:eration)?[\s._-]*\d+)(?![\p{L}\p{N}])/iu;
const DECK_MEDIA = ['desktop', 'desktop_dark', 'mobile', 'video', 'images', 'preview_url'];
const DECK_PROVENANCE = /(?<![\p{L}\p{N}])(?:linen|juice|chatgpt)(?![\p{L}\p{N}])/iu;
const DECK_RUNNER = /\b(?:exitCode|stderrOffset)\b|["']type["']\s*:\s*["']exit["']/i;

function blindVisible(text, patterns, lineage = false) {
  if (typeof text !== 'string') return false;
  // Decode nested escapes without allowing unbounded work on URL input.
  for (let i = 0; /%[\da-f]{2}/i.test(text); i += 1) {
    if (i === 8) return false;
    try {
      text = decodeURIComponent(text);
    } catch {
      return false;
    }
  }
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return !DECK_PROVENANCE.test(normalized) && !(lineage && LINEAGE_SPOILER.test(normalized))
    && redactTerms(normalized, patterns) === normalized;
}

export function deckSlug(id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(id)) {
    throw new UsageError('--deck or --id must be a slug using letters, numbers, hyphens or underscores');
  }
  return id;
}

export function initiativeDeck({ id, title, question = 'Which is better?', description, kind = 'visual', blind = true, cadence }) {
  title = title?.trim();
  if (!title || (title.match(/[\p{L}\p{N}]/gu) ?? []).length < 4 || /^build\s+comparison$/i.test(title)) {
    throw new UsageError('Deck title needs at least four alphanumeric characters and must name the initiative (avoid "Build comparison")');
  }
  if (!['visual', 'text'].includes(kind)) throw new UsageError('--kind must be visual or text');
  if (cadence !== undefined && !['finite', 'forever'].includes(cadence)) {
    throw new UsageError('--cadence must be finite or forever');
  }
  return { ...(id !== undefined && { id: deckSlug(id) }), title, question, description, kind, blind,
    ...(cadence !== undefined && { cadence }) };
}

function checkFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) {
    throw new UsageError('Candidate JSON contains invalid or unsupported fields');
  }
}

export function parseGeneration(value) {
  const generation = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(generation) || generation < 1) {
    throw new UsageError('--generation must be a positive integer');
  }
  return generation;
}

function candidateLineage(candidate) {
  const lineage = {};
  for (const input of [candidate.provenance?.lineage, candidate.lineage]) {
    if (input === undefined) continue;
    checkFields(input, LINEAGE_FIELDS);
    for (const [key, value] of Object.entries(input)) {
      if (Object.hasOwn(lineage, key) && lineage[key] !== value) throw new UsageError('Candidate lineage fields conflict');
      lineage[key] = value;
    }
  }
  const { generation, parent_id, origin } = lineage;
  if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1)) {
    throw new UsageError('Candidate lineage generation must be a positive integer');
  }
  if (parent_id != null && (typeof parent_id !== 'string' || !CANDIDATE_ID.test(parent_id) || parent_id === candidate.id)) {
    throw new UsageError('Candidate lineage parent_id must be a different candidate ID');
  }
  if (origin !== undefined && !LINEAGE_ORIGINS.includes(origin)) {
    throw new UsageError(`Candidate lineage origin must be ${LINEAGE_ORIGINS.join(', ')}`);
  }
  if (origin === 'wildcard' && parent_id != null) throw new UsageError('Wildcard candidates cannot have a parent_id');
  return Object.keys(lineage).length ? lineage : undefined;
}

function candidateVisibleFields(candidate) {
  checkFields(candidate, CANDIDATE_FIELDS);
  const { id, title, body = '', media = {}, provenance = {} } = candidate;
  checkFields(media, DECK_MEDIA);
  checkFields(provenance, [...PROVENANCE_FIELDS, 'lineage']);
  if ([id, title, body, ...PROVENANCE_FIELDS.filter((field) => field !== 'cost_usd').map((field) => provenance[field])]
    .some((value) => value !== undefined && typeof value !== 'string')) {
    throw new UsageError('Candidate text and provenance fields must be strings');
  }
  if (provenance.cost_usd !== undefined && (!Number.isFinite(provenance.cost_usd) || provenance.cost_usd < 0)) {
    throw new UsageError('Candidate cost_usd must be a nonnegative number');
  }
  if (id !== undefined && !CANDIDATE_ID.test(id)) throw new UsageError('Candidate ID must be an opaque slug');

  if (!title?.trim() || /^build\s+result$/i.test(title.trim()) || DECK_RUNNER.test(title) || DECK_RUNNER.test(body)) {
    throw new UsageError('Candidate requires a meaningful title and human-readable content (avoid "Build result" and raw runner output)');
  }
  const urls = DECK_MEDIA.flatMap((slot) => {
    const value = media[slot];
    if (value === undefined) return [];
    if (slot === 'images' ? !Array.isArray(value) : typeof value !== 'string') {
      throw new UsageError('Invalid candidate media format');
    }
    return value;
  });
  if (urls.some((url) => !httpUrl(url))) throw new UsageError('Candidate media must use valid HTTP(S) URLs without credentials');
  if (!urls.length && (body.trim().length < 12 || !prose(body))) {
    throw new UsageError('Candidate needs visual media or at least 12 characters of human-readable prose');
  }
  return { text: [id, title, body].filter((value) => value !== undefined), urls };
}

async function initiativeRequest(cfg, method, path, json) {
  try {
    return await verdictRequest(cfg, method, path, json);
  } catch (err) {
    const message = !cfg.verdictUrl ? 'VERDICT_URL is unset'
      : err.status ? `Verdict returned HTTP ${err.status}` : 'Verdict is unreachable';
    throw new ApiError(message, { status: err.status, retryable: err.retryable });
  }
}

export async function listVerdictDecks(cfg) {
  const { data } = await initiativeRequest(cfg, 'GET', '/api/decks');
  if (!Array.isArray(data?.decks)) throw new ApiError('Verdict returned an invalid deck list');
  return data;
}

export async function getVerdictTasteVotes(cfg) {
  const { data } = await initiativeRequest(cfg, 'GET', '/api/export/taste.json');
  if (!Array.isArray(data?.votes)) throw new ApiError('Verdict returned invalid taste votes');
  return data.votes;
}

export async function getVerdictStandings(cfg, slug, lens) {
  const list = deckSlug(slug);
  const deck = lens ? { kind: 'ranking', list, lens } : (await initiativeRequest(cfg, 'GET', `/api/decks/${list}`)).data;
  if (deck?.kind !== 'ranking' || deck.list !== list || typeof deck.lens !== 'string' || !deck.lens) {
    throw new ApiError('Verdict returned an invalid ranking deck');
  }
  const { data } = await initiativeRequest(cfg, 'GET', `/api/lists/${list}/lenses/${encodeURIComponent(deck.lens)}/rank?judge=all`);
  if (!Array.isArray(data?.rows) || data.rows.some((row) => typeof row?.id !== 'string'
    || !CANDIDATE_ID.test(row.id) || !Number.isFinite(row.rating ?? row.elo))) {
    throw new ApiError('Verdict returned invalid Elo standings');
  }
  return data;
}

export async function createVerdictDeck(cfg, options) {
  const payload = initiativeDeck(options);
  const path = payload.cadence === undefined ? '/api/lists' : '/api/decks';
  const { ack, data } = await initiativeRequest(cfg, 'POST', path, payload);
  if (!ack || !data?.list || typeof data.href !== 'string') throw new ApiError('Verdict did not acknowledge the deck');
  return data;
}

export async function addVerdictCandidates(cfg, deck, candidates, { blind = true, create } = {}) {
  const path = `/api/lists/${deckSlug(deck)}/items`;
  if (!Array.isArray(candidates) || !candidates.length) throw new UsageError('Provide at least one candidate');
  const visible = candidates.map(candidateVisibleFields);
  const lineages = candidates.map(candidateLineage);
  if (blind) {
    const patterns = declaredPatterns(candidates.flatMap(({ provenance = {} }) =>
      [provenance.engine, provenance.model, provenance.label]).filter(Boolean));
    for (const [i, { text, urls }] of visible.entries()) {
      const lineage = lineages[i];
      const textPatterns = lineage?.parent_id ? [...patterns, ...declaredPatterns([lineage.parent_id])] : patterns;
      if (text.some((value) => !blindVisible(value, textPatterns, Boolean(lineage)))
        || urls.some((url) => !blindVisible(url, textPatterns, true) || !safeUrl(url, patterns))) {
        throw new UsageError('Blind candidate contains provenance or unsafe data in visible fields or media URLs');
      }
    }
  }
  const submission = candidates.map((candidate, i) => {
    const lineage = lineages[i];
    return { ...candidate, id: candidate.id ?? randomUUID(), ...(lineage && {
      lineage, provenance: { ...candidate.provenance, lineage },
    }) };
  });
  if (new Set(submission.map(({ id }) => id)).size !== submission.length) {
    throw new UsageError('Candidate IDs must be unique within a batch');
  }
  if (create) await createVerdictDeck(cfg, { ...create, id: deck, blind });
  const { ack, data } = await initiativeRequest(cfg, 'POST', path, { candidates: submission });
  if (!ack || !Array.isArray(data?.items) || data.items.length !== candidates.length || data.count !== candidates.length) {
    throw new ApiError('Verdict did not acknowledge all candidates');
  }
  return data;
}

export function twincastCandidates(summary, results) {
  const declared = declaredFactors(summary.arms.map(({ factors }) => factors), summary.varied_factor);
  const patterns = declaredPatterns(declared);
  return summary.arms.map((arm, i) => {
    if (results[i]?.exitCode !== 0) throw new UsageError('Both twincast arms must finish successfully for deck submission');
    const record = results[i]?.record;
    const { media } = visualEvidence(arm, results[i], declared, true);
    if (!media) throw new UsageError('Each twincast arm needs blind-safe visual artifacts for deck submission');
    const model = arm.factors.model;
    const family = builderFamily(model ?? '');
    const body = blindText(outputProse(record?.output_text ?? ''), declared).slice(-2000).trim();
    return {
      id: randomUUID(), title: 'Visual candidate',
      ...(prose(body) && !DECK_RUNNER.test(body) && blindVisible(body, patterns) && { body }),
      media,
      provenance: {
        ...(family !== 'unknown' && { engine: family }),
        ...(model && { model, label: model }),
        ...(arm.run_id && { run_id: arm.run_id }),
        ...(typeof record?.cost_usd === 'number' && { cost_usd: record.cost_usd }),
      },
    };
  });
}

export const VERDICT_HELP = `  evoke verdict decks [--json]
  evoke verdict deck-create --title <title> [--id <slug>] [--question <q>] [--description <d>]
                            [--kind visual|text] [--cadence finite|forever] [--open] [--json]
  evoke verdict add-candidate --deck <slug> [--id <cid>] [--title <t>] [--body <b>]
                              [--desktop <url>] [--desktop-dark <url>] [--mobile <url>]
                              [--video <url>] [--preview <url>] [--image <url>]...
                              [--label <l>] [--engine <e>] [--model <m>] [--cost-usd <n>]
                              [--generation <n>] [--parent-id <id>] [--origin survivor|mutation|wildcard]
                              [--run-id <r>] [--artifact-url <u>] [--open] [--json]
  evoke verdict add-candidate --deck <slug> --file <candidates.json> [--open] [--json]`;

export function parseVerdictArgs(argv) {
  const [sub, ...args] = argv;
  let fields;
  switch (sub) {
    case 'decks': fields = []; break;
    case 'deck-create': fields = ['id', 'title', 'question', 'description', 'kind', 'cadence']; break;
    case 'add-candidate':
      fields = ['deck', 'file', 'id', 'title', 'body', 'desktop', 'desktop-dark', 'mobile', 'video', 'preview',
        'label', 'engine', 'model', 'cost-usd', 'run-id', 'artifact-url', 'generation', 'parent-id', 'origin'];
      break;
    default: throw new UsageError('usage: evoke verdict <decks|deck-create|add-candidate>');
  }
  const options = Object.fromEntries(fields.map((field) => [field, { type: 'string' }]));
  options.json = { type: 'boolean' };
  if (sub !== 'decks') options.open = { type: 'boolean' };
  if (sub === 'add-candidate') options.image = { type: 'string', multiple: true };
  try {
    return { sub, ...parseArgs({ args, options }).values };
  } catch (err) {
    throw new UsageError(err.message);
  }
}

export function candidatesFromFlags(flags) {
  if (flags.file !== undefined) {
    if (Object.keys(flags).some((key) => !['sub', 'file', 'deck', 'open', 'json'].includes(key))) {
      throw new UsageError('--file cannot be combined with individual candidate flags');
    }
    let data;
    try {
      data = JSON.parse(readFileSync(flags.file, 'utf8'));
    } catch {
      throw new UsageError('--file must be a readable JSON file containing a candidates array');
    }
    return data?.candidates;
  }

  const media = {
    desktop: flags.desktop, desktop_dark: flags['desktop-dark'], mobile: flags.mobile,
    video: flags.video, images: flags.image, preview_url: flags.preview,
  };
  const lineage = {
    ...(flags.generation !== undefined && { generation: parseGeneration(flags.generation) }),
    ...(flags['parent-id'] !== undefined && { parent_id: flags['parent-id'] }),
    ...(flags.origin !== undefined && { origin: flags.origin }),
  };
  return [{
    id: flags.id, title: flags.title ?? 'Visual candidate', body: flags.body,
    media,
    ...(Object.keys(lineage).length && { lineage }),
    provenance: {
      label: flags.label, engine: flags.engine, model: flags.model, run_id: flags['run-id'],
      artifact_url: flags['artifact-url'],
      cost_usd: flags['cost-usd'] === undefined ? undefined : parseRunCost('--cost-usd', flags['cost-usd']),
    },
  }];
}
