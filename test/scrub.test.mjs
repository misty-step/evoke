import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scrub, scrubValue, isTextLike } from '../src/scrub.mjs';
import { checkReadOnlySql } from '../src/sqlguard.mjs';

// Fixtures are assembled at runtime so no token-shaped literal is committed.
const rep = (c, n) => c.repeat(n);
const FAKE = {
  ghp: `ghp_${rep('A1', 18)}`,
  gho: `gho_${rep('b2', 18)}`,
  ghu: `ghu_${rep('C3', 18)}`,
  ghs: `ghs_${rep('d4', 18)}`,
  pat: `github_pat_${rep('11AB', 6)}_${rep('xY9', 20)}`,
  anthropic: `sk-ant-api03-${rep('Zz9_', 12)}`,
  openai: `sk-proj-${rep('Qw3', 16)}`,
  openaiLegacy: `sk-${rep('T5', 24)}`,
  stripeSk: `sk_live_${rep('Sx7', 10)}`,
  stripeRk: `rk_live_${rep('Rk2', 10)}`,
  slack: `xoxb-${'1234567890'}-${rep('aB', 12)}`,
  aws: `AKIA${rep('QX7Z', 4)}`,
  cfPrefixed: `cfat_${rep('Cf9x', 10)}`,
  cfClassic: rep('aB3d', 10),
  jwt: `eyJ${rep('hbGciOi', 3)}.eyJ${rep('zdWIiOi', 3)}.${rep('SflKxw', 4)}`,
};

test('redacts every GitHub token family', () => {
  for (const k of ['ghp', 'gho', 'ghu', 'ghs', 'pat']) {
    const r = scrub(`use ${FAKE[k]} now`);
    assert.equal(r.text.includes(FAKE[k]), false, k);
    assert.equal(r.redactions, 1, k);
    assert.equal(r.kinds.github_token, 1, k);
  }
});

test('redacts Anthropic, OpenAI, Stripe, Slack, AWS, Cloudflare, JWT', () => {
  const cases = [
    ['anthropic', 'anthropic_key'],
    ['openai', 'openai_key'],
    ['openaiLegacy', 'openai_key'],
    ['stripeSk', 'stripe_key'],
    ['stripeRk', 'stripe_key'],
    ['slack', 'slack_token'],
    ['aws', 'aws_access_key'],
    ['cfPrefixed', 'cloudflare_token'],
    ['jwt', 'jwt'],
  ];
  for (const [k, kind] of cases) {
    const r = scrub(`value: ${FAKE[k]} end`);
    assert.equal(r.text, `value: [REDACTED:${kind}] end`, k);
    assert.equal(r.redactions, 1, k);
  }
  // Anthropic keys must not be double counted as OpenAI keys.
  assert.deepEqual(scrub(FAKE.anthropic).kinds, { anthropic_key: 1 });
});

test('redacts classic Cloudflare tokens only with Cloudflare context', () => {
  const r = scrub(`wrangler login --api-token ${FAKE.cfClassic}`);
  assert.equal(r.text.includes(FAKE.cfClassic), false);
  assert.equal(r.kinds.cloudflare_token, 1);
  // The same shape without context is left alone (it could be a hash or id).
  assert.equal(scrub(`build id ${FAKE.cfClassic}`).redactions, 0);
});

test('redacts PEM private keys, including truncated and JSON-escaped blocks', () => {
  const body = `${rep('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 3)}\n${rep('Zm9vYmFy', 8)}`;
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
  const r = scrub(`before\n${pem}\nafter`);
  assert.equal(r.text, 'before\n[REDACTED:pem_private_key]\nafter');
  assert.equal(r.redactions, 1);

  const escaped = JSON.stringify({ key: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----` });
  const e = scrub(escaped);
  assert.equal(e.text.includes('MIIEvQ'), false);
  assert.equal(e.redactions, 1);

  const truncated = scrub(`-----BEGIN OPENSSH PRIVATE KEY-----\n${body}`);
  assert.equal(truncated.text, '[REDACTED:pem_private_key]');
  assert.equal(truncated.redactions, 1);

  // Public keys and certificates are not secrets.
  assert.equal(scrub(`-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`).redactions, 0);
});

test('redacts Authorization headers and bare Bearer tokens', () => {
  const a = scrub('curl -H "Authorization: Bearer abc.DEF-123_456~xyz" https://api.example.com');
  assert.equal(a.text, 'curl -H "Authorization: Bearer [REDACTED:authorization_header]" https://api.example.com');
  assert.equal(a.redactions, 1);
  const b = scrub('authorization: token 0123456789abcdef');
  assert.equal(b.text, 'authorization: token [REDACTED:authorization_header]');
  const c = scrub(`{"headers":{"Authorization":"Basic dXNlcjpwYXNzd29yZA=="}}`);
  assert.equal(c.text.includes('dXNlcjpwYXNzd29yZA'), false);
  assert.equal(c.redactions, 1);
  const d = scrub('sent Bearer abcdefghijklmnop to upstream');
  assert.equal(d.text, 'sent Bearer [REDACTED:bearer_token] to upstream');
});

test('redacts basic-auth URL credentials but keeps the host', () => {
  const r = scrub('git clone https://deploy:hunter2@git.example.com/acme/example.git');
  assert.equal(r.text, 'git clone https://[REDACTED:url_credentials]@git.example.com/acme/example.git');
  assert.equal(r.redactions, 1);
  assert.equal(scrub('postgres://app:s3cr3t@db.internal:5432/app').text, 'postgres://[REDACTED:url_credentials]@db.internal:5432/app');
  // A user without a password, or an email address, is not a credential.
  assert.equal(scrub('ssh://git@example.com/repo and ops@example.com').redactions, 0);
});

test('redacts KEY=VALUE lines for *_TOKEN, *_SECRET, *_KEY, *_PASSWORD', () => {
  const input = [
    'GITHUB_TOKEN=plainvalue123',
    'export STRIPE_SECRET="quoted value"',
    "DB_PASSWORD='single'",
    'OPENAI_API_KEY=abc123',
    'AWS_SECRET_ACCESS_KEY = spaced/value+1',
    'PATH=/usr/bin',
    'NODE_ENV=production',
  ].join('\n');
  const r = scrub(input);
  assert.equal(r.text, [
    'GITHUB_TOKEN=[REDACTED:env_secret]',
    'export STRIPE_SECRET="[REDACTED:env_secret]"',
    "DB_PASSWORD='[REDACTED:env_secret]'",
    'OPENAI_API_KEY=[REDACTED:env_secret]',
    'AWS_SECRET_ACCESS_KEY = [REDACTED:env_secret]',
    'PATH=/usr/bin',
    'NODE_ENV=production',
  ].join('\n'));
  assert.equal(r.redactions, 5);
  assert.equal(r.kinds.env_secret, 5);
});

test('a token inside an env assignment is counted exactly once', () => {
  const r = scrub(`GH_TOKEN=${FAKE.ghp}`);
  assert.equal(r.text, 'GH_TOKEN=[REDACTED:env_secret]');
  assert.equal(r.redactions, 1);
});

test('variable references and placeholders are not treated as secrets', () => {
  for (const s of ['API_TOKEN=$API_TOKEN', 'API_TOKEN=${API_TOKEN}', 'API_TOKEN=<your token>', 'API_TOKEN=', 'MY_SECRET={{ secret }}']) {
    assert.equal(scrub(s).redactions, 0, s);
  }
});

test('clean text passes through byte-identical with zero redactions', () => {
  const clean = [
    'npm test -- --reporter spec',
    'commit 3f2a9c1 fixed sk- prefix parsing in skim.js',
    'The monkey=banana token count is 42; key ideas follow.',
    'https://github.com/acme/example/pull/12',
    readFileSync(new URL('../src/sqlguard.mjs', import.meta.url), 'utf8'),
  ];
  for (const t of clean) {
    const r = scrub(t);
    assert.equal(r.text, t);
    assert.equal(r.redactions, 0);
    assert.deepEqual(r.kinds, {});
  }
  assert.deepEqual(scrub(null), { text: '', redactions: 0, kinds: {} });
});

test('scrubbing is deterministic and idempotent', () => {
  const input = `a ${FAKE.ghp} b ${FAKE.aws} c GITHUB_TOKEN=xyz`;
  const once = scrub(input);
  assert.deepEqual(scrub(input), once);
  const twice = scrub(once.text);
  assert.equal(twice.text, once.text);
  assert.equal(twice.redactions, 0);
});

test('counts multiple spans of mixed kinds exactly', () => {
  const r = scrub(`${FAKE.ghp} ${FAKE.ghp} ${FAKE.slack}\nAuthorization: Bearer abcdefghijklmnopq\nhttps://u:p@x.example`);
  assert.equal(r.redactions, 5);
  assert.deepEqual(r.kinds, { github_token: 2, slack_token: 1, authorization_header: 1, url_credentials: 1 });
});

test('scrubValue deep-scrubs objects and blanks sensitive keys', () => {
  const { value, redactions } = scrubValue({
    run: { output: `leaked ${FAKE.ghp}`, list: [FAKE.aws, 'ok'] },
    api_key: 'opaque-value',
    password: 'hunter2',
    count: 3,
    nested: { token: '$TOKEN' },
  });
  assert.equal(value.run.output, 'leaked [REDACTED:github_token]');
  assert.deepEqual(value.run.list, ['[REDACTED:aws_access_key]', 'ok']);
  assert.equal(value.api_key, '[REDACTED:env_secret]');
  assert.equal(value.password, '[REDACTED:env_secret]');
  assert.equal(value.count, 3);
  assert.equal(value.nested.token, '$TOKEN');
  assert.equal(redactions, 4);
});

test('isTextLike classifies content types and filenames', () => {
  assert.equal(isTextLike('text/plain'), true);
  assert.equal(isTextLike('application/x-ndjson'), true);
  assert.equal(isTextLike('application/octet-stream', 'run.log'), true);
  assert.equal(isTextLike('video/mp4', 'walkthrough.mp4'), false);
  assert.equal(isTextLike('image/png', 'shot.png'), false);
});

test('read-only SQL guard accepts only SELECT shapes', () => {
  const ok = [
    'SELECT * FROM runs',
    'select run_id from runs where repo = \'acme/example\';',
    'WITH r AS (SELECT * FROM runs) SELECT count(*) FROM r',
    'EXPLAIN QUERY PLAN SELECT * FROM runs WHERE repo = ?',
    "SELECT replace(command, 'npm', 'pnpm') FROM runs",
    'SELECT CASE WHEN exit_code = 0 THEN 1 ELSE 0 END FROM runs',
    "SELECT * FROM record_fts WHERE record_fts MATCH 'delete OR drop'",
    "SELECT ';' AS semi, 'DROP TABLE x' AS text -- trailing; comment",
  ];
  for (const q of ok) assert.equal(checkReadOnlySql(q).ok, true, q);
  const bad = [
    'DELETE FROM runs',
    'DROP TABLE runs',
    'INSERT INTO runs (run_id) VALUES (1)',
    'UPDATE runs SET exit_code = 0',
    'ALTER TABLE runs ADD COLUMN x',
    "ATTACH DATABASE 'x' AS y",
    'PRAGMA writable_schema = 1',
    'SELECT 1; DROP TABLE runs',
    'SELECT 1;; ',
    'SELECT 1 /* ; */ ; SELECT 2',
    'WITH x AS (SELECT 1) DELETE FROM runs',
    'WITH x AS (SELECT 1) REPLACE INTO runs SELECT * FROM x',
    'EXPLAIN SELECT 1',
    'VACUUM',
    'SELECT * FROM _cf_KV',
    "SELECT 'unterminated",
    '',
    '   ',
  ];
  for (const q of bad) assert.equal(checkReadOnlySql(q).ok, false, q);
});

test('scrubValue keeps reference fields like transcript_key and r2_key', () => {
  const { value, redactions } = scrubValue({ transcript_key: 'blobs/sha256/abc', r2_key: 'blobs/x', blob_key: 'k', GITHUB_TOKEN: 'v', 'x-api-key': 'v', client_secret: 'v' });
  assert.deepEqual(value, { transcript_key: 'blobs/sha256/abc', r2_key: 'blobs/x', blob_key: 'k', GITHUB_TOKEN: '[REDACTED:env_secret]', 'x-api-key': '[REDACTED:env_secret]', client_secret: '[REDACTED:env_secret]' });
  assert.equal(redactions, 3);
});
