import { parseArgs } from 'node:util';
import { request } from './api.mjs';
import { UsageError } from './errors.mjs';

export const RUN_COST_FLAGS = new Map([
  ['--cost-usd', 'cost_usd'], ['--credits-used', 'credits_used'],
  ['--cost-source', 'cost_source'], ['--cost-detail', 'cost_detail'],
]);

function nonnegative(value, label, integer = false) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(number) || number < 0 || (integer && !Number.isSafeInteger(number))) {
    throw new UsageError(`${label} must be a non-negative ${integer ? 'safe integer' : 'number'}`);
  }
  return number;
}

export function parseRunCost(flag, value) {
  if (flag === '--cost-usd' || flag === '--credits-used') return nonnegative(value, flag);
  if (flag === '--cost-source') {
    if (!value.trim() || value.length > 200) throw new UsageError('--cost-source must have 1–200 characters');
    return value.trim();
  }
  try {
    const detail = JSON.parse(value);
    if (detail && typeof detail === 'object' && !Array.isArray(detail)) return detail;
  } catch { /* Report JSON syntax and type errors uniformly. */ }
  throw new UsageError('--cost-detail must be a JSON object');
}

const DEFAULT_DAYS = 30;
const DEFAULT_CAP = 10;
const LINEN_CENTS_PER_DESIGN = 19;
const JUICE_URL = 'https://api.tryjuice.ai/v1/generations?limit=50';
// Planning estimates in USD. Juice lists usage counts without billed USD.
// Defaults budget $10/M prompt tokens, $50/M completion tokens and $0.20/image.
// Adjust for your account via the variables below. See https://tryjuice.ai/platform/docs/generations.
const JUICE_RATES = {
  prompt_usd_per_million: ['EVOKE_JUICE_PROMPT_USD_PER_MILLION', 10],
  completion_usd_per_million: ['EVOKE_JUICE_COMPLETION_USD_PER_MILLION', 50],
  image_usd_each: ['EVOKE_JUICE_IMAGE_USD_EACH', 0.20],
};

const LOG_FIELDS = {
  provider: 'provider', model: 'model', 'cost-usd': 'cost_usd', 'credits-used': 'credits_used',
  'generation-id': 'generation_id', repo: 'repo', 'run-id': 'run_id',
  'prompt-tokens': 'prompt_tokens', 'completion-tokens': 'completion_tokens', images: 'images_generated',
};
const COUNTS = ['prompt_tokens', 'completion_tokens', 'images_generated'];

function optionsFor(action) {
  const options = { json: { type: 'boolean' } };
  if (action === 'log') {
    for (const key of Object.keys(LOG_FIELDS)) options[key] = { type: 'string' };
    options.estimated = { type: 'boolean' };
    options.designs = { type: 'string' };
  } else {
    options['daily-cap'] = { type: 'string' };
    if (action === 'summary') options.days = { type: 'string' };
  }
  return options;
}

export function parseCostArgs([action, ...args]) {
  if (!['log', 'summary', 'sync-juice'].includes(action)) throw new UsageError('usage: evoke cost <log|summary|sync-juice>');
  let values;
  try { ({ values } = parseArgs({ args, options: optionsFor(action) })); }
  catch (err) { throw new UsageError(err.message); }
  const opts = { action, json: values.json };
  if (action === 'log') {
    for (const key of ['provider', 'model']) {
      if (!values[key]?.trim()) throw new UsageError(`evoke cost log needs --${key}`);
    }
    opts.event = { estimated: values.estimated ?? false };
    for (const [flag, field] of Object.entries(LOG_FIELDS)) {
      if (values[flag] === undefined) continue;
      const integer = COUNTS.includes(field);
      opts.event[field] = integer || field === 'cost_usd' || field === 'credits_used'
        ? nonnegative(values[flag], `--${flag}`, integer) : values[flag].trim();
    }
    if (values.designs !== undefined) {
      if (opts.event.provider !== 'linen') throw new UsageError('--designs requires --provider linen');
      const designs = nonnegative(values.designs, '--designs', true);
      opts.event.meta = { designs };
      if (opts.event.cost_usd === undefined) {
        // Multiply exact cents before converting to the Record's USD number.
        opts.event.cost_usd = Number(`${BigInt(designs) * BigInt(LINEN_CENTS_PER_DESIGN)}e-2`);
        opts.event.estimated = true;
        opts.event.meta.usd_per_design = LINEN_CENTS_PER_DESIGN / 100;
      }
    }
    if (opts.event.cost_usd === undefined) throw new UsageError('evoke cost log needs --cost-usd or Linen --designs');
  } else {
    opts.dailyCap = nonnegative(values['daily-cap'] ?? DEFAULT_CAP, '--daily-cap');
    opts.days = nonnegative(values.days ?? DEFAULT_DAYS, '--days', true);
    if (opts.days < 1 || opts.days > 3650) throw new UsageError('--days must be between 1 and 3650');
  }
  return opts;
}

async function logCost(cfg, event) {
  const { data } = await request(cfg, 'POST', '/v1/costs', { json: event });
  return data;
}

async function summary(cfg, { days, dailyCap }) {
  const query = new URLSearchParams({ days, daily_cap_usd: dailyCap });
  const { data } = await request(cfg, 'GET', `/v1/costs/summary?${query}`);
  return data;
}

function juiceEvent(generation, rates) {
  if (typeof generation.id !== 'string' || !generation.id.trim()) throw new Error('TryJuice returned a completed generation without an ID');
  const at = Date.parse(generation.completed_at ?? generation.created_at);
  if (!Number.isFinite(at)) throw new Error('TryJuice returned a completed generation without a valid timestamp');
  const usage = Object.fromEntries(COUNTS.map((field) => {
    const value = generation.usage?.[field];
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`TryJuice returned invalid usage.${field} for a completed generation`);
    return [field, value];
  }));
  const cost = usage.prompt_tokens * rates.prompt_usd_per_million / 1e6
    + usage.completion_tokens * rates.completion_usd_per_million / 1e6
    + usage.images_generated * rates.image_usd_each;
  if (!Number.isFinite(cost)) throw new Error('TryJuice estimate exceeds the supported range');
  return {
    provider: 'tryjuice', model: generation.model || 'unknown', generation_id: generation.id,
    ...usage, cost_usd: cost, estimated: true, created_at: new Date(at).toISOString(),
    meta: { rate_card: rates },
  };
}

export async function syncJuice(cfg, opts, env, fetcher = fetch) {
  const key = env.JUICE_API_KEY?.trim();
  if (!key) throw new UsageError('Set JUICE_API_KEY to a TryJuice API key before running evoke cost sync-juice.');
  if (!cfg.token) throw new UsageError('Set EVOKE_API_TOKEN to write TryJuice usage to the Record.');
  const rates = Object.fromEntries(Object.entries(JUICE_RATES).map(([field, [key, fallback]]) => [field, nonnegative(env[key] ?? fallback, key)]));
  const response = await fetcher(JUICE_URL, {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(cfg.timeoutMs || 30_000),
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`TryJuice list generations returned HTTP ${response.status}`);
  const page = await response.json();
  if (!Array.isArray(page?.data)) throw new Error('TryJuice list generations did not return a data array');
  const events = new Map();
  for (const generation of page.data) {
    if (generation?.status !== 'completed') continue;
    const event = juiceEvent(generation, rates);
    events.set(event.generation_id, event);
  }
  const today = new Date().toISOString().slice(0, 10);
  let totalEstimate = 0;
  let todayEstimate = 0;
  for (const event of events.values()) {
    await logCost(cfg, event);
    totalEstimate += event.cost_usd;
    if (event.created_at.startsWith(today)) todayEstimate += event.cost_usd;
  }
  return {
    ...await summary(cfg, opts),
    synced: events.size, page_has_more: Boolean(page.next_cursor), rate_card: rates,
    total_estimated_usd: Number(totalEstimate.toFixed(12)), today_estimated_usd: Number(todayEstimate.toFixed(12)),
  };
}

const usd = (n) => `$${n.toFixed(2)}`;

export async function runCost(cfg, opts, env, io) {
  const result = opts.action === 'log' ? await logCost(cfg, opts.event)
    : opts.action === 'sync-juice' ? await syncJuice(cfg, opts, env) : await summary(cfg, opts);
  if (opts.json) io.out(`${JSON.stringify(result, null, 2)}\n`);
  else if (opts.action === 'log') io.out(`${result.id}  ${result.provider}  ${usd(result.cost_usd)}${result.estimated ? ' estimated' : ''}\n`);
  else {
    if (opts.action === 'sync-juice') {
      io.out(`TryJuice: ${result.synced} synced · latest page estimate ${usd(result.total_estimated_usd)} · today ${usd(result.today_estimated_usd)}${result.page_has_more ? ' · older pages available' : ''}\n`);
    }
    io.out(`Record: today ${usd(result.today_usd)} (${result.today_count}) · ${result.window_days} days ${usd(result.window_usd)} (${result.window_count}) · all time ${usd(result.all_time_usd)}\n`);
    for (const { provider, cost_usd, count } of result.by_provider) {
      io.out(`  ${provider}  ${usd(cost_usd)} (${count})\n`);
    }
    io.out(`Daily cap ${usd(result.daily_cap_usd)} UTC · ${result.cap_exceeded ? 'exceeded' : 'within cap'}\n`);
  }
  return result.cap_exceeded ? 1 : 0;
}
