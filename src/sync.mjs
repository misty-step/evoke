// `evoke sync <persephone|serenity>`: incremental transcript shipper.
//
// Reads agent `.jsonl` session transcripts from a byte-offset cursor, scrubs
// every byte through src/scrub.mjs, uploads the scrubbed raw chunk to
// /v1/blobs and an indexed text extract to /v1/transcripts. The cursor only
// moves after both requests are acknowledged with 200/201. On failure the
// unsent requests go to the durable outbox (with the cursor move attached),
// so the next sync retries exactly that chunk and never skips or duplicates.

import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, basename } from 'node:path';
import { scrub } from './scrub.mjs';
import { sha256Hex } from './hash.mjs';
import { request } from './api.mjs';
import { advanceCursor, enqueue, flushOutbox, listOutbox, readCursors, resetCursor } from './outbox.mjs';

export const CHUNK_BYTES = 1024 * 1024;
export const MAX_CONTENT_TEXT = 200 * 1024;

export const HARNESS_DIRS = Object.freeze({
  claude: ['.claude', 'projects'],
  codex: ['.codex', 'sessions'],
  agy: ['.gemini', 'antigravity'],
});

export const HOST_PRESETS = Object.freeze({
  persephone: Object.freeze(['claude', 'codex']),
  serenity: Object.freeze(['claude', 'codex', 'agy']),
});

export function parseSyncArgs(argv) {
  const opts = { host: null, once: false, dir: null, harness: null, json: false, interval: 60 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--once') opts.once = true;
    else if (a === '--dir') opts.dir = argv[++i];
    else if (a === '--harness') opts.harness = argv[++i];
    else if (a === '--interval') opts.interval = Number(argv[++i]);
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('-')) throw new Error(`unknown flag for evoke sync: ${a}`);
    else if (!opts.host) opts.host = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!opts.host || !(opts.host in HOST_PRESETS)) throw new Error(`usage: evoke sync <${Object.keys(HOST_PRESETS).join('|')}> [--once] [--dir <path>] [--harness <name>]`);
  if (opts.dir && !existsSync(opts.dir)) throw new Error(`--dir ${opts.dir} does not exist`);
  if (opts.harness && !/^[a-z0-9_-]{1,32}$/.test(opts.harness)) throw new Error('--harness must be [a-z0-9_-]{1,32}');
  if (!Number.isFinite(opts.interval) || opts.interval < 5) throw new Error('--interval must be >= 5 seconds');
  return opts;
}

/** Source roots for a host: [{ harness, root }]. --dir overrides the preset. */
export function sourcesFor(opts, env = process.env) {
  if (opts.dir) return [{ harness: opts.harness || 'jsonl', root: opts.dir }];
  return HOST_PRESETS[opts.host].map((h) => ({
    harness: h,
    root: env[`EVOKE_SYNC_${h.toUpperCase()}_DIR`] || join(homedir(), ...HARNESS_DIRS[h]),
  })).filter((s) => existsSync(s.root));
}

function listJsonl(root) {
  const out = [];
  const visit = (d, depth) => {
    if (depth > 8) return;
    let ents;
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) visit(p, depth + 1);
      else if (e.isFile() && /\.jsonl$/i.test(e.name)) out.push(p);
    }
  };
  visit(root, 0);
  return out.sort();
}

/** Pull human-readable text out of one transcript JSON line (Claude, Codex, generic). */
export function extractText(line) {
  let obj;
  try { obj = JSON.parse(line); } catch { return line.trim() ? line.trim().slice(0, 2000) : ''; }
  const parts = [];
  const role = obj.message?.role || obj.payload?.role || obj.role || obj.type || '';
  const pushContent = (c) => {
    if (typeof c === 'string') parts.push(c);
    else if (Array.isArray(c)) {
      for (const x of c) {
        if (typeof x === 'string') parts.push(x);
        else if (x?.text) parts.push(x.text);
        else if (x?.type === 'tool_use') parts.push(`[tool ${x.name}] ${JSON.stringify(x.input).slice(0, 500)}`);
        else if (x?.type === 'tool_result') pushContent(x.content);
      }
    }
  };
  if (obj.message?.content !== undefined) pushContent(obj.message.content);
  else if (obj.payload?.content !== undefined) pushContent(obj.payload.content);
  else if (obj.content !== undefined) pushContent(obj.content);
  else if (typeof obj.text === 'string') parts.push(obj.text);
  const text = parts.join('\n').trim();
  return text ? `${role ? `${role}: ` : ''}${text}` : '';
}

function readRange(file, start, length) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Build the two requests for one chunk: scrubbed raw blob + indexed transcript. */
export async function buildChunk({ host, harness, root, file, start, bytes }) {
  const rel = relative(root, file);
  const sessionId = basename(file).replace(/\.jsonl$/i, '');
  const raw = scrub(bytes.toString('utf8'));
  const blob = Buffer.from(raw.text, 'utf8');
  const blobSha = await sha256Hex(blob);
  const text = scrub(raw.text.split('\n').map(extractText).filter(Boolean).join('\n\n'));
  const end = start + bytes.length;
  const transcriptId = `tr_${(await sha256Hex(`${host}:${harness}:${rel}:${start}:${end}`)).slice(0, 32)}`;
  return {
    end,
    redactions: raw.redactions,
    items: [
      {
        method: 'POST',
        path: '/v1/blobs',
        body_b64: blob.toString('base64'),
        headers: { 'content-type': 'application/x-ndjson', 'x-evoke-kind': 'log', 'x-evoke-filename': encodeURIComponent(`${harness}-${sessionId}-${start}-${end}.jsonl`), 'x-evoke-sha256': blobSha },
        label: `blob ${rel}@${start}`,
      },
      {
        method: 'POST',
        path: '/v1/transcripts',
        json: {
          transcript_id: transcriptId,
          host,
          harness,
          session_id: sessionId,
          source_path: rel,
          seq_start: start,
          seq_end: end,
          content_text: text.text.slice(0, MAX_CONTENT_TEXT),
          blob_key: `blobs/sha256/${blobSha}`,
          redactions: raw.redactions,
        },
        label: `transcript ${rel}@${start}`,
      },
    ],
  };
}

async function sendDirect(cfg, item) {
  const opts = { headers: item.headers || {} };
  if (item.json !== undefined) opts.json = item.json;
  if (item.body_b64 !== undefined) opts.body = Buffer.from(item.body_b64, 'base64');
  return request(cfg, item.method, item.path, opts);
}

/**
 * One sync pass. Returns counters; never throws for network trouble.
 * @param {object} cfg loaded config (url, token, stateDir)
 * @param {{ host: string, sources: {harness: string, root: string}[] }} opts
 */
export async function syncOnce(cfg, { host, sources }, { send = sendDirect } = {}) {
  const stats = { host, files: 0, chunks: 0, bytes: 0, redactions: 0, queued: 0, outbox: null, edge_down: false };
  stats.outbox = await flushOutbox(cfg, { send });
  if (stats.outbox.pending > 0) stats.edge_down = true;
  const pendingFiles = new Set(listOutbox(cfg).filter((i) => i.then?.type === 'cursor' && i.then.host === host).map((i) => i.then.file));

  for (const { harness, root } of sources) {
    for (const file of listJsonl(root)) {
      if (stats.edge_down) return stats;
      if (pendingFiles.has(file)) continue;
      let st;
      try { st = lstatSync(file); } catch { continue; }
      const cursors = readCursors(cfg, host);
      let cur = cursors[file];
      const ident = { ino: st.ino, dev: st.dev };
      if (cur && (cur.ino !== st.ino || cur.offset > st.size)) {
        resetCursor(cfg, host, file, ident); // rotated or truncated: start over
        cur = { offset: 0 };
      }
      let offset = cur?.offset ?? 0;
      if (offset >= st.size) continue;
      stats.files += 1;
      while (offset < statSync(file).size) {
        const size = statSync(file).size;
        let bytes = readRange(file, offset, Math.min(CHUNK_BYTES, size - offset));
        const nl = bytes.lastIndexOf(0x0a);
        if (nl === -1) {
          if (bytes.length < CHUNK_BYTES) break; // wait for the line to finish
        } else {
          bytes = bytes.subarray(0, nl + 1);
        }
        const chunk = await buildChunk({ host, harness, root, file, start: offset, bytes });
        let sent = 0;
        try {
          for (const item of chunk.items) {
            const res = await send(cfg, item);
            if (!res.ack) throw new Error(`no ack (HTTP ${res.status})`);
            sent += 1;
          }
        } catch (err) {
          // Queue what did not land; the cursor move rides on the last item.
          const rest = chunk.items.slice(sent);
          rest.forEach((item, i) => enqueue(cfg, i === rest.length - 1 ? { ...item, then: { type: 'cursor', host, file, from: offset, to: chunk.end, meta: ident } } : item));
          stats.queued += rest.length;
          stats.edge_down = true;
          stats.last_error = err.message;
          return stats;
        }
        advanceCursor(cfg, host, file, offset, chunk.end, ident);
        stats.chunks += 1;
        stats.bytes += bytes.length;
        stats.redactions += chunk.redactions;
        offset = chunk.end;
      }
    }
  }
  return stats;
}

export async function runSync(cfg, opts, io) {
  const sources = sourcesFor(opts);
  if (sources.length === 0) io.err(`evoke: no transcript directories found for ${opts.host}\n`);
  const host = opts.host;
  for (;;) {
    const stats = await syncOnce(cfg, { host, sources });
    io.out(opts.json ? `${JSON.stringify(stats)}\n` : `evoke sync ${host}: ${stats.chunks} chunk(s), ${stats.bytes} bytes, ${stats.redactions} redaction(s)${stats.queued ? `, ${stats.queued} queued (${stats.last_error})` : ''}\n`);
    if (opts.once) return stats.edge_down ? 75 : 0; // EX_TEMPFAIL when work is queued
    await new Promise((r) => setTimeout(r, opts.interval * 1000));
  }
}
