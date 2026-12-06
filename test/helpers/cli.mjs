import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../../bin/evoke.mjs', import.meta.url));
export const FAKE_BOAT = fileURLToPath(new URL('../fixtures/fake-boat.mjs', import.meta.url));

/** Isolated env: temp state/config dirs, no inherited evoke settings. */
export function isolatedEnv(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evoke-cli-'));
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('EVOKE_') || k.startsWith('FAKE_BOAT')) delete env[k];
  return {
    ...env,
    EVOKE_STATE_DIR: join(dir, 'state'),
    EVOKE_CONFIG_DIR: join(dir, 'config'),
    EVOKE_URL: 'http://127.0.0.1:9',
    EVOKE_HOST: 'testhost',
    FAKE_BOAT_ROOT: join(dir, 'boat'),
    EVOKE_BOAT_BIN: FAKE_BOAT,
    ...extra,
  };
}

/** Run the CLI asynchronously (the test edge shares this event loop). */
export function runCli(args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* not JSON */ }
      resolve({ code, stdout, stderr, json });
    });
  });
}
