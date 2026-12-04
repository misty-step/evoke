// Durable local outbox + sync cursors.
//
// Anything that must reach the cloud Record (run records, blobs, transcript
// chunks) is retried from ~/.local/state/evoke/outbox/ until the edge answers
// 200/201. Writes are atomic (tmp + rename) so a crash never leaves a torn file.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { request } from './api.mjs';

function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, file);
}

export function outboxDir(cfg) {
  const dir = join(cfg.stateDir, 'outbox');
  mkdirSync(join(dir, 'dead'), { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Persist a request for later delivery.
 * @param {object} cfg
 * @param {{ method: string, path: string, json?: unknown, body_b64?: string, headers?: object, then?: object, label?: string }} item
 */
let seq = 0;

export function enqueue(cfg, item) {
  const dir = outboxDir(cfg);
  // Time, then a per-process counter: items queued in the same millisecond
  // keep their order, so a cursor move can never overtake its blob.
  seq = (seq + 1) % 1e6;
  const id = `${Date.now().toString().padStart(15, '0')}-${String(seq).padStart(6, '0')}-${randomBytes(4).toString('hex')}`;
  const file = join(dir, `${id}.json`);
  atomicWrite(file, JSON.stringify({ id, created_at: new Date().toISOString(), attempts: 0, ...item }));
  return { id, file };
}

export function listOutbox(cfg) {
  const dir = outboxDir(cfg);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ file: join(dir, f), ...JSON.parse(readFileSync(join(dir, f), 'utf8')) }));
}

/** Send one outbox item. Resolves to the API response, throws ApiError otherwise. */
export function sendItem(cfg, item) {
  const opts = { headers: item.headers || {} };
  if (item.json !== undefined) opts.json = item.json;
  if (item.body_b64 !== undefined) opts.body = Buffer.from(item.body_b64, 'base64');
  return request(cfg, item.method, item.path, opts);
}

/**
 * Deliver queued items in order. Stops at the first retryable failure (the
 * edge is probably down); permanently rejected items move to outbox/dead/.
 */
export async function flushOutbox(cfg, { send = sendItem } = {}) {
  const result = { sent: 0, dead: 0, pending: 0, errors: [] };
  const items = listOutbox(cfg);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    try {
      const res = await send(cfg, item);
      if (!res.ack) throw new Error(`no ack (HTTP ${res.status})`);
      if (item.then?.type === 'cursor') advanceCursor(cfg, item.then.host, item.then.file, item.then.from, item.then.to, item.then.meta);
      rmSync(item.file, { force: true });
      result.sent += 1;
    } catch (err) {
      result.errors.push({ id: item.id, error: err.message });
      if (err.retryable === false) {
        renameSync(item.file, join(outboxDir(cfg), 'dead', `${item.id}.json`));
        result.dead += 1;
        continue;
      }
      const { file, ...rest } = item;
      atomicWrite(file, JSON.stringify({ ...rest, attempts: (item.attempts || 0) + 1, last_error: err.message }));
      result.pending = items.length - i;
      return result;
    }
  }
  return result;
}

// ---------------------------------------------------------------- cursors

function cursorFile(cfg, host) {
  const dir = join(cfg.stateDir, 'cursors');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `${host.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
}

export function readCursors(cfg, host) {
  try {
    return JSON.parse(readFileSync(cursorFile(cfg, host), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Advance a file cursor from `from` to `to`. Only moves forward, and only if
 * the cursor is still where the acknowledged chunk started (so a stale or
 * duplicate ACK can never skip unshipped bytes).
 */
export function advanceCursor(cfg, host, file, from, to, meta = {}) {
  const all = readCursors(cfg, host);
  const cur = all[file]?.offset ?? 0;
  if (cur !== from || to < from) return false;
  all[file] = { ...meta, offset: to, updated_at: new Date().toISOString() };
  atomicWrite(cursorFile(cfg, host), JSON.stringify(all, null, 2));
  return true;
}

export function resetCursor(cfg, host, file, meta = {}) {
  const all = readCursors(cfg, host);
  all[file] = { ...meta, offset: 0, updated_at: new Date().toISOString() };
  atomicWrite(cursorFile(cfg, host), JSON.stringify(all, null, 2));
}
