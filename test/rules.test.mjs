import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker from '../worker/src/index.mjs';
import { hmacSha256Hex, sha256Hex } from '../src/hash.mjs';
import {
  SCHEMA, SOURCES, RulesError, canonicalJson, matchRule, parseRulesDocument, parseYaml, validateRule,
} from '../src/rules.mjs';
import { call, makeEnv, startEdge, TEST_SECRETS } from './helpers/edge.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';

const EXAMPLE_PATH = new URL('../examples/evoke.yaml', import.meta.url);
const EXAMPLE = readFileSync(EXAMPLE_PATH, 'utf8');

let dir;
before(() => { dir = mkdtempSync(join(tmpdir(), 'evoke-rules-')); });
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function file(name, text) {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
}

const doc = (rules) => `schema: ${SCHEMA}\nrules:\n${rules}`;

// ------------------------------------------------------------ parse/validate

test('examples/evoke.yaml parses, validates, and covers all six sources', () => {
  const parsed = parseRulesDocument(EXAMPLE);
  assert.equal(parsed.schema, 'evoke.rules/v1');
  assert.deepEqual([...new Set(parsed.rules.map((r) => r.source))].sort(), [...SOURCES].sort());
  const byId = Object.fromEntries(parsed.rules.map((r) => [r.id, r]));
  assert.deepEqual(byId['api-tests-on-main'], {
    id: 'api-tests-on-main', status: 'active', source: 'git', event: 'push', repo: 'acme/api',
    filter: { ref: 'refs/heads/main' }, action: { kind: 'run', target: 'acme/api@main', cmd: 'npm test' },
  });
  assert.deepEqual(byId['web-pr-checks'].filter, { action: ['opened', 'synchronize'] });
  assert.equal(byId['verdict-regression-duel'].action.kind, 'twincast');
  assert.equal(byId['verdict-regression-duel'].action.b, 'cmd=npm test,skills=tdd-v2');
  const push = byId['foundations-compliance'];
  const daily = byId['foundations-compliance-daily'];
  assert.equal(push.action.cmd, 'evoke foundations audit --record --json');
  assert.deepEqual(daily.action, push.action);
  assert.ok(matchRule(push, { source: 'git', event_type: 'push', repo: 'misty-step/evoke', payload: { ref: 'refs/heads/master', deleted: false } }));
  assert.ok(matchRule(daily, { source: 'clock', event_type: 'clock.daily_reflect', payload: {} }));
  assert.equal(byId['live-watchdog'].action.cmd, 'evoke watchdog run --surfaces all --record --json');
  assert.ok(matchRule(byId['live-watchdog'], { source: 'clock', event_type: 'clock.live_watchdog', payload: {} }));
  assert.ok(!matchRule(push, { source: 'git', event_type: 'push', repo: 'acme/example', payload: { ref: 'refs/heads/master', deleted: false } }));
});

test('JSON documents are accepted and equal to their YAML form', () => {
  const fromYaml = parseRulesDocument(EXAMPLE);
  const fromJson = parseRulesDocument(JSON.stringify({ schema: SCHEMA, rules: fromYaml.rules }));
  assert.equal(canonicalJson(fromJson), canonicalJson(fromYaml));
  assert.throws(() => parseRulesDocument('{"schema": "evoke.rules/v1", "rules": ['), /invalid JSON/);
});

test('the YAML subset handles quoting, flow collections, and comments', () => {
  const v = parseYaml([
    'a: "x # not a comment"  # comment',
    "b: 'it''s'",
    'c: [1, two, "3", true, null]',
    'd: { k: v, n: 2 }',
    'e:',
    '- one',
    '- k: v',
    '  j: w',
    'f: echo a: b',
  ].join('\n'));
  assert.deepEqual(v, { a: 'x # not a comment', b: "it's", c: [1, 'two', '3', true, null], d: { k: 'v', n: 2 }, e: ['one', { k: 'v', j: 'w' }], f: 'echo a: b' });
});

test('invalid evoke.yaml fails closed with a specific reason', () => {
  const ok = '  - id: r1\n    source: git\n    event: push\n    action: { kind: run, target: acme/api@main, cmd: npm test }\n';
  assert.doesNotThrow(() => parseRulesDocument(doc(ok)));
  const cases = [
    ['rules: []\n', /schema must be "evoke.rules\/v1"/],
    ['schema: evoke.rules/v2\nrules: []\n', /schema must be/],
    [`schema: ${SCHEMA}\n`, /rules must be a list/],
    [`schema: ${SCHEMA}\nrules: []\nextra: 1\n`, /unknown top-level key "extra"/],
    [doc('  - source: git\n    event: push\n    action: { kind: run, target: acme/a, cmd: x }\n'), /\.id is required/],
    [doc('  - id: r1\n    source: github\n    event: push\n    action: { kind: run, target: acme/a, cmd: x }\n'), /source must be one of git, mirari, sentry, feedback, clock, verdict, \*/],
    [doc('  - id: r1\n    source: git\n    action: { kind: run, target: acme/a, cmd: x }\n'), /event is required/],
    [doc('  - id: r1\n    source: git\n    event: push\n'), /action is required/],
    [doc('  - id: r1\n    source: git\n    event: push\n    action: { kind: deploy }\n'), /kind must be one of run, council, twincast/],
    [doc('  - id: r1\n    source: git\n    event: push\n    action: { kind: run, target: acme/a }\n'), /cmd is required for kind run/],
    [doc('  - id: r1\n    source: git\n    event: push\n    action: { kind: run, cmd: x }\n'), /target .* is required for kind run/],
    [doc('  - id: r1\n    source: git\n    event: push\n    action: { kind: council }\n'), /preset or a question/],
    [doc('  - id: r1\n    source: git\n    event: push\n    action: { kind: twincast, target: acme/a, vary: cmd }\n'), /vary, a, and b/],
    [doc('  - id: r1\n    source: git\n    event: push\n    action: { kind: run, target: acme/a, cmd: x, model: cheap }\n'), /unknown key "model"/],
    [doc('  - id: r1\n    source: git\n    event: push\n    when: always\n    action: { kind: run, target: acme/a, cmd: x }\n'), /unknown key "when"/],
    [doc('  - id: r1\n    source: git\n    event: push\n    repo: not-a-repo\n    action: { kind: run, target: acme/a, cmd: x }\n'), /repo "not-a-repo" is invalid/],
    [doc('  - id: r1\n    source: git\n    event: push\n    filter: { ref: { nested: 1 } }\n    action: { kind: run, target: acme/a, cmd: x }\n'), /filter\.ref must be a scalar/],
    [doc('  - id: Bad_ID\n    source: git\n    event: push\n    action: { kind: run, target: acme/a, cmd: x }\n'), /id "Bad_ID" is invalid/],
    [doc(`${ok}${ok}`), /duplicate rule id "r1"/],
    [doc('  - id: r1\n    source: git\n    event: push\n    status: paused\n    action: { kind: run, target: acme/a, cmd: x }\n'), /status must be active or disabled/],
    [`schema: ${SCHEMA}\nrules: &x []\n`, /unsupported YAML feature/],
    [`schema: ${SCHEMA}\nrules:\n\t- id: r1\n`, /tabs are not allowed/],
    [`schema: ${SCHEMA}\nschema: ${SCHEMA}\nrules: []\n`, /duplicate key "schema"/],
    [doc('  - id: r1\n    source: git\n    event: push\n    action:\n      kind: run\n      cmd: |\n        npm test\n'), /unsupported YAML feature/],
  ];
  for (const [text, re] of cases) {
    assert.throws(() => parseRulesDocument(text), (err) => err instanceof RulesError && re.test(err.message), `${re} for:\n${text}`);
  }
});

test('matchRule: source, event patterns, repo globs, and payload filters', () => {
  const rule = validateRule({ id: 'r', source: 'git', event: 'pull_request.*', repo: 'acme/*', filter: { action: ['opened', 'synchronize'], 'pull_request.draft': false }, action: { kind: 'run', target: 'acme/web', cmd: 'npm test' } });
  const ev = { source: 'git', event_type: 'pull_request.opened', repo: 'acme/web', payload: { action: 'opened', pull_request: { draft: false } } };
  assert.equal(matchRule(rule, ev), true);
  assert.equal(matchRule(rule, { ...ev, repo: 'ACME/Web' }), true, 'repo match is case-insensitive like GitHub');
  assert.equal(matchRule(rule, { ...ev, source: 'sentry' }), false);
  assert.equal(matchRule(rule, { ...ev, event_type: 'push' }), false);
  assert.equal(matchRule(rule, { ...ev, repo: 'other/web' }), false);
  assert.equal(matchRule(rule, { ...ev, repo: null }), false);
  assert.equal(matchRule(rule, { ...ev, payload: { action: 'closed', pull_request: { draft: false } } }), false);
  assert.equal(matchRule(rule, { ...ev, payload: { action: 'opened', pull_request: { draft: true } } }), false);
  assert.equal(matchRule(rule, { ...ev, payload: { action: 'opened' } }), false, 'a missing filter path never matches');
  assert.equal(matchRule({ ...rule, status: 'disabled' }, ev), false);
  const any = validateRule({ id: 'any', source: '*', event: '*', action: { kind: 'council', preset: 'triage' } });
  assert.equal(matchRule(any, { source: 'whatever', event_type: 'x.y', repo: null, payload: {} }), true);
});

// ------------------------------------------------- append-only versioning (CLI)

test('evoke rules add v1 -> apply unchanged -> apply modified v2 -> disable v3, history kept', async () => {
  const edge = await startEdge();
  try {
    const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN });
    const added = await runCli(['rules', 'add', '--id', 'api-tests', '--source', 'git', '--event', 'push', '--repo', 'acme/api',
      '--action-kind', 'run', '--target', 'acme/api@main', '--cmd', 'npm test', '--filter', 'ref=refs/heads/main', '--json'], env);
    assert.equal(added.code, 0, added.stderr);
    assert.deepEqual([added.json.rule_id, added.json.version, added.json.change], ['api-tests', 1, 'create']);

    const again = await runCli(['rules', 'add', '--id', 'api-tests', '--source', 'git', '--event', 'push', '--repo', 'acme/api',
      '--action-kind', 'run', '--target', 'acme/api@main', '--cmd', 'npm test', '--filter', 'ref=refs/heads/main', '--json'], env);
    assert.deepEqual([again.json.version, again.json.change], [1, 'unchanged'], 'add is idempotent too');

    const same = file('same.yaml', doc([
      '  - id: api-tests   # identical to the added rule',
      '    source: git',
      '    event: push',
      '    repo: acme/api',
      '    filter: { ref: refs/heads/main }',
      '    action: { kind: run, target: acme/api@main, cmd: npm test }',
      '',
    ].join('\n')));
    const unchanged = await runCli(['rules', 'apply', '-f', same, '--json'], env);
    assert.equal(unchanged.code, 0, unchanged.stderr);
    assert.equal(unchanged.json.appended, 0);
    assert.deepEqual(unchanged.json.changes, [{ rule_id: 'api-tests', change: 'unchanged', from_version: 1, version: 1 }]);

    const modified = file('modified.yaml', readFileSync(same, 'utf8').replace('cmd: npm test', 'cmd: npm run test:ci'));
    const dry = await runCli(['rules', 'apply', '-f', modified, '--dry-run', '--json'], env);
    assert.deepEqual([dry.json.dry_run, dry.json.appended, dry.json.changes[0].change, dry.json.changes[0].version], [true, 0, 'update', 2]);
    assert.equal(edge.env.DB.query('SELECT count(*) AS n FROM rule_versions')[0].n, 1, 'dry run writes nothing');

    const v2 = await runCli(['rules', 'apply', '-f', modified, '--json'], env);
    assert.deepEqual([v2.json.appended, v2.json.changes[0].change, v2.json.changes[0].version], [1, 'update', 2]);
    assert.equal(v2.json.yaml_sha256, await sha256Hex(readFileSync(modified, 'utf8')));
    const v2again = await runCli(['rules', 'apply', '-f', modified, '--json'], env);
    assert.equal(v2again.json.appended, 0, 'reapplying the same file is a no-op');

    const v3 = await runCli(['rules', 'disable', 'api-tests', '--json'], env);
    assert.deepEqual([v3.json.change, v3.json.from_version, v3.json.version], ['disable', 2, 3]);
    const v3again = await runCli(['rules', 'disable', 'api-tests', '--json'], env);
    assert.deepEqual([v3again.json.change, v3again.json.version], ['unchanged', 3]);
    assert.equal((await runCli(['rules', 'disable', 'nope', '--json'], env)).code, 1, 'unknown rule is an error');

    const history = await runCli(['rules', 'list', '--all', '--json'], env);
    assert.deepEqual(history.json.rules.map((r) => [r.version, r.status, r.action.cmd]), [
      [1, 'active', 'npm test'], [2, 'active', 'npm run test:ci'], [3, 'disabled', 'npm run test:ci'],
    ]);
    assert.equal(history.json.rules[0].yaml_sha256, null, 'add has no source document');
    assert.equal(history.json.rules[1].yaml_sha256, v2.json.yaml_sha256);
    const effective = await runCli(['rules', 'list', '--json'], env);
    assert.deepEqual(effective.json.rules.map((r) => [r.id, r.version, r.status]), [['api-tests', 3, 'disabled']]);
    const table = await runCli(['rules', 'list'], env);
    assert.match(table.stdout, /api-tests\s+3\s+disabled\s+git\s+push\s+acme\/api\s+run acme\/api@main npm run test:ci/);

    // Re-applying the file re-enables the rule as a new version; nothing is rewritten.
    const v4 = await runCli(['rules', 'apply', '-f', modified, '--json'], env);
    assert.deepEqual([v4.json.changes[0].change, v4.json.changes[0].version], ['enable', 4]);

    // The table itself refuses edits and deletes.
    assert.throws(() => edge.env.DB.db.exec("UPDATE rule_versions SET status = 'active' WHERE version = 3"), /append-only/);
    assert.throws(() => edge.env.DB.db.exec('DELETE FROM rule_versions'), /append-only/);
    assert.equal(edge.env.DB.query('SELECT count(*) AS n FROM rule_versions')[0].n, 4);

    // Versions are indexed in the Record's FTS5 index.
    const fts = edge.env.DB.query("SELECT ref_id FROM record_fts WHERE kind = 'rule' AND record_fts MATCH 'audit OR ci' ORDER BY ref_id");
    assert.deepEqual(fts.map((r) => r.ref_id), ['api-tests@v2', 'api-tests@v3', 'api-tests@v4']);
  } finally {
    await edge.close();
  }
});

test('evoke rules apply examples/evoke.yaml is idempotent and --prune disables omitted rules', async () => {
  const edge = await startEdge();
  try {
    const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN });
    const examplePath = file('example.yaml', EXAMPLE);
    const first = await runCli(['rules', 'apply', '-f', examplePath], env);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /appended 10 version\(s\): 10 create/);
    const second = await runCli(['rules', 'apply', '-f', examplePath, '--json'], env);
    assert.deepEqual([second.json.appended, second.json.summary.unchanged], [0, 10]);

    const bySource = await runCli(['rules', 'list', '--source', 'git', '--json'], env);
    assert.deepEqual(bySource.json.rules.map((r) => r.id), ['api-tests-on-main', 'foundations-compliance', 'web-pr-checks']);

    const subset = file('subset.yaml', doc([
      '  - id: api-tests-on-main',
      '    source: git',
      '    event: push',
      '    repo: acme/api',
      '    filter:',
      '      ref: refs/heads/main',
      '    action:',
      '      kind: run',
      '      target: acme/api@main',
      '      cmd: npm test',
      '',
    ].join('\n')));
    const noPrune = await runCli(['rules', 'apply', '-f', subset, '--json'], env);
    assert.equal(noPrune.json.appended, 0, 'omitted rules are left alone without --prune');
    const pruneDry = await runCli(['rules', 'apply', '-f', subset, '--prune', '--dry-run', '--json'], env);
    assert.equal(pruneDry.json.summary.prune, 9);
    const pruned = await runCli(['rules', 'apply', '-f', subset, '--prune', '--json'], env);
    assert.deepEqual([pruned.json.appended, pruned.json.summary.prune, pruned.json.summary.unchanged], [9, 9, 1]);
    const effective = (await runCli(['rules', 'list', '--json'], env)).json.rules;
    assert.deepEqual(effective.filter((r) => r.status === 'active').map((r) => r.id), ['api-tests-on-main']);
    assert.ok(effective.filter((r) => r.status === 'disabled').every((r) => r.version === 2));
    assert.equal(edge.env.DB.query('SELECT count(*) AS n FROM rule_versions')[0].n, 19, '10 created + 9 disabled, nothing deleted');
    const prunedAgain = await runCli(['rules', 'apply', '-f', subset, '--prune', '--json'], env);
    assert.equal(prunedAgain.json.appended, 0);
  } finally {
    await edge.close();
  }
});

test('evoke rules fails closed locally on bad flags and bad files (exit 2, nothing sent)', async () => {
  const edge = await startEdge();
  try {
    const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN });
    const bad = file('bad.yaml', `schema: ${SCHEMA}\nrules:\n  - id: r1\n    source: git\n    event: push\n    action: { kind: run, target: acme/a }\n`);
    const cases = [
      ['rules'],
      ['rules', 'frobnicate'],
      ['rules', 'apply'],
      ['rules', 'apply', '-f', bad],
      ['rules', 'apply', '-f', join(dir, 'missing.yaml')],
      ['rules', 'apply', '-f', bad, '--force'],
      ['rules', 'list', '--source', 'github'],
      ['rules', 'disable'],
      ['rules', 'add', '--id', 'x', '--source', 'git', '--event', 'push'],
      ['rules', 'add', '--id', 'x', '--source', 'git', '--event', 'push', '--action-kind', 'run', '--target', 'acme/a'],
      ['rules', 'add', '--id', 'x', '--source', 'nope', '--event', 'push', '--action-kind', 'council', '--preset', 'p'],
    ];
    for (const args of cases) {
      const r = await runCli([...args, '--json'], env);
      assert.equal(r.code, 2, `${args.join(' ')} -> ${r.stdout}${r.stderr}`);
      assert.equal(r.json?.ok, false, args.join(' '));
    }
    const validate = await runCli(['rules', 'validate', '-f', bad], env);
    assert.equal(validate.code, 2);
    assert.match(validate.stderr, /cmd is required for kind run/);
    assert.equal(edge.state.timeline.filter((t) => t.includes('/v1/rules')).length, 0, 'invalid input never reaches the edge');
    assert.equal(edge.env.DB.query('SELECT count(*) AS n FROM rule_versions')[0].n, 0);
  } finally {
    await edge.close();
  }
});

// ------------------------------------------------------ Event -> Rule -> Run

async function hook(env, provider, payload, headers = {}) {
  const raw = JSON.stringify(payload);
  const secret = { github: TEST_SECRETS.GITHUB_WEBHOOK_SECRET, sentry: TEST_SECRETS.SENTRY_WEBHOOK_SECRET, scry: TEST_SECRETS.SCRY_WEBHOOK_SECRET }[provider];
  const sig = await hmacSha256Hex(secret, raw);
  const sigHeader = { github: ['x-hub-signature-256', `sha256=${sig}`], sentry: ['sentry-hook-signature', sig], scry: ['x-scry-signature', `sha256=${sig}`] }[provider];
  const res = await call(env, 'POST', `/v1/webhooks/${provider}`, { token: null, body: raw, headers: { [sigHeader[0]]: sigHeader[1], ...headers } });
  assert.equal(res.status, 200, provider);
  return res.json();
}

async function emit(env, body) {
  const res = await call(env, 'POST', '/v1/events', { body });
  assert.ok([200, 201].includes(res.status), JSON.stringify(body));
  return res.json();
}

const fired = (r) => r.dispatches.map((d) => d.rule_id);

test('rules add accepts twincast and dispatches both twincast and legacy duel actions', async (t) => {
  const edge = await startEdge();
  t.after(() => edge.close());
  const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN });
  t.after(() => rmSync(join(env.EVOKE_STATE_DIR, '..'), { recursive: true, force: true }));
  for (const kind of ['twincast', 'duel']) {
    const result = await runCli(['rules', 'add', '--id', kind, '--source', 'verdict', '--event', 'verdict.regressed',
      '--action-kind', kind, '--target', 'acme/api@main', '--preset', 'regression', '--json'], env);
    assert.equal(result.code, 0, result.stderr || result.stdout);
  }
  const event = await emit(edge.env, { source: 'verdict', event_type: 'verdict.regressed', event_id: 'comparison', repo: 'acme/api' });
  assert.deepEqual(event.dispatches.map(({ action }) => action), ['duel', 'twincast']);
});

test('Event -> Rule -> Run: every source queues dispatches for matching active rules only', async () => {
  const env = makeEnv();
  const applied = await call(env, 'POST', '/v1/rules/apply', { body: parseRulesDocument(EXAMPLE) });
  assert.equal(applied.status, 201);
  const wildcard = await call(env, 'POST', '/v1/rules', { body: { rule: { id: 'audit-everything-acme-api', source: '*', event: '*', repo: 'acme/api', action: { kind: 'council', preset: 'audit' } } } });
  assert.equal(wildcard.status, 201);

  // git (GitHub webhook)
  const push = await hook(env, 'github', { ref: 'refs/heads/main', repository: { full_name: 'acme/api' } }, { 'x-github-event': 'push', 'x-github-delivery': 'p-1' });
  assert.equal(push.source, 'git');
  assert.deepEqual(fired(push), ['api-tests-on-main', 'audit-everything-acme-api']);
  const devPush = await hook(env, 'github', { ref: 'refs/heads/dev', repository: { full_name: 'acme/api' } }, { 'x-github-event': 'push', 'x-github-delivery': 'p-2' });
  assert.deepEqual(fired(devPush), ['audit-everything-acme-api'], 'filter on ref excludes other branches');
  const pr = await hook(env, 'github', { action: 'opened', repository: { full_name: 'acme/web' } }, { 'x-github-event': 'pull_request', 'x-github-delivery': 'pr-1' });
  assert.deepEqual(fired(pr), ['web-pr-checks']);
  const prClosed = await hook(env, 'github', { action: 'closed', repository: { full_name: 'acme/web' } }, { 'x-github-event': 'pull_request', 'x-github-delivery': 'pr-2' });
  assert.deepEqual(fired(prClosed), []);
  const redelivered = await hook(env, 'github', { ref: 'refs/heads/main', repository: { full_name: 'acme/api' } }, { 'x-github-event': 'push', 'x-github-delivery': 'p-1' });
  assert.deepEqual([redelivered.duplicate, fired(redelivered)], [true, []], 'a redelivery never dispatches twice');

  const foundationsPush = await hook(env, 'github', { ref: 'refs/heads/master', deleted: false, repository: { full_name: 'misty-step/evoke' } }, { 'x-github-event': 'push', 'x-github-delivery': 'foundations-1' });
  assert.deepEqual(fired(foundationsPush), ['foundations-compliance']);

  // sentry
  const err = await hook(env, 'sentry', { action: 'created', data: { issue: { id: '9', level: 'error' } } }, { 'sentry-hook-resource': 'issue', 'request-id': 's-1' });
  assert.deepEqual([err.source, ...fired(err)], ['sentry', 'sentry-new-issue-repro']);
  const warn = await hook(env, 'sentry', { action: 'created', data: { issue: { id: '10', level: 'warning' } } }, { 'sentry-hook-resource': 'issue', 'request-id': 's-2' });
  assert.deepEqual(fired(warn), []);

  // feedback (Scry webhook)
  const fb = await hook(env, 'scry', { type: 'feedback.created', id: 'fb_1', repo: 'acme/web', feedback: { text: 'love it' } });
  assert.deepEqual([fb.source, ...fired(fb)], ['feedback', 'feedback-triage']);

  // clock (cron)
  const waits = [];
  await worker.scheduled({ cron: '30 8 * * *', scheduledTime: Date.UTC(2026, 11, 4, 8, 30) }, env, { waitUntil: (p) => waits.push(p) });
  await worker.scheduled({ cron: '0 */6 * * *', scheduledTime: Date.UTC(2026, 11, 4, 12) }, env, { waitUntil: (p) => waits.push(p) });
  const [daily, canary] = await Promise.all(waits);
  assert.deepEqual(fired(daily), ['foundations-compliance-daily', 'nightly-dependency-audit']);
  assert.deepEqual(fired(canary), []);

  // mirari and verdict (authenticated POST /v1/events)
  const proposal = await emit(env, { source: 'mirari', event_type: 'proposal.created', event_id: 'prop-1', payload: { title: 'cache the lockfile' } });
  assert.deepEqual([proposal.source, ...fired(proposal)], ['mirari', 'proposal-council']);
  const regressed = await emit(env, { source: 'verdict', event_type: 'verdict.regressed', event_id: 'v-1', repo: 'acme/api' });
  assert.deepEqual(fired(regressed), ['audit-everything-acme-api', 'verdict-regression-duel']);
  const otherRepo = await emit(env, { source: 'verdict', event_type: 'verdict.regressed', event_id: 'v-2', repo: 'acme/web' });
  assert.deepEqual(fired(otherRepo), []);

  // Disabled rules are skipped; their history and past dispatches stay.
  assert.equal((await call(env, 'POST', '/v1/rules/proposal-council/disable')).status, 201);
  const afterDisable = await emit(env, { source: 'mirari', event_type: 'proposal.created', event_id: 'prop-2' });
  assert.deepEqual(fired(afterDisable), []);

  const all = await (await call(env, 'GET', '/v1/dispatches')).json();
  assert.deepEqual(all.dispatches.map((d) => [d.source, d.rule_id]), [
    ['git', 'api-tests-on-main'], ['git', 'audit-everything-acme-api'],
    ['git', 'audit-everything-acme-api'],
    ['git', 'web-pr-checks'], ['git', 'foundations-compliance'],
    ['sentry', 'sentry-new-issue-repro'],
    ['feedback', 'feedback-triage'],
    ['clock', 'foundations-compliance-daily'], ['clock', 'nightly-dependency-audit'],
    ['mirari', 'proposal-council'],
    ['verdict', 'audit-everything-acme-api'], ['verdict', 'verdict-regression-duel'],
  ]);
  assert.deepEqual([...new Set(all.dispatches.map((d) => d.source))].sort(), [...SOURCES].sort(), 'all six sources dispatched');
  assert.ok(all.dispatches.every((d) => d.status === 'queued' && d.run_id === null && /^dsp_[0-9a-f]{32}$/.test(d.dispatch_id)));
  const twincast = all.dispatches.find((d) => d.rule_id === 'verdict-regression-duel');
  assert.deepEqual([twincast.event_id, twincast.rule_version, twincast.action.kind, twincast.action.target], ['verdict:v-1', 1, 'twincast', 'acme/api@main']);
  const queuedForRule = await (await call(env, 'GET', '/v1/dispatches?rule_id=web-pr-checks&status=queued')).json();
  assert.equal(queuedForRule.dispatches.length, 1);
  assert.equal((await call(env, 'GET', '/v1/dispatches?rule_id=BAD!')).status, 400);
});

test('rule definitions are scrubbed and validated at the edge too', async () => {
  const env = makeEnv();
  const gh = `ghp_${'Zq7'.repeat(12)}`;
  const res = await call(env, 'POST', '/v1/rules', { body: { id: 'leaky', source: 'clock', event: 'clock.*', action: { kind: 'run', target: 'acme/api@main', cmd: `GITHUB_TOKEN=${gh} npm test` } } });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).redactions, 1);
  const [row] = env.DB.query('SELECT action_json FROM rule_versions');
  assert.equal(row.action_json.includes(gh), false);
  assert.match(JSON.parse(row.action_json).cmd, /\[REDACTED:env_secret\] npm test/);
  assert.equal(env.DB.query(`SELECT count(*) AS n FROM record_fts WHERE body LIKE '%${gh}%'`)[0].n, 0);
  for (const body of [
    { id: 'x', source: 'github', event: 'push', action: { kind: 'run', target: 'acme/a', cmd: 'x' } },
    { id: 'x', source: 'git', event: 'push', action: { kind: 'run' } },
    { id: 'x', source: 'git', event: 'push', action: { kind: 'run', target: 'acme/a', cmd: 'x' }, owner: 'me' },
  ]) {
    const r = await call(env, 'POST', '/v1/rules', { body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal((await call(env, 'POST', '/v1/rules/apply', { body: { schema: 'evoke.rules/v0', rules: [] } })).status, 400);
  assert.equal((await call(env, 'POST', '/v1/rules/apply', { body: { schema: SCHEMA, rules: [], yaml_sha256: 'nope' } })).status, 400);
  assert.equal((await call(env, 'POST', '/v1/rules/nope/disable')).status, 404);
  assert.equal((await call(env, 'POST', '/v1/rules/%E0%A4%A/disable')).status, 400);
  assert.equal((await call(env, 'GET', '/v1/rules?source=github')).status, 400);
});

test('evoke sql reads rule_versions and rule_dispatches (and still refuses writes)', async () => {
  const edge = await startEdge();
  try {
    const env = isolatedEnv({ EVOKE_URL: edge.url, EVOKE_API_TOKEN: TEST_SECRETS.EVOKE_API_TOKEN });
    assert.equal((await runCli(['rules', 'apply', '-f', file('ex.yaml', EXAMPLE), '--json'], env)).code, 0);
    await emit(edge.env, { source: 'mirari', event_type: 'proposal.created', event_id: 'p-sql' });
    await emit(edge.env, { source: 'verdict', event_type: 'verdict.regressed', event_id: 'v-sql', repo: 'acme/api' });
    assert.equal((await runCli(['rules', 'disable', 'feedback-triage'], env)).code, 0);

    const versions = await runCli(['sql', "SELECT rule_id, version, status, source FROM rule_versions WHERE rule_id = 'feedback-triage' ORDER BY version", '--json'], env);
    assert.equal(versions.code, 0, versions.stderr);
    assert.deepEqual(versions.json.rows, [['feedback-triage', 1, 'active', 'feedback'], ['feedback-triage', 2, 'disabled', 'feedback']]);

    const joined = await runCli(['sql', `SELECT e.source, e.event_type, d.rule_id, d.rule_version, d.status, json_extract(rv.action_json, '$.kind') AS kind
      FROM rule_dispatches d JOIN events e ON e.seq = d.event_seq
      JOIN rule_versions rv ON rv.rule_id = d.rule_id AND rv.version = d.rule_version ORDER BY d.event_seq`, '--json'], env);
    assert.equal(joined.code, 0, joined.stderr);
    assert.deepEqual(joined.json.columns, ['source', 'event_type', 'rule_id', 'rule_version', 'status', 'kind']);
    assert.deepEqual(joined.json.rows, [
      ['mirari', 'proposal.created', 'proposal-council', 1, 'queued', 'council'],
      ['verdict', 'verdict.regressed', 'verdict-regression-duel', 1, 'queued', 'twincast'],
    ]);

    const latest = await runCli(['sql', `SELECT count(*) AS active FROM rule_versions rv
      WHERE version = (SELECT max(version) FROM rule_versions WHERE rule_id = rv.rule_id) AND status = 'active'`, '--json'], env);
    assert.deepEqual(latest.json.rows, [[9]]);

    const fts = await runCli(['sql', "SELECT ref_id FROM record_fts WHERE kind = 'rule' AND record_fts MATCH 'audit' ORDER BY ref_id", '--json'], env);
    assert.deepEqual(fts.json.rows, [['foundations-compliance-daily@v1'], ['foundations-compliance@v1'], ['nightly-dependency-audit@v1']]);

    const table = await runCli(['sql', 'SELECT rule_id, status FROM rule_dispatches ORDER BY rule_id'], env);
    assert.match(table.stdout, /proposal-council\s+queued/);
    assert.match(table.stdout, /\(2 rows\)/);

    for (const sql of ["DELETE FROM rule_versions", "UPDATE rule_dispatches SET status = 'done'", 'SELECT 1; DROP TABLE rule_versions']) {
      const r = await runCli(['sql', sql, '--json'], env);
      assert.equal(r.code, 2, sql);
    }
    assert.equal(edge.env.DB.query('SELECT count(*) AS n FROM rule_versions')[0].n, 11);
  } finally {
    await edge.close();
  }
});
