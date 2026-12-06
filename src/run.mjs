import { compileContext, contextPreamble, readContextDir } from './context.mjs';
// `evoke run` and `evoke put`: self-recording execution on an ephemeral Boat VM.
//
// Contract:
//   1. Start strictly from a remote ref; base_sha is a peeled commit SHA.
//   2. Boot a disposable VM with an explicit TTL; clone exactly base_sha there.
//   3. Inject run metadata and only the task credentials allowed by its profile.
//   4. Scrub every byte that leaves the VM through src/scrub.mjs.
//   5. POST the immutable run record and wait for a 200/201 ACK *before* the VM
//      is deleted; if the edge is unreachable the record lands in the durable
//      local outbox instead. The VM is always torn down in `finally`.

import { parseRunCost, RUN_COST_FLAGS } from './cost.mjs';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve as resolvePath, extname } from 'node:path';
import { scrubValue, scrub, isTextLike } from './scrub.mjs';
import { sha256Hex, newId } from './hash.mjs';
import { request } from './api.mjs';
import { enqueue, flushOutbox } from './outbox.mjs';
import { parseRepoSpec, repoUrl, resolveRemoteRef } from './git.mjs';
import { contextUploads, createBoat, runProcess, PULL_CHUNK_BYTES } from './boat.mjs';
import { ProfileError, resolveRunProfile } from './profiles.mjs';
import { UsageError } from './errors.mjs';

export const EVIDENCE = Object.freeze(['verified', 'unverified', 'failed', 'none']);
export const ARTIFACT_KINDS = Object.freeze(['video', 'screenshot', 'log', 'blob']);
export const RUN_KINDS = Object.freeze(['verify', 'deploy', 'scout', 'canary', 'ops']);
export const TWINCAST_BUILD_COMMAND = 'evoke twincast --vary <model|reasoning|prompt|skill>';
export const SETUP_FAILED_EXIT = 97;
const MAX_TRANSCRIPT = 2 * 1024 * 1024;
const MAX_OUTPUT_TEXT = 64 * 1024;
const MAX_ARTIFACTS = 200;
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
export const MAX_STAGE_BYTES = 32 * 1024 * 1024;
const MAX_PROMPT_BYTES = 1024 * 1024;

export function shellQuote(arg) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

/** A single argument is a shell string; several are an argv to be quoted. */
export function commandString(argv) {
  if (argv.length === 1) return argv[0];
  return argv.map(shellQuote).join(' ');
}

const CONTENT_TYPES = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.jsonl': 'application/x-ndjson',
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.cast': 'application/x-asciicast', '.pdf': 'application/pdf',
};

export function guessContentType(filename) {
  return CONTENT_TYPES[extname(filename).toLowerCase()] || 'application/octet-stream';
}

export function guessKind(filename) {
  const ct = guessContentType(filename);
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('image/')) return 'screenshot';
  if (ct.startsWith('text/') || /\.(log|cast)$/i.test(filename)) return 'log';
  return 'blob';
}

/**
 * Resolve skill names to files and hash them. A referenced skill that cannot
 * be found fails the run: an unprovable skill set is not a recordable run.
 */
export async function hashSkills(names, skillsDir, optional = []) {
  const required = new Set(names);
  const out = new Map();
  for (const name of new Set([...names, ...optional])) {
    const candidates = existsSync(name) && statSync(name).isFile()
      ? [name]
      : [join(skillsDir, name, 'SKILL.md'), join(skillsDir, `${name}.md`), join(skillsDir, name)];
    const file = candidates.find((p) => existsSync(p) && statSync(p).isFile());
    if (!file) {
      if (required.has(name)) throw new Error(`skill "${name}" not found (looked in ${skillsDir})`);
      continue;
    }
    const skillName = basename(name).replace(/\.md$/, '');
    const existing = out.get(skillName);
    if (existing) {
      if (realpathSync(file) !== realpathSync(existing.file)) throw new Error(`multiple skill files resolve to "${skillName}"`);
      continue;
    }
    const content = readFileSync(file);
    out.set(skillName, { name: skillName, file, sha256: await sha256Hex(content), bytes: content.length, content });
  }
  return [...out.values()];
}

export function buildRunScript({ runId, repo, url, baseSha, ref, seat, model, effort, command, record, outDir, duelId, prompt, context, stage, profile, depth = 1 }) {
  const env = {
    EVOKE_RUN_ID: runId,
    EVOKE_REPO: repo,
    EVOKE_REF: ref,
    EVOKE_BASE_SHA: baseSha,
    EVOKE_SEAT: seat || '',
    EVOKE_MODEL: model ?? '',
    EVOKE_EFFORT: effort ?? '',
    EVOKE_DUEL_ID: duelId || '',
    EVOKE_SKILLS_DIR: '$HOME/.evoke/skills',
  };
  if (context) {
    env.EVOKE_TASTE_CONTEXT = '$HOME/.evoke/taste-context.md';
    env.EVOKE_SCIENCE_CONTEXT = '$HOME/.evoke/science-context.md';
    env.EVOKE_CONTEXT_DIGEST = context.context_digest;
  }
  if (prompt) env.EVOKE_PROMPT_FILE = '$HOME/.evoke/prompt.md';
  if (stage) env.EVOKE_STAGE_DIR = '$HOME/.evoke/stage';
  if (profile) {
    env.EVOKE_PROFILE_FILE = '$HOME/.evoke/profile.json';
    env.EVOKE_MCP_FILE = '$HOME/.evoke/mcp.json';
  }
  if (record) env.EVOKE_OUT = outDir;
  const homeRelative = new Set(['EVOKE_TASTE_CONTEXT', 'EVOKE_SCIENCE_CONTEXT', 'EVOKE_SKILLS_DIR', 'EVOKE_PROMPT_FILE', 'EVOKE_STAGE_DIR', 'EVOKE_PROFILE_FILE', 'EVOKE_MCP_FILE']);
  const exports = Object.entries(env)
    .map(([k, v]) => (homeRelative.has(k) ? `export ${k}="${v}"` : `export ${k}=${shellQuote(v)}`))
    .join('\n');
  return [
    '#!/usr/bin/env bash',
    'set -uo pipefail',
    exports,
    record ? 'rm -rf "$EVOKE_OUT"; mkdir -p "$EVOKE_OUT"' : '',
    stage ? 'mkdir -p "$EVOKE_STAGE_DIR" && tar -C "$EVOKE_STAGE_DIR" -xzf "$HOME/.evoke/stage.tar.gz" || { echo "evoke: stage unpack failed" >&2; exit 97; }' : '',
    `W="$HOME/evoke-work/${runId}"`,
    'rm -rf "$W"; mkdir -p "$W" && cd "$W" || exit 97',
    'git init -q . && git remote add origin ' + shellQuote(url) + ' || exit 97',
    `git fetch -q ${depth ? `--depth ${depth} ` : ''}origin ${baseSha} 2>/dev/null || git fetch -q origin || { echo "evoke: fetch failed" >&2; exit 97; }`,
    `git -c advice.detachedHead=false checkout -q ${baseSha} || { echo "evoke: checkout failed" >&2; exit 97; }`,
    `[ "$(git rev-parse HEAD)" = "${baseSha}" ] || { echo "evoke: HEAD is not base_sha" >&2; exit 97; }`,
    "printf '\\n__EVOKE_BEGIN__\\n'",
    `( ${command}\n)`,
    'code=$?',
    `printf '\\n__EVOKE_END__ exit=%s head=%s\\n' "$code" "$(git rev-parse HEAD 2>/dev/null || echo unknown)"`,
    'exit "$code"',
    '',
  ].filter((l) => l !== '').join('\n') + '\n';
}

/** Line-buffered scrubber for live terminal output (records are scrubbed whole). */
export class LineScrubber {
  constructor(write, redact = scrub) {
    this.write = write;
    this.redact = redact;
    this.buf = '';
    this.inPem = false;
  }
  push(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) !== -1) {
      this.emit(this.buf.slice(0, i + 1));
      this.buf = this.buf.slice(i + 1);
    }
  }
  emit(line) {
    if (/__EVOKE_(BEGIN|END)__/.test(line)) return;
    if (this.inPem) {
      if (/-----END [A-Z0-9 ]*PRIVATE KEY/.test(line)) this.inPem = false;
      return;
    }
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY/.test(line) && !/-----END/.test(line)) this.inPem = true;
    const nl = line.endsWith('\n') ? '\n' : '';
    this.write(this.redact(nl ? line.slice(0, -1) : line).text + nl);
  }
  end() {
    if (this.buf) this.emit(this.buf);
    this.buf = '';
  }
}

/** Parse the in-VM markers out of the transcript. */
export function parseTranscript(raw) {
  const begin = raw.indexOf('__EVOKE_BEGIN__');
  const endRe = /__EVOKE_END__ exit=(\d+) head=([0-9a-f]{40,64}|unknown)/;
  const m = endRe.exec(raw);
  const body = raw
    .slice(begin === -1 ? 0 : begin + '__EVOKE_BEGIN__\n'.length, m ? m.index : raw.length)
    .replace(/\n$/, '');
  return {
    started: begin !== -1,
    exitCode: m ? Number(m[1]) : null,
    headSha: m && m[2] !== 'unknown' ? m[2] : null,
    setupLog: begin === -1 ? raw : raw.slice(0, begin),
    body,
  };
}

function capTranscript(text) {
  if (text.length <= MAX_TRANSCRIPT) return text;
  const half = MAX_TRANSCRIPT / 2;
  return `${text.slice(0, half)}\n[... ${text.length - MAX_TRANSCRIPT} chars elided by evoke ...]\n${text.slice(-half)}`;
}

/**
 * Upload bytes to the content-addressed blob store. Text-like content is
 * scrubbed first, so the hash covers exactly the stored (scrubbed) bytes.
 * On a retryable failure the upload is queued in the outbox.
 */
export async function uploadBlob(cfg, { bytes, filename, kind, contentType, runId, redact = scrub }) {
  let body = Buffer.from(bytes);
  let redactions = 0;
  const ct = contentType || guessContentType(filename);
  if (isTextLike(ct, filename)) {
    const r = redact(body.toString('utf8'));
    body = Buffer.from(r.text, 'utf8');
    redactions = r.redactions;
  }
  const sha256 = await sha256Hex(body);
  const headers = {
    'content-type': ct,
    'x-evoke-filename': encodeURIComponent(basename(filename)),
    'x-evoke-kind': kind || guessKind(filename),
    'x-evoke-sha256': sha256,
  };
  if (runId) headers['x-evoke-run'] = runId;
  try {
    const res = await request(cfg, 'POST', '/v1/blobs', { body, headers });
    const verified = res.ack && res.data?.sha256 === sha256;
    return { ...res.data, sha256, bytes: body.length, redactions, acked: res.ack, verified, url: `${cfg.url}/v1/blobs/${sha256}` };
  } catch (err) {
    if (err.retryable === false) return { sha256, bytes: body.length, redactions, acked: false, verified: false, error: err.message };
    const q = enqueue(cfg, { method: 'POST', path: '/v1/blobs', body_b64: body.toString('base64'), headers, label: `blob ${basename(filename)}` });
    return { sha256, r2_key: `blobs/sha256/${sha256}`, bytes: body.length, redactions, acked: false, verified: false, queued: q.id, error: err.message, url: `${cfg.url}/v1/blobs/${sha256}` };
  }
}

/** POST an immutable run record; returns { acked, queued?, data? }. */
export async function postRunRecord(cfg, record) {
  try {
    const res = await request(cfg, 'POST', '/v1/runs', { json: record });
    if (res.ack && res.data?.ack === true) return { acked: true, data: res.data };
    throw Object.assign(new Error(`edge did not acknowledge run (HTTP ${res.status})`), { retryable: true });
  } catch (err) {
    if (err.retryable === false && err.status) return { acked: false, rejected: true, error: err.message };
    const q = enqueue(cfg, { method: 'POST', path: '/v1/runs', json: record, label: `run ${record.run_id}` });
    return { acked: false, queued: q.id, error: err.message };
  }
}

function walkFiles(dir) {
  const out = [];
  const visit = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) visit(p);
      else if (ent.isFile()) out.push(p);
    }
  };
  if (existsSync(dir)) visit(dir);
  return out.sort();
}

/**
 * Decide evidence_status independently of exit_code.
 *   none        evidence was not requested (no --record)
 *   unverified  requested, but nothing was produced or uploads are still queued
 *   failed      requested, and collection/upload failed or a hash did not match
 *   verified    every artifact was stored and its SHA-256 confirmed by the edge
 */
export function evidenceStatus({ record, collectError, artifacts }) {
  if (!record) return 'none';
  if (collectError) return 'failed';
  if (artifacts.length === 0) return 'unverified';
  if (artifacts.some((a) => a.error && !a.queued)) return 'failed';
  if (artifacts.some((a) => a.acked && !a.verified)) return 'failed';
  if (artifacts.some((a) => !a.acked)) return 'unverified';
  return 'verified';
}

/** Read a --prompt file; missing, non-file, empty, or oversized fails closed. */
export function readPromptFile(file) {
  let st;
  try {
    st = statSync(file);
  } catch (err) {
    throw new Error(`--prompt file not found: ${file} (${err.code || err.message})`);
  }
  if (!st.isFile()) throw new Error(`--prompt must be a file: ${file}`);
  if (st.size > MAX_PROMPT_BYTES) throw new Error(`--prompt file exceeds ${MAX_PROMPT_BYTES} bytes: ${file}`);
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) throw new Error(`--prompt file is empty: ${file}`);
  return text;
}

/** Resolve a --stage directory; missing or non-directory fails closed. */
export function checkStageDir(dir) {
  let st;
  try {
    st = statSync(dir);
  } catch (err) {
    throw new Error(`--stage directory not found: ${dir} (${err.code || err.message})`);
  }
  if (!st.isDirectory()) throw new Error(`--stage must be a directory: ${dir}`);
  return resolvePath(dir);
}

/**
 * Pack a --stage directory into a gzipped tarball at `dest`. The tarball is
 * unpacked at $EVOKE_STAGE_DIR in the VM. Over `maxBytes` fails closed.
 */
export async function packStage(dir, dest, { maxBytes = MAX_STAGE_BYTES } = {}) {
  const src = checkStageDir(dir);
  // COPYFILE_DISABLE keeps macOS tar from adding ._ AppleDouble files.
  const res = await runProcess('tar', ['-czf', dest, '-C', src, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (res.code !== 0) throw new Error(`--stage: tar failed (${res.code}): ${res.stderr.trim().split('\n').pop()}`);
  const bytes = statSync(dest).size;
  if (bytes > maxBytes) throw new Error(`--stage tarball is ${bytes} bytes, over the ${maxBytes}-byte limit: ${dir}`);
  const content = readFileSync(dest);
  return { bytes, sha256: await sha256Hex(content) };
}

export function parseRunArgs(argv) {
  const dd = argv.indexOf('--');
  const flags = dd === -1 ? argv : argv.slice(0, dd);
  const cmd = dd === -1 ? [] : argv.slice(dd + 1);
  const opts = { record: false, dryRun: false, json: false, ttl: null, depth: 1, skills: [], mcps: [], envKeys: [], profile: null, profilesFile: null, seat: null, spec: null, prompt: null, promptFile: null, stage: null, runKind: 'ops', cmd };
  for (let i = 0; i < flags.length; i += 1) {
    const a = flags[i];
    const val = () => {
      const next = flags[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`${a} needs a value`);
      return flags[++i];
    };
    const names = () => val().split(',').map((s) => s.trim()).filter(Boolean);
    if (a === '--seat') opts.seat = val();
    else if (a === '--skills') opts.skills.push(...names());
    else if (a === '--mcp') opts.mcps.push(...names());
    else if (a === '--profile') opts.profile = val();
    else if (a === '--profiles-file') opts.profilesFile = val();
    else if (a === '--env') opts.envKeys.push(val());
    else if (a.startsWith('--env=')) throw new ProfileError('--env expects a variable NAME from the profile env_allowlist');
    else if (a === '--record') opts.record = true;
    else if (a === '--kind') {
      opts.runKind = val();
      validateRunKind(opts);
    }
    else if (a === '--governance') {
      const ids = [...new Set([...(opts.governanceIds ?? []), ...names()])];
      if (!ids.length || ids.length > 100 || ids.some(id => !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(id))) {
        throw new UsageError('--governance needs 1–100 comma-separated governance IDs');
      }
      opts.governanceIds = ids;
    }
    else if (a === '--with-context') opts.withContext = true;
    else if (a === '--context-dir') opts.contextDir = val();
    else if (a === '--prompt') opts.promptFile = val();
    else if (a === '--stage') opts.stage = val();
    else if (a === '--ttl') opts.ttl = Number(val());
    else if (a === '--depth') {
      const value = val();
      if (!/^\d+$/.test(value) || Number(value) > 2_147_483_647) throw new UsageError('--depth must be an integer between 0 and 2147483647');
      opts.depth = Number(value);
    }
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (RUN_COST_FLAGS.has(a)) (opts.cost ??= {})[RUN_COST_FLAGS.get(a)] = parseRunCost(a, val());
    else if (a.startsWith('-')) throw new Error(`unknown flag for evoke run: ${a}`);
    else if (!opts.spec) opts.spec = a;
    else throw new Error(`unexpected argument: ${a} (put the command after --)`);
  }
  if (!opts.spec) throw new Error('usage: evoke run <owner/repo@ref> [flags] -- <cmd...>');
  if (cmd.length === 0) throw new Error('missing command: evoke run <owner/repo@ref> -- <cmd...>');
  if (opts.ttl !== null && (!Number.isInteger(opts.ttl) || opts.ttl < 60 || opts.ttl > 86_400)) throw new Error('--ttl must be an integer between 60 and 86400 seconds');
  if (opts.seat && !/^[A-Za-z0-9_.:-]{1,64}$/.test(opts.seat)) throw new Error('--seat must be 1-64 chars of [A-Za-z0-9_.:-]');
  if (opts.promptFile !== null) opts.prompt = readPromptFile(opts.promptFile);
  if (opts.stage !== null) opts.stage = checkStageDir(opts.stage);
  return opts;
}

function validateRunKind({ runKind = 'ops', kind, duelId }) {
  if (runKind === 'build') {
    if (kind === 'duel_arm' && duelId) return;
    throw new UsageError(`Agent builds must use ${TWINCAST_BUILD_COMMAND}.`);
  }
  if (!RUN_KINDS.includes(runKind)) throw new UsageError(`--kind must be one of: ${RUN_KINDS.join(', ')}`);
}

function scopedScrubber(profile, env) {
  const values = profile.env_allowlist.filter((key) => key !== 'DISPLAY').map((key) => env[key] || '');
  const parts = [...new Set(values.flatMap((value) => [value, ...value.split(/\r?\n/)]).filter(Boolean))];
  if (!parts.length) return scrub;
  const escaped = parts.sort((a, b) => b.length - a.length).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(escaped.join('|'), 'g');
  return (text) => {
    let matches = 0;
    const clean = text.replace(pattern, () => {
      matches += 1;
      return '[REDACTED:profile_env]';
    });
    const result = scrub(clean);
    return { ...result, redactions: result.redactions + matches };
  };
}

export async function prepareRunInputs(cfg, opts, env = process.env) {
  const scoped = resolveRunProfile(opts, env);
  const profile = scoped?.profile;
  const redact = profile ? scopedScrubber(profile, env) : scrub;
  const skills = await hashSkills([...(profile?.skills || []), ...(opts.skills || [])], cfg.skillsDir, profile?.optional_skills);
  if (profile) {
    for (const { url, command, args } of Object.values(scoped.mcp.mcpServers)) {
      if ([url, command, ...(args || [])].some((value) => value && redact(value).redactions)) {
        throw new ProfileError('MCP configuration contains a credential; use environment variable references');
      }
    }
  }
  return { scoped, redact, skills };
}

/**
 * Execute one recorded run. `io` receives { out, err } writers.
 * Returns { exitCode, record, ack }.
 */
export async function executeRun(cfg, opts, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }, env = process.env, prepared = null) {
  validateRunKind(opts);
  const started = Date.now();
  const runId = opts.runId || newId('run');
  const { scoped, redact, skills } = prepared ?? await prepareRunInputs(cfg, opts, env);
  const profile = scoped?.profile;
  const ttl = opts.ttl ?? profile?.default_ttl ?? 3600;
  const profileMeta = profile && {
    profile: profile.name,
    capabilities: profile.capabilities,
    mcps: Object.keys(scoped.mcp.mcpServers),
    env_keys: Object.keys(scoped.envValues),
  };
  const profileConfig = profile && {
    name: profile.name,
    skills: skills.map((skill) => skill.name),
    mcps: profileMeta.mcps,
    capabilities: profile.capabilities,
    env_allowlist: profile.env_allowlist,
    env_keys: profileMeta.env_keys,
    default_ttl: profile.default_ttl,
  };
  let resolved = opts.resolved;
  let resolveError = null;
  if (!resolved) {
    try {
      resolved = await resolveRemoteRef(opts.spec, { gitBase: cfg.gitBase });
    } catch (err) {
      // Real runs fail closed. A dry run reports the problem in its plan.
      if (!opts.dryRun) {
        if (profile) throw new Error(redact(err.message).text);
        throw err;
      }
      resolveError = redact(err.message).text;
      const p = parseRepoSpec(opts.spec);
      resolved = { ...p, url: repoUrl(cfg.gitBase, p.owner, p.repo), base_sha: null, resolved_ref: null, ref_type: null, peeled: false };
    }
  }
  const repo = `${resolved.owner}/${resolved.repo}`;
  const command = commandString(opts.cmd);
  const recordedCommand = redact(profile ? commandString(opts.cmd.map((arg) => redact(arg).text)) : command).text;
  const outDir = `/tmp/evoke-out/${runId}`;
  const boat = createBoat(cfg);
  const context = opts.context ?? (opts.contextDir ? await readContextDir(opts.contextDir, cfg)
    : opts.withContext ? await compileContext(cfg, { env }) : null);
  const scriptArgs = { context, runId, repo, url: resolved.url, baseSha: resolved.base_sha || '<unresolved>', ref: resolved.ref, seat: opts.seat, model: opts.model, effort: opts.effort, command, record: opts.record, outDir, duelId: opts.duelId, prompt: Boolean(context || opts.prompt), stage: Boolean(opts.stage), profile: Boolean(profile), depth: opts.depth };
  const script = buildRunScript(scriptArgs);
  const promptText = (context ? contextPreamble(context) : '') + (opts.prompt ? redact(opts.prompt).text : '');
  const runCommand = 'bash "$HOME/.evoke/run.sh"';
  const uploads = [{ name: 'run.sh', remote: '.evoke/run.sh', content: script, placeholder: '<script>', mode: 0o700 }];
  if (context) uploads.push(...contextUploads(context.files));
  if (opts.stage) uploads.push({ name: 'stage.tar.gz', remote: '.evoke/stage.tar.gz', placeholder: '<stage.tar.gz>' });
  if (promptText) uploads.push({ name: 'prompt.md', remote: '.evoke/prompt.md', content: promptText, placeholder: '<prompt>' });
  if (profile) {
    uploads.push(
      { name: 'profile.json', remote: '.evoke/profile.json', content: JSON.stringify(profileConfig, null, 2) + '\n', placeholder: '<profile.json>' },
      { name: 'mcp.json', remote: '.evoke/mcp.json', content: JSON.stringify(scoped.mcp, null, 2) + '\n', placeholder: '<mcp.json>' },
    );
  }
  for (const skill of skills) {
    const name = `skill-${skill.name}.md`;
    uploads.push({ name, remote: `.evoke/skills/${skill.name}/SKILL.md`, content: skill.content, placeholder: `<${name}>` });
  }

  const baseRecord = {
    ...scrubValue(opts.cost, redact).value,
    context_digest: context?.context_digest ?? null,
    run_id: runId,
    kind: opts.kind || 'run',
    repo,
    ref: resolved.ref,
    base_sha: resolved.base_sha,
    command: recordedCommand,
    seat: opts.seat || null,
    skill_hashes: Object.fromEntries(skills.map((s) => [s.name, s.sha256])),
    host: cfg.host,
    duel_id: opts.duelId || null,
    group_id: opts.groupId || opts.duelId || null,
    meta: {
      resolved_ref: resolved.resolved_ref,
      ref_type: resolved.ref_type,
      peeled: resolved.peeled,
      ttl,
      record: opts.record,
      ...(promptText ? { prompt_sha256: await sha256Hex(promptText) } : {}),
      ...(opts.meta || {}),
      ...(context && { context_digest: context.context_digest }),
      ...(opts.governanceIds ? { governance_ids: opts.governanceIds } : {}),
      ...profileMeta,
      run_kind: opts.runKind ?? 'ops',
    },
  };

  if (opts.dryRun) {
    const plan = {
      dry_run: true,
      ...baseRecord,
      ...(resolveError ? { resolve_error: resolveError } : {}),
      ...(profile ? { profile_config: profileConfig, mcp_config: scoped.mcp } : {}),
      skills: skills.map(({ name, file, sha256, bytes }) => ({ name, file: basename(file), sha256, bytes })),
      steps: [
        ...(opts.stage ? [`tar -czf <stage.tar.gz> -C ${redact(opts.stage).text} . (limit ${MAX_STAGE_BYTES} bytes)`] : []),
        `boat ${boat.newArgs({
          ttl,
          scoped: Boolean(profile),
          env: Object.fromEntries((profileMeta?.env_keys || []).map((key) => [key, '<host-env>'])),
          files: uploads.map(({ remote, placeholder }) => ({ remote, local: placeholder })),
        }).join(' ')}`,
        `boat --no-update exec <sandbox> --timeout 0 --stream -- bash -lc '${runCommand}'`,
        ...(opts.record ? [`boat --no-update exec --json <sandbox> -- (tar+base64 ${outDir} into ${PULL_CHUNK_BYTES}-byte chunks; cat each; sha256 verified; no SSH)`, 'POST /v1/blobs (each artifact, sha256 verified)'] : []),
        'POST /v1/blobs (scrubbed transcript)',
        'POST /v1/runs (wait for 200/201 ack; else ~/.local/state/evoke/outbox/)',
        'boat --no-update delete <sandbox> --yes',
      ],
      script: redact(buildRunScript({ ...scriptArgs, command: recordedCommand })).text,
    };
    return { exitCode: 0, record: plan, ack: null };
  }

  // Deliver anything left over from earlier runs first.
  if (opts.flushPending !== false) await flushOutbox(cfg).catch(() => {});

  const local = mkdtempSync(join(tmpdir(), 'evoke-run-'));
  const files = [];
  try {
    for (const { name, remote, content, mode } of uploads) {
      const path = join(local, name);
      if (name === 'stage.tar.gz') baseRecord.meta.stage = await packStage(opts.stage, path);
      else writeFileSync(path, content, { mode: mode ?? 0o600 });
      files.push({ remote, local: path });
    }
  } catch (err) {
    rmSync(local, { recursive: true, force: true });
    throw err;
  }

  let sandbox = null;
  let raw = '';
  let exitCode = SETUP_FAILED_EXIT;
  let media;
  let record = null;
  let ack = null;
  const abort = new AbortController();
  const onSigint = () => { io.err('\nevoke: interrupted, recording and tearing down...\n'); abort.abort(); };
  process.once('SIGINT', onSigint);
  try {
    sandbox = await boat.create({ ttl, files, scoped: Boolean(profile), env: scoped?.envValues });
    io.err(`evoke: ${repo}@${resolved.ref} -> ${resolved.base_sha.slice(0, 12)} on sandbox ${sandbox}\n`);
    const live = new LineScrubber((s) => (opts.json ? io.err(s) : io.out(s)), redact);
    const res = await boat.exec(sandbox, runCommand, {
      signal: abort.signal,
      onStdout: (d) => { if (raw.length < MAX_TRANSCRIPT * 2) raw += d; live.push(d); },
      onStderr: (d) => { if (raw.length < MAX_TRANSCRIPT * 2) raw += d; live.push(d); },
    });
    live.end();
    const parsed = parseTranscript(raw);
    exitCode = parsed.exitCode ?? (parsed.started ? res.code : SETUP_FAILED_EXIT);
    if (res.aborted) exitCode = 130;

    // Evidence: pull $EVOKE_OUT out of the VM and store it content-addressed.
    const artifacts = [];
    let collectError = null;
    if (opts.record) {
      try {
        const dest = join(local, 'out');
        await boat.copyFrom(sandbox, outDir, dest);
        const found = walkFiles(dest);
        if (found.length > MAX_ARTIFACTS) throw new Error(`too many artifacts (${found.length} > ${MAX_ARTIFACTS})`);
        for (const f of found) {
          if (statSync(f).size > MAX_ARTIFACT_BYTES) throw new Error(`artifact too large: ${relative(dest, f)}`);
          const filename = profile ? redact(relative(dest, f)).text : relative(dest, f);
          const bytes = readFileSync(f);
          if (opts.verdictMedia && relative(dest, f) === 'verdict-media.json') {
            try {
              if (bytes.length > 32_768) throw new Error('manifest too large');
              const manifest = JSON.parse(bytes.toString('utf8'));
              if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('invalid manifest');
              media = scrubValue(manifest, redact).value;
            } catch {
              throw new Error('verdict-media.json must contain a JSON media object under 32 KiB');
            }
          }
          const up = await uploadBlob(cfg, { bytes, filename, runId, redact });
          artifacts.push({ filename, ...up });
        }
      } catch (err) {
        collectError = redact(err.message).text;
        io.err(`evoke: evidence collection failed: ${collectError}\n`);
      }
    }

    const transcript = capTranscript(redact(raw.replace(/^__EVOKE_(BEGIN|END)__[^\n]*\n?/gm, '')).text);
    const tUp = await uploadBlob(cfg, { bytes: Buffer.from(transcript, 'utf8'), filename: `${runId}.log`, kind: 'log', contentType: 'text/plain; charset=utf-8', runId });

    record = {
      ...baseRecord,
      head_sha: parsed.headSha,
      exit_code: exitCode,
      evidence_status: evidenceStatus({ record: opts.record, collectError, artifacts }),
      wall_ms: Date.now() - started,
      artifact_urls: artifacts.map((a) => a.url).filter(Boolean),
      artifacts: artifacts.map(({ filename, url, sha256, bytes, acked, verified, queued }) => ({ filename, url, sha256, bytes, acked, verified, queued: queued || null })),
      transcript_key: tUp.r2_key || `blobs/sha256/${tUp.sha256}`,
      output_text: transcript.slice(-MAX_OUTPUT_TEXT),
      meta: { ...baseRecord.meta, sandbox, collect_error: collectError },
      created_at: new Date().toISOString(),
    };
    ack = await postRunRecord(cfg, record);
    if (ack.acked) io.err(`evoke: recorded ${runId} (exit ${exitCode}, evidence ${record.evidence_status})\n`);
    else if (ack.queued) io.err(`evoke: edge unreachable (${ack.error}); run ${runId} saved to outbox ${ack.queued}\n`);
    else io.err(`evoke: edge rejected run ${runId}: ${ack.error}\n`);
  } catch (err) {
    const error = redact(err.message).text;
    io.err(`evoke: ${error}\n`);
    if (!record) {
      record = { ...baseRecord, head_sha: null, exit_code: exitCode, evidence_status: opts.record ? 'failed' : 'none', wall_ms: Date.now() - started, artifact_urls: [], transcript_key: null, output_text: redact(raw).text.slice(-MAX_OUTPUT_TEXT), meta: { ...baseRecord.meta, sandbox, error }, created_at: new Date().toISOString() };
      if (sandbox || opts.duelId) ack = await postRunRecord(cfg, record);
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    if (sandbox) {
      try {
        await boat.destroy(sandbox);
      } catch (err) {
        io.err(`evoke: WARNING could not delete sandbox ${sandbox} (TTL ${ttl}s will reap it): ${redact(err.message).text}\n`);
      }
    }
    rmSync(local, { recursive: true, force: true });
  }
  // A green command with failed evidence must not look like proof.
  const finalExit = exitCode === 0 && record?.evidence_status === 'failed' ? 3 : exitCode;
  return { exitCode: finalExit, record, ack, ...(media !== undefined && { media }) };
}

export function parsePutArgs(argv) {
  const opts = { file: null, run: null, kind: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--run') opts.run = argv[++i];
    else if (a === '--kind') opts.kind = argv[++i];
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('-')) throw new Error(`unknown flag for evoke put: ${a}`);
    else if (!opts.file) opts.file = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!opts.file) throw new Error('usage: evoke put <file> [--run <id>] [--kind video|screenshot|log|blob]');
  if (opts.kind && !ARTIFACT_KINDS.includes(opts.kind)) throw new Error(`--kind must be one of ${ARTIFACT_KINDS.join(', ')}`);
  if (opts.run && !/^[A-Za-z0-9_.:-]{1,128}$/.test(opts.run)) throw new Error('--run must be a run id');
  return opts;
}

export async function putFile(cfg, opts) {
  const path = resolvePath(opts.file);
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`${opts.file} is not a file`);
  if (st.size > MAX_ARTIFACT_BYTES) throw new Error(`${opts.file} exceeds ${MAX_ARTIFACT_BYTES} bytes`);
  const runId = opts.run || process.env.EVOKE_RUN_ID || null;
  return uploadBlob(cfg, { bytes: readFileSync(path), filename: basename(path), kind: opts.kind || guessKind(path), runId });
}
