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

function visualEvidence(arm, result, declared) {
  const record = result?.record;
  const patterns = declaredPatterns(declared);
  const media = {};
  const links = new Map();
  function add(href, filename, slot) {
    const url = safeUrl(href, patterns);
    if (!url || links.has(href) || links.size >= 12) return;
    const name = filename ?? url.pathname;
    const kind = slot === 'preview_url' ? 'link' : VIDEO.test(name) ? 'video' : IMAGE.test(name) ? 'image' : null;
    if (!kind && !slot) return;
    const field = slot ?? (kind === 'video' ? 'video'
      : /(?:^|[\W_])mobile(?:[\W_]|$)/i.test(name) ? 'mobile'
        : /(?:^|[\W_])(?:desktop|light|dark)(?:[\W_]|$)/i.test(name) ? 'desktop' : 'images');
    if (field === 'desktop' || field === 'images') (media[field] ??= []).push(href);
    else if (!media[field]) media[field] = href;
    else if (field === 'mobile') (media.images ??= []).push(href);
    const desktopLabel = /(?:^|[\W_])dark(?:[\W_]|$)/i.test(name) ? 'Desktop screenshot (dark)'
      : /(?:^|[\W_])light(?:[\W_]|$)/i.test(name) ? 'Desktop screenshot (light)' : 'Desktop screenshot';
    const label = { desktop: desktopLabel, mobile: 'Mobile screenshot', images: 'Screenshot',
      video: 'Walkthrough video', preview_url: 'Live preview' }[field];
    links.set(href, { href, label, kind: kind ?? (field === 'video' ? 'video' : 'image') });
  }
  for (const source of [arm, result, record, record?.meta]) {
    const explicit = source?.media;
    for (const slot of ['desktop', 'mobile', 'video', 'images', 'preview_url']) {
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
  for (const href of record?.artifact_urls ?? []) add(href);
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
  const headers = {};
  if (cfg.verdictClientId) headers['CF-Access-Client-Id'] = cfg.verdictClientId;
  if (cfg.verdictClientSecret) headers['CF-Access-Client-Secret'] = cfg.verdictClientSecret;
  const send = (json) => request({ url: cfg.verdictUrl, timeoutMs: cfg.timeoutMs }, 'POST', '/api/duels', {
    json, headers, auth: false, redirect: 'error',
  });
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
