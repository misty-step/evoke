import { debitLedger, reapLeases, transitionRun } from './lifecycle.mjs';
// evoke edge Worker: the cloud Record (D1 + FTS5 + R2), the edge event bus,
// HMAC-verified webhook ingress, cron schedules, the Event -> Rule -> Run
// engine, and the public site.
//
// The secret scrubber, SQL guard, crypto helpers, and rule model are the exact
// modules the CLI uses; Wrangler bundles them from ../../src.

import { scrub, scrubValue, isTextLike } from '../../src/scrub.mjs';
import { checkReadOnlySql } from '../../src/sqlguard.mjs';
import { reportError } from './sentry.mjs';
import { parseWatchdogRun, saveWatchdogRun, watchdogStatus } from './watchdog.mjs';
import { sha256Hex, timingSafeEqualStr, verifyHmacSha256 } from '../../src/hash.mjs';
import {
  EVENT_SOURCE_RE, RESERVED_SOURCES, RULE_ID_RE, RULE_SOURCES, RulesError,
  definitionKey, matchRule, rowToRule, validateDocument, validateRule,
} from '../../src/rules.mjs';

const EVIDENCE = new Set(['verified', 'unverified', 'failed', 'none']);
const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TYPE_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const MAX_JSON = 1024 * 1024;
const MAX_BLOB = 50 * 1024 * 1024;
const MAX_SQL_ROWS = 1000;

const CRONS = Object.freeze({
  '30 8 * * *': 'clock.daily_reflect',
  '0 */6 * * *': 'clock.agy_canary',
  '*/15 * * * *': 'clock.live_watchdog',
  '15 9 * * MON': 'clock.weekly_sunset',
});

const SITE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "media-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const BASE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'cross-origin-opener-policy': 'same-origin',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...BASE_HEADERS,
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    },
  });
}

function withSiteHeaders(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(BASE_HEADERS)) out.headers.set(k, v);
  out.headers.set('content-security-policy', SITE_CSP);
  return out;
}

const now = () => new Date().toISOString();

function decodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    throw new HttpError(400, 'malformed path segment');
  }
}

async function readText(request, limit) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > limit) throw new HttpError(413, 'payload too large');
  const buf = await request.arrayBuffer();
  if (buf.byteLength > limit) throw new HttpError(413, 'payload too large');
  return new TextDecoder().decode(buf);
}

async function readJson(request, limit = MAX_JSON) {
  const text = await readText(request, limit);
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch {
    throw new HttpError(400, 'body must be a JSON object');
  }
}

async function authorized(request, env) {
  const expected = env.EVOKE_API_TOKEN;
  if (!expected) throw new HttpError(503, 'EVOKE_API_TOKEN is not configured');
  const header = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  return m ? timingSafeEqualStr(m[1], expected) : false;
}

const optStr = (v, max = 4096) => (v == null || v === '' ? null : String(v).slice(0, max));
const optInt = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : null);

function parseRow(row) {
  const out = { ...row };
  for (const k of Object.keys(out)) {
    if (k.endsWith('_json') && (typeof out[k] === 'string' || out[k] === null)) {
      try { out[k.slice(0, -5)] = JSON.parse(out[k]); } catch { out[k.slice(0, -5)] = null; }
      delete out[k];
    }
  }
  return out;
}

// ------------------------------------------------------------------ runs

async function postRun(request, env) {
  const raw = await readJson(request);
  const { value: body, redactions } = scrubValue(raw);
  if (!ID_RE.test(body.run_id || '')) throw new HttpError(400, 'run_id is required ([A-Za-z0-9_.:-]{1,128})');
  if (body.base_sha != null && !SHA_RE.test(body.base_sha)) throw new HttpError(400, 'base_sha must be a full commit SHA');
  if (body.head_sha != null && !SHA_RE.test(body.head_sha)) throw new HttpError(400, 'head_sha must be a full commit SHA');
  let evidence = body.evidence_status ?? 'none';
  if (!EVIDENCE.has(evidence)) throw new HttpError(400, `evidence_status must be one of ${[...EVIDENCE].join(', ')}`);
  const meta = body.meta && typeof body.meta === 'object' ? { ...body.meta } : {};
  const contextDigest = optStr(body.context_digest ?? meta.context_digest, 128);
  const artifactUrls = Array.isArray(body.artifact_urls) ? body.artifact_urls.map(String).slice(0, 500) : [];

  // "verified" is a claim the Record checks: every artifact must exist here.
  if (evidence === 'verified') {
    const shas = [...new Set(artifactUrls.map((u) => /([0-9a-f]{64})(?:[^0-9a-f]|$)/.exec(u)?.[1]).filter(Boolean))];
    let found = 0;
    if (shas.length) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE sha256 IN (${shas.map(() => '?').join(',')})`).bind(...shas).first();
      found = row?.n ?? 0;
    }
    if (shas.length === 0 || found !== shas.length || shas.length !== artifactUrls.length) {
      evidence = 'unverified';
      meta.evidence_downgraded = `claimed verified but ${found}/${artifactUrls.length} artifacts are in the Record`;
    }
  }

  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO runs (run_id, kind, repo, ref, base_sha, head_sha, command, seat, skill_hashes_json, exit_code,
       evidence_status, wall_ms, artifact_urls_json, transcript_key, host, duel_id, group_id, output_text, meta_json, redactions, created_at,
       cost_usd, credits_used, cost_source, cost_detail_json, context_digest)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    body.run_id,
    optStr(body.kind, 32) || 'run',
    optStr(body.repo, 200),
    optStr(body.ref, 255),
    body.base_sha ?? null,
    body.head_sha ?? null,
    optStr(body.command, 8192),
    optStr(body.seat, 64),
    JSON.stringify(body.skill_hashes && typeof body.skill_hashes === 'object' ? body.skill_hashes : {}),
    optInt(body.exit_code),
    evidence,
    optInt(body.wall_ms),
    JSON.stringify(artifactUrls),
    optStr(body.transcript_key, 200),
    optStr(body.host, 128),
    optStr(body.duel_id, 128),
    optStr(body.group_id, 128),
    optStr(body.output_text, 65_536),
    JSON.stringify(meta),
    redactions,
    optStr(body.created_at, 40) || now(),
    numeric(body.cost_usd, 'cost_usd'),
    numeric(body.credits_used, 'credits_used'),
    boundedText(body.cost_source, 'cost_source', 200),
    objectJson(body.cost_detail, 'cost_detail'),
    contextDigest,
  ).run();
  const inserted = (res.meta?.changes ?? 0) > 0;
  if (!inserted) {
    // Runs are immutable: a retry is acknowledged, the stored record wins.
    const stored = await env.DB.prepare('SELECT evidence_status, context_digest FROM runs WHERE run_id = ?').bind(body.run_id).first();
    return json({ ok: true, run_id: body.run_id, ack: true, duplicate: true, context_digest: stored?.context_digest ?? null, evidence_status: stored?.evidence_status ?? null }, 200);
  }
  return json({ ok: true, run_id: body.run_id, ack: true, duplicate: false, context_digest: contextDigest, evidence_status: evidence, redactions }, 201);
}

async function listRuns(url, env) {
  const limit = Math.min(Math.max(optInt(url.searchParams.get('limit')) || 20, 1), 200);
  const repo = url.searchParams.get('repo');
  const stmt = repo
    ? env.DB.prepare('SELECT * FROM runs WHERE repo = ? ORDER BY created_at DESC LIMIT ?').bind(repo, limit)
    : env.DB.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?').bind(limit);
  const { results } = await stmt.all();
  return json({ runs: results.map(parseRow) });
}

async function getRun(id, env) {
  const row = await env.DB.prepare('SELECT * FROM runs WHERE run_id = ?').bind(id).first();
  return row ? json(parseRow(row)) : json({ error: 'not found' }, 404);
}

// ---------------------------------------------------------- cost telemetry

function numeric(value, field, { required = false, integer = false } = {}) {
  if (value == null && !required) return null;
  if (!Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
    throw new HttpError(400, `${field} must be a non-negative ${integer ? 'safe integer' : 'number'}`);
  }
  return value;
}

function boundedText(value, field, max, required = false) {
  if (value == null && !required) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `${field} must have 1–${max} characters`);
  }
  return value.trim();
}

function objectJson(value, field) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, `${field} must be an object`);
  return JSON.stringify(value);
}

function timestamp(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !/(Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new HttpError(400, `${field} must be an ISO 8601 timestamp with timezone`);
  }
  return new Date(value).toISOString();
}

async function postCost(request, env) {
  const { value: body } = scrubValue(await readJson(request));
  const provider = boundedText(body.provider, 'provider', 100, true);
  const model = boundedText(body.model, 'model', 200, true);
  const generationId = boundedText(body.generation_id, 'generation_id', 255);
  const runId = body.run_id ?? null;
  if (runId !== null && (typeof runId !== 'string' || !ID_RE.test(runId))) throw new HttpError(400, 'invalid run_id');
  if (body.estimated != null && typeof body.estimated !== 'boolean') throw new HttpError(400, 'estimated must be a boolean');
  const id = `cost_${crypto.randomUUID()}`;
  const at = body.created_at == null ? null : timestamp(body.created_at, 'created_at');
  const statement = env.DB.prepare(
    `INSERT INTO cost_events (id, run_id, repo, provider, model, generation_id, prompt_tokens, completion_tokens,
       images_generated, cost_usd, credits_used, estimated, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, generation_id) WHERE generation_id IS NOT NULL DO UPDATE SET
       run_id = COALESCE(excluded.run_id, cost_events.run_id), repo = COALESCE(excluded.repo, cost_events.repo),
       model = excluded.model, prompt_tokens = COALESCE(excluded.prompt_tokens, cost_events.prompt_tokens),
       completion_tokens = COALESCE(excluded.completion_tokens, cost_events.completion_tokens),
       images_generated = COALESCE(excluded.images_generated, cost_events.images_generated),
       cost_usd = CASE WHEN excluded.estimated = 0 OR cost_events.estimated = 1 THEN excluded.cost_usd ELSE cost_events.cost_usd END,
       credits_used = COALESCE(excluded.credits_used, cost_events.credits_used),
       estimated = MIN(excluded.estimated, cost_events.estimated),
       meta_json = CASE WHEN excluded.estimated = 0 OR cost_events.estimated = 1
                        THEN COALESCE(excluded.meta_json, cost_events.meta_json) ELSE cost_events.meta_json END,
       created_at = COALESCE(?, cost_events.created_at)
     RETURNING *`,
  );
  const row = await statement.bind(
    id, runId, boundedText(body.repo, 'repo', 200), provider, model, generationId,
    ...['prompt_tokens', 'completion_tokens', 'images_generated'].map((field) => numeric(body[field], field, { integer: true })),
    numeric(body.cost_usd, 'cost_usd', { required: true }), numeric(body.credits_used, 'credits_used'),
    Number(body.estimated === true), objectJson(body.meta, 'meta'), at ?? now(), at,
  ).first();
  return json({ ok: true, ...parseRow(row), estimated: Boolean(row.estimated) }, row.id === id ? 201 : 200);
}

const DAY_MS = 86_400_000;

async function costSummary(url, env) {
  const days = Number(url.searchParams.get('days') ?? 30);
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new HttpError(400, 'days must be between 1 and 3650');
  const cap = url.searchParams.get('daily_cap_usd') ?? env.DAILY_CAP_USD ?? '10';
  const dailyCap = numeric(String(cap).trim() ? Number(cap) : NaN, 'daily_cap_usd', { required: true });
  const today = new Date(`${now().slice(0, 10)}T00:00:00.000Z`);
  const firstDay = new Date(today.getTime() - (days - 1) * DAY_MS).toISOString();
  const tomorrow = new Date(today.getTime() + DAY_MS).toISOString();
  // A priced run is authoritative for its linked events. An unpriced or missing run
  // leaves each event billable, including events written before their run arrives.
  const aggregates = `ROUND(SUM(cost_usd), 12) AS cost_usd, COUNT(*) AS count,
    SUM(credits_used) AS credits_used, SUM(prompt_tokens) AS prompt_tokens,
    SUM(completion_tokens) AS completion_tokens, SUM(images_generated) AS images_generated`;
  const runUsage = (field) => `COALESCE(u.${field}, CASE
    WHEN json_type(r.cost_detail_json, '$.${field}') = 'integer' AND (r.cost_detail_json ->> '$.${field}') >= 0
    THEN r.cost_detail_json ->> '$.${field}' END)`;
  const row = await env.DB.prepare(`
    WITH linked_usage AS (
      SELECT c.run_id, SUM(c.credits_used) AS credits_used, SUM(c.prompt_tokens) AS prompt_tokens,
        SUM(c.completion_tokens) AS completion_tokens, SUM(c.images_generated) AS images_generated
      FROM cost_events c JOIN runs r ON r.run_id = c.run_id WHERE r.cost_usd IS NOT NULL GROUP BY c.run_id
    ), spend AS (
      SELECT c.id, c.run_id, COALESCE(c.repo, r.repo) AS repo, c.provider, c.model,
        c.generation_id, c.prompt_tokens, c.completion_tokens, c.images_generated,
        c.cost_usd, c.credits_used, c.estimated, c.meta_json, c.created_at, 'event' AS source
      FROM cost_events c LEFT JOIN runs r ON r.run_id = c.run_id WHERE r.cost_usd IS NULL
      UNION ALL
      SELECT r.run_id, r.run_id, r.repo, COALESCE(r.cost_source, 'run'), r.seat, NULL,
        ${runUsage('prompt_tokens')}, ${runUsage('completion_tokens')}, ${runUsage('images_generated')},
        r.cost_usd, COALESCE(r.credits_used, u.credits_used), NULL, r.cost_detail_json, r.created_at, 'run'
      FROM runs r LEFT JOIN linked_usage u ON u.run_id = r.run_id WHERE r.cost_usd IS NOT NULL
    ), window_spend AS (
      SELECT * FROM spend WHERE julianday(created_at) >= julianday(?2) AND julianday(created_at) < julianday(?3)
    ), today AS (
      SELECT cost_usd FROM window_spend WHERE julianday(created_at) >= julianday(?1)
    )
    SELECT
      (SELECT ROUND(TOTAL(cost_usd), 12) FROM today) AS today_usd,
      (SELECT ROUND(TOTAL(cost_usd), 12) FROM window_spend) AS window_usd,
      (SELECT ROUND(TOTAL(cost_usd), 12) FROM spend) AS all_time_usd,
      (SELECT COUNT(*) FROM today) AS today_count,
      (SELECT COUNT(*) FROM window_spend) AS window_count,
      (SELECT json_group_array(json_object('provider', provider, 'cost_usd', cost_usd, 'count', count,
        'credits_used', credits_used, 'prompt_tokens', prompt_tokens, 'completion_tokens', completion_tokens,
        'images_generated', images_generated)) FROM (
        SELECT provider, ${aggregates} FROM window_spend GROUP BY provider ORDER BY cost_usd DESC, provider
      )) AS by_provider,
      (SELECT json_group_array(json_object('repo', repo, 'cost_usd', cost_usd, 'count', count,
        'credits_used', credits_used, 'prompt_tokens', prompt_tokens, 'completion_tokens', completion_tokens,
        'images_generated', images_generated)) FROM (
        SELECT repo, ${aggregates} FROM window_spend GROUP BY repo ORDER BY cost_usd DESC, repo
      )) AS by_repo,
      (SELECT json_group_array(json_object('id', id, 'run_id', run_id, 'repo', repo, 'provider', provider, 'model', model,
        'generation_id', generation_id, 'prompt_tokens', prompt_tokens, 'completion_tokens', completion_tokens,
        'images_generated', images_generated, 'cost_usd', cost_usd, 'credits_used', credits_used,
        'estimated', estimated, 'meta', json(meta_json), 'created_at', created_at, 'source', source)) FROM (
        SELECT * FROM window_spend ORDER BY julianday(created_at) DESC, source, id DESC LIMIT 20
      )) AS recent
  `).bind(today.toISOString(), firstDay, tomorrow).first();
  return json({
    ok: true, window_days: days, ...row, daily_cap_usd: dailyCap, cap_exceeded: row.today_usd > dailyCap,
    by_provider: JSON.parse(row.by_provider), by_repo: JSON.parse(row.by_repo),
    recent: JSON.parse(row.recent).map((record) => ({ ...record, estimated: record.estimated === null ? null : Boolean(record.estimated) })),
  });
}

// ------------------------------------------------------- foundations audits

async function postFoundationsAudit(request, env) {
  const { value: snapshot } = scrubValue(await readJson(request));
  const at = timestamp(snapshot.audited_at, 'audited_at');
  if (snapshot.schema !== 'evoke.foundations.audit/v1' || !Array.isArray(snapshot.foundations)
    || !Array.isArray(snapshot.projects) || snapshot.projects.length === 0 || !snapshot.counts) {
    throw new HttpError(400, 'expected an evoke.foundations.audit/v1 snapshot with foundations, projects and counts');
  }
  const row = await env.DB.prepare('INSERT INTO foundations_audits (audited_at, snapshot_json) VALUES (?, ?) RETURNING seq')
    .bind(at, JSON.stringify({ ...snapshot, audited_at: at })).first();
  return json({ ok: true, audit_id: row.seq, audited_at: at }, 201);
}

async function latestFoundationsAudit(env) {
  const row = await env.DB.prepare('SELECT seq, snapshot_json FROM foundations_audits ORDER BY audited_at DESC, seq DESC LIMIT 1').first();
  if (!row) return json({ ok: false, error: 'no foundations audits recorded' }, 404);
  return json({ ...JSON.parse(row.snapshot_json), ok: true, audit_id: row.seq });
}

// ----------------------------------------------------------------- blobs

async function postBlob(request, env) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BLOB) throw new HttpError(413, 'blob too large');
  let bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BLOB) throw new HttpError(413, 'blob too large');
  if (bytes.byteLength === 0) throw new HttpError(400, 'empty blob');
  const contentType = (request.headers.get('content-type') || 'application/octet-stream').slice(0, 128);
  let filename = null;
  try { filename = optStr(decodeURIComponent(request.headers.get('x-evoke-filename') || ''), 255); } catch { filename = null; }
  const kind = request.headers.get('x-evoke-kind') || 'blob';
  if (!['video', 'screenshot', 'log', 'blob'].includes(kind)) throw new HttpError(400, 'x-evoke-kind must be video|screenshot|log|blob');
  const runId = request.headers.get('x-evoke-run');
  if (runId && !ID_RE.test(runId)) throw new HttpError(400, 'invalid x-evoke-run');
  let redactions = 0;
  if (isTextLike(contentType, filename || '')) {
    const r = scrub(new TextDecoder().decode(bytes));
    redactions = r.redactions;
    if (redactions > 0) bytes = new TextEncoder().encode(r.text);
  }
  const sha256 = await sha256Hex(bytes);
  const r2Key = `blobs/sha256/${sha256}`;
  if (!(await env.BLOBS.head(r2Key))) {
    await env.BLOBS.put(r2Key, bytes, { httpMetadata: { contentType }, customMetadata: { kind, filename: filename || '' } });
  }
  await env.DB.prepare(
    'INSERT OR IGNORE INTO artifacts (sha256, run_id, kind, filename, content_type, bytes, r2_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(sha256, runId || null, kind, filename, contentType, bytes.byteLength, r2Key).run();
  const claimed = request.headers.get('x-evoke-sha256');
  return json({ ok: true, ack: true, sha256, r2_key: r2Key, bytes: bytes.byteLength, redactions, matches_claim: claimed ? claimed === sha256 : null }, 201);
}

async function getBlob(sha, env) {
  if (!/^[0-9a-f]{64}$/.test(sha)) return json({ error: 'invalid sha256' }, 400);
  const obj = await env.BLOBS.get(`blobs/sha256/${sha}`);
  if (!obj) return json({ error: 'not found' }, 404);
  return new Response(obj.body, {
    headers: {
      ...BASE_HEADERS,
      'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'content-security-policy': "default-src 'none'; media-src 'self'; sandbox",
      'cache-control': 'private, max-age=31536000, immutable',
      etag: `"${sha}"`,
    },
  });
}

// ----------------------------------------------------------- transcripts

async function postTranscript(request, env) {
  const body = await readJson(request, 2 * MAX_JSON);
  for (const k of ['host', 'harness', 'session_id']) {
    if (typeof body[k] !== 'string' || !/^[A-Za-z0-9_.:@-]{1,128}$/.test(body[k])) throw new HttpError(400, `${k} is required`);
  }
  const start = optInt(body.seq_start);
  const end = optInt(body.seq_end);
  if (start == null || end == null || start < 0 || end < start) throw new HttpError(400, 'seq_start/seq_end must be byte offsets with seq_end >= seq_start');
  const text = scrub(body.content_text || '');
  const pathScrub = scrub(optStr(body.source_path, 512) || '');
  const id = body.transcript_id && ID_RE.test(body.transcript_id)
    ? body.transcript_id
    : `tr_${(await sha256Hex(`${body.host}:${body.harness}:${body.source_path || body.session_id}:${start}:${end}`)).slice(0, 32)}`;
  const redactions = text.redactions + pathScrub.redactions + (optInt(body.redactions) || 0);
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO transcripts (transcript_id, host, harness, session_id, source_path, seq_start, seq_end, content_text, blob_key, redactions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, body.host, body.harness, body.session_id, pathScrub.text || null, start, end, text.text.slice(0, 256 * 1024), optStr(body.blob_key, 200), redactions).run();
  const inserted = (res.meta?.changes ?? 0) > 0;
  return json({ ok: true, ack: true, transcript_id: id, duplicate: !inserted, redactions: text.redactions }, inserted ? 201 : 200);
}

// ------------------------------------------------------------------- sql

async function postSql(request, env) {
  const body = await readJson(request, 64 * 1024);
  const guard = checkReadOnlySql(body.sql);
  if (!guard.ok) return json({ ok: false, error: `rejected: ${guard.reason}` }, 400);
  let raw;
  try {
    raw = await env.DB.prepare(guard.sql).raw({ columnNames: true });
  } catch (err) {
    return json({ ok: false, error: `query failed: ${String(err.message || err).replace(/^D1_ERROR:\s*/, '').slice(0, 300)}` }, 400);
  }
  const [columns = [], ...rows] = raw;
  const truncated = rows.length > MAX_SQL_ROWS;
  const out = truncated ? rows.slice(0, MAX_SQL_ROWS) : rows;
  return json({ columns, rows: out, row_count: out.length, truncated });
}

// ---------------------------------------------------------------- events

/**
 * Append an event (idempotent by event_id). On first arrival, every matching
 * active rule gets a queued dispatch: Event -> Rule -> Run.
 */
async function insertEvent(env, { event_id, source, event_type, repo = null, payload = {} }) {
  const { value } = scrubValue(payload);
  const storedRepo = optStr(repo, 200);
  const existing = await env.DB.prepare('SELECT seq FROM events WHERE event_id = ?').bind(event_id).first();
  if (existing) return { seq: existing.seq, duplicate: true, dispatches: [] };
  const token = crypto.randomUUID();
  const { dispatches, statements } = await prepareDispatches(env, {
    event_id, source, event_type, repo: storedRepo, payload: value,
  }, token);
  const results = await env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO events (event_id, source, event_type, repo, payload_json, route_token) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(event_id, source, event_type, storedRepo, JSON.stringify(value).slice(0, 256 * 1024), token),
    ...statements,
    env.DB.prepare('SELECT seq FROM events WHERE event_id = ?').bind(event_id),
  ]);
  const duplicate = (results[0].meta?.changes ?? 0) === 0;
  return { seq: results.at(-1).results[0]?.seq ?? null, duplicate, dispatches: duplicate ? [] : dispatches };
}

async function listEvents(url, env) {
  const since = optInt(url.searchParams.get('since')) || 0;
  const limit = Math.min(Math.max(optInt(url.searchParams.get('limit')) || 50, 1), 500);
  const type = url.searchParams.get('type');
  const pending = url.searchParams.get('pending') === '1';
  const where = ['seq > ?'];
  const args = [since];
  if (type) {
    if (!/^[A-Za-z0-9_.:*-]{1,96}$/.test(type)) throw new HttpError(400, 'invalid type filter');
    if (type.endsWith('*')) {
      where.push('event_type LIKE ?');
      args.push(`${type.slice(0, -1).replace(/[%_]/g, (c) => `\\${c}`)}%`);
      where[where.length - 1] += " ESCAPE '\\'";
    } else {
      where.push('event_type = ?');
      args.push(type);
    }
  }
  if (pending) where.push('acked_at IS NULL');
  const { results } = await env.DB.prepare(`SELECT seq, event_id, source, event_type, repo, payload_json, created_at, acked_at FROM events WHERE ${where.join(' AND ')} ORDER BY seq ASC LIMIT ?`).bind(...args, limit).all();
  const events = results.map(parseRow);
  return json({ events, next_cursor: events.length ? events[events.length - 1].seq : since, has_more: events.length === limit });
}

// First-class event emission for any service holding the bearer token
// (mirari, verdict, ...). Webhook and clock sources are reserved: only a
// verified signature or the Worker's own cron can produce them.
async function postEvent(request, env) {
  const body = await readJson(request);
  if (!TYPE_RE.test(body.event_type || '')) throw new HttpError(400, 'event_type is required');
  const source = body.source == null || body.source === '' ? 'evoke' : body.source;
  if (typeof source !== 'string' || !EVENT_SOURCE_RE.test(source)) throw new HttpError(400, 'source must match [a-z][a-z0-9_-]{0,31}');
  if (RESERVED_SOURCES.includes(source)) throw new HttpError(400, `source "${source}" is reserved for signed webhooks and the clock`);
  // repo is stored as owner/repo; an "@ref" suffix (owner/repo@ref specs) is dropped.
  let repo = null;
  if (body.repo != null && body.repo !== '') {
    const m = typeof body.repo === 'string' ? /^([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})(?:@\S{1,255})?$/.exec(body.repo) : null;
    if (!m) throw new HttpError(400, 'repo must be owner/repo');
    repo = m[1];
  }
  if (body.payload != null && (typeof body.payload !== 'object' || Array.isArray(body.payload))) throw new HttpError(400, 'payload must be an object');
  const eventId = body.event_id && ID_RE.test(body.event_id) ? `${source}:${body.event_id}` : `${source}:${crypto.randomUUID()}`;
  const r = await insertEvent(env, { event_id: eventId, source, event_type: body.event_type, repo, payload: body.payload || {} });
  return json({ ok: true, ack: true, event_id: eventId, source, ...r }, r.duplicate ? 200 : 201);
}

async function ackEvent(id, env) {
  const isSeq = /^\d+$/.test(id);
  if (!isSeq && !/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) return json({ error: 'invalid event id' }, 400);
  const col = isSeq ? 'seq' : 'event_id';
  const key = isSeq ? Number(id) : id;
  await env.DB.prepare(`UPDATE events SET acked_at = COALESCE(acked_at, ?) WHERE ${col} = ?`).bind(now(), key).run();
  const row = await env.DB.prepare(`SELECT seq, event_id, acked_at FROM events WHERE ${col} = ?`).bind(key).first();
  if (!row) return json({ error: 'not found' }, 404);
  return json({ ok: true, ack: true, ...row });
}

async function promotionDebt(request, env) {
  const { value: body } = scrubValue(await readJson(request));
  const { repo, commit, stage, reason, resolve } = body ?? {};
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.length > 200
      || typeof commit !== 'string' || !SHA_RE.test(commit) || !['merge', 'deploy'].includes(stage)) {
    throw new HttpError(400, 'promotion debt requires repo, commit, and merge or deploy stage');
  }
  if (resolve != null) {
    if (typeof resolve !== 'string' || !/^debt:[0-9a-f]{64}$/.test(resolve) || reason != null) {
      throw new HttpError(400, 'invalid promotion debt resolution');
    }
    const debt = await env.DB.prepare("SELECT repo, payload_json FROM events WHERE event_id = ? AND event_type = 'debt.opened'")
      .bind(resolve).first();
    if (!debt || debt.repo !== repo || JSON.parse(debt.payload_json).stage !== stage) {
      throw new HttpError(404, 'promotion debt not found for repo and stage');
    }
    await insertEvent(env, { event_id: `${resolve}:resolved`, source: 'mirari', event_type: 'debt.resolved',
      repo, payload: { debt_id: resolve, commit, stage } });
    return json({ debt_id: resolve });
  }

  if (typeof reason !== 'string' || !reason.trim() || reason.length > 1024) {
    throw new HttpError(400, 'break-glass reason must have 1–1024 characters');
  }
  const event_id = `debt:${await sha256Hex(JSON.stringify([repo, commit, stage, reason]))}`;
  const expires_at = new Date(Date.now() + 86_400_000).toISOString();
  await insertEvent(env, { event_id, source: 'mirari', event_type: 'debt.opened', repo,
    payload: { debt_id: event_id, reason, commit, stage, expires_at } });
  const stored = await env.DB.prepare('SELECT payload_json FROM events WHERE event_id = ?').bind(event_id).first();
  const expires = JSON.parse(stored.payload_json).expires_at;
  const resolved = await env.DB.prepare('SELECT seq FROM events WHERE event_id = ?').bind(`${event_id}:resolved`).first();
  if (resolved || Date.parse(expires) <= Date.now()) throw new HttpError(409, 'promotion debt is resolved or expired');
  return json({ debt_id: event_id, expires_at: expires }, 201);
}

// -------------------------------------------------------------- webhooks

// name -> HMAC secret, signature header, the unified event source, and how
// to read the delivery id, type, and repo. event_id keeps the ingress name.
const WEBHOOKS = {
  github: {
    source: 'git',
    secret: 'GITHUB_WEBHOOK_SECRET',
    header: 'x-hub-signature-256',
    describe: (req, payload) => {
      const ev = req.headers.get('x-github-event') || 'unknown';
      return {
        id: req.headers.get('x-github-delivery'),
        type: payload.action ? `${ev}.${payload.action}` : ev,
        repo: payload.repository?.full_name,
      };
    },
  },
  sentry: {
    source: 'sentry',
    secret: 'SENTRY_WEBHOOK_SECRET',
    header: 'sentry-hook-signature',
    describe: (req, payload) => ({
      id: req.headers.get('request-id'),
      type: `${req.headers.get('sentry-hook-resource') || 'event'}${payload.action ? `.${payload.action}` : ''}`,
      repo: null,
    }),
  },
  scry: {
    source: 'feedback',
    secret: 'SCRY_WEBHOOK_SECRET',
    header: 'x-scry-signature',
    describe: (req, payload) => ({
      id: payload.id ?? payload.delivery_id,
      type: payload.type || payload.event || req.headers.get('x-scry-event') || 'unknown',
      repo: payload.repo || payload.repository || null,
    }),
  },
};

function intentPaths(payload) {
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  const paths = new Set();
  for (const commit of [...commits, payload.head_commit]) {
    for (const kind of ['added', 'modified', 'removed']) {
      if (!Array.isArray(commit?.[kind])) continue;
      for (const path of commit[kind]) {
        if (typeof path === 'string' && (path === 'DESIGN.md' || path.startsWith('intent/'))) paths.add(path);
      }
    }
  }
  return [...paths].sort();
}

async function webhook(name, request, env) {
  const hook = WEBHOOKS[name];
  const secret = env[hook.secret];
  if (!secret) return json({ error: `${hook.secret} is not configured` }, 503);
  const body = await readText(request, MAX_JSON);
  if (!(await verifyHmacSha256(secret, body, request.headers.get(hook.header) || ''))) {
    return json({ error: 'invalid signature' }, 401);
  }
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return json({ error: 'body must be JSON' }, 400);
  }
  if (!payload || typeof payload !== 'object') return json({ error: 'body must be a JSON object' }, 400);
  const d = hook.describe(request, payload);
  const type = String(d.type).slice(0, 96);
  if (!TYPE_RE.test(type)) return json({ error: 'invalid event type' }, 400);
  const rawId = d.id != null && /^[A-Za-z0-9_.:-]{1,160}$/.test(String(d.id)) ? String(d.id) : (await sha256Hex(body)).slice(0, 40);
  const eventId = `${name}:${rawId}`;
  const r = await insertEvent(env, { event_id: eventId, source: hook.source, event_type: type, repo: typeof d.repo === 'string' ? d.repo : null, payload });
  let intent;
  if (name === 'github' && type === 'push') {
    const paths = intentPaths(payload);
    if (paths.length) {
      intent = await insertEvent(env, {
        event_id: `mirari:intent:${rawId}`, source: 'mirari', event_type: 'mirari.intent.changed',
        repo: typeof d.repo === 'string' ? d.repo : null,
        payload: { ref: payload.ref, before: payload.before, after: payload.after, deleted: payload.deleted === true, paths },
      });
    }
  }
  return json({ ok: true, ack: true, event_id: eventId, source: hook.source, event_type: type, ...r,
    ...(intent ? { intent } : {}) }, 200);
}

// -------------------------------------------------------------- schedule

async function recordSchedule(event, env) {
  const type = CRONS[event.cron];
  if (!type) return null;
  const at = new Date(event.scheduledTime || Date.now()).toISOString();
  await reapLeases(env.DB, Date.now());
  return insertEvent(env, { event_id: `${type}:${at}`, source: 'clock', event_type: type, payload: { cron: event.cron, scheduled_time: at } });
}

// ----------------------------------------------------------------- rules
//
// rule_versions is append-only (triggers in 0002_rules.sql reject UPDATE and
// DELETE). The effective rule is the highest version per rule_id.

const LATEST_SQL = `SELECT rv.* FROM rule_versions rv
  JOIN (SELECT rule_id, MAX(version) AS v FROM rule_versions GROUP BY rule_id) latest
    ON latest.rule_id = rv.rule_id AND latest.v = rv.version`;

async function latestRules(env, ruleId = null) {
  const stmt = ruleId
    ? env.DB.prepare(`${LATEST_SQL} WHERE rv.rule_id = ?`).bind(ruleId)
    : env.DB.prepare(`${LATEST_SQL} ORDER BY rv.rule_id`);
  const { results } = await stmt.all();
  return new Map(results.map((r) => [r.rule_id, rowToRule(r)]));
}

/** Scrub secrets out of a validated rule's free text (cmd, question, filter values). */
function scrubRule(rule) {
  const { value, redactions } = scrubValue({ filter: rule.filter, action: rule.action });
  return { rule: { ...rule, filter: value.filter, action: value.action }, redactions };
}

/** Decide what applying `rule` on top of `latest` means. */
function planRule(latest, rule) {
  if (!latest) return { change: 'create', from_version: null, version: 1 };
  if (definitionKey(latest) === definitionKey(rule)) return { change: 'unchanged', from_version: latest.version, version: latest.version };
  const change = rule.status === 'disabled' ? (latest.status === 'active' ? 'disable' : 'update') : latest.status === 'disabled' ? 'enable' : 'update';
  return { change, from_version: latest.version, version: latest.version + 1 };
}

function insertVersionStmt(env, rule, version, yamlSha, at) {
  return env.DB.prepare(
    `INSERT INTO rule_versions (rule_id, version, status, source, event_type, repo, filter_json, action_json, yaml_sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(rule.id, version, rule.status, rule.source, rule.event, rule.repo ?? null, JSON.stringify(rule.filter || {}), JSON.stringify(rule.action), yamlSha ?? null, at);
}

/** Append versions atomically (D1 batch is one transaction). A racing writer loses with 409. */
async function appendVersions(env, entries) {
  if (!entries.length) return;
  const at = now();
  try {
    await env.DB.batch(entries.map((e) => insertVersionStmt(env, e.rule, e.version, e.yaml_sha256, at)));
  } catch (err) {
    if (/UNIQUE/i.test(String(err?.message || err))) throw new HttpError(409, 'a rule changed concurrently; re-run to apply on top of the latest version');
    throw err;
  }
}

function asRulesError(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof RulesError) throw new HttpError(400, err.message);
    throw err;
  }
}

const YAML_SHA_RE = /^[0-9a-f]{64}$/;

async function listRules(url, env) {
  const history = url.searchParams.get('history') === '1';
  const source = url.searchParams.get('source');
  const ruleId = url.searchParams.get('rule_id');
  const status = url.searchParams.get('status');
  if (source && !RULE_SOURCES.includes(source)) throw new HttpError(400, `source must be one of ${RULE_SOURCES.join(', ')}`);
  if (ruleId && !RULE_ID_RE.test(ruleId)) throw new HttpError(400, 'invalid rule_id');
  if (status && !['active', 'disabled'].includes(status)) throw new HttpError(400, 'status must be active or disabled');
  const where = [];
  const args = [];
  if (source) { where.push('rv.source = ?'); args.push(source); }
  if (ruleId) { where.push('rv.rule_id = ?'); args.push(ruleId); }
  if (status) { where.push('rv.status = ?'); args.push(status); }
  const cond = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const sql = history
    ? `SELECT rv.* FROM rule_versions rv${cond} ORDER BY rv.rule_id, rv.version`
    : `${LATEST_SQL}${cond} ORDER BY rv.rule_id`;
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  return json({ history, rules: results.map(rowToRule) });
}

async function postRule(request, env) {
  const body = await readJson(request);
  const raw = body.rule && typeof body.rule === 'object' ? body.rule : body;
  const yamlSha = body.yaml_sha256 ?? null;
  if (yamlSha !== null && !YAML_SHA_RE.test(yamlSha)) throw new HttpError(400, 'yaml_sha256 must be a hex SHA-256');
  const { rule, redactions } = scrubRule(asRulesError(() => validateRule(raw, 'rule')));
  const latest = (await latestRules(env, rule.id)).get(rule.id);
  const plan = planRule(latest, rule);
  if (plan.change !== 'unchanged') await appendVersions(env, [{ rule, version: plan.version, yaml_sha256: yamlSha }]);
  return json({ ok: true, rule_id: rule.id, ...plan, redactions }, plan.change === 'unchanged' ? 200 : 201);
}

async function applyRules(request, env) {
  const body = await readJson(request);
  const doc = asRulesError(() => validateDocument({ schema: body.schema, rules: body.rules }));
  const yamlSha = body.yaml_sha256 ?? null;
  if (yamlSha !== null && !YAML_SHA_RE.test(yamlSha)) throw new HttpError(400, 'yaml_sha256 must be a hex SHA-256');
  const prune = body.prune === true;
  const dryRun = body.dry_run === true;
  const latest = await latestRules(env);
  const changes = [];
  const writes = [];
  let redactions = 0;
  for (const validated of doc.rules) {
    const s = scrubRule(validated);
    redactions += s.redactions;
    const plan = planRule(latest.get(s.rule.id), s.rule);
    changes.push({ rule_id: s.rule.id, ...plan });
    if (plan.change !== 'unchanged') writes.push({ rule: s.rule, version: plan.version, yaml_sha256: yamlSha });
  }
  if (prune) {
    const named = new Set(doc.rules.map((r) => r.id));
    for (const [id, cur] of latest) {
      if (named.has(id) || cur.status !== 'active') continue;
      const rule = { ...cur, status: 'disabled' };
      const plan = { change: 'prune', from_version: cur.version, version: cur.version + 1 };
      changes.push({ rule_id: id, ...plan });
      writes.push({ rule, version: plan.version, yaml_sha256: yamlSha });
    }
  }
  if (!dryRun) await appendVersions(env, writes);
  const summary = { create: 0, update: 0, enable: 0, disable: 0, prune: 0, unchanged: 0 };
  for (const c of changes) summary[c.change] += 1;
  return json({ ok: true, dry_run: dryRun, prune, yaml_sha256: yamlSha, appended: dryRun ? 0 : writes.length, summary, changes, redactions }, !dryRun && writes.length ? 201 : 200);
}

async function disableRule(id, env) {
  if (!RULE_ID_RE.test(id)) return json({ error: 'invalid rule_id' }, 400);
  const cur = (await latestRules(env, id)).get(id);
  if (!cur) return json({ error: 'rule not found' }, 404);
  if (cur.status === 'disabled') return json({ ok: true, rule_id: id, change: 'unchanged', from_version: cur.version, version: cur.version }, 200);
  const version = cur.version + 1;
  await appendVersions(env, [{ rule: { ...cur, status: 'disabled' }, version, yaml_sha256: null }]);
  return json({ ok: true, rule_id: id, change: 'disable', from_version: cur.version, version }, 201);
}

/** Event -> Rule: queue one dispatch per matching active rule (idempotent per event and rule version). */
async function prepareDispatches(env, event, token) {
  const { results } = await env.DB.prepare(`${LATEST_SQL} WHERE rv.status = 'active' AND rv.source IN (?, '*') ORDER BY rv.rule_id`)
    .bind(event.source).all();
  const matched = results.map(rowToRule).filter((rule) => matchRule(rule, event));
  const at = now();
  const dispatches = [];
  const statements = [];
  for (const rule of matched) {
    const dispatchId = `dsp_${(await sha256Hex(JSON.stringify([event.event_id, rule.id, rule.version]))).slice(0, 32)}`;
    dispatches.push({ dispatch_id: dispatchId, rule_id: rule.id, rule_version: rule.version, action: rule.action.kind });
    statements.push(env.DB.prepare(
      `INSERT OR IGNORE INTO rule_dispatches (dispatch_id, event_seq, rule_id, rule_version, run_id, status, created_at)
       SELECT ?, seq, ?, ?, NULL, 'queued', ? FROM events WHERE event_id = ? AND route_token = ?`,
    ).bind(dispatchId, rule.id, rule.version, at, event.event_id, token));
  }
  return { dispatches, statements };
}

async function listDispatches(url, env) {
  const limit = Math.min(Math.max(optInt(url.searchParams.get('limit')) || 50, 1), 500);
  const since = optInt(url.searchParams.get('since')) || 0;
  const where = ['d.event_seq > ?'];
  const args = [since];
  const status = url.searchParams.get('status');
  const ruleId = url.searchParams.get('rule_id');
  if (status) {
    if (!/^[a-z_]{1,32}$/.test(status)) throw new HttpError(400, 'invalid status');
    where.push('d.status = ?');
    args.push(status);
  }
  if (ruleId) {
    if (!RULE_ID_RE.test(ruleId)) throw new HttpError(400, 'invalid rule_id');
    where.push('d.rule_id = ?');
    args.push(ruleId);
  }
  const { results } = await env.DB.prepare(
    `SELECT d.dispatch_id, d.event_seq, e.event_id, e.source, e.event_type, e.repo, d.rule_id, d.rule_version,
            rv.action_json, e.payload_json, d.run_id, d.status, d.created_at
       FROM rule_dispatches d
       LEFT JOIN events e ON e.seq = d.event_seq
       LEFT JOIN rule_versions rv ON rv.rule_id = d.rule_id AND rv.version = d.rule_version
      WHERE ${where.join(' AND ')}
      ORDER BY d.event_seq ASC, d.rule_id ASC LIMIT ?`,
  ).bind(...args, limit).all();
  const dispatches = results.map(parseRow);
  return json({ dispatches, next_cursor: dispatches.length ? dispatches[dispatches.length - 1].event_seq : since });
}

// ---------------------------------------------------------------- router

async function health(env) {
  let d1 = 'ok';
  try {
    await env.DB.prepare('SELECT 1 AS ok').first();
  } catch {
    d1 = 'error';
  }
  return json({ status: d1 === 'ok' ? 'ok' : 'degraded', service: 'evoke', environment: env.ENVIRONMENT || 'unknown', release: env.RELEASE || 'dev', d1 }, d1 === 'ok' ? 200 : 503);
}

async function postWatchdogRun(request, env) {
  const body = await readJson(request);
  let run;
  try {
    run = parseWatchdogRun(body);
  } catch (error) {
    throw new HttpError(400, error.message);
  }
  const saved = await saveWatchdogRun(env.DB, run);
  if (!saved) throw new HttpError(409, 'watchdog run ID already used for a different tick');
  return json(saved.payload, saved.created ? 201 : 200);
}

async function route(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;

  if (pathname === '/healthz' || pathname === '/api/health') {
    return method === 'GET' || method === 'HEAD' ? health(env) : json({ error: 'method not allowed' }, 405, { allow: 'GET, HEAD' });
  }

  const hook = /^\/v1\/webhooks\/(github|sentry|scry)$/.exec(pathname);
  if (hook) return method === 'POST' ? webhook(hook[1], request, env) : json({ error: 'method not allowed' }, 405, { allow: 'POST' });

  if (pathname === '/v1' || pathname.startsWith('/v1/')) {
    if (!(await authorized(request, env))) return json({ error: 'unauthorized' }, 401, { 'www-authenticate': 'Bearer realm="evoke"' });
    const key = `${method} ${pathname}`;
    if (key === 'POST /v1/costs') return postCost(request, env);
    if (key === 'GET /v1/costs/summary') return costSummary(url, env);
    if (key === 'POST /v1/foundations/audits') return postFoundationsAudit(request, env);
    if (key === 'GET /v1/foundations/latest') return latestFoundationsAudit(env);
    if (key === 'POST /v1/watchdog/runs') return postWatchdogRun(request, env);
    if (key === 'GET /v1/watchdog/status') return json(await watchdogStatus(env.DB));
    if (key === 'POST /v1/promotion-debts') return promotionDebt(request, env);
    if (key === 'POST /v1/run-lifecycle') {
      const result = await transitionRun(env.DB, await readJson(request) ?? {});
      return result ? json(result) : json({ error: 'invalid lifecycle action' }, 400);
    }
    const ledger = /^\/v1\/run-lifecycle\/([A-Za-z0-9_.:-]{1,128})\/debits$/.exec(pathname);
    if (method === 'GET' && ledger) return json(await debitLedger(env.DB, ledger[1]));
    if (key === 'POST /v1/runs') return postRun(request, env);
    if (key === 'GET /v1/runs') return listRuns(url, env);
    if (key === 'POST /v1/blobs') return postBlob(request, env);
    if (key === 'POST /v1/transcripts') return postTranscript(request, env);
    if (key === 'POST /v1/sql') return postSql(request, env);
    if (key === 'GET /v1/events') return listEvents(url, env);
    if (key === 'POST /v1/events') return postEvent(request, env);
    if (key === 'GET /v1/rules') return listRules(url, env);
    if (key === 'POST /v1/rules') return postRule(request, env);
    if (key === 'POST /v1/rules/apply') return applyRules(request, env);
    if (key === 'GET /v1/dispatches') return listDispatches(url, env);
    let m;
    if (method === 'GET' && (m = /^\/v1\/runs\/([A-Za-z0-9_.:-]{1,128})$/.exec(pathname))) return getRun(m[1], env);
    if (method === 'GET' && (m = /^\/v1\/blobs\/([^/]+)$/.exec(pathname))) return getBlob(m[1], env);
    if (method === 'POST' && (m = /^\/v1\/events\/([^/]+)\/ack$/.exec(pathname))) return ackEvent(decodeSegment(m[1]), env);
    if (method === 'POST' && (m = /^\/v1\/rules\/([^/]+)\/disable$/.exec(pathname))) return disableRule(decodeSegment(m[1]), env);
    return json({ error: 'not found' }, 404);
  }

  if (method !== 'GET' && method !== 'HEAD') return json({ error: 'method not allowed' }, 405, { allow: 'GET, HEAD' });
  // Browsers probe /favicon.ico regardless of <link rel="icon">; point them at the SVG mark.
  if (pathname === '/favicon.ico') {
    return withSiteHeaders(new Response(null, { status: 301, headers: { location: '/logo-mark.svg', 'cache-control': 'public, max-age=86400' } }));
  }
  return withSiteHeaders(await env.ASSETS.fetch(request));
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) return json({ ok: false, error: err.message }, err.status);
      console.error(JSON.stringify({ level: 'error', msg: 'unhandled', error: scrub(String(err?.stack || err)).text }));
      if (env.SENTRY_DSN && ctx) ctx.waitUntil(reportError(env, err));
      return json({ ok: false, error: 'internal error' }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(recordSchedule(event, env));
  },
};
