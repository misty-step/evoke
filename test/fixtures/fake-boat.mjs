#!/usr/bin/env node
// Stand-in for the Boat CLI in tests. A "sandbox" is a directory whose home/
// is used as $HOME; commands run locally with bash. Lifecycle events are
// reported to the test edge (/__log) so tests can assert ordering.

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, existsSync, appendFileSync } from 'node:fs';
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
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--file') {
      const [remote, local] = rest[++i].split('=');
      const dest = join(home(id), remote);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(local, dest);
    }
  }
  if (process.env.FAKE_BOAT_FAIL_NEW) {
    console.error('no capacity');
    process.exit(1);
  }
  await log(`new ${id} ${rest.join(' ').replace(/--file \S+/g, '--file …')}`);
  console.log(JSON.stringify({ sandbox: { id, state: 'running' } }));
} else if (cmd === 'exec') {
  const id = rest[0];
  const dd = rest.indexOf('--');
  await log(`exec ${id}`);
  const r = spawnSync(rest[dd + 1], rest.slice(dd + 2), { stdio: 'inherit', env: { PATH: process.env.PATH, HOME: home(id), LANG: 'C.UTF-8' }, cwd: home(id) });
  process.exit(r.status ?? 1);
} else if (cmd === 'scp') {
  const [src, dst] = rest.filter((a) => a !== '-r');
  const [, remote] = src.split(/:(.*)/s);
  if (!existsSync(remote)) {
    console.error(`scp: ${remote}: No such file or directory`);
    process.exit(1);
  }
  cpSync(remote, dst, { recursive: true });
  await log(`scp ${src}`);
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
