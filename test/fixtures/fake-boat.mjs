#!/usr/bin/env node
// Stand-in for the Boat CLI in tests. A "sandbox" is a directory whose home/
// is used as $HOME; commands run locally with bash. Lifecycle events are
// reported to the test edge (/__log) so tests can assert ordering.

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = process.env.FAKE_BOAT_ROOT;
const logUrl = process.env.FAKE_BOAT_LOG_URL;
if (!root) {
  console.error('FAKE_BOAT_ROOT is not set');
  process.exit(64);
}
const args = process.argv.slice(2).filter((a) => a !== '--no-update');
const [cmd, ...rest] = args;
const home = (id) => join(root, id, 'home');

async function log(e) {
  appendFileSync(join(root, 'events.log'), `${e}\n`);
  if (logUrl) await fetch(`${logUrl}/__log?e=${encodeURIComponent(e)}`).catch(() => {});
}

if (cmd === 'new') {
  const id = `sbx_fake${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
  mkdirSync(home(id), { recursive: true });
  const vars = rest.includes('--no-env') ? {} : JSON.parse(process.env.FAKE_BOAT_ACCOUNT_ENV || '{}');
  const logged = [...rest];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--file') {
      const [remote, local] = rest[++i].split('=');
      const dest = join(home(id), remote);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(local, dest);
      logged[i] = '…';
    } else if (rest[i] === '--env') {
      const assignment = rest[++i];
      const eq = assignment.indexOf('=');
      const key = assignment.slice(0, eq);
      vars[key] = assignment.slice(eq + 1);
      logged[i] = key;
    }
  }
  writeFileSync(join(root, id, 'env.json'), JSON.stringify(vars), { mode: 0o600 });
  if (process.env.FAKE_BOAT_FAIL_NEW) {
    console.error('no capacity');
    process.exit(1);
  }
  await log(`new ${id} ${logged.join(' ')}`);
  console.log(JSON.stringify({ sandbox: { id, state: 'running' } }));
} else if (cmd === 'exec') {
  // boat exec [--json] [--stream] [--timeout <s>] <id> -- <argv...>
  const dd = rest.indexOf('--');
  const opts = rest.slice(0, dd);
  const argv = rest.slice(dd + 1);
  const json = opts.includes('--json');
  const id = opts.filter((a, i) => !a.startsWith('--') && opts[i - 1] !== '--timeout')[0];
  const envFile = join(root, id, 'env.json');
  const vars = existsSync(envFile) ? JSON.parse(readFileSync(envFile, 'utf8')) : {};
  const env = { PATH: process.env.PATH, HOME: home(id), LANG: 'C.UTF-8', ...vars };
  if (!json) {
    await log(`exec ${id}`);
    const r = spawnSync(argv[0], argv.slice(1), { stdio: 'inherit', env, cwd: home(id) });
    process.exit(r.status ?? 1);
  }
  await log(`exec ${id} --json ${argv[0]}`);
  const r = spawnSync(argv[0], argv.slice(1), { env, cwd: home(id), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let stdout = r.stdout || '';
  if (process.env.FAKE_BOAT_TRACK_PULL) {
    const packed = /^__EVOKE_PULL__ (\/tmp\/\.evoke-pull-\d+) /m.exec(stdout);
    if (packed) await log(`packed ${packed[1]}`);
  }
  // Simulate Boat's output cap on chunk reads.
  const cap = Number(process.env.FAKE_BOAT_TRUNCATE_AT || 0);
  const stdoutTruncated = cap > 0 && argv[0] === 'cat' && stdout.length > cap;
  if (stdoutTruncated) stdout = stdout.slice(0, cap);
  const exitCode = r.status ?? 1;
  console.log(JSON.stringify({ exitCode, success: exitCode === 0, stdout, stdoutTruncated, stderr: r.stderr || '', stderrTruncated: false, timedOut: false }));
  process.exit(exitCode);
} else if (cmd === 'scp') {
  // Headless control planes have no SSH; evoke must never depend on scp.
  await log(`scp ${rest.join(' ')}`);
  console.error('ssh: connect to host: Connection refused');
  process.exit(1);
} else if (cmd === 'delete') {
  const id = rest[0];
  rmSync(join(root, id), { recursive: true, force: true });
  await log(`delete ${id}`);
  console.log(JSON.stringify({ deleted: id }));
} else if (cmd === 'prompt') {
  const id = rest[0];
  const model = rest[rest.indexOf('--model') + 1];
  await log(`prompt ${id} ${model}`);
  console.log(`Paper from ${model}: ship it, with tests. Confidence 80.`);
} else {
  console.error(`fake boat: unsupported ${cmd}`);
  process.exit(64);
}
