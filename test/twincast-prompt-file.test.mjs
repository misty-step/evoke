import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseTwincastArgs, resolvePromptValue } from '../src/duel.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { makeRemote } from './helpers/gitrepo.mjs';
import { startEdge, TEST_SECRETS } from './helpers/edge.mjs';

const REPO = 'acme/example@v1.0';
const BASE = ['--repo', REPO, '--hypothesis', 'A structured brief yields a clearer result', '--vary', 'prompt'];
const STRUCTURED = '# Structured spec\n\n1. Read the failing test.\n2. Fix the smallest thing.\n';
const DUMP = '# High-bitrate dump\n\nEverything we know, unordered: logs, traces, hunches.\n';

let remote;
let edge;
let dir;
before(async () => {
  remote = makeRemote();
  edge = await startEdge();
  dir = mkdtempSync(join(tmpdir(), 'evoke-prompt-'));
  mkdirSync(join(dir, 'prompts'));
  writeFileSync(join(dir, 'prompts', 'structured.md'), STRUCTURED);
  writeFileSync(join(dir, 'prompts', 'dump.md'), DUMP);
  writeFileSync(join(dir, 'prompts', 'notes.txt'), 'plain text prompt\n');
  writeFileSync(join(dir, 'prompts', 'empty.md'), '   \n');
  writeFileSync(join(dir, 'prompts', 'secret.md'), `Use EVOKE_API_TOKEN=${'x'.repeat(24)} to deploy\n`);
});
after(async () => {
  await edge.close();
  rmSync(remote.base, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

const p = (name) => join(dir, 'prompts', name);

test('resolvePromptValue reads @file and bare existing .md/.txt paths, keeps literals literal', () => {
  assert.deepEqual(resolvePromptValue(`@${p('structured.md')}`, 'control'), { prompt: STRUCTURED, file: p('structured.md') });
  assert.deepEqual(resolvePromptValue(p('notes.txt'), 'control'), { prompt: 'plain text prompt\n', file: p('notes.txt') });
  // Inline prompts, including ones that merely look like a filename, stay literal.
  assert.deepEqual(resolvePromptValue('structured-spec', 'control'), { prompt: 'structured-spec', file: null });
  assert.deepEqual(resolvePromptValue('see missing.md', 'control'), { prompt: 'see missing.md', file: null });
  assert.deepEqual(resolvePromptValue(join(dir, 'nope.md'), 'control'), { prompt: join(dir, 'nope.md'), file: null });
  // Directories are not prompt files.
  assert.deepEqual(resolvePromptValue(join(dir, 'prompts'), 'control'), { prompt: join(dir, 'prompts'), file: null });
});

test('@file fails closed when the file is missing, empty, or the path is blank', () => {
  assert.throws(() => resolvePromptValue(`@${join(dir, 'missing.md')}`, 'control'), /--control: --prompt file not found/);
  assert.throws(() => resolvePromptValue(`@${p('empty.md')}`, 'treatment'), /--treatment: --prompt file is empty/);
  assert.throws(() => resolvePromptValue('@', 'control'), /"@" needs a file path/);
});

test('parseTwincastArgs loads @file contents into each arm and records the source paths', () => {
  const opts = parseTwincastArgs([...BASE, '--control', `@${p('structured.md')}`, '--treatment', `@${p('dump.md')}`, '--', './build.sh']);
  assert.equal(opts.control.prompt, STRUCTURED);
  assert.equal(opts.treatment.prompt, DUMP);
  assert.deepEqual(opts.promptFiles, { control: p('structured.md'), treatment: p('dump.md') });
  assert.deepEqual(opts.check, { diff_count: 1, differing: ['prompt'], vary: 'prompt' });

  // key=value and JSON arm specs resolve too; a file and an inline prompt can be mixed.
  const mixed = parseTwincastArgs([...BASE, '--control', `prompt=@${p('structured.md')}`, '--treatment', 'just do it', '--', 'true']);
  assert.equal(mixed.control.prompt, STRUCTURED);
  assert.equal(mixed.treatment.prompt, 'just do it');
  assert.deepEqual(mixed.promptFiles, { control: p('structured.md') });

  // Two files with identical contents are identical arms.
  writeFileSync(p('copy.md'), STRUCTURED);
  assert.throws(() => parseTwincastArgs([...BASE, '--control', `@${p('structured.md')}`, '--treatment', `@${p('copy.md')}`, '--', 'true']), /identical/);

  // A shared --prompt @file applies to both arms when varying something else.
  const shared = parseTwincastArgs(['--repo', REPO, '--hypothesis', 'h', '--vary', 'effort', '--prompt', `@${p('dump.md')}`, '--control', 'low', '--treatment', 'high', '--', 'true']);
  assert.equal(shared.control.prompt, DUMP);
  assert.equal(shared.treatment.prompt, DUMP);
  assert.deepEqual(shared.promptFiles, { control: p('dump.md'), treatment: p('dump.md') });
});

test('evoke twincast --dry-run shows file contents (scrubbed), not filenames', async (t) => {
  const env = isolatedEnv({ EVOKE_GIT_BASE: remote.base });
  t.after(() => rmSync(dirname(env.EVOKE_STATE_DIR), { recursive: true, force: true }));
  const r = await runCli(['twincast', ...BASE, '--control', `@${p('structured.md')}`, '--treatment', `@${p('secret.md')}`, '--dry-run', '--json', '--', './build.sh'], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.equal(r.json.dry_run, true);
  assert.equal(r.json.diff_count, 1);
  assert.equal(r.json.arms.control.prompt, STRUCTURED);
  assert.equal(r.json.arms.treatment.prompt, 'Use EVOKE_API_TOKEN=[REDACTED:env_secret] to deploy\n');
  assert.deepEqual(r.json.prompt_files, { control: p('structured.md'), treatment: p('secret.md') });
  assert.ok(!r.stdout.includes('x'.repeat(24)), 'secret from the prompt file never printed');

  const missing = await runCli(['twincast', ...BASE, '--control', `@${join(dir, 'missing.md')}`, '--treatment', 'inline', '--dry-run', '--json', '--', 'true'], env);
  assert.equal(missing.code, 2);
  assert.match(missing.json.error, /--control: --prompt file not found/);
});

test('a real twincast uploads each file\'s contents as $EVOKE_PROMPT_FILE', async (t) => {
  const env = isolatedEnv({
    EVOKE_GIT_BASE: remote.base, EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN,
    FAKE_BOAT_LOG_URL: edge.url, CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '',
  });
  delete env.VERDICT_URL;
  t.after(() => rmSync(dirname(env.EVOKE_STATE_DIR), { recursive: true, force: true }));
  const r = await runCli(['twincast', ...BASE, '--json', '--control', `@${p('structured.md')}`, '--treatment', `@${p('dump.md')}`, '--', 'cat "$EVOKE_PROMPT_FILE"'], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  const rows = edge.env.DB.query('SELECT output_text, meta_json FROM runs WHERE duel_id = ?', r.json.duel_id)
    .map((row) => ({ output: row.output_text, arm: JSON.parse(row.meta_json).arm }));
  assert.equal(rows.length, 2);
  const byArm = Object.fromEntries(rows.map((row) => [row.arm, row.output]));
  assert.match(byArm.control, /# Structured spec/);
  assert.match(byArm.treatment, /# High-bitrate dump/);
  for (const out of Object.values(byArm)) assert.doesNotMatch(out, /structured\.md|dump\.md/, 'the VM got contents, not a filename');
});
