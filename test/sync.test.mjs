import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncOnce, extractText, parseSyncArgs, sourcesFor, HOST_PRESETS } from '../src/sync.mjs';
import { readCursors, listOutbox, enqueue, flushOutbox, advanceCursor } from '../src/outbox.mjs';
import { startEdge, makeEnv, TEST_SECRETS } from './helpers/edge.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';

let edge;
let dir;
let cfg;
let root;
let file;
const HOST = 'persephone';
const fakeKey = () => `sk-ant-api03-${'Km8_'.repeat(10)}`;

const line = (role, text) => `${JSON.stringify({ type: role, message: { role, content: [{ type: 'text', text }] } })}\n`;

before(async () => { edge = await startEdge(); });
after(async () => { await edge.close(); });
beforeEach(() => {
  edge.env = makeEnv();
  dir = mkdtempSync(join(tmpdir(), 'evoke-sync-'));
  root = join(dir, 'projects');
  mkdirSync(join(root, 'acme-example'), { recursive: true });
  file = join(root, 'acme-example', 'session-1.jsonl');
  cfg = { url: edge.url, token: TEST_SECRETS.EVOKE_API_TOKEN, stateDir: join(dir, 'state'), timeoutMs: 5000 };
  edge.setDown(false);
  edge.failNext(0);
});

const sources = () => [{ harness: 'claude', root }];
const transcripts = () => edge.env.DB.query('SELECT * FROM transcripts ORDER BY seq_start');
const cursor = () => readCursors(cfg, HOST)[file]?.offset ?? 0;

test('ships complete lines, scrubbed, and advances the cursor only after ACK', async () => {
  const key = fakeKey();
  writeFileSync(file, line('user', `deploy with ${key}`) + line('assistant', 'running the reconciler now'));
  const size = statSync(file).size;
  const s = await syncOnce(cfg, { host: HOST, sources: sources() });
  assert.equal(s.chunks, 1);
  assert.equal(s.bytes, size);
  assert.equal(s.redactions, 1);
  assert.equal(cursor(), size);
  const [t] = transcripts();
  assert.deepEqual([t.host, t.harness, t.session_id, t.source_path, t.seq_start, t.seq_end], [HOST, 'claude', 'session-1', join('acme-example', 'session-1.jsonl'), 0, size]);
  assert.match(t.content_text, /user: deploy with \[REDACTED:anthropic_key\]/);
  assert.match(t.content_text, /assistant: running the reconciler now/);
  const blob = edge.env.BLOBS.objects.get(t.blob_key);
  assert.ok(blob, 'raw chunk stored in R2 under the key the transcript points at');
  assert.equal(new TextDecoder().decode(blob.bytes).includes(key), false);
  assert.equal(edge.env.DB.query("SELECT count(*) AS n FROM record_fts WHERE record_fts MATCH 'reconciler'")[0].n, 1);

  // Nothing new: no requests, no chunks.
  const again = await syncOnce(cfg, { host: HOST, sources: sources() });
  assert.equal(again.chunks, 0);
  assert.equal(transcripts().length, 1);
});

test('partial trailing lines wait; the next chunk starts exactly at the cursor', async () => {
  writeFileSync(file, line('user', 'first'));
  await syncOnce(cfg, { host: HOST, sources: sources() });
  const first = cursor();
  appendFileSync(file, '{"type":"assistant","message":{"content":"half');
  const s = await syncOnce(cfg, { host: HOST, sources: sources() });
  assert.equal(s.chunks, 0, 'incomplete line is not shipped');
  assert.equal(cursor(), first);
  appendFileSync(file, ' done"}}\n');
  await syncOnce(cfg, { host: HOST, sources: sources() });
  const rows = transcripts();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].seq_start, first);
  assert.equal(rows[1].seq_end, statSync(file).size);
  assert.match(rows[1].content_text, /half done/);
});

test('edge failure: cursor holds, chunk is queued once, retry delivers exactly once', async () => {
  writeFileSync(file, line('user', 'one'));
  await syncOnce(cfg, { host: HOST, sources: sources() });
  const acked = cursor();
  appendFileSync(file, line('user', 'two'));

  edge.setDown(true);
  const failed = await syncOnce(cfg, { host: HOST, sources: sources() });
  assert.equal(failed.edge_down, true);
  assert.equal(failed.queued, 2, 'blob + transcript queued');
  assert.equal(cursor(), acked, 'cursor NOT advanced without ACK');
  const queued = listOutbox(cfg);
  assert.equal(queued.length, 2);
  assert.deepEqual(queued[1].then, { type: 'cursor', host: HOST, file, from: acked, to: statSync(file).size, meta: queued[1].then.meta });

  // Still down: the pending file is not re-read, so nothing is queued twice.
  appendFileSync(file, line('user', 'three'));
  const still = await syncOnce(cfg, { host: HOST, sources: sources() });
  assert.equal(still.queued, 0);
  assert.equal(listOutbox(cfg).length, 2);
  assert.equal(listOutbox(cfg)[0].attempts, 1, 'attempt counted');

  edge.setDown(false);
  const ok = await syncOnce(cfg, { host: HOST, sources: sources() });
  assert.equal(ok.outbox.sent, 2);
  assert.equal(listOutbox(cfg).length, 0);
  assert.equal(cursor(), statSync(file).size, 'outbox ACK moved the cursor, then line three shipped');
  const rows = transcripts();
  assert.deepEqual(rows.map((r) => r.content_text), ['user: one', 'user: two', 'user: three']);
  for (let i = 1; i < rows.length; i += 1) assert.equal(rows[i].seq_start, rows[i - 1].seq_end, 'contiguous, no gaps, no overlap');
});

test('partial failure (blob ok, transcript fails) queues only the remainder', async () => {
  writeFileSync(file, line('user', 'alpha'));
  edge.failNext(0);
  // Fail exactly the second request of the chunk.
  let n = 0;
  const send = async (c, item) => {
    n += 1;
    if (n === 2) throw Object.assign(new Error('HTTP 503'), { retryable: true });
    const { sendItem } = await import('../src/outbox.mjs');
    return sendItem(c, item);
  };
  const s = await syncOnce(cfg, { host: HOST, sources: sources() }, { send });
  assert.equal(s.queued, 1);
  assert.equal(cursor(), 0);
  assert.equal(listOutbox(cfg)[0].path, '/v1/transcripts');
  await syncOnce(cfg, { host: HOST, sources: sources() });
  assert.equal(cursor(), statSync(file).size);
  assert.equal(transcripts().length, 1);
});

test('truncated or replaced files restart from offset 0', async () => {
  writeFileSync(file, line('user', 'a long first session line here'));
  await syncOnce(cfg, { host: HOST, sources: sources() });
  writeFileSync(file, line('user', 'new'));
  await syncOnce(cfg, { host: HOST, sources: sources() });
  const rows = transcripts();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].seq_start, 0);
  assert.equal(cursor(), statSync(file).size);
});

test('permanently rejected outbox items move to dead/ and do not block the queue', async () => {
  enqueue(cfg, { method: 'POST', path: '/v1/transcripts', json: { host: '../bad' }, label: 'bad' });
  enqueue(cfg, { method: 'POST', path: '/v1/events', json: { event_type: 'ok.event' }, label: 'good' });
  const r = await flushOutbox(cfg);
  assert.deepEqual([r.sent, r.dead, r.pending], [1, 1, 0]);
  assert.equal(readdirSync(join(cfg.stateDir, 'outbox', 'dead')).length, 1);
});

test('cursor moves only forward from the acknowledged start', () => {
  assert.equal(advanceCursor(cfg, HOST, '/x', 0, 10), true);
  assert.equal(advanceCursor(cfg, HOST, '/x', 0, 20), false, 'stale ACK from an old offset is ignored');
  assert.equal(advanceCursor(cfg, HOST, '/x', 10, 5), false, 'never backwards');
  assert.equal(readCursors(cfg, HOST)['/x'].offset, 10);
});

test('extractText understands Claude, Codex, and plain lines', () => {
  assert.equal(extractText(line('user', 'hi')), 'user: hi');
  assert.equal(extractText(JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } })), 'assistant: done');
  assert.equal(extractText(JSON.stringify({ message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } })), 'assistant: [tool Bash] {"command":"ls"}');
  assert.equal(extractText('not json'), 'not json');
  assert.equal(extractText(JSON.stringify({ type: 'summary' })), '');
});

test('sync args and host presets', () => {
  assert.deepEqual(HOST_PRESETS.serenity, ['claude', 'codex', 'agy']);
  assert.throws(() => parseSyncArgs(['mars']), /usage/);
  assert.throws(() => parseSyncArgs(['serenity', '--bogus']), /unknown flag/);
  const o = parseSyncArgs(['serenity', '--once', '--dir', root, '--harness', 'agy']);
  assert.deepEqual(sourcesFor(o), [{ harness: 'agy', root }]);
});

test('evoke sync persephone --once --dir ships through the CLI', async () => {
  writeFileSync(file, line('user', 'from the cli'));
  const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN });
  const r = await runCli(['sync', 'persephone', '--once', '--dir', root, '--harness', 'claude', '--json'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.chunks, 1);
  assert.equal(transcripts()[0].content_text, 'user: from the cli');
  edge.setDown(true);
  appendFileSync(file, line('user', 'later'));
  const down = await runCli(['sync', 'persephone', '--once', '--dir', root, '--json'], env);
  edge.setDown(false);
  assert.equal(down.code, 75, 'EX_TEMPFAIL when work is queued for retry');
});

after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
