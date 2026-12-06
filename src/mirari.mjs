import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  const opts = options(args, ['--repo', '--builder-family', '--verifier-family', '--commit', '--dispatch-id']);
  const repo = opts['--repo'] ?? '';
  const builder_family = opts['--builder-family'] ?? '';
  const verifier_family = opts['--verifier-family'] ?? '';
  if (!repoName.test(repo) || !family.test(builder_family) || !family.test(verifier_family)
      || builder_family === verifier_family) {
    throw new UsageError('prove requires --repo and two distinct builder and verifier families');
  }
  const verifier = env.EVOKE_COLD_VERIFIER;
  if (!verifier || verifier_family !== env.EVOKE_COLD_VERIFIER_FAMILY) {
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
    if (attestation.commit !== commit || attestation.verifier_family !== verifier_family || attestation.passed !== true) {
      throw new Error('cold verifier did not attest a passing walkthrough for this commit and family');
    }
    const { size } = await stat(video);
    if (size < 16 || size > 50 * 1024 * 1024) throw new Error('walkthrough video size is invalid');
    const bytes = await readFile(video);
    if (!isFastStartMp4(bytes)) throw new Error('walkthrough must be an H.264 MP4 with fast start');
    const artifact = await uploadBlob(cfg, { bytes, filename: 'walkthrough.mp4', kind: 'video', runId: run_id });
    if (!artifact.verified) throw new Error('walkthrough requires a hash-verified R2 acknowledgement');

    const bundle = {
      schema: 'mirari.proof/v2', repo, commit, run_id, builder_family, verifier_family,
      checks: { formal: 'pass', properties: 'pass', walkthrough: 'pass' },
      walkthrough: { url: artifact.url, sha256: artifact.sha256, bytes: artifact.bytes, media_type: 'video/mp4' },
    };
    if (key) {
      bundle.signature = { algorithm: 'Ed25519',
        value: sign(null, Buffer.from(canonicalJson(bundle)), key).toString('base64') };
    }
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

export async function mirariGate(cfg, args, env, io) {
  const opts = options(args, ['--repo', '--stage', '--commit', '--break-glass', '--resolve-debt']);
  const repo = opts['--repo'] ?? '';
  const stage = opts['--stage'];
  if (!repoName.test(repo) || !['merge', 'deploy'].includes(stage)
      || (opts['--break-glass'] && opts['--resolve-debt'])) {
    throw new UsageError('mirari-check requires --repo and --stage merge|deploy');
  }
  const child = childEnvironment(env);
  const commit = await cleanHead(child);
  if (opts['--commit'] && opts['--commit'] !== commit) throw new Error('checkout differs from the requested promotion commit');
  const reason = opts['--break-glass'];
  if (!reason) {
    const verb = env.EVOKE_MIRARI_GATE_VERB || 'check';
    if (!['check', 'gate'].includes(verb)) throw new Error('EVOKE_MIRARI_GATE_VERB must be check or gate');
    try {
      const result = await exec(env.EVOKE_MIRARI_BIN || 'mirari', [verb], { env: child, timeout: 120_000 });
      io.err(scrub(result.stdout).text);
    } catch (error) {
      io.err(scrub([error.stdout, error.stderr].filter(Boolean).join('\n')).text);
      throw new Error(error.code === 'ENOENT' ? 'Mirari executable was not found' : `mirari ${verb} failed`);
    }
    if (await cleanHead(child) !== commit) throw new Error('checkout changed during mirari check');
    if (!opts['--resolve-debt']) return 0;
  }

  const { data, ack } = await request(cfg, 'POST', '/v1/promotion-debts', {
    json: { repo, commit, stage, reason, resolve: opts['--resolve-debt'] },
  });
  if (!ack || !data.debt_id) throw new Error('promotion debt was not durably acknowledged');
  if (await cleanHead(child) !== commit) throw new Error('checkout changed during promotion gate');
  io.err(reason
    ? `BREAK GLASS ${data.debt_id} expires ${data.expires_at}\n`
    : `Resolved promotion debt ${data.debt_id}\n`);
  return 0;
}
