// Runtime configuration for the CLI and host shippers.
//
// Precedence: process environment > ~/.config/evoke/evoke.env > safe defaults.
// Nothing secret has a default; the bearer token must be supplied at runtime.

import { readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_URL = 'https://overmind.mistystep.io/evoke';

export function configDir(env = process.env) {
  return env.EVOKE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'evoke');
}

export function stateDir(env = process.env) {
  return env.EVOKE_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'evoke');
}

/** Parse a dotenv-style file: KEY=VALUE, optional `export`, quotes, # comments. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

export function loadConfig(env = process.env) {
  let file = {};
  try {
    file = parseEnvFile(readFileSync(join(configDir(env), 'evoke.env'), 'utf8'));
  } catch {
    file = {};
  }
  const get = (k, d) => (env[k] != null && env[k] !== '' ? env[k] : file[k] != null && file[k] !== '' ? file[k] : d);
  const access = (suffix) => env[`CF_ACCESS_${suffix}`] || env[`OVERMIND_ACCESS_${suffix}`]
    || file[`CF_ACCESS_${suffix}`] || file[`OVERMIND_ACCESS_${suffix}`] || '';
  return {
    accessClientId: access('CLIENT_ID'),
    accessClientSecret: access('CLIENT_SECRET'),
    url: get('EVOKE_URL', DEFAULT_URL).replace(/\/+$/, ''),
    token: get('EVOKE_API_TOKEN', ''),
    gitBase: get('EVOKE_GIT_BASE', 'https://github.com').replace(/\/+$/, ''),
    boatBin: get('EVOKE_BOAT_BIN', 'boat'),
    boatEnvironment: get('EVOKE_BOAT_ENVIRONMENT', 'default'),
    boatType: get('EVOKE_BOAT_TYPE', 'default'),
    skillsDir: get('EVOKE_SKILLS_DIR', join(homedir(), '.claude', 'skills')),
    host: get('EVOKE_HOST', hostname().split('.')[0] || 'unknown'),
    stateDir: stateDir({ ...file, ...env }),
    timeoutMs: Number(get('EVOKE_HTTP_TIMEOUT_MS', '30000')),
    verdictUrl: get('VERDICT_URL', '').trim().replace(/\/+$/, ''),
    verdictClientId: get('CF_ACCESS_CLIENT_ID', ''),
    verdictClientSecret: get('CF_ACCESS_CLIENT_SECRET', ''),
  };
}
