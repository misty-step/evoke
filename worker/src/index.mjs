// evoke edge Worker: the cloud Record (D1 + FTS5 + R2), the edge event bus,
// HMAC-verified webhook ingress, cron schedules, and the public site.
//
// The secret scrubber, SQL guard, and crypto helpers are the exact modules
// the CLI uses; Wrangler bundles them from ../../src.

import { scrub, scrubValue, isTextLike } from '../../src/scrub.mjs';
import { checkReadOnlySql } from '../../src/sqlguard.mjs';
import { sha256Hex, timingSafeEqualStr, verifyHmacSha256 } from '../../src/hash.mjs';

const EVIDENCE = new Set(['verified', 'unverified', 'failed', 'none']);
const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TYPE_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const MAX_JSON = 1024 * 1024;
const MAX_BLOB = 50 * 1024 * 1024;
const MAX_SQL_ROWS = 1000;

const CRONS = Object.freeze({
  '30 8 * * *': 'schedule.daily_reflect',
  '0 */6 * * *': 'schedule.agy_canary',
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
    if (k.endsWith('_json') && typeof out[k] === 'string') {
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
       evidence_status, wall_ms, artifact_urls_json, transcript_key, host, duel_id, group_id, output_text, meta_json, redactions, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  ).run();
  const inserted = (res.meta?.changes ?? 0) > 0;
  if (!inserted) {
    // Runs are immutable: a retry is acknowledged, the stored record wins.
    const stored = await env.DB.prepare('SELECT evidence_status FROM runs WHERE run_id = ?').bind(body.run_id).first();
    return json({ ok: true, run_id: body.run_id, ack: true, duplicate: true, evidence_status: stored?.evidence_status ?? null }, 200);
  }
  return json({ ok: true, run_id: body.run_id, ack: true, duplicate: false, evidence_status: evidence, redactions }, 201);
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

async function insertEvent(env, { event_id, source, event_type, repo = null, payload = {} }) {
  const { value } = scrubValue(payload);
  const res = await env.DB.prepare(
    'INSERT OR IGNORE INTO events (event_id, source, event_type, repo, payload_json) VALUES (?, ?, ?, ?, ?)',
  ).bind(event_id, source, event_type, optStr(repo, 200), JSON.stringify(value).slice(0, 256 * 1024)).run();
  const row = await env.DB.prepare('SELECT seq FROM events WHERE event_id = ?').bind(event_id).first();
  return { seq: row?.seq ?? null, duplicate: (res.meta?.changes ?? 0) === 0 };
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
  const { results } = await env.DB.prepare(`SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY seq ASC LIMIT ?`).bind(...args, limit).all();
  const events = results.map(parseRow);
  return json({ events, next_cursor: events.length ? events[events.length - 1].seq : since, has_more: events.length === limit });
}

async function postEvent(request, env) {
  const body = await readJson(request);
  if (!TYPE_RE.test(body.event_type || '')) throw new HttpError(400, 'event_type is required');
  const eventId = body.event_id && ID_RE.test(body.event_id) ? `evoke:${body.event_id}` : `evoke:${crypto.randomUUID()}`;
  const r = await insertEvent(env, { event_id: eventId, source: 'evoke', event_type: body.event_type, repo: body.repo, payload: body.payload || {} });
  return json({ ok: true, ack: true, event_id: eventId, ...r }, r.duplicate ? 200 : 201);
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

// -------------------------------------------------------------- webhooks

const WEBHOOKS = {
  github: {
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
    secret: 'SENTRY_WEBHOOK_SECRET',
    header: 'sentry-hook-signature',
    describe: (req, payload) => ({
      id: req.headers.get('request-id'),
      type: `${req.headers.get('sentry-hook-resource') || 'event'}${payload.action ? `.${payload.action}` : ''}`,
      repo: null,
    }),
  },
  scry: {
    secret: 'SCRY_WEBHOOK_SECRET',
    header: 'x-scry-signature',
    describe: (req, payload) => ({
      id: payload.id ?? payload.delivery_id,
      type: payload.type || payload.event || req.headers.get('x-scry-event') || 'unknown',
      repo: payload.repo || payload.repository || null,
    }),
  },
};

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
  const r = await insertEvent(env, { event_id: eventId, source: name, event_type: type, repo: typeof d.repo === 'string' ? d.repo : null, payload });
  return json({ ok: true, ack: true, event_id: eventId, event_type: type, ...r }, 200);
}

// -------------------------------------------------------------- schedule

async function recordSchedule(event, env) {
  const type = CRONS[event.cron];
  if (!type) return null;
  const at = new Date(event.scheduledTime || Date.now()).toISOString();
  return insertEvent(env, { event_id: `${type}:${at}`, source: 'schedule', event_type: type, payload: { cron: event.cron, scheduled_time: at } });
}

// ---------------------------------------------------------------- router

async function health(env) {
  let d1 = 'ok';
  try {
    await env.DB.prepare('SELECT 1 AS ok').first();
  } catch {
    d1 = 'error';
  }
  return json({ status: d1 === 'ok' ? 'ok' : 'degraded', service: env.SERVICE || 'evoke', environment: env.ENVIRONMENT || 'unknown', release: env.RELEASE || 'dev', d1 }, d1 === 'ok' ? 200 : 503);
}

async function route(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;

  if (pathname === '/healthz') {
    return method === 'GET' || method === 'HEAD' ? health(env) : json({ error: 'method not allowed' }, 405, { allow: 'GET, HEAD' });
  }

  const hook = /^\/v1\/webhooks\/(github|sentry|scry)$/.exec(pathname);
  if (hook) return method === 'POST' ? webhook(hook[1], request, env) : json({ error: 'method not allowed' }, 405, { allow: 'POST' });

  if (pathname === '/v1' || pathname.startsWith('/v1/')) {
    if (!(await authorized(request, env))) return json({ error: 'unauthorized' }, 401, { 'www-authenticate': 'Bearer realm="evoke"' });
    const key = `${method} ${pathname}`;
    if (key === 'POST /v1/runs') return postRun(request, env);
    if (key === 'GET /v1/runs') return listRuns(url, env);
    if (key === 'POST /v1/blobs') return postBlob(request, env);
    if (key === 'POST /v1/transcripts') return postTranscript(request, env);
    if (key === 'POST /v1/sql') return postSql(request, env);
    if (key === 'GET /v1/events') return listEvents(url, env);
    if (key === 'POST /v1/events') return postEvent(request, env);
    let m;
    if (method === 'GET' && (m = /^\/v1\/runs\/([A-Za-z0-9_.:-]{1,128})$/.exec(pathname))) return getRun(m[1], env);
    if (method === 'GET' && (m = /^\/v1\/blobs\/([^/]+)$/.exec(pathname))) return getBlob(m[1], env);
    if (method === 'POST' && (m = /^\/v1\/events\/([^/]+)\/ack$/.exec(pathname))) return ackEvent(decodeURIComponent(m[1]), env);
    return json({ error: 'not found' }, 404);
  }

  if (method !== 'GET' && method !== 'HEAD') return json({ error: 'method not allowed' }, 405, { allow: 'GET, HEAD' });
  return withSiteHeaders(await env.ASSETS.fetch(request));
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) return json({ ok: false, error: err.message }, err.status);
      console.error(JSON.stringify({ level: 'error', msg: 'unhandled', error: scrub(String(err?.stack || err)).text }));
      return json({ ok: false, error: 'internal error' }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(recordSchedule(event, env));
  },
};
