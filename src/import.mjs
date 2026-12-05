// `evoke import <path> --source <name>`: archive notes, captures, and
// decision logs into the Record.
//
// Walks a file or directory for .md / .txt / .json / .jsonl files, scrubs
// every byte through src/scrub.mjs, uploads the scrubbed document to
// /v1/blobs and indexes its searchable text through /v1/transcripts.
//
// Every identifier is derived from the source name, the relative path, and
// the SHA-256 of the scrubbed content, so re-running an import is a no-op:
// the blob is content-addressed and the transcript insert is
// INSERT OR IGNORE on a deterministic transcript_id.

import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { scrub } from './scrub.mjs';
import { sha256Hex } from './hash.mjs';
import { request } from './api.mjs';
import { enqueue } from './outbox.mjs';
import { extractText, MAX_CONTENT_TEXT } from './sync.mjs';
import { UsageError } from './errors.mjs';

export const IMPORT_EXTENSIONS = Object.freeze(['.md', '.txt', '.json', '.jsonl']);
/** The edge accepts blobs up to 50 MiB; imports are documents, so stay well under. */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn']);
const SOURCE_RE = /^[A-Za-z0-9_.-]{1,48}$/;
const TAG_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
// Matches the edge's validation for host / harness / session_id.
const SESSION_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const MAX_DEPTH = 32;

const CONTENT_TYPES = { '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json', '.jsonl': 'application/x-ndjson' };

export function parseImportArgs(argv) {
  const opts = { path: null, source: null, tags: [], dryRun: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--source') opts.source = val();
    else if (a === '--tag') opts.tags.push(val());
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('-')) throw new UsageError(`unknown flag for evoke import: ${a}`);
    else if (opts.path === null) opts.path = a;
    else throw new UsageError(`unexpected argument for evoke import: ${a}`);
  }
  if (!opts.path || !opts.source) throw new UsageError('usage: evoke import <path> --source <name> [--tag <tag>]... [--dry-run] [--json]');
  if (!SOURCE_RE.test(opts.source)) throw new UsageError('--source must be 1-48 characters of [A-Za-z0-9_.-]');
  for (const tag of opts.tags) if (!TAG_RE.test(tag)) throw new UsageError(`--tag "${tag}" must be 1-64 characters of [A-Za-z0-9_.:-]`);
  opts.tags = [...new Set(opts.tags)].sort();
  return opts;
}

const extOf = (name) => {
  const m = /\.[^.]+$/.exec(name);
  return m ? m[0].toLowerCase() : '';
};

/**
 * List importable files under `path` as { file, rel } sorted by rel.
 * Symlinks are never followed (including a symlinked root); `.git` and
 * friends are skipped. `rel` always uses forward slashes.
 */
export function walkImport(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    throw new UsageError(`cannot read ${path}: ${err.code || err.message}`);
  }
  if (st.isSymbolicLink()) throw new UsageError(`${path} is a symlink; pass the real path`);
  const files = [];
  const ignored = [];
  if (st.isFile()) {
    const root = dirname(path);
    const rel = basename(path);
    if (IMPORT_EXTENSIONS.includes(extOf(rel))) files.push({ file: path, rel });
    else ignored.push({ rel, reason: 'extension' });
    return { root, files, ignored };
  }
  if (!st.isDirectory()) throw new UsageError(`${path} is not a file or directory`);
  const visit = (dir, depth) => {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      const rel = relative(path, p).split(sep).join('/');
      if (e.isSymbolicLink()) ignored.push({ rel, reason: 'symlink' });
      else if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) visit(p, depth + 1);
      } else if (e.isFile()) {
        if (IMPORT_EXTENSIONS.includes(extOf(e.name))) files.push({ file: p, rel });
        else ignored.push({ rel, reason: 'extension' });
      }
    }
  };
  visit(path, 0);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { root: path, files, ignored };
}

/** Binary sniff: a NUL byte in the first 8 KiB, or bytes that are not valid UTF-8. */
export function looksBinary(bytes) {
  if (bytes.subarray(0, 8192).includes(0)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

/** Deterministic, edge-valid session id: import:<source>:<relpath>. */
export async function importSessionId(source, rel) {
  const id = `import:${source}:${rel}`;
  if (SESSION_RE.test(id)) return id;
  // Paths with characters the edge rejects (/, spaces, unicode) or that are
  // too long keep a readable prefix plus a hash of the exact path.
  const hash = (await sha256Hex(rel)).slice(0, 12);
  const safe = rel.replace(/\//g, ':').replace(/[^A-Za-z0-9_.:-]/g, '_');
  const prefix = `import:${source}:`;
  const room = 128 - prefix.length - hash.length - 1;
  return `${prefix}${safe.slice(0, Math.max(0, room))}@${hash}`;
}

/** Human-readable searchable text for one scrubbed document. */
export function searchableText(text, ext) {
  if (ext === '.jsonl') return text.split('\n').map(extractText).filter(Boolean).join('\n\n');
  return text;
}

/** Build the blob + transcript requests for one file (no network). */
export async function buildImport({ source, tags, rel, bytes, host }) {
  const ext = extOf(rel);
  const raw = scrub(bytes.toString('utf8'));
  const blob = Buffer.from(raw.text, 'utf8');
  const contentSha = await sha256Hex(blob);
  const harness = `import:${source}`;
  const sessionId = await importSessionId(source, rel);
  const transcriptId = `tr_${(await sha256Hex(`import:${source}:${rel}:${contentSha}`)).slice(0, 32)}`;
  const header = `[import source=${source} path=${rel}${tags.length ? ` tags=${tags.join(',')}` : ''}]`;
  const body = scrub(`${header}\n${searchableText(raw.text, ext)}`);
  const filename = `${source}-${rel.replace(/\//g, '__')}`;
  return {
    rel,
    sha256: contentSha,
    bytes: blob.length,
    redactions: raw.redactions,
    session_id: sessionId,
    transcript_id: transcriptId,
    items: [
      {
        method: 'POST',
        path: '/v1/blobs',
        body_b64: blob.toString('base64'),
        headers: {
          'content-type': CONTENT_TYPES[ext] || 'text/plain',
          'x-evoke-kind': 'blob',
          'x-evoke-filename': encodeURIComponent(filename.slice(0, 200)),
          'x-evoke-sha256': contentSha,
        },
        label: `import blob ${source}:${rel}`,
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
          seq_start: 0,
          seq_end: blob.length,
          content_text: body.text.slice(0, MAX_CONTENT_TEXT),
          blob_key: `blobs/sha256/${contentSha}`,
          redactions: raw.redactions,
        },
        label: `import transcript ${source}:${rel}`,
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
 * Import one path. Never throws for network trouble: retryable failures go to
 * the outbox, permanent ones are counted as errors.
 */
export async function runImport(cfg, opts, { send = sendDirect } = {}) {
  const { root, files, ignored } = walkImport(opts.path);
  const summary = {
    source: opts.source,
    harness: `import:${opts.source}`,
    tags: opts.tags,
    dry_run: opts.dryRun,
    root: realpathSync(root),
    files_scanned: files.length + ignored.length,
    files_imported: 0,
    files_skipped: 0,
    files_duplicate: 0,
    files_queued: 0,
    files_failed: 0,
    bytes_uploaded: 0,
    redactions: 0,
    skipped: {},
    files: [],
  };
  const skip = (rel, reason) => {
    summary.files_skipped += 1;
    summary.skipped[reason] = (summary.skipped[reason] || 0) + 1;
    summary.files.push({ path: rel, status: 'skipped', reason });
  };
  for (const { rel, reason } of ignored) skip(rel, reason);
  if (!opts.dryRun && !cfg.token && files.length) {
    throw new UsageError('EVOKE_API_TOKEN is not set (env or ~/.config/evoke/evoke.env); use --dry-run to preview');
  }

  for (const { file, rel } of files) {
    let st;
    try {
      st = lstatSync(file);
    } catch {
      skip(rel, 'unreadable');
      continue;
    }
    if (st.size === 0) { skip(rel, 'empty'); continue; }
    if (st.size > MAX_IMPORT_BYTES) { skip(rel, 'too_large'); continue; }
    const bytes = readFileSync(file);
    if (looksBinary(bytes)) { skip(rel, 'binary'); continue; }
    if (!bytes.toString('utf8').trim()) { skip(rel, 'empty'); continue; }

    const doc = await buildImport({ source: opts.source, tags: opts.tags, rel, bytes, host: cfg.host });
    summary.redactions += doc.redactions;
    const entry = { path: rel, sha256: doc.sha256, bytes: doc.bytes, redactions: doc.redactions, session_id: doc.session_id, transcript_id: doc.transcript_id };
    if (opts.dryRun) {
      summary.files_imported += 1;
      summary.bytes_uploaded += doc.bytes;
      summary.files.push({ ...entry, status: 'would_import' });
      continue;
    }
    let sent = 0;
    let duplicate = false;
    try {
      for (const item of doc.items) {
        const res = await send(cfg, item);
        if (!res.ack) throw Object.assign(new Error(`no ack (HTTP ${res.status})`), { retryable: true });
        if (item.path === '/v1/blobs') summary.bytes_uploaded += doc.bytes;
        else duplicate = res.data?.duplicate === true;
        sent += 1;
      }
    } catch (err) {
      if (err.retryable === false) {
        summary.files_failed += 1;
        summary.files.push({ ...entry, status: 'failed', error: scrub(err.message).text });
      } else {
        for (const item of doc.items.slice(sent)) enqueue(cfg, item);
        summary.files_queued += 1;
        summary.files.push({ ...entry, status: 'queued', error: scrub(err.message).text });
      }
      continue;
    }
    if (duplicate) {
      summary.files_duplicate += 1;
      summary.files_skipped += 1;
      summary.skipped.duplicate = (summary.skipped.duplicate || 0) + 1;
      summary.files.push({ ...entry, status: 'duplicate' });
    } else {
      summary.files_imported += 1;
      summary.files.push({ ...entry, status: 'imported' });
    }
  }
  summary.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return summary;
}

/** Exit code: 0 clean, 75 (EX_TEMPFAIL) when work is queued, 1 on permanent failure. */
export function importExitCode(summary) {
  if (summary.files_failed) return 1;
  if (summary.files_queued) return 75;
  return 0;
}
