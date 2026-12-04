// `evoke run` and `evoke put`: self-recording execution on an ephemeral Boat VM.
//
// Contract:
//   1. Start strictly from a remote ref; base_sha is a peeled commit SHA.
//   2. Boot a disposable VM with an explicit TTL; clone exactly base_sha there.
//   3. Inject only non-secret run metadata (EVOKE_RUN_ID, EVOKE_BASE_SHA, ...).
//   4. Scrub every byte that leaves the VM through src/scrub.mjs.
//   5. POST the immutable run record and wait for a 200/201 ACK *before* the VM
//      is deleted; if the edge is unreachable the record lands in the durable
//      local outbox instead. The VM is always torn down in `finally`.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve as resolvePath, extname } from 'node:path';
import { scrub, isTextLike } from './scrub.mjs';
import { sha256Hex, newId } from './hash.mjs';
import { request } from './api.mjs';
import { enqueue, flushOutbox } from './outbox.mjs';
import { parseRepoSpec, repoUrl, resolveRemoteRef } from './git.mjs';
import { createBoat, runProcess, PULL_CHUNK_BYTES } from './boat.mjs';

export const EVIDENCE = Object.freeze(['verified', 'unverified', 'failed', 'none']);
export const ARTIFACT_KINDS = Object.freeze(['video', 'screenshot', 'log', 'blob']);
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
export async function hashSkills(names, skillsDir) {
  const out = [];
  for (const name of names) {
    const candidates = existsSync(name) && statSync(name).isFile()
      ? [name]
      : [join(skillsDir, name, 'SKILL.md'), join(skillsDir, `${name}.md`), join(skillsDir, name)];
    const file = candidates.find((p) => existsSync(p) && statSync(p).isFile());
    if (!file) throw new Error(`skill "${name}" not found (looked in ${skillsDir})`);
    const content = readFileSync(file);
    out.push({ name: basename(name).replace(/\.md$/, ''), file, sha256: await sha256Hex(content), bytes: content.length, content });
  }
  return out;
}

export function buildRunScript({ runId, repo, url, baseSha, ref, seat, command, record, outDir, duelId, prompt, stage }) {
  const env = {
    EVOKE_RUN_ID: runId,
    EVOKE_REPO: repo,
    EVOKE_REF: ref,
    EVOKE_BASE_SHA: baseSha,
    EVOKE_SEAT: seat || '',
    EVOKE_DUEL_ID: duelId || '',
    EVOKE_SKILLS_DIR: '$HOME/.evoke/skills',
  };
  if (prompt) env.EVOKE_PROMPT_FILE = '$HOME/.evoke/prompt.md';
  if (stage) env.EVOKE_STAGE_DIR = '$HOME/.evoke/stage';
  if (record) env.EVOKE_OUT = outDir;
  const homeRelative = new Set(['EVOKE_SKILLS_DIR', 'EVOKE_PROMPT_FILE', 'EVOKE_STAGE_DIR']);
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
    `git fetch -q --depth 1 origin ${baseSha} 2>/dev/null || git fetch -q origin || { echo "evoke: fetch failed" >&2; exit 97; }`,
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
  constructor(write) {
    this.write = write;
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
    this.write(scrub(nl ? line.slice(0, -1) : line).text + nl);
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
export async function uploadBlob(cfg, { bytes, filename, kind, contentType, runId }) {
  let body = Buffer.from(bytes);
  let redactions = 0;
  const ct = contentType || guessContentType(filename);
  if (isTextLike(ct, filename)) {
    const r = scrub(body.toString('utf8'));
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
  const opts = { record: false, dryRun: false, json: false, ttl: 3600, skills: [], seat: null, spec: null, prompt: null, promptFile: null, stage: null, cmd };
  for (let i = 0; i < flags.length; i += 1) {
    const a = flags[i];
    const val = () => {
      if (i + 1 >= flags.length) throw new Error(`${a} needs a value`);
      return flags[++i];
    };
    if (a === '--seat') opts.seat = val();
    else if (a === '--skills') opts.skills = val().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--record') opts.record = true;
    else if (a === '--prompt') opts.promptFile = val();
    else if (a === '--stage') opts.stage = val();
    else if (a === '--ttl') opts.ttl = Number(val());
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('-')) throw new Error(`unknown flag for evoke run: ${a}`);
    else if (!opts.spec) opts.spec = a;
    else throw new Error(`unexpected argument: ${a} (put the command after --)`);
  }
  if (!opts.spec) throw new Error('usage: evoke run <owner/repo@ref> [flags] -- <cmd...>');
  if (cmd.length === 0) throw new Error('missing command: evoke run <owner/repo@ref> -- <cmd...>');
  if (!Number.isInteger(opts.ttl) || opts.ttl < 60 || opts.ttl > 86_400) throw new Error('--ttl must be an integer between 60 and 86400 seconds');
  if (opts.seat && !/^[A-Za-z0-9_.:-]{1,64}$/.test(opts.seat)) throw new Error('--seat must be 1-64 chars of [A-Za-z0-9_.:-]');
  if (opts.promptFile !== null) opts.prompt = readPromptFile(opts.promptFile);
  if (opts.stage !== null) opts.stage = checkStageDir(opts.stage);
  return opts;
}

/**
 * Execute one recorded run. `io` receives { out, err } writers.
 * Returns { exitCode, record, ack }.
 */
export async function executeRun(cfg, opts, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const started = Date.now();
  const runId = opts.runId || newId('run');
  let resolved = opts.resolved;
  let resolveError = null;
  if (!resolved) {
    try {
      resolved = await resolveRemoteRef(opts.spec, { gitBase: cfg.gitBase });
    } catch (err) {
      // Real runs fail closed. A dry run reports the problem in its plan.
      if (!opts.dryRun) throw err;
      resolveError = err.message;
      const p = parseRepoSpec(opts.spec);
      resolved = { ...p, url: repoUrl(cfg.gitBase, p.owner, p.repo), base_sha: null, resolved_ref: null, ref_type: null, peeled: false };
    }
  }
  const repo = `${resolved.owner}/${resolved.repo}`;
  const skills = await hashSkills(opts.skills, cfg.skillsDir);
  const command = commandString(opts.cmd);
  const outDir = `/tmp/evoke-out/${runId}`;
  const boat = createBoat(cfg);
  const script = buildRunScript({ runId, repo, url: resolved.url, baseSha: resolved.base_sha || '<unresolved>', ref: resolved.ref, seat: opts.seat, command, record: opts.record, outDir, duelId: opts.duelId, prompt: Boolean(opts.prompt), stage: Boolean(opts.stage) });
  const promptText = opts.prompt ? scrub(opts.prompt).text : null;

  const baseRecord = {
    run_id: runId,
    kind: opts.kind || 'run',
    repo,
    ref: resolved.ref,
    base_sha: resolved.base_sha,
    command: scrub(command).text,
    seat: opts.seat || null,
    skill_hashes: Object.fromEntries(skills.map((s) => [s.name, s.sha256])),
    host: cfg.host,
    duel_id: opts.duelId || null,
    group_id: opts.groupId || opts.duelId || null,
    meta: {
      resolved_ref: resolved.resolved_ref,
      ref_type: resolved.ref_type,
      peeled: resolved.peeled,
      ttl: opts.ttl,
      record: opts.record,
      ...(promptText ? { prompt_sha256: await sha256Hex(promptText) } : {}),
      ...(opts.meta || {}),
    },
  };

  if (opts.dryRun) {
    const plan = {
      dry_run: true,
      ...baseRecord,
      ...(resolveError ? { resolve_error: resolveError } : {}),
      skills: skills.map(({ name, file, sha256, bytes }) => ({ name, file: basename(file), sha256, bytes })),
      steps: [
        ...(opts.stage ? [`tar -czf <stage.tar.gz> -C ${opts.stage} . (limit ${MAX_STAGE_BYTES} bytes)`] : []),
        `boat ${boat.newArgs({ ttl: opts.ttl, files: [{ remote: '.evoke/run.sh', local: '<script>' }, ...(opts.stage ? [{ remote: '.evoke/stage.tar.gz', local: '<stage.tar.gz>' }] : []), ...(opts.prompt ? [{ remote: '.evoke/prompt.md', local: '<prompt>' }] : [])] }).join(' ')}`,
        `boat --no-update exec <sandbox> --timeout 0 --stream -- bash -lc 'bash "$HOME/.evoke/run.sh"'`,
        ...(opts.record ? [`boat --no-update exec --json <sandbox> -- (tar+base64 ${outDir} into ${PULL_CHUNK_BYTES}-byte chunks; cat each; sha256 verified; no SSH)`, 'POST /v1/blobs (each artifact, sha256 verified)'] : []),
        'POST /v1/blobs (scrubbed transcript)',
        'POST /v1/runs (wait for 200/201 ack; else ~/.local/state/evoke/outbox/)',
        'boat --no-update delete <sandbox> --yes',
      ],
      script,
    };
    return { exitCode: 0, record: plan, ack: null };
  }

  // Deliver anything left over from earlier runs first.
  await flushOutbox(cfg).catch(() => {});

  const local = mkdtempSync(join(tmpdir(), 'evoke-run-'));
  writeFileSync(join(local, 'run.sh'), script, { mode: 0o700 });
  const files = [{ remote: '.evoke/run.sh', local: join(local, 'run.sh') }];
  if (opts.stage) {
    // Pack before any VM exists: an unstageable run never boots one.
    try {
      const st = await packStage(opts.stage, join(local, 'stage.tar.gz'));
      baseRecord.meta.stage = st;
    } catch (err) {
      rmSync(local, { recursive: true, force: true });
      throw err;
    }
    files.push({ remote: '.evoke/stage.tar.gz', local: join(local, 'stage.tar.gz') });
  }
  for (const s of skills) {
    const p = join(local, `skill-${s.name}.md`);
    writeFileSync(p, s.content);
    files.push({ remote: `.evoke/skills/${s.name}/SKILL.md`, local: p });
  }
  if (opts.prompt) {
    writeFileSync(join(local, 'prompt.md'), promptText);
    files.push({ remote: '.evoke/prompt.md', local: join(local, 'prompt.md') });
  }

  let sandbox = null;
  let raw = '';
  let exitCode = SETUP_FAILED_EXIT;
  let record = null;
  let ack = null;
  const abort = new AbortController();
  const onSigint = () => { io.err('\nevoke: interrupted, recording and tearing down...\n'); abort.abort(); };
  process.once('SIGINT', onSigint);
  try {
    sandbox = await boat.create({ ttl: opts.ttl, files });
    io.err(`evoke: ${repo}@${resolved.ref} -> ${resolved.base_sha.slice(0, 12)} on sandbox ${sandbox}\n`);
    const live = new LineScrubber((s) => (opts.json ? io.err(s) : io.out(s)));
    const res = await boat.exec(sandbox, 'bash "$HOME/.evoke/run.sh"', {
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
          const up = await uploadBlob(cfg, { bytes: readFileSync(f), filename: relative(dest, f), runId });
          artifacts.push({ filename: relative(dest, f), ...up });
        }
      } catch (err) {
        collectError = err.message;
        io.err(`evoke: evidence collection failed: ${err.message}\n`);
      }
    }

    const transcript = capTranscript(scrub(raw.replace(/\n?__EVOKE_(BEGIN|END)__[^\n]*\n?/g, '\n')).text);
    const tUp = await uploadBlob(cfg, { bytes: Buffer.from(transcript, 'utf8'), filename: `${runId}.log`, kind: 'log', contentType: 'text/plain; charset=utf-8', runId });

    record = {
      ...baseRecord,
      head_sha: parsed.headSha,
      exit_code: exitCode,
      evidence_status: evidenceStatus({ record: opts.record, collectError, artifacts }),
      wall_ms: Date.now() - started,
      artifact_urls: artifacts.map((a) => a.url).filter(Boolean),
      artifacts: artifacts.map(({ filename, sha256, bytes, acked, verified, queued }) => ({ filename, sha256, bytes, acked, verified, queued: queued || null })),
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
    io.err(`evoke: ${err.message}\n`);
    if (!record) {
      record = { ...baseRecord, head_sha: null, exit_code: exitCode, evidence_status: opts.record ? 'failed' : 'none', wall_ms: Date.now() - started, artifact_urls: [], transcript_key: null, output_text: scrub(raw).text.slice(-MAX_OUTPUT_TEXT), meta: { ...baseRecord.meta, sandbox, error: scrub(err.message).text }, created_at: new Date().toISOString() };
      if (sandbox) ack = await postRunRecord(cfg, record);
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    if (sandbox) {
      try {
        await boat.destroy(sandbox);
      } catch (err) {
        io.err(`evoke: WARNING could not delete sandbox ${sandbox} (TTL ${opts.ttl}s will reap it): ${err.message}\n`);
      }
    }
    rmSync(local, { recursive: true, force: true });
  }
  // A green command with failed evidence must not look like proof.
  const finalExit = exitCode === 0 && record?.evidence_status === 'failed' ? 3 : exitCode;
  return { exitCode: finalExit, record, ack };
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
