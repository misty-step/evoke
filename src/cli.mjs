// evoke CLI dispatcher. bin/evoke.mjs is a two-line shim around main().

import { loadConfig } from './config.mjs';
import { request } from './api.mjs';
import { checkReadOnlySql } from './sqlguard.mjs';
import { flushOutbox, listOutbox } from './outbox.mjs';
import { executeRun, parsePutArgs, parseRunArgs, putFile } from './run.mjs';
import { parseCouncilArgs, runCouncil, UsageError } from './council.mjs';
import { parseDuelArgs, runDuel } from './duel.mjs';
import { parseSyncArgs, runSync } from './sync.mjs';

export const VERSION = '0.1.0';

const HELP = `evoke ${VERSION} - self-recording execution and a universal cloud Record

Usage:
  evoke run <owner/repo@ref> [--seat <name>] [--skills <a,b>] [--record] [--ttl <sec>] [--dry-run] [--json] -- <cmd...>
  evoke put <file> [--run <id>] [--kind video|screenshot|log|blob] [--json]
  evoke sql "<SELECT ...>" [--json | --table]
  evoke events [--since <cursor>] [--type <type>] [--limit <n>] [--ack <id>] [--json]
  evoke council --question "..." [--chair fable|astra] [--dry-run] [--json]
  evoke duel --repo <owner/repo@ref> --vary <factor> --a <spec> --b <spec> [--judge human|frontier] [--dry-run] [--json]
  evoke sync <persephone|serenity> [--once] [--dir <path>] [--harness <name>]
  evoke outbox [--flush] [--json]

Configuration comes from the environment or ~/.config/evoke/evoke.env:
  EVOKE_URL (default https://evoke.mistystep.io), EVOKE_API_TOKEN, EVOKE_GIT_BASE,
  EVOKE_BOAT_BIN, EVOKE_STATE_DIR, EVOKE_HOST.
`;

const stdio = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };

export function formatTable(columns, rows) {
  if (!columns.length) return '(no columns)\n';
  const cell = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/\s+/g, ' ');
  const clip = (s) => (s.length > 80 ? `${s.slice(0, 79)}…` : s);
  const data = rows.map((r) => columns.map((_, i) => clip(cell(Array.isArray(r) ? r[i] : r[columns[i]]))));
  const widths = columns.map((c, i) => Math.max(c.length, ...data.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(columns), widths.map((w) => '-'.repeat(w)).join('  '), ...data.map(line), `(${rows.length} row${rows.length === 1 ? '' : 's'})`].join('\n') + '\n';
}

function parseSqlArgs(argv) {
  const opts = { query: null, format: 'table' };
  for (const a of argv) {
    if (a === '--json') opts.format = 'json';
    else if (a === '--table') opts.format = 'table';
    else if (a.startsWith('--')) throw new UsageError(`unknown flag for evoke sql: ${a}`);
    else if (opts.query === null) opts.query = a;
    else throw new UsageError('pass the query as one quoted argument');
  }
  if (!opts.query) throw new UsageError('usage: evoke sql "<SELECT ...>" [--json | --table]');
  return opts;
}

function parseEventsArgs(argv) {
  const opts = { since: null, type: null, limit: 50, ack: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--since') opts.since = val();
    else if (a === '--type') opts.type = val();
    else if (a === '--limit') opts.limit = Number(val());
    else if (a === '--ack') opts.ack = val();
    else if (a === '--json') opts.json = true;
    else throw new UsageError(`unknown flag for evoke events: ${a}`);
  }
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 500) throw new UsageError('--limit must be 1-500');
  if (opts.since !== null && !/^\d+$/.test(opts.since)) throw new UsageError('--since must be a numeric cursor');
  return opts;
}

function emitJson(io, value) {
  io.out(`${JSON.stringify(value, null, 2)}\n`);
}

/** Run the CLI; returns the process exit code. */
export async function main(argv, { env = process.env, io = stdio } = {}) {
  const [verb, ...rest] = argv;
  const wantsJson = rest.includes('--json');
  const cfg = loadConfig(env);
  try {
    switch (verb) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(HELP);
        return verb === undefined ? 2 : 0;
      case '--version':
      case 'version':
        io.out(`${VERSION}\n`);
        return 0;
      case 'run': {
        const opts = parseRunArgs(rest);
        const { exitCode, record, ack } = await executeRun(cfg, opts, io);
        if (opts.json || opts.dryRun) emitJson(io, opts.dryRun ? record : { ...record, output_text: undefined, ack: ack?.acked ?? false, queued: ack?.queued ?? null });
        return exitCode;
      }
      case 'put': {
        const opts = parsePutArgs(rest);
        const res = await putFile(cfg, opts);
        if (opts.json) emitJson(io, res);
        else io.out(`${res.sha256}  ${res.bytes} bytes  ${res.acked ? (res.verified ? 'stored (sha256 verified)' : 'stored (sha256 MISMATCH)') : res.queued ? `queued ${res.queued}` : `failed: ${res.error}`}\n`);
        return res.acked && res.verified ? 0 : res.queued ? 75 : 1;
      }
      case 'sql': {
        const opts = parseSqlArgs(rest);
        const guard = checkReadOnlySql(opts.query);
        if (!guard.ok) {
          if (opts.format === 'json') emitJson(io, { ok: false, error: `rejected: ${guard.reason}` });
          else io.err(`evoke sql: rejected (read-only): ${guard.reason}\n`);
          return 2;
        }
        const { data } = await request(cfg, 'POST', '/v1/sql', { json: { sql: guard.sql } });
        if (opts.format === 'json') emitJson(io, data);
        else io.out(formatTable(data.columns, data.rows));
        return 0;
      }
      case 'events': {
        const opts = parseEventsArgs(rest);
        if (opts.ack) {
          const { data } = await request(cfg, 'POST', `/v1/events/${encodeURIComponent(opts.ack)}/ack`, { json: {} });
          if (opts.json) emitJson(io, data);
          else io.out(`acked ${data.event_id} (seq ${data.seq})\n`);
          return 0;
        }
        const q = new URLSearchParams({ limit: String(opts.limit) });
        if (opts.since) q.set('since', opts.since);
        if (opts.type) q.set('type', opts.type);
        const { data } = await request(cfg, 'GET', `/v1/events?${q}`);
        if (opts.json) emitJson(io, data);
        else {
          io.out(formatTable(['seq', 'event_id', 'source', 'event_type', 'repo', 'acked_at', 'created_at'], data.events));
          io.out(`next: evoke events --since ${data.next_cursor}\n`);
        }
        return 0;
      }
      case 'council': {
        const opts = parseCouncilArgs(rest);
        const { exitCode, result } = await runCouncil(cfg, opts, io);
        if (opts.json || opts.dryRun) emitJson(io, result);
        else io.out(`${result.verdict}\n\ncouncil ${result.council_id} recorded=${result.recorded}\n`);
        return exitCode;
      }
      case 'duel': {
        const opts = parseDuelArgs(rest);
        const { exitCode, result } = await runDuel(cfg, opts, io);
        emitJson(io, result);
        return exitCode;
      }
      case 'sync': {
        const opts = parseSyncArgs(rest);
        return await runSync(cfg, opts, io);
      }
      case 'outbox': {
        const flush = rest.includes('--flush');
        const res = flush ? await flushOutbox(cfg) : null;
        const items = listOutbox(cfg).map(({ id, label, attempts, last_error, created_at }) => ({ id, label, attempts, last_error, created_at }));
        if (wantsJson) emitJson(io, { flushed: res, pending: items });
        else io.out(`${res ? `sent ${res.sent}, dead ${res.dead}; ` : ''}${items.length} pending\n${items.map((i) => `  ${i.id}  ${i.label || ''}  attempts=${i.attempts}`).join('\n')}${items.length ? '\n' : ''}`);
        return items.length && flush ? 75 : 0;
      }
      default:
        throw new UsageError(`unknown command "${verb}". Run "evoke help".`);
    }
  } catch (err) {
    const code = err instanceof UsageError || /^(usage|unknown flag|unexpected argument|invalid|missing command|--)/.test(err.message) ? 2 : 1;
    if (wantsJson) emitJson(io, { ok: false, error: err.message, ...(err.details || {}) });
    else io.err(`evoke: ${err.message}\n`);
    return code;
  }
}
