// scripts/install-mac-sync.sh on any OS: --dry-run and --print never touch
// the system; the install path runs against a fake launchctl in a temp $HOME.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';
import { isolatedEnv, runCli } from './helpers/cli.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/install-mac-sync.sh', import.meta.url));
const CHECKOUT_BIN = fileURLToPath(new URL('../bin/evoke.mjs', import.meta.url));
const TOKEN = 'evk_live_Zq9xV3mN7pK2wR8tY4uJ6hB1';
const LABEL = 'io.mistystep.evoke-sync';

let home;
let fakeBin;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'evoke-mac-'));
  fakeBin = join(home, 'fakebin');
  mkdirSync(fakeBin);
  // Fake launchctl / plutil record their argv so the test can assert the sequence.
  writeFileSync(join(fakeBin, 'launchctl'), `#!/bin/bash\necho "$*" >> "${home}/launchctl.log"\nif [[ "$1" == bootout ]]; then exit 3; fi\n`, { mode: 0o755 });
  writeFileSync(join(fakeBin, 'plutil'), `#!/bin/bash\necho "$*" >> "${home}/plutil.log"\n`, { mode: 0o755 });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function env(extra = {}) {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('EVOKE_') || k === 'XDG_CONFIG_HOME') delete base[k];
  // Drop any globally installed evoke so the checkout-link path is exercised.
  const path = base.PATH.split(':').filter((p) => !existsSync(join(p, 'evoke'))).join(':');
  return { ...base, PATH: path, HOME: home, EVOKE_SYNC_NO_PROMPT: '1', ...extra };
}

const sh = (args, extra) => spawnSync('bash', [SCRIPT, ...args], { env: env(extra), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const fake = (extra = {}) => ({ EVOKE_SYNC_ALLOW_NON_DARWIN: '1', LAUNCHCTL: join(fakeBin, 'launchctl'), PLUTIL: join(fakeBin, 'plutil'), ...extra });
const mode = (p) => statSync(p).mode & 0o777;
const plistPath = () => join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
const envFile = () => join(home, '.config', 'evoke', 'evoke.env');
const extractPlist = (out) => out.slice(out.indexOf('<?xml'), out.indexOf('</plist>') + '</plist>'.length);
const listFiles = (dir) => readdirSync(dir, { recursive: true }).sort();

/** Parse with Python's plistlib when available; always run a structural XML check. */
function assertValidPlist(xml) {
  const stack = [];
  const body = xml.replace(/<\?xml[^>]*\?>/, '').replace(/<!DOCTYPE[^>]*>/, '');
  for (const [, close, name, self] of body.matchAll(/<(\/?)([A-Za-z]+)[^>]*?(\/?)>/g)) {
    if (self) continue;
    if (close) assert.equal(stack.pop(), name, `balanced </${name}>`);
    else stack.push(name);
  }
  assert.deepEqual(stack, [], 'every element is closed');
  assert.doesNotMatch(body.replace(/&(amp|lt|gt|quot|apos);/g, ''), /&/, 'no bare ampersands');
  const py = spawnSync('python3', ['-I', '-c', 'import json,plistlib,sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))'], { input: xml, encoding: 'utf8' });
  if (py.error?.code === 'ENOENT') return null;
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout);
}

function assertAgent(xml) {
  const parsed = assertValidPlist(xml);
  for (const needle of ['<key>KeepAlive</key>\n  <true/>', '<key>RunAtLoad</key>\n  <true/>', '<key>ProcessType</key>\n  <string>Background</string>']) {
    assert.ok(xml.includes(needle), needle);
  }
  assert.match(xml, /<string>sync<\/string>\s*<string>desktop<\/string>\s*<string>--interval<\/string>\s*<string>60<\/string>/);
  assert.ok(xml.includes(`<string>${join(home, 'Library', 'Logs', 'evoke-sync.log')}</string>`));
  if (parsed) {
    assert.equal(parsed.Label, LABEL);
    assert.deepEqual(parsed.ProgramArguments.slice(2), ['sync', 'desktop', '--interval', '60']);
    assert.equal(parsed.KeepAlive, true);
    assert.equal(parsed.RunAtLoad, true);
    assert.equal(parsed.ProcessType, 'Background');
    assert.equal(parsed.StandardOutPath, join(home, 'Library', 'Logs', 'evoke-sync.log'));
  }
}

test('--dry-run prints a valid plist and the plan, changes nothing, and never echoes the token', () => {
  const before = listFiles(home);
  const r = sh(['--dry-run'], { EVOKE_API_TOKEN: TOKEN });
  assert.equal(r.status, 0, r.stderr);
  assertAgent(extractPlist(r.stdout));
  assert.match(r.stdout, /\[dry-run\] no changes will be made/);
  assert.match(r.stdout, new RegExp(`link ${join(home, '.local', 'bin', 'evoke')} -> ${CHECKOUT_BIN}`));
  assert.match(r.stdout, /write .*evoke\.env \(mode 0600\) with EVOKE_URL=https:\/\/overmind\.mistystep\.io\/evoke and EVOKE_API_TOKEN=<hidden>/);
  assert.match(r.stdout, /launchctl bootout gui\/\d+\/io\.mistystep\.evoke-sync/);
  assert.match(r.stdout, /launchctl bootstrap gui\/\d+ .*io\.mistystep\.evoke-sync\.plist/);
  assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN), 'token never printed');
  assert.deepEqual(listFiles(home), before, 'dry run wrote nothing');
});

test('--dry-run tightens nothing but reports a loose existing evoke.env', () => {
  mkdirSync(join(home, '.config', 'evoke'), { recursive: true });
  writeFileSync(envFile(), `EVOKE_API_TOKEN=${TOKEN}\n`, { mode: 0o644 });
  const r = sh(['--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[dry-run\] chmod 600 .*evoke\.env/);
  assert.match(r.stdout, /using existing .*evoke\.env \(EVOKE_API_TOKEN set\)/);
  assert.equal(mode(envFile()), 0o644);
  assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN));
});

test('install writes a 0600 evoke.env and a linted plist, then bootout + bootstrap; reinstall is idempotent', () => {
  const r = sh([], fake({ EVOKE_API_TOKEN: TOKEN, EVOKE_URL: 'https://record.example.test' }));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN), 'token never printed');

  assert.equal(mode(envFile()), 0o600);
  assert.equal(mode(join(home, '.config', 'evoke')), 0o700);
  const written = readFileSync(envFile(), 'utf8');
  assert.match(written, /^EVOKE_URL=https:\/\/record\.example\.test$/m);
  assert.match(written, new RegExp(`^EVOKE_API_TOKEN=${TOKEN}$`, 'm'));

  const xml = readFileSync(plistPath(), 'utf8');
  assertAgent(xml);
  assert.equal(mode(plistPath()), 0o644);
  assert.ok(!xml.includes(TOKEN), 'plist carries no secrets');
  assert.ok(xml.includes(`<string>${join(home, '.local', 'bin', 'evoke')}</string>`));
  assert.ok(existsSync(join(home, '.local', 'bin', 'evoke')), 'evoke linked into ~/.local/bin');

  const uid = String(process.getuid());
  const calls = () => readFileSync(join(home, 'launchctl.log'), 'utf8').trim().split('\n');
  assert.deepEqual(calls(), [`bootout gui/${uid}/${LABEL}`, `bootstrap gui/${uid} ${plistPath()}`]);
  assert.match(readFileSync(join(home, 'plutil.log'), 'utf8'), /^-lint /);

  // Second run: env file is kept as-is (not rewritten), the agent is restarted cleanly.
  writeFileSync(envFile(), `${written}# user edit\n`, { mode: 0o600 });
  const again = sh([], fake({ EVOKE_API_TOKEN: 'a-different-token-that-must-not-overwrite' }));
  assert.equal(again.status, 0, again.stderr);
  assert.match(readFileSync(envFile(), 'utf8'), /# user edit/);
  assert.doesNotMatch(readFileSync(envFile(), 'utf8'), /a-different-token/);
  assert.equal(readFileSync(plistPath(), 'utf8'), xml, 'identical plist');
  assert.equal(calls().length, 4);
  assert.deepEqual(readdirSync(join(home, 'Library', 'LaunchAgents')), [`${LABEL}.plist`], 'no temp files left behind');
});

test('install tightens a loose env file, replaces the legacy agent, and --uninstall removes only the agent', () => {
  mkdirSync(join(home, '.config', 'evoke'), { recursive: true });
  writeFileSync(envFile(), `EVOKE_API_TOKEN=${TOKEN}\n`, { mode: 0o644 });
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
  const legacy = join(home, 'Library', 'LaunchAgents', 'io.mistystep.evoke.sync.plist');
  writeFileSync(legacy, '<plist/>');
  const r = sh([], fake());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(mode(envFile()), 0o600);
  assert.match(r.stdout, /tightened .* to 0600/);
  assert.match(r.stdout, /removed legacy io\.mistystep\.evoke\.sync agent/);
  assert.equal(existsSync(legacy), false);
  assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN));

  const u = sh(['--uninstall'], fake());
  assert.equal(u.status, 0, u.stderr);
  assert.equal(existsSync(plistPath()), false);
  assert.ok(existsSync(envFile()), 'credentials are kept');
  assert.match(readFileSync(join(home, 'launchctl.log'), 'utf8').trim().split('\n').at(-1), new RegExp(`^bootout gui/\\d+/${LABEL}$`));
});

test('guards: non-macOS install, bad interval, unknown flag; no-token install warns without failing', () => {
  if (process.platform !== 'darwin') {
    const r = sh([]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /macOS only/);
  }
  assert.match(sh(['--dry-run'], { EVOKE_SYNC_INTERVAL: 'soon' }).stderr, /whole number of seconds/);
  assert.equal(sh(['--bogus']).status, 2);

  const r = sh([], fake());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no EVOKE_API_TOKEN given/);
  assert.equal(mode(envFile()), 0o600);
  assert.doesNotMatch(readFileSync(envFile(), 'utf8'), /EVOKE_API_TOKEN/);
});

test('--print emits just the plist; evoke sync --install-mac wraps the script', async (t) => {
  const p = sh(['--print']);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(p.stdout.startsWith('<?xml'));
  assertAgent(p.stdout);

  const cliEnv = { ...isolatedEnv(), HOME: home, EVOKE_API_TOKEN: TOKEN, EVOKE_SYNC_NO_PROMPT: '1' };
  t.after(() => rmSync(join(cliEnv.EVOKE_STATE_DIR, '..'), { recursive: true, force: true }));
  delete cliEnv.EVOKE_CONFIG_DIR;
  const r = await runCli(['sync', '--install-mac', '--dry-run'], cliEnv);
  assert.equal(r.code, 0, r.stderr);
  assertAgent(extractPlist(r.stdout));
  assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN));
  const bad = await runCli(['sync', '--install-mac', '--frob'], cliEnv);
  assert.equal(bad.code, 2);
});
