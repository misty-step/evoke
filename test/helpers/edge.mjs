// Test harness: the real Worker module served over real HTTP, backed by an
// in-memory D1 (node:sqlite with the real migration, FTS5 included) and an
// in-memory R2. The CLI under test talks to it exactly as it would to the edge.

import { createServer } from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../../worker/src/index.mjs';

const MIGRATIONS_DIR = new URL('../../worker/migrations/', import.meta.url);
/** Every migration, applied in order, exactly as `wrangler d1 migrations apply` would. */
export const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

class D1Statement {
  constructor(db, sql, args = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    for (const a of args) if (a === undefined) throw new TypeError('D1_TYPE_ERROR: undefined cannot be bound');
    return new D1Statement(this.db, this.sql, args);
  }
  stmt() {
    return this.db.prepare(this.sql);
  }
  async first(col) {
    const row = this.stmt().get(...this.args);
    if (!row) return null;
    return col ? row[col] : { ...row };
  }
  async all() {
    const results = this.stmt().all(...this.args).map((r) => ({ ...r }));
    return { success: true, results, meta: {} };
  }
  async run() {
    const r = this.stmt().run(...this.args);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async raw({ columnNames = false } = {}) {
    const s = this.stmt();
    let columns;
    let rows;
    if (typeof s.setReturnArrays === 'function' && typeof s.columns === 'function') {
      columns = s.columns().map((c) => c.name);
      s.setReturnArrays(true);
      rows = s.all(...this.args).map((r) => [...r]);
    } else {
      const objs = s.all(...this.args);
      columns = objs.length ? Object.keys(objs[0]) : [];
      rows = objs.map((o) => columns.map((c) => o[c]));
    }
    return columnNames ? [columns, ...rows] : rows;
  }
}

export class D1Stub {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    for (const f of MIGRATIONS) this.db.exec(readFileSync(new URL(f, MIGRATIONS_DIR), 'utf8'));
  }
  prepare(sql) {
    return new D1Statement(this.db, sql);
  }
  async batch(stmts) {
    this.db.exec('BEGIN');
    try {
      const results = stmts.map((statement) => {
        const sql = statement.stmt();
        if (sql.columns().length) {
          return { success: true, results: sql.all(...statement.args).map((row) => ({ ...row })), meta: {} };
        }
        const { changes, lastInsertRowid } = sql.run(...statement.args);
        return { success: true, meta: { changes: Number(changes), last_row_id: Number(lastInsertRowid) } };
      });
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  query(sql, ...args) {
    return this.db.prepare(sql).all(...args).map((r) => ({ ...r }));
  }
}

export class R2Stub {
  constructor() {
    this.objects = new Map();
  }
  async head(key) {
    const o = this.objects.get(key);
    return o ? { key, size: o.bytes.byteLength, httpMetadata: o.httpMetadata } : null;
  }
  async put(key, bytes, opts = {}) {
    this.objects.set(key, { bytes: new Uint8Array(bytes), httpMetadata: opts.httpMetadata || {}, customMetadata: opts.customMetadata || {} });
    return { key };
  }
  async get(key) {
    const o = this.objects.get(key);
    return o ? { body: o.bytes, httpMetadata: o.httpMetadata, size: o.bytes.byteLength } : null;
  }
}

export const TEST_SECRETS = Object.freeze({
  EVOKE_API_TOKEN: 'test-token-not-a-secret',
  GITHUB_WEBHOOK_SECRET: 'gh-hook-test',
  SENTRY_WEBHOOK_SECRET: 'sentry-hook-test',
  SCRY_WEBHOOK_SECRET: 'scry-hook-test',
});

export function makeEnv(overrides = {}) {
  return {
    ENVIRONMENT: 'test',
    SERVICE: 'evoke',
    RELEASE: 'test',
    ...TEST_SECRETS,
    DB: new D1Stub(),
    BLOBS: new R2Stub(),
    ASSETS: {
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/' || path === '/index.html') return new Response('<!doctype html><title>evoke</title>', { headers: { 'content-type': 'text/html' } });
        if (path === '/llms.txt') return new Response('# evoke', { headers: { 'content-type': 'text/plain' } });
        return new Response('not found', { status: 404 });
      },
    },
    ...overrides,
  };
}

/** Call the worker directly. */
export function call(env, method, path, { body, headers = {}, token = env.EVOKE_API_TOKEN } = {}) {
  const h = new Headers(headers);
  if (token) h.set('authorization', `Bearer ${token}`);
  let payload = body;
  if (body && typeof body === 'object' && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)) {
    payload = JSON.stringify(body);
    h.set('content-type', 'application/json');
  }
  return worker.fetch(new Request(`https://evoke.test${path}`, { method, headers: h, body: payload }), env);
}

/**
 * Serve the worker over HTTP on 127.0.0.1. `down` makes every /v1 request
 * fail with 503; `failNext(n)` fails only the next n. `timeline` records
 * every request (and /__log markers from fake boat) in arrival order.
 */
export async function startEdge(env = makeEnv()) {
  const state = { down: false, failBudget: 0, timeline: [] };
  const handle = { env };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__log') {
      state.timeline.push(`boat:${url.searchParams.get('e')}`);
      res.end('ok');
      return;
    }
    state.timeline.push(`${req.method} ${url.pathname}`);
    if (url.pathname.startsWith('/v1/') && (state.down || state.failBudget > 0)) {
      if (state.failBudget > 0) state.failBudget -= 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"injected outage"}');
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const r = await worker.fetch(new Request(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    }), handle.env);
    const out = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(out);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return Object.assign(handle, {
    url: `http://127.0.0.1:${port}`,
    state,
    setDown(v) { state.down = v; },
    failNext(n) { state.failBudget = n; },
    close: () => new Promise((r) => server.close(r)),
  });
}
