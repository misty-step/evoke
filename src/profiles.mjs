import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './config.mjs';
import { MAX_DOCUMENT_BYTES, parseYaml } from './rules.mjs';
import { scrub } from './scrub.mjs';

const SCHEMA = 'evoke.profiles/v1';
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CAPABILITIES = ['browser', 'write', 'deploy'];
const PROFILE_FIELDS = ['skills', 'optional_skills', 'mcps', 'env_allowlist', 'capabilities', 'default_ttl'];
const DEFAULT_PROFILES = {
  'ui-design': {
    skills: ['prototype', 'emil-design-eng', 'animate'],
    mcps: ['juice'],
    env_allowlist: ['DISPLAY', 'JUICE_API_KEY'],
    capabilities: { browser: true, write: true, deploy: false },
    default_ttl: 2400,
  },
  backend: {
    optional_skills: ['design', 'verify'],
    env_allowlist: ['GH_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
    capabilities: { browser: false, write: true, deploy: true },
    default_ttl: 2400,
  },
  verifier: {
    optional_skills: ['review-animations'],
    env_allowlist: ['DISPLAY'],
    capabilities: { browser: true, write: false, deploy: false },
    default_ttl: 1800,
  },
};
const DEFAULT_MCPS = {
  juice: { url: 'https://api.tryjuice.ai/mcp', bearer_token_env: 'JUICE_API_KEY' },
};

export class ProfileError extends Error {}

function object(value, label, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProfileError(`${label} must be a mapping`);
  }
  if (fields && Object.keys(value).some((key) => !fields.includes(key))) {
    throw new ProfileError(`${label} accepts only these fields: ${fields.join(', ')}`);
  }
  return value;
}

function validName(name) {
  return typeof name === 'string' && NAME.test(name) && scrub(name).redactions === 0;
}

function validEnvKey(key) {
  return typeof key === 'string' && ENV_KEY.test(key) && !/^(?:EVOKE_|BOAT_)/.test(key);
}

function list(value, label, valid) {
  if (!Array.isArray(value) || !value.every(valid)) throw new ProfileError(`${label} must be a list of valid names`);
  return [...new Set(value)];
}

function mcpSelection(value, label) {
  if (validName(value)) return value;
  const { name, required } = object(value, label, ['name', 'required']);
  if (!validName(name) || typeof required !== 'boolean') {
    throw new ProfileError(`${label} needs a valid name and a boolean required field`);
  }
  return { name, required };
}

function parseProfile(name, definition, defaults) {
  const label = `profile "${name}"`;
  const raw = object(definition, label, PROFILE_FIELDS);
  const values = { skills: [], optional_skills: [], env_allowlist: [], mcps: [], default_ttl: 3600, ...defaults, ...raw };
  const capabilities = {
    browser: false, write: false, deploy: false,
    ...defaults?.capabilities,
    ...(Object.hasOwn(raw, 'capabilities') ? object(raw.capabilities, `${label}.capabilities`, CAPABILITIES) : {}),
  };
  if (Object.values(capabilities).some((value) => typeof value !== 'boolean')) {
    throw new ProfileError(`${label}.capabilities must contain booleans`);
  }
  const env_allowlist = list(values.env_allowlist, `${label}.env_allowlist`, validEnvKey);
  if ((name === 'verifier' || name === 'ui-design') &&
      (env_allowlist.some((key) => !defaults.env_allowlist.includes(key)) || capabilities.deploy ||
        (name === 'verifier' && capabilities.write))) {
    throw new ProfileError(`${label} overrides cannot expand its credential, write, or deploy access`);
  }
  if (!Array.isArray(values.mcps)) throw new ProfileError(`${label}.mcps must be a list`);
  if (!Number.isInteger(values.default_ttl) || values.default_ttl < 60 || values.default_ttl > 86_400) {
    throw new ProfileError(`${label}.default_ttl must be an integer between 60 and 86400 seconds`);
  }
  return {
    name,
    skills: list(values.skills, `${label}.skills`, validName),
    optional_skills: list(values.optional_skills, `${label}.optional_skills`, validName),
    mcps: values.mcps.map((item) => mcpSelection(item, `${label}.mcps entry`)),
    env_allowlist,
    capabilities,
    default_ttl: values.default_ttl,
  };
}

function publicString(value) {
  return typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value) && scrub(value).redactions === 0;
}

function parseMcpServer(name, definition) {
  const label = `MCP server "${name}"`;
  const raw = object(definition, label, ['url', 'bearer_token_env', 'command', 'args', 'env', 'required']);
  const { required = false } = raw;
  if (typeof required !== 'boolean') throw new ProfileError(`${label}.required must be a boolean`);
  if (Object.hasOwn(raw, 'url')) {
    if (['command', 'args', 'env'].some((key) => Object.hasOwn(raw, key))) {
      throw new ProfileError(`${label} must use either an HTTP URL or a stdio command`);
    }
    let url;
    try {
      if (publicString(raw.url)) url = new URL(raw.url);
    } catch { /* handled below */ }
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new ProfileError(`${label}.url must be an HTTPS URL without embedded credentials, query, or fragment`);
    }
    const keys = Object.hasOwn(raw, 'bearer_token_env') ? [raw.bearer_token_env] : [];
    if (!keys.every(validEnvKey)) throw new ProfileError(`${label}.bearer_token_env must be an environment variable name`);
    const config = { type: 'http', url: url.href };
    if (keys.length) config.headers = { Authorization: `Bearer \${${keys[0]}}` };
    return { required, keys, config };
  }
  const { command, args = [], env = [] } = raw;
  if (Object.hasOwn(raw, 'bearer_token_env') || !publicString(command) || !Array.isArray(args) ||
      args.some((arg) => arg !== '' && !publicString(arg)) || /\$\{/.test([command, ...args].join('\n'))) {
    throw new ProfileError(`${label} needs a stdio command and public arguments; use env for credentials`);
  }
  const keys = list(env, `${label}.env`, validEnvKey);
  const config = {
    type: 'stdio', command, args,
    env: Object.fromEntries(keys.map((key) => [key, `\${${key}}`])),
  };
  return { required, keys, config };
}

function readDocument(file, explicit) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (!explicit && err.code === 'ENOENT') return {};
    throw new ProfileError(`cannot read profiles file (${err.code || 'read error'}): ${file}`);
  }
  if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw new ProfileError('profiles file exceeds 256 KiB');
  try {
    const body = text.trim();
    return body.startsWith('{') ? JSON.parse(body) : parseYaml(text) ?? {};
  } catch {
    throw new ProfileError('invalid profiles file: expected JSON or an evoke YAML mapping');
  }
}

export function loadProfiles({ file, env = process.env } = {}) {
  const doc = object(readDocument(file || join(configDir(env), 'profiles.yaml'), Boolean(file)), 'profiles document');
  const wrapped = ['profiles', 'mcp_servers', 'schema'].some((key) => Object.hasOwn(doc, key));
  if (wrapped) object(doc, 'profiles document', ['schema', 'profiles', 'mcp_servers']);
  if (Object.hasOwn(doc, 'schema') && doc.schema !== SCHEMA) throw new ProfileError(`profiles schema must be ${SCHEMA}`);
  const overrides = wrapped && !Object.hasOwn(doc, 'profiles') ? {} : object(wrapped ? doc.profiles : doc, 'profiles');
  const servers = Object.hasOwn(doc, 'mcp_servers') ? object(doc.mcp_servers, 'mcp_servers') : {};
  const profiles = new Map();
  for (const [name, raw] of Object.entries({ ...DEFAULT_PROFILES, ...overrides })) {
    if (!validName(name)) throw new ProfileError('invalid profile name');
    const defaults = Object.hasOwn(DEFAULT_PROFILES, name) ? DEFAULT_PROFILES[name] : undefined;
    profiles.set(name, parseProfile(name, raw, defaults));
  }
  const mcps = new Map();
  for (const [name, raw] of Object.entries({ ...DEFAULT_MCPS, ...servers })) {
    if (!validName(name)) throw new ProfileError('invalid MCP server name');
    mcps.set(name, parseMcpServer(name, raw));
  }
  return { profiles, mcps };
}

export function getProfile(profiles, name) {
  if (!validName(name)) throw new ProfileError('invalid --profile name');
  const profile = profiles.get(name);
  if (!profile) throw new ProfileError(`unknown profile "${name}"; see evoke profiles list`);
  return profile;
}

function selectMcps(profile, requested, servers, envValues) {
  const selected = new Map();
  for (const item of [...profile.mcps, ...requested]) {
    const name = typeof item === 'string' ? item : item.name;
    if (!validName(name)) throw new ProfileError('invalid --mcp name');
    const server = servers.get(name);
    if (!server) throw new ProfileError(`unknown MCP server "${name}"`);
    const required = typeof item === 'string' ? server.required : item.required;
    selected.set(name, selected.get(name) || required);
  }
  const configs = [];
  for (const [name, required] of selected) {
    const { keys, config } = servers.get(name);
    const denied = keys.find((key) => !profile.env_allowlist.includes(key));
    if (denied && (required || requested.includes(name))) {
      throw new ProfileError(`MCP server "${name}" requires ${denied}, which is not allowed by profile "${profile.name}"`);
    }
    const missing = keys.filter((key) => !Object.hasOwn(envValues, key));
    if (missing.length && !required) continue;
    if (missing.length) throw new ProfileError(`MCP server "${name}" requires environment variables: ${missing.join(', ')}`);
    configs.push([name, config]);
  }
  return { mcpServers: Object.fromEntries(configs) };
}

export function resolveRunProfile({ profile: name, profilesFile: file, envKeys = [], mcps: requested = [] }, env = process.env) {
  if (name == null) {
    if (file != null || envKeys.length || requested.length) throw new ProfileError('--profiles-file, --env, and --mcp require --profile');
    return null;
  }
  const { profiles, mcps } = loadProfiles({ file, env });
  const profile = getProfile(profiles, name);
  for (const key of envKeys) {
    if (typeof key !== 'string' || !ENV_KEY.test(key)) throw new ProfileError('--env expects a variable NAME from the profile env_allowlist');
    if (!profile.env_allowlist.includes(key)) throw new ProfileError(`--env ${key} is not allowed by profile "${name}"`);
  }
  const keys = envKeys.length ? [...new Set(envKeys)] : profile.env_allowlist;
  const envValues = Object.fromEntries(keys.filter((key) => Object.hasOwn(env, key) && env[key]).map((key) => [key, env[key]]));
  return { profile, envValues, mcp: selectMcps(profile, requested, mcps, envValues) };
}
