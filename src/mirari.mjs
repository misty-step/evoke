import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { request } from './api.mjs';
import { UsageError } from './errors.mjs';
import { canonicalJson } from './rules.mjs';
import { uploadBlob } from './run.mjs';
import { scrub } from './scrub.mjs';

const exec = promisify(execFile);
const repoName = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const family = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function options(args, allowed) {
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (!allowed.includes(name) || Object.hasOwn(values, name) || !value?.trim() || value.startsWith('--')) {
      throw new UsageError(`invalid or missing value for ${name}`);
    }
    values[name] = value.trim();
  }
  return values;
}

function childEnvironment(env) {
  const child = { ...env };
  delete child.EVOKE_VERIFIER_SK;
  return child;
}

async function cleanHead(env) {
  const { stdout } = await exec('git', ['status', '--porcelain'], { env });
  if (stdout.trim()) throw new Error('proof and promotion require a clean checkout');
  return (await exec('git', ['rev-parse', 'HEAD'], { env })).stdout.trim();
}

// Walk the top-level MP4 boxes. Fast-start files place the H.264 metadata
// before media data so the walkthrough can play while the download runs.
function isFastStartMp4(bytes) {
  if (bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
  let metadata = false;
  for (let offset = 0; offset + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (size < 8 || offset + size > bytes.length) return false;
    if (type === 'moov') metadata = bytes.subarray(offset + 8, offset + size).includes(Buffer.from('avcC'));
    if (type === 'mdat') return metadata && size > 8;
    offset += size;
  }
  return false;
}

export async function prove(cfg, args, env, io) {
  if (args.includes('--proof')) return ship(cfg, args, env, io);
  const opts = options(args, ['--mirari-bin', '--repo', '--builder-family', '--verifier-family', '--commit', '--dispatch-id']);
  const repo = opts['--repo'] ?? '';
  const builder_family = opts['--builder-family'] ?? '';
  const verifier_family = opts['--verifier-family'] ?? '';
  if (!repoName.test(repo) || !family.test(builder_family) || !family.test(verifier_family)
      || normalizeFamily(builder_family) === normalizeFamily(verifier_family)) {
    throw new UsageError('prove requires --repo and two distinct builder and verifier families');
  }
  if (normalizeFamily(env.EVOKE_BUILDER_FAMILY) !== normalizeFamily(builder_family)) throw new Error('builder family must match the configured build seat');
  const verifier = env.EVOKE_COLD_VERIFIER;
  if (!verifier || normalizeFamily(verifier_family) !== normalizeFamily(env.EVOKE_COLD_VERIFIER_FAMILY)) {
    throw new Error('configure EVOKE_COLD_VERIFIER and its EVOKE_COLD_VERIFIER_FAMILY');
  }
  const key = env.EVOKE_VERIFIER_SK ? createPrivateKey(env.EVOKE_VERIFIER_SK) : null;
  if (key && key.asymmetricKeyType !== 'ed25519') throw new Error('EVOKE_VERIFIER_SK must be an Ed25519 PEM private key');
  const child = childEnvironment(env);
  const commit = await cleanHead(child);
  if (opts['--commit'] && opts['--commit'] !== commit) throw new Error('checkout differs from the requested proof commit');
  const dispatch = opts['--dispatch-id'];
  if (dispatch && (!/^dsp_[0-9a-f]{32}$/.test(dispatch) || !opts['--commit'])) {
    throw new UsageError('prove --dispatch-id requires a valid dispatch ID and --commit');
  }
  const run_id = dispatch || `proof_${randomUUID()}`;
  async function transition(action, fields = {}) {
    const { data } = await request(cfg, 'POST', '/v1/run-lifecycle', { json: { run_id, action, ...fields } });
    if (!data.changed && !(action === 'dispatchRun' && data.run?.builder_family === builder_family
        && data.run.phase === 'queued')) throw new Error(`proof lifecycle rejected ${action}`);
  }
  await transition('dispatchRun', { builder_family });
  await transition('claimSandbox', { lease_ms: 3_600_000 });
  try {
    await exec('npm', ['run', 'verify:formal'], { env: child, timeout: 300_000 });
    await exec(process.execPath, ['--test', 'test/run-lifecycle-invariants.test.mjs'], { env: child, timeout: 300_000 });
    if (await cleanHead(child) !== commit) throw new Error('checkout changed during repository checks');
  } catch (error) {
    await transition('completeBuild', { ok: false });
    await transition('settleRun');
    throw error;
  }
  await transition('completeBuild', { ok: true });
  await transition('dispatchColdVerifier', { verifier_family });

  const dir = await mkdtemp(join(tmpdir(), 'evoke-proof-'));
  let verified = false;
  try {
    const video = join(dir, 'walkthrough.mp4');
    const { stdout } = await exec(verifier, [
      '--repo', repo, '--commit', commit, '--video', video,
    ], { env: child, timeout: 900_000 });
    const attestation = JSON.parse(stdout);
    if (attestation.commit !== commit || normalizeFamily(attestation.verifier_family) !== normalizeFamily(verifier_family) || attestation.passed !== true) {
      throw new Error('cold verifier did not attest a passing walkthrough for this commit and family');
    }
    const { size } = await stat(video);
    if (size < 16 || size > 50 * 1024 * 1024) throw new Error('walkthrough video size is invalid');
    const bytes = await readFile(video);
    if (!isFastStartMp4(bytes)) throw new Error('walkthrough must be an H.264 MP4 with fast start');
    const artifact = await uploadBlob(cfg, { bytes, filename: 'walkthrough.mp4', kind: 'video', runId: run_id });
    if (!artifact.verified) throw new Error('walkthrough requires a hash-verified R2 acknowledgement');

    const bundle = {
      ...attestation.evidence, commit_sha: commit,
      video_url: `r2://${artifact.r2_key}`, video_sha256: artifact.sha256,
      schema: 'mirari.proof/v2', repo, commit, run_id, builder_family, verifier_family,
      checks: { formal: 'pass', properties: 'pass', walkthrough: 'pass' },
      walkthrough: { url: artifact.url, sha256: artifact.sha256, bytes: artifact.bytes, media_type: 'video/mp4' },
    };
    if (normalizeFamily(bundle.builder?.family) !== normalizeFamily(builder_family)
        || normalizeFamily(bundle.verifier?.family) !== normalizeFamily(verifier_family)) {
      throw new Error('D-192 identities differ from the dispatched seats');
    }
    if (key) {
      bundle.signature = { algorithm: 'Ed25519',
        value: sign(null, Buffer.from(canonicalJson(bundle)), key).toString('base64') };
    }
    const { schema, ...attested } = mirariBundle(bundle);
    const message = schema + '\n' + JSON.stringify(attested).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const nativeSignature = key && 'ed25519:' + sign(null, Buffer.from(message), key).toString('hex');
    await enforce(cfg, repo, bundle, opts['--mirari-bin'], env, commit, nativeSignature);
    await transition('completeVerification', { verifier_family, ok: true, walkthrough_sha256: artifact.sha256 });
    verified = true;
    await transition('settleRun');
    io.out(`${canonicalJson(bundle)}\n`);
    return 0;
  } catch (error) {
    if (!verified) {
      await transition('completeVerification', { verifier_family, ok: false });
      await transition('settleRun');
    }
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const aliases = new Map([
  ['claude', 'anthropic'], ['codex', 'openai'], ['gpt', 'openai'],
  ['gemini', 'google'], ['agy', 'google'],
]);
export function normalizeFamily(value) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return aliases.get(name) ?? name;
}
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const journey = steps => Array.isArray(steps) && steps.length > 0 && steps.every(nonempty);
const hash = /^[a-f0-9]{64}$/;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function validateD192ProofBundle(b) {
  for (const role of ['builder', 'verifier']) {
    if (!family.test(normalizeFamily(b?.[role]?.family)) || !nonempty(b[role].model) || !nonempty(b[role].harness)) {
      throw new Error(`D-192 requires ${role} family, model and harness`);
    }
  }
  if (normalizeFamily(b.builder.family) === normalizeFamily(b.verifier.family)) throw new Error('D-192 requires cross-family verification');
  if (!['PASS', 'PASS_WITH_MINOR_FINDINGS'].includes(b.verdict)) throw new Error('D-192 requires a passing verdict');
  if (b.surface_kind === 'desktop_macos' && b.target_host !== 'macos') {
    throw new Error('BLOCKED: macOS E2E verifier required — Linux tests cannot substitute for desktop_macos');
  }
  const evidence = JSON.stringify(b);
  const media = [b.screenshots, b.video_url, b.walkthrough, b.media].map(value =>
    JSON.stringify(value ?? '').replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))).join(' ');
  if (/\.svg(?:[^a-z0-9]|$)|image\/svg\+xml/i.test(media)) throw new Error('SVG stand-ins are forbidden');
  if (/runtime[_ -]launch[_ -]alive|verified\s+manually|unit[ -]tests?[ -]+only|pgrep[ -]only|"(?:--)?(?:skip[-_]verify|solo[-_]reason)"\s*:/i.test(evidence)) {
    throw new Error('D-192 shortcut evidence is forbidden');
  }
  if (b.surface_kind === 'formal_spec') {
    if ((b.formal_check ?? b).exit_code !== 0) throw new Error('passing formal check required');
    return true;
  }
  if (!nonempty(b.e2e_log)) throw new Error('end-user e2e_log required');
  if (/\b(?:pgrep|codesign)\b/i.test(b.e2e_log) && !b.e2e_log.split(/\r?\n/).some(line =>
    nonempty(line) && !/^\s*(?:\d+|ok|pass(?:ed)?|true)\s*$/i.test(line) && !/\b(?:pgrep|codesign)\b/i.test(line))) {
    throw new Error('process and signing checks are shortcut evidence');
  }
  if (['web_ui', 'desktop_macos'].includes(b.surface_kind)) {
    if (!journey(b.screenshots)) throw new Error('real screenshots required');
    if (b.surface_kind === 'web_ui') {
      if (/\bcurl\b/i.test(b.e2e_log) && !/\b(?:click(?:ed)?|fill(?:ed)?|navigat(?:e|ed)|playwright|locator)\b/i.test(b.e2e_log)) {
        throw new Error('curl-only web_ui evidence is forbidden');
      }
      if (b.console_errors !== 0 || !(nonempty(b.video_url) || (b.headed === true && journey(b.steps)))) {
        throw new Error('web_ui requires zero console errors and video or a headed browser journey');
      }
    }
  } else if (['cli', 'api_service'].includes(b.surface_kind)) {
    if (!nonempty(b.video_url) && !journey(b.steps)) throw new Error('video or end-user steps required');
  } else throw new Error('unsupported surface_kind');
  return true;
}

function authenticated(b, repo, env) {
  validateD192ProofBundle(b);
  if (typeof b.repo !== 'string' || b.repo.toLowerCase() !== repo.toLowerCase() || !objectId.test(b.commit_sha)) throw new Error('proof must bind repo and commit_sha');
  const { signature, ...unsigned } = b;
  if (!env.EVOKE_VERIFIER_PK || normalizeFamily(env.EVOKE_COLD_VERIFIER_FAMILY) !== normalizeFamily(b.verifier.family)
      || normalizeFamily(env.EVOKE_BUILDER_FAMILY) !== normalizeFamily(b.builder.family)) {
    throw new Error('configure trusted verifier public key and assigned builder/verifier families');
  }
  const key = createPublicKey(env.EVOKE_VERIFIER_PK);
  if (key.asymmetricKeyType !== 'ed25519' || signature?.algorithm !== 'Ed25519'
      || !verify(null, Buffer.from(canonicalJson(unsigned)), key, Buffer.from(signature.value, 'base64'))) {
    throw new Error('invalid cold verifier signature');
  }
}

function mirariBundle(b) {
  const party = p => ({ family: p.family, model: p.model, run_id: p.run_id ?? '' });
  return { schema: 'mirari.bundle/v1', builder: party(b.builder), verifier: party(b.verifier), served_sha: b.commit_sha,
    walkthrough: { surface: b.surface, steps: b.steps ?? [b.e2e_log ?? b.formal_check?.cmd], video_url: b.video_url,
      video_sha256: b.video_sha256, attestation: canonicalJson(b) } };
}

async function artifactBytes(ref, cfg) {
  const maxBytes = 50 * 1024 * 1024;
  let headers;
  let url = ref;
  if (ref.startsWith('r2://blobs/sha256/') && hash.test(ref.slice(18))) {
    url = `${cfg.url}/v1/blobs/${ref.slice(18)}`;
    headers = { authorization: `Bearer ${cfg.token}` };
  } else if (!/^https:\/\//.test(ref) && !ref.startsWith('data:image/')) {
    throw new Error('evidence requires an HTTPS artifact, inline raster, or content-addressed Record blob');
  }
  const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`artifact unavailable (HTTP ${res.status})`);
  if (/image\/svg\+xml/i.test(res.headers.get('content-type') ?? '')) throw new Error('SVG artifact rejected');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('evidence artifact exceeds 50 MiB');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (ref.startsWith('r2:') && createHash('sha256').update(bytes).digest('hex') !== ref.slice(18)) {
    throw new Error('Record artifact differs from its address');
  }
  return bytes;
}

// A filename, MIME declaration or a few magic bytes cannot demonstrate that the
// artifact contains even a single decodable frame. Force a media demuxer.
async function decodeFrame(bytes, format, env) {
  const dir = await mkdtemp(join(tmpdir(), 'd192-media-'));
  try {
    const file = join(dir, 'artifact');
    await writeFile(file, bytes, { mode: 0o600 });
    const { stdout } = await exec('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
      '-f', format, '-i', file, '-map', '0:v:0', '-frames:v', '1', '-threads', '1', '-f', 'framehash', '-'],
    { env: childEnvironment(env), timeout: 30000 });
    if (!/^0,\s*[-0-9]+,/m.test(stdout)) throw new Error('no decodable frame');
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function inspectArtifacts(b, cfg, env) {
  for (const ref of b.screenshots ?? []) {
    const bytes = await artifactBytes(ref, cfg);
    if (ref.startsWith('https:') && b.screenshot_sha256?.[ref] !== createHash('sha256').update(bytes).digest('hex')) {
      throw new Error('remote screenshot differs from signed screenshot_sha256');
    }
    let format;
    if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) format = 'png_pipe';
    else if (bytes.subarray(0, 2).equals(Buffer.from('ffd8', 'hex'))) format = 'jpeg_pipe';
    else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') format = 'webp_pipe';
    else throw new Error('screenshot artifact is not a raster image');
    await decodeFrame(bytes, format, env);
  }
  if (!b.video_url) return; // Mirari decides whether its receipt version accepts a transcript-only journey.
  const video = await artifactBytes(b.video_url, cfg);
  if (!hash.test(b.video_sha256) || createHash('sha256').update(video).digest('hex') !== b.video_sha256) {
    throw new Error('walkthrough video differs from signed digest');
  }
  const format = video.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) ? 'matroska' : 'mov';
  await decodeFrame(video, format, env);
}

async function enforce(cfg, repo, submitted, bin, env, requestedCommit, nativeSignature, promotion = false) {
  const dir = await mkdtemp(join(tmpdir(), 'd192-checker-'));
  try {
    let trusted = env.EVOKE_MIRARI_BIN;
    if (!trusted && (bin || env.EVOKE_MIRARI_SHA256)) {
      for (const entry of (env.PATH ?? '').split(delimiter)) {
        const candidate = join(entry, 'mirari');
        try { await access(candidate, 1); trusted = candidate; break; } catch { /* continue PATH search */ }
      }
    }
    let executable = trusted || 'mirari';
    if (bin || env.EVOKE_MIRARI_SHA256) {
      const bytes = await readFile(bin || executable);
      const accepted = env.EVOKE_MIRARI_SHA256
        ? createHash('sha256').update(bytes).digest('hex') === env.EVOKE_MIRARI_SHA256
        : trusted && bytes.equals(await readFile(trusted));
      if (!accepted) throw new Error('--mirari-bin must match the runner-installed Mirari or EVOKE_MIRARI_SHA256');
      executable = join(dir, 'mirari');
      await writeFile(executable, bytes, { mode: 0o500 });
    }
    return await checkCheckout(cfg, repo, submitted, executable, env, requestedCommit, nativeSignature, promotion);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function checkCheckout(cfg, repo, submitted, executable, env, requestedCommit, nativeSignature, promotion) {
  const child = childEnvironment(env);
  const git = async (...args) => (await exec('git', args, { env: child })).stdout.trim();
  const root = await git('rev-parse', '--show-toplevel');
  const origin = await git('remote', 'get-url', 'origin');
  const slug = /^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?$/i.exec(origin)?.[1];
  if (slug?.toLowerCase() !== repo.toLowerCase()) throw new Error('repo differs from checkout origin');
  const mirari = async (...args) => {
    try {
      return (await exec(executable, args, { cwd: root, env: child, timeout: 900000, maxBuffer: 16 << 20 })).stdout;
    } catch (e) { throw new Error(`mirari ${args[0]} failed: ${scrub(e.stderr || e.stdout || e.message).text}`); }
  };
  if (requestedCommit && requestedCommit !== await git('rev-parse', 'HEAD')) throw new Error('checkout differs from requested promotion commit');
  const head = await git('rev-parse', 'HEAD');
  const { units } = JSON.parse(await mirari('view', '--json'));
  const routes = JSON.parse(env.EVOKE_D192_SURFACES || '{}');
  function verifySurface(b, unit) {
    // Older Mirari intents name a URL or cli:binary. Native apps and APIs need
    // an explicit operator route when they share that locator with another surface.
    const expected = routes[repo]?.[unit.id] ?? unit.surface_kind
      ?? (/^https?:\/\//.test(unit.surface) ? 'web_ui' : unit.surface?.startsWith('cli:') ? 'cli' : undefined);
    if (b.surface_kind !== expected) throw new Error(`D-192 surface_kind differs from target surface for ${unit.id}`);
  }
  if (!Array.isArray(units) || !units.length) throw new Error('no Mirari intent units');
  function pathFor(id) {
    if (!nonempty(id) || !id.split('/').every(part => /^[\w-][\w.-]*$/.test(part))) throw new Error('invalid Mirari intent id');
    return join(root, '.mirari/proofs', id + '.json');
  }
  async function fresh(b, unit) {
    const covered = [...(unit.covers?.length ? unit.covers : ['.']), unit.path, 'mirari.yaml'];
    const paths = ['--', ...covered, ':(exclude).mirari/**'];
    const opts = { cwd: root, env: child };
    const dir = await mkdtemp(join(tmpdir(), 'd192-index-'));
    try {
      // Start from the attested commit, without trusting the checkout's stat cache or skip-worktree bits.
      const snapshot = { cwd: root, env: { ...child, GIT_INDEX_FILE: join(dir, 'index') } };
      await exec('git', ['read-tree', b.commit_sha], snapshot);
      await exec('git', ['add', '-A', ...paths], snapshot);
      const diff = ['diff', '--name-only', '--no-ext-diff', b.commit_sha];
      const changes = await exec('git', [...diff, '--cached', ...paths], snapshot);
      const staged = await exec('git', [...diff, '--cached', ...paths], opts);
      const committed = await exec('git', [...diff, 'HEAD', ...paths], opts);
      if (changes.stdout || staged.stdout || committed.stdout) throw new Error(`stale D-192 proof for ${unit.id}: covered files changed`);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  if (submitted) {
    authenticated(submitted, repo, env);
    const unit = units.find(u => u.id === submitted.id);
    if (!unit) throw new Error('proof id must name a Mirari intent unit');
    verifySurface(submitted, unit);
    const target = pathFor(unit.id);
    let ancestor = root;
    for (const part of target.slice(root.length + 1).split('/')) {
      ancestor = join(ancestor, part);
      try {
        if ((await lstat(ancestor)).isSymbolicLink()) throw new Error('proof attachment cannot traverse symlinks');
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    await fresh(submitted, unit);
    await inspectArtifacts(submitted, cfg, env);
    const dir = await mkdtemp(join(tmpdir(), 'd192-'));
    try {
      const file = join(dir, 'bundle.json');
      const native = mirariBundle(submitted);
      if (nativeSignature) native.evoke_sig = nativeSignature;
      await writeFile(file, JSON.stringify(native), { mode: 0o600 });
      await mirari('prove', unit.id, '--bundle', file);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const report = JSON.parse(await mirari('check', '--json'));
  if (report.ok !== true || report.total !== units.length || report.fresh !== report.total) throw new Error('mirari check did not confirm fresh proofs');
  for (const unit of units) {
    const path = pathFor(unit.id);
    if (await realpath(path) !== path) throw new Error('Mirari receipt must be inside the checkout');
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    const b = JSON.parse(receipt.walkthrough.attestation);
    authenticated(b, repo, env);
    verifySurface(b, unit);
    const expected = mirariBundle(b);
    if (receipt.schema !== 'mirari.proof/v2' || receipt.intent !== unit.id || b.id !== unit.id
        || !objectId.test(receipt.ground_tree) || (b.ground_tree && b.ground_tree !== receipt.ground_tree)
        || ['builder', 'verifier', 'served_sha', 'walkthrough'].some(k => canonicalJson(receipt[k]) !== canonicalJson(expected[k]))
        || (submitted?.id === unit.id && canonicalJson(submitted) !== canonicalJson(b))) throw new Error('Mirari receipt differs from verified proof');
    if (submitted?.id !== unit.id) await inspectArtifacts(b, cfg, env);
    await fresh(b, unit);
  }
  if (promotion && await git('status', '--porcelain', '--', ':/', ':(top,exclude).mirari/proofs/**')) {
    throw new Error('promotion requires a clean checkout outside attached proofs');
  }
  if (await git('rev-parse', 'HEAD') !== head) throw new Error('checkout changed during mirari check');
  return report;
}

async function runGate(cfg, args, env, io, promotion) {
  const opts = options(args.filter(a => a !== '--json'), ['--repo', '--proof', '--mirari-bin', ...(promotion ? ['--stage', '--commit', '--resolve-debt'] : [])]);
  if (!repoName.test(opts['--repo'] ?? '') || (promotion ? !['merge', 'deploy'].includes(opts['--stage']) : !opts['--proof'])) {
    throw new UsageError(promotion ? 'mirari-check requires --repo and --stage merge|deploy' : 'ship/prove requires --repo and --proof');
  }
  const input = opts['--proof'] ? JSON.parse(await readFile(opts['--proof'], 'utf8')) : {};
  const { evoke_sig, ...evidence } = input;
  const b = opts['--proof'] ? evidence : null;
  if (opts['--proof']) validateD192ProofBundle(b);
  const report = await enforce(cfg, opts['--repo'], b, opts['--mirari-bin'], env, opts['--commit'], evoke_sig, promotion);
  if (opts['--resolve-debt']) {
    const { data, ack } = await request(cfg, 'POST', '/v1/promotion-debts', { json: {
      repo: opts['--repo'], stage: opts['--stage'], commit: (await exec('git', ['rev-parse', 'HEAD'], { env: childEnvironment(env) })).stdout.trim(),
      resolve: opts['--resolve-debt'],
    } });
    if (!ack || !data.debt_id) throw new Error('promotion debt resolution was not durably acknowledged');
  }
  io.out(args.includes('--json') ? JSON.stringify(report) + '\n' : `Mirari verified ${report.fresh} proofs\n`);
  return 0;
}

export const ship = (cfg, args, env, io) => runGate(cfg, args, env, io, false);
export const mirariGate = (cfg, args, env, io) => runGate(cfg, args, env, io, true);
