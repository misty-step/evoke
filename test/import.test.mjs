import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { importSessionId, looksBinary, parseImportArgs, runImport, walkImport } from '../src/import.mjs';
import { listOutbox } from '../src/outbox.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { makeEnv, startEdge, TEST_SECRETS } from './helpers/edge.mjs';

const fakeKey = () => `sk-ant-api03-${'Qz7_'.repeat(10)}`;
const GH_TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;

let edge;
let dir;
let notes;
let cfg;

before(async () => { edge = await startEdge(); });
after(async () => { await edge.close(); });
beforeEach(() => {
  edge.env = makeEnv();
  edge.setDown(false);
  edge.failNext(0);
  dir = mkdtempSync(join(tmpdir(), 'evoke-import-'));
  notes = join(dir, 'captures');
  mkdirSync(join(notes, 'decisions', '2026'), { recursive: true });
  mkdirSync(join(notes, '.git'), { recursive: true });
  writeFileSync(join(notes, 'README.md'), '# Captures\n\nThe quarterly reconciler decision lives here.\n');
  writeFileSync(join(notes, 'decisions', '2026', 'adr-007 use sqlite.md'), `# ADR 7\n\nWe chose SQLite. Deploy key: ${fakeKey()}\n`);
  writeFileSync(join(notes, 'decisions', 'log.jsonl'), `${JSON.stringify({ role: 'user', content: 'should we shard the outbox?' })}\n${JSON.stringify({ role: 'assistant', content: `no; token ${GH_TOKEN}` })}\n`);
  writeFileSync(join(notes, 'meta.json'), JSON.stringify({ owner: 'ops', api_key: 'hunter2-hunter2-hunter2' }, null, 2));
  writeFileSync(join(notes, 'todo.txt'), 'buy more flux capacitors\n');
  writeFileSync(join(notes, 'empty.md'), '');
  writeFileSync(join(notes, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]));
  writeFileSync(join(notes, 'fake.md'), Buffer.from([0x23, 0x20, 0x00, 0xff, 0xfe, 0x00]));
  writeFileSync(join(notes, '.git', 'HEAD.md'), 'ref: refs/heads/main\n');
  symlinkSync(join(notes, 'todo.txt'), join(notes, 'link.md'));
  cfg = { url: edge.url, token: TEST_SECRETS.EVOKE_API_TOKEN, host: 'laptop', stateDir: join(dir, 'state'), timeoutMs: 5000 };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const transcripts = () => edge.env.DB.query("SELECT * FROM transcripts WHERE harness = 'import:notes' ORDER BY source_path");
const opts = (extra = {}) => ({ path: notes, source: 'notes', tags: [], dryRun: false, json: true, ...extra });

test('parseImportArgs validates path, source, tags', () => {
  assert.deepEqual(parseImportArgs(['./x', '--source', 'obsidian', '--tag', 'b', '--tag', 'a', '--tag', 'b', '--dry-run']),
    { path: './x', source: 'obsidian', tags: ['a', 'b'], dryRun: true, json: false });
  assert.throws(() => parseImportArgs(['./x']), /usage: evoke import/);
  assert.throws(() => parseImportArgs(['--source', 'x']), /usage: evoke import/);
  assert.throws(() => parseImportArgs(['./x', '--source', 'bad/source']), /--source must be/);
  assert.throws(() => parseImportArgs(['./x', '--source', 'ok', '--tag', 'has space']), /--tag/);
  assert.throws(() => parseImportArgs(['./x', '--source', 'ok', '--frobnicate']), /unknown flag for evoke import/);
  assert.throws(() => parseImportArgs(['./x', 'y', '--source', 'ok']), /unexpected argument/);
});

test('walkImport recurses, skips .git, symlinks and other extensions, and sorts', () => {
  const { files, ignored } = walkImport(notes);
  assert.deepEqual(files.map((f) => f.rel), [
    'README.md', 'decisions/2026/adr-007 use sqlite.md', 'decisions/log.jsonl', 'empty.md', 'fake.md', 'meta.json', 'todo.txt',
  ]);
  assert.deepEqual(ignored.map((f) => `${f.rel}:${f.reason}`).sort(), ['link.md:symlink', 'photo.png:extension']);
  assert.throws(() => walkImport(join(notes, 'link.md')), /symlink/);
  assert.throws(() => walkImport(join(dir, 'missing')), /cannot read/);
});

test('helpers: binary sniffing and edge-valid deterministic session ids', async () => {
  assert.equal(looksBinary(Buffer.from('hello\n')), false);
  assert.equal(looksBinary(Buffer.from([0x68, 0x00])), true);
  assert.equal(looksBinary(Buffer.from([0xc3, 0x28])), true, 'invalid UTF-8');
  assert.equal(await importSessionId('notes', 'README.md'), 'import:notes:README.md');
  const nested = await importSessionId('notes', 'decisions/2026/adr-007 use sqlite.md');
  assert.match(nested, /^import:notes:decisions:2026:adr-007_use_sqlite\.md@[0-9a-f]{12}$/);
  assert.equal(nested, await importSessionId('notes', 'decisions/2026/adr-007 use sqlite.md'), 'deterministic');
  assert.notEqual(await importSessionId('notes', 'a b.md'), await importSessionId('notes', 'a_b.md'), 'sanitising never collides');
  const long = await importSessionId('notes', `${'deep/'.repeat(60)}x.md`);
  assert.ok(long.length <= 128);
  assert.match(long, /^[A-Za-z0-9_.:@-]{1,128}$/);
});

test('directory import scrubs secrets, uploads blobs, indexes FTS, and is idempotent', async () => {
  const s = await runImport(cfg, opts({ tags: ['adr', 'q4'] }));
  assert.equal(s.files_scanned, 9);
  assert.equal(s.files_imported, 5);
  assert.equal(s.files_skipped, 4);
  assert.deepEqual(s.skipped, { symlink: 1, extension: 1, empty: 1, binary: 1 });
  assert.equal(s.files_duplicate, 0);
  assert.equal(s.redactions, 3, 'anthropic key, github token, api_key');
  assert.ok(s.bytes_uploaded > 0);

  const rows = transcripts();
  assert.deepEqual(rows.map((r) => r.source_path), ['README.md', 'decisions/2026/adr-007 use sqlite.md', 'decisions/log.jsonl', 'meta.json', 'todo.txt']);
  for (const row of rows) {
    assert.equal(row.host, 'laptop');
    assert.equal(row.seq_start, 0);
    assert.match(row.session_id, /^import:notes:/);
    assert.match(row.content_text, /^\[import source=notes path=.* tags=adr,q4\]/);
    const blob = edge.env.BLOBS.objects.get(row.blob_key);
    assert.ok(blob, `blob stored for ${row.source_path}`);
    assert.equal(blob.bytes.byteLength, row.seq_end);
  }
  assert.equal(rows[0].session_id, 'import:notes:README.md');
  const everything = JSON.stringify(rows) + [...edge.env.BLOBS.objects.values()].map((o) => new TextDecoder().decode(o.bytes)).join('\n');
  for (const secret of [fakeKey(), GH_TOKEN, 'hunter2-hunter2-hunter2']) assert.ok(!everything.includes(secret), `${secret.slice(0, 6)}… never uploaded`);
  assert.match(rows[1].content_text, /\[REDACTED:anthropic_key\]/);
  assert.match(rows[2].content_text, /user: should we shard the outbox\?/, 'jsonl lines are extracted to readable text');

  const fts = (q) => edge.env.DB.query('SELECT count(*) AS n FROM record_fts WHERE record_fts MATCH ?', q)[0].n;
  assert.equal(fts('reconciler'), 1);
  assert.equal(fts('capacitors'), 1);
  assert.equal(fts('"import:notes"'), 5);

  // Second run: nothing new lands, every file is reported as a duplicate.
  const again = await runImport(cfg, opts({ tags: ['adr', 'q4'] }));
  assert.equal(again.files_imported, 0);
  assert.equal(again.files_duplicate, 5);
  assert.equal(again.files_skipped, 9);
  assert.deepEqual(again.files.filter((f) => f.transcript_id).map((f) => f.transcript_id), s.files.filter((f) => f.transcript_id).map((f) => f.transcript_id));
  assert.equal(transcripts().length, 5);
  assert.equal(edge.env.DB.query('SELECT count(*) AS n FROM record_fts')[0].n, 5);

  // Editing one file imports exactly that new version.
  writeFileSync(join(notes, 'todo.txt'), 'buy more flux capacitors\nand a DeLorean\n');
  const edited = await runImport(cfg, opts());
  assert.equal(edited.files_imported, 1);
  assert.equal(edited.files_duplicate, 4);
  assert.equal(transcripts().length, 6);
});

test('single-file import keys by basename', async () => {
  const s = await runImport(cfg, { ...opts(), path: join(notes, 'todo.txt') });
  assert.deepEqual([s.files_scanned, s.files_imported, s.files_skipped], [1, 1, 0]);
  const [row] = transcripts();
  assert.equal(row.source_path, 'todo.txt');
  assert.equal(row.session_id, 'import:notes:todo.txt');
});

test('dry-run reads and scrubs but sends nothing and needs no token', async () => {
  const s = await runImport({ ...cfg, token: '', url: 'http://127.0.0.1:9' }, opts({ dryRun: true }));
  assert.equal(s.dry_run, true);
  assert.equal(s.files_imported, 5);
  assert.equal(s.redactions, 3);
  assert.ok(s.files.every((f) => ['would_import', 'skipped'].includes(f.status)));
  assert.equal(edge.env.DB.query('SELECT count(*) AS n FROM transcripts')[0].n, 0);
  assert.equal(edge.env.BLOBS.objects.size, 0);
  await assert.rejects(runImport({ ...cfg, token: '' }, opts()), /EVOKE_API_TOKEN is not set/);
});

test('edge outage queues the unsent requests and a later flush is still idempotent', async () => {
  edge.setDown(true);
  const s = await runImport(cfg, { ...opts(), path: join(notes, 'README.md') });
  assert.equal(s.files_queued, 1);
  assert.deepEqual(listOutbox(cfg).map((i) => i.path), ['/v1/blobs', '/v1/transcripts']);
  edge.setDown(false);
  const { flushOutbox } = await import('../src/outbox.mjs');
  assert.equal((await flushOutbox(cfg)).sent, 2);
  const again = await runImport(cfg, { ...opts(), path: join(notes, 'README.md') });
  assert.equal(again.files_duplicate, 1);
  assert.equal(transcripts().length, 1);
});

test('evoke import CLI prints a JSON summary and exits 0', async (t) => {
  const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN, EVOKE_HOST: 'cli-host' });
  t.after(() => rmSync(dirname(env.EVOKE_STATE_DIR), { recursive: true, force: true }));
  const dry = await runCli(['import', notes, '--source', 'notes', '--dry-run', '--json'], env);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.files_imported, 5);
  assert.equal(transcripts().length, 0);
  assert.ok(!dry.stdout.includes(fakeKey()));

  const real = await runCli(['import', notes, '--source', 'notes', '--tag', 'archive'], env);
  assert.equal(real.code, 0, real.stderr);
  assert.deepEqual(
    [real.json.files_scanned, real.json.files_imported, real.json.files_skipped, real.json.redactions],
    [9, 5, 4, 3],
  );
  assert.ok(real.json.bytes_uploaded > 0);
  assert.equal(transcripts()[0].host, 'cli-host');

  const bad = await runCli(['import', notes, '--json'], env);
  assert.equal(bad.code, 2);
  assert.match(bad.json.error, /usage: evoke import/);
});
