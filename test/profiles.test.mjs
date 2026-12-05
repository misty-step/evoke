import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { loadProfiles, resolveRunProfile } from '../src/profiles.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { startEdge } from './helpers/edge.mjs';
import { makeRemote } from './helpers/gitrepo.mjs';

const UI_SKILLS = ['prototype', 'emil-design-eng', 'animate'];
const JUICE_KEY = "local-juice-value-@'$-without-a-vendor-prefix";
const CLOUDFLARE_KEY = 'test-cloudflare-credential-for-another-task';
const GITHUB_KEY = 'test-github-credential-for-another-task';
const VERIFIER = {
  name: 'verifier',
  skills: [],
  optional_skills: ['review-animations'],
  mcps: [],
  env_allowlist: ['DISPLAY'],
  capabilities: { browser: true, write: false, deploy: false },
  default_ttl: 1800,
};

let remote;
before(() => { remote = makeRemote(); });
after(() => rmSync(remote.base, { recursive: true, force: true }));

function envFor(t, extra = {}) {
  const env = isolatedEnv({
    EVOKE_GIT_BASE: remote.base,
    DISPLAY: '',
    JUICE_API_KEY: '',
    GH_TOKEN: '',
    CLOUDFLARE_API_TOKEN: '',
    CLOUDFLARE_ACCOUNT_ID: '',
    ...extra,
  });
  const dir = dirname(env.EVOKE_STATE_DIR);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  env.EVOKE_SKILLS_DIR = join(dir, 'skills');
  mkdirSync(env.FAKE_BOAT_ROOT, { recursive: true });
  mkdirSync(env.EVOKE_CONFIG_DIR, { recursive: true });
  return env;
}

function installSkills(env, names) {
  return Object.fromEntries(names.map((name) => {
    const body = `# ${name}\nTest skill fixture\n`;
    const dir = join(env.EVOKE_SKILLS_DIR, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), body);
    return [name, createHash('sha256').update(body).digest('hex')];
  }));
}

function dryRun(profile, env, flags = [], command = ['true']) {
  return runCli(['run', 'acme/example@main', '--profile', profile, '--dry-run', '--json', ...flags, '--', ...command], env);
}

test('built-in profiles declare their least-privilege defaults', (t) => {
  const { profiles } = loadProfiles({ env: envFor(t) });
  assert.deepEqual(profiles.get('verifier'), VERIFIER);
  assert.deepEqual(profiles.get('ui-design'), {
    name: 'ui-design',
    skills: UI_SKILLS,
    optional_skills: [],
    mcps: ['juice'],
    env_allowlist: ['DISPLAY', 'JUICE_API_KEY'],
    capabilities: { browser: true, write: true, deploy: false },
    default_ttl: 2400,
  });
  assert.deepEqual(profiles.get('backend'), {
    name: 'backend',
    skills: [],
    optional_skills: ['design', 'verify'],
    mcps: [],
    env_allowlist: ['GH_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
    capabilities: { browser: false, write: true, deploy: true },
    default_ttl: 2400,
  });
});

test('loads default-path YAML and explicit JSON overrides without runtime dependencies', (t) => {
  const env = envFor(t);
  writeFileSync(join(env.EVOKE_CONFIG_DIR, 'profiles.yaml'), [
    'schema: evoke.profiles/v1',
    'profiles:',
    '  backend:',
    '    optional_skills: []',
    '    default_ttl: 900',
    '  code-review:',
    '    skills:',
    '      - lint',
    '    env_allowlist: [REVIEW_API_KEY]',
    '    capabilities: {browser: true, write: false, deploy: false}',
    '    mcps:',
    '      - name: review',
    '        required: true',
    'mcp_servers:',
    '  review:',
    '    url: https://example.com/mcp',
    '    bearer_token_env: REVIEW_API_KEY',
  ].join('\n'));
  const { profiles } = loadProfiles({ env });
  assert.equal(profiles.get('backend').default_ttl, 900);
  assert.deepEqual(profiles.get('backend').optional_skills, []);
  assert.deepEqual(profiles.get('backend').env_allowlist, ['GH_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);
  const scopes = resolveRunProfile({ profile: 'code-review' }, { ...env, REVIEW_API_KEY: 'test-review-credential' });
  assert.deepEqual(scopes.profile.skills, ['lint']);
  assert.deepEqual(scopes.mcp, { mcpServers: {
    review: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${REVIEW_API_KEY}' } },
  } });

  const file = join(env.EVOKE_CONFIG_DIR, 'explicit.json');
  writeFileSync(file, JSON.stringify({ verifier: { default_ttl: 600 }, custom: { optional_skills: ['check'] } }));
  const explicit = loadProfiles({ file, env }).profiles;
  assert.deepEqual(explicit.get('verifier'), { ...VERIFIER, default_ttl: 600 });
  assert.equal(explicit.get('backend').default_ttl, 2400);
  assert.deepEqual(explicit.get('custom').optional_skills, ['check']);
  assert.equal(explicit.has('code-review'), false);
  assert.throws(() => loadProfiles({ file: file + '.missing', env }), /cannot read profiles file \(ENOENT\)/);
});

test('validates profile and MCP policy without echoing credential values', async (t) => {
  const env = envFor(t);
  const file = join(env.EVOKE_CONFIG_DIR, 'profiles.yaml');
  for (const [profile, override] of [
    ['verifier', { env_allowlist: ['DISPLAY', 'STRIPE_SECRET_KEY'] }],
    ['verifier', { capabilities: { write: true } }],
    ['ui-design', { env_allowlist: ['GH_TOKEN'] }],
  ]) {
    writeFileSync(file, JSON.stringify({ [profile]: override }));
    assert.throws(() => loadProfiles({ env }), /cannot expand its credential, write, or deploy access/);
  }
  writeFileSync(file, JSON.stringify({
    mcp_servers: { bad: { url: 'https://example.com/mcp', headers: { Authorization: JUICE_KEY } } },
  }));
  const r = await runCli(['profiles', 'list', '--json'], env);
  assert.equal(r.code, 2);
  assert.match(r.json.error, /MCP server "bad" accepts only these fields/);
  assert.ok(!r.stdout.includes(JUICE_KEY));
});

test('profiles list and show expose only declarative fields via the CLI', async (t) => {
  const env = envFor(t, { DISPLAY: ':1', JUICE_API_KEY: JUICE_KEY });
  const result = await runCli(['profiles', 'list', '--json'], env);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.json, ['backend', 'ui-design', 'verifier']);
  const detail = await runCli(['profiles', 'show', 'verifier', '--json'], env);
  assert.equal(detail.code, 0, detail.stderr);
  assert.deepEqual(detail.json, VERIFIER);
  const file = join(env.EVOKE_CONFIG_DIR, 'overrides.json');
  writeFileSync(file, JSON.stringify({ profiles: { verifier: { default_ttl: 720 } } }));
  const custom = await runCli(['profiles', 'show', 'verifier', '--profiles-file', file, '--json'], env);
  assert.deepEqual(custom.json, { ...VERIFIER, default_ttl: 720 });
  const unknown = await runCli(['profiles', 'show', 'missing', '--json'], env);
  assert.equal(unknown.code, 2);
  assert.match(unknown.json.error, /unknown profile "missing"/);
});

test('merges and hashes each installed skill once, with explicit names required', async (t) => {
  const env = envFor(t);
  const hashes = installSkills(env, [...UI_SKILLS, 'extra']);
  const result = await dryRun('ui-design', env, ['--skills', 'prototype,extra', '--skills', 'extra,animate']);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.deepEqual(result.json.skill_hashes, hashes);
  assert.deepEqual(result.json.skills.map(({ name }) => name), Object.keys(hashes));
  assert.deepEqual(result.json.profile_config.skills, Object.keys(hashes));
  assert.equal(result.json.steps[0].match(/\.evoke\/skills\/prototype\/SKILL\.md/g).length, 1);
  const backend = await dryRun('backend', env);
  assert.equal(backend.code, 0, backend.stderr || backend.stdout);
  assert.deepEqual(backend.json.skill_hashes, {});
  assert.deepEqual((await dryRun('backend', env, ['--skills', 'design'])).json, {
    ok: false, error: `skill "design" not found (looked in ${env.EVOKE_SKILLS_DIR})`,
  });
  const optional = installSkills(env, ['design']);
  assert.deepEqual((await dryRun('backend', env)).json.skill_hashes, optional);
});

test('verifier dry run has exact command, profile metadata, and scoped Boat invocation', async (t) => {
  const env = envFor(t, { DISPLAY: ':private-display', GH_TOKEN: GITHUB_KEY, CLOUDFLARE_API_TOKEN: CLOUDFLARE_KEY, JUICE_API_KEY: JUICE_KEY });
  const result = await dryRun('verifier', env, [], ['printf', '%s', 'cold review']);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const plan = result.json;
  assert.equal(plan.dry_run, true);
  assert.equal(plan.repo, 'acme/example');
  assert.equal(plan.ref, 'main');
  assert.equal(plan.base_sha, remote.commits.main2);
  assert.equal(plan.command, "printf %s 'cold review'");
  assert.deepEqual(plan.skill_hashes, {});
  assert.deepEqual(plan.meta, {
    resolved_ref: 'refs/heads/main',
    ref_type: 'branch',
    peeled: false,
    ttl: 1800,
    record: false,
    profile: 'verifier',
    capabilities: VERIFIER.capabilities,
    mcps: [],
    env_keys: ['DISPLAY'],
    run_kind: 'ops',
  });
  assert.deepEqual(plan.mcp_config, { mcpServers: {} });
  assert.equal(plan.steps[0], 'boat --no-update new --type default --environment default --ttl 1800 --json --no-env --env DISPLAY=<host-env> --file .evoke/run.sh=<script> --file .evoke/profile.json=<profile.json> --file .evoke/mcp.json=<mcp.json>');
  assert.match(plan.script, /export EVOKE_MCP_FILE="\$HOME\/\.evoke\/mcp\.json"/);
  assert.doesNotMatch(result.stdout, /private-display|GH_TOKEN|CLOUDFLARE|JUICE_API_KEY/);
  assert.equal(existsSync(join(env.FAKE_BOAT_ROOT, 'events.log')), false);
  const override = await dryRun('verifier', env, ['--ttl', '120']);
  assert.equal(override.json.meta.ttl, 120);
});

test('disallowed --env keys fail closed before any sandbox work', async (t) => {
  const env = envFor(t, { GH_TOKEN: GITHUB_KEY, CLOUDFLARE_API_TOKEN: CLOUDFLARE_KEY });
  for (const [profile, key] of [
    ['verifier', 'CLOUDFLARE_API_TOKEN'],
    ['verifier', 'STRIPE_SECRET_KEY'],
    ['verifier', 'GH_TOKEN'],
    ['ui-design', 'GH_TOKEN'],
    ['ui-design', 'CLOUDFLARE_ACCOUNT_ID'],
  ]) {
    const result = await dryRun(profile, env, ['--env', key]);
    assert.equal(result.code, 2, result.stderr);
    assert.deepEqual(result.json, { ok: false, error: `--env ${key} is not allowed by profile "${profile}"` });
  }
  for (const flags of [['--env', `GH_TOKEN=${GITHUB_KEY}`], [`--env=GH_TOKEN=${GITHUB_KEY}`]]) {
    const result = await dryRun('verifier', env, flags);
    assert.equal(result.code, 2);
    assert.match(result.json.error, /--env expects a variable NAME/);
    assert.ok(!result.stdout.includes(GITHUB_KEY));
  }
  const deniedMcp = await dryRun('verifier', env, ['--mcp', 'juice']);
  assert.equal(deniedMcp.code, 2);
  assert.match(deniedMcp.json.error, /JUICE_API_KEY, which is not allowed by profile "verifier"/);
  const noProfile = await runCli(['run', 'acme/example@main', '--env', 'DISPLAY', '--json', '--', 'true'], env);
  assert.equal(noProfile.code, 2);
  assert.match(noProfile.json.error, /require --profile/);
  assert.equal(existsSync(join(env.FAKE_BOAT_ROOT, 'events.log')), false);
});

test('Juice is optional, uses only a selected key, and can be made required', async (t) => {
  const env = envFor(t, { DISPLAY: ':1' });
  installSkills(env, UI_SKILLS);
  const absent = await dryRun('ui-design', env);
  assert.equal(absent.code, 0, absent.stderr || absent.stdout);
  assert.deepEqual(absent.json.meta.mcps, []);
  const present = { ...env, JUICE_API_KEY: JUICE_KEY };
  const narrowed = await dryRun('ui-design', present, ['--env', 'DISPLAY', '--env', 'DISPLAY']);
  assert.deepEqual(narrowed.json.meta.env_keys, ['DISPLAY']);
  assert.deepEqual(narrowed.json.meta.mcps, []);
  const enabled = await dryRun('ui-design', present, ['--mcp', 'juice,juice'], ['echo ' + JSON.stringify(JUICE_KEY)]);
  assert.equal(enabled.code, 0, enabled.stderr || enabled.stdout);
  assert.deepEqual(enabled.json.meta.mcps, ['juice']);
  assert.deepEqual(enabled.json.meta.env_keys, ['DISPLAY', 'JUICE_API_KEY']);
  assert.deepEqual(enabled.json.mcp_config.mcpServers.juice, {
    type: 'http', url: 'https://api.tryjuice.ai/mcp', headers: { Authorization: 'Bearer ${JUICE_API_KEY}' },
  });
  assert.match(enabled.json.script, /\[REDACTED:profile_env\]/);
  assert.ok(!enabled.stdout.includes(JUICE_KEY));
  const escapedArg = await dryRun('ui-design', present, [], ['echo', JUICE_KEY]);
  assert.equal(escapedArg.json.command, "echo '[REDACTED:profile_env]'");
  assert.ok(!escapedArg.json.script.includes('without-a-vendor-prefix'));
  const file = join(env.EVOKE_CONFIG_DIR, 'required.json');
  writeFileSync(file, JSON.stringify({ profiles: { 'ui-design': { mcps: [{ name: 'juice', required: true }] } } }));
  const required = await dryRun('ui-design', env, ['--profiles-file', file]);
  assert.equal(required.code, 2);
  assert.match(required.json.error, /MCP server "juice" requires environment variables: JUICE_API_KEY/);
  assert.equal((await dryRun('ui-design', present, ['--profiles-file', file])).code, 0);
});

test('CLI MCP additions use registered configs and allowlisted references', async (t) => {
  const env = envFor(t, { REVIEW_API_KEY: 'opaque-review-service-key' });
  const file = join(env.EVOKE_CONFIG_DIR, 'profiles.yaml');
  writeFileSync(file, JSON.stringify({
    profiles: { 'code-review': { env_allowlist: ['REVIEW_API_KEY'] } },
    mcp_servers: {
      local: { command: 'node', args: ['mcp-server.mjs'], env: ['REVIEW_API_KEY'], required: true },
    },
  }));
  const r = await dryRun('code-review', env, ['--mcp', 'local']);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.deepEqual(r.json.mcp_config, { mcpServers: {
    local: { type: 'stdio', command: 'node', args: ['mcp-server.mjs'], env: { REVIEW_API_KEY: '${REVIEW_API_KEY}' } },
  } });
  assert.ok(!r.stdout.includes(env.REVIEW_API_KEY));
  const missing = await dryRun('code-review', env, ['--mcp', 'missing']);
  assert.equal(missing.code, 2);
  assert.match(missing.json.error, /unknown MCP server "missing"/);
});

test('Boat receives only scoped credentials; uploaded manifests and cloud Record contain no values', async (t) => {
  const edge = await startEdge();
  t.after(() => edge.close());
  const env = envFor(t, {
    EVOKE_URL: edge.url,
    EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN,
    DISPLAY: ':fixture',
    JUICE_API_KEY: JUICE_KEY,
    GH_TOKEN: GITHUB_KEY,
    CLOUDFLARE_API_TOKEN: CLOUDFLARE_KEY,
    FAKE_BOAT_ACCOUNT_ENV: JSON.stringify({ CLOUDFLARE_API_TOKEN: CLOUDFLARE_KEY, STRIPE_SECRET_KEY: 'test-boat-account-value' }),
  });
  const hashes = installSkills(env, UI_SKILLS);
  const cmd = [
    'set -e',
    'test "$DISPLAY" = :fixture',
    'test -n "$JUICE_API_KEY"',
    'test -z "${CLOUDFLARE_API_TOKEN+x}${GH_TOKEN+x}${STRIPE_SECRET_KEY+x}${EVOKE_API_TOKEN+x}"',
    'test -f "$EVOKE_SKILLS_DIR/prototype/SKILL.md"',
    'if grep -Fq -- "$JUICE_API_KEY" "$EVOKE_PROFILE_FILE" "$EVOKE_MCP_FILE"; then exit 42; fi',
    'printf "%s\\n" "$JUICE_API_KEY"',
    'cp "$EVOKE_PROFILE_FILE" "$EVOKE_MCP_FILE" "$EVOKE_OUT"',
  ].join('\n');
  const r = await runCli(['run', 'acme/example@main', '--profile', 'ui-design', '--record', '--json', '--', cmd], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.equal(r.json.ack, true);
  assert.equal(r.json.evidence_status, 'verified');
  assert.deepEqual(r.json.skill_hashes, hashes);
  const [row] = edge.env.DB.query('SELECT meta_json, output_text, transcript_key FROM runs WHERE run_id = ?', r.json.run_id);
  assert.deepEqual(JSON.parse(row.meta_json), {
    resolved_ref: 'refs/heads/main', ref_type: 'branch', peeled: false, ttl: 2400, record: true,
    profile: 'ui-design', capabilities: { browser: true, write: true, deploy: false },
    mcps: ['juice'], env_keys: ['DISPLAY', 'JUICE_API_KEY'], run_kind: 'ops', sandbox: r.json.meta.sandbox, collect_error: null,
  });
  const readBlob = (key) => Buffer.from(edge.env.BLOBS.objects.get(key).bytes).toString('utf8');
  const readArtifact = (name) => readBlob(edge.env.DB.query('SELECT r2_key FROM artifacts WHERE filename = ?', name)[0].r2_key);
  const profile = readArtifact('profile.json');
  const mcp = readArtifact('mcp.json');
  assert.deepEqual(JSON.parse(profile).skills, UI_SKILLS);
  assert.deepEqual(JSON.parse(mcp).mcpServers.juice.headers, { Authorization: 'Bearer ${JUICE_API_KEY}' });
  const log = readFileSync(join(env.FAKE_BOAT_ROOT, 'events.log'), 'utf8');
  assert.match(log, /^new .* --no-env --env DISPLAY --env JUICE_API_KEY /m);
  assert.match(r.stderr, /\[REDACTED:profile_env\]/);
  for (const text of [profile, mcp, row.meta_json, row.output_text, readBlob(row.transcript_key), r.stdout, r.stderr]) {
    for (const value of [JUICE_KEY, CLOUDFLARE_KEY, GITHUB_KEY, 'test-boat-account-value']) {
      assert.ok(!text.includes(value));
    }
  }
});
