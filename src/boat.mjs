// Thin wrapper over the Boat CLI. Every call is argv-based (no shell), and
// every sandbox is created with an explicit TTL so a crashed client can never
// leak a VM forever.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';

/** Spawn a process, optionally streaming output; resolves { code, stdout, stderr }. */
export function runProcess(bin, args, { onStdout, onStderr, input, timeoutMs = 0, signal, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: [input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: env || process.env,
      timeout: timeoutMs || undefined,
      signal,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; onStdout?.(d); });
    child.stderr.on('data', (d) => { stderr += d; onStderr?.(d); });
    child.on('error', (err) => {
      if (err.name === 'AbortError') resolve({ code: 130, stdout, stderr, aborted: true });
      else reject(err);
    });
    child.on('close', (code, sig) => resolve({ code: code ?? (sig ? 128 : 1), stdout, stderr, signal: sig }));
    if (input != null) child.stdin.end(input);
  });
}

/** Find the sandbox id in Boat's JSON output, whatever its exact envelope. */
export function extractSandboxId(text) {
  const docs = [];
  for (const chunk of [text, ...text.split('\n')]) {
    try { docs.push(JSON.parse(chunk)); } catch { /* not JSON */ }
  }
  const find = (v) => {
    if (!v || typeof v !== 'object') return null;
    for (const k of ['id', 'sandbox_id', 'sandboxId']) {
      if (typeof v[k] === 'string' && v[k]) return v[k];
    }
    for (const x of Object.values(v)) {
      const hit = find(x);
      if (hit) return hit;
    }
    return null;
  };
  for (const d of docs) {
    const id = find(d);
    if (id) return id;
  }
  return null;
}

export const PULL_CHUNK_BYTES = 45_000;
const PULL_MARK = '__EVOKE_PULL__';
const PULL_DIR_RE = /^\/tmp\/\.evoke-pull-\d+$/;

// Runs in the VM with "$1" = the directory to pull. Prints one marker line:
//   __EVOKE_PULL__ <workdir> <chunks> <sha256 of the tar.gz>
// An existing but empty directory prints 0 chunks; a missing one exits 3.
const PULL_PACK_SCRIPT = `set -euo pipefail
src="$1"
[ -d "$src" ] || { echo "evoke-pull: $src: no such directory" >&2; exit 3; }
if [ -z "$(find "$src" -mindepth 1 -print -quit)" ]; then echo "${PULL_MARK} - 0 -"; exit 0; fi
d="/tmp/.evoke-pull-$$"
rm -rf "$d"; mkdir -p "$d"
trap 'rm -rf "$d"' ERR
tar -czf "$d/pull.tgz" -C "$src" .
sum=$(sha256sum "$d/pull.tgz" | cut -d' ' -f1)
base64 -w0 "$d/pull.tgz" | split -b ${PULL_CHUNK_BYTES} -a 4 -d - "$d/chunk_"
rm -f "$d/pull.tgz"
n=$(find "$d" -maxdepth 1 -name 'chunk_*' | wc -l)
echo "${PULL_MARK} $d $n $sum"
`;

/** `boat exec --json <id> -- argv...`; resolves the parsed JSON result. */
async function execJson(bin, base, id, argv, { timeout = 300 } = {}) {
  const res = await runProcess(bin, [...base, 'exec', '--json', '--timeout', String(timeout), id, '--', ...argv]);
  let doc = null;
  try { doc = JSON.parse(res.stdout); } catch { /* handled below */ }
  if (!doc || typeof doc !== 'object' || typeof doc.stdout !== 'string') {
    throw new Error(`boat exec --json returned no result (${res.code}): ${(res.stderr || res.stdout).trim().split('\n').pop() || 'empty output'}`);
  }
  return doc;
}

async function pullDir({ bin, base, id, remotePath, localPath }) {
  const pack = await execJson(bin, base, id, ['bash', '-c', PULL_PACK_SCRIPT, 'evoke-pull', remotePath]);
  if (pack.exitCode !== 0) {
    throw new Error(`boat pull of ${remotePath} failed (${pack.exitCode}): ${String(pack.stderr || '').trim().split('\n').pop() || 'no output'}`);
  }
  const line = pack.stdout.split('\n').find((l) => l.startsWith(`${PULL_MARK} `));
  const [, dir, countText, sum] = line ? line.trim().split(' ') : [];
  const count = Number(countText);
  if (!line || !Number.isInteger(count) || count < 0) throw new Error(`boat pull of ${remotePath}: unexpected pack output`);
  if (count === 0) {
    // No VM temp dir exists for an empty pull, so there is nothing to clean up.
    mkdirSync(localPath, { recursive: true });
    return { chunks: 0, bytes: 0 };
  }
  if (!PULL_DIR_RE.test(dir) || !/^[0-9a-f]{64}$/.test(sum)) throw new Error(`boat pull of ${remotePath}: unexpected pack output`);

  // From here the VM holds temp chunks: every failure, including a bad local
  // destination, must still reach the finally that removes them.
  try {
    mkdirSync(localPath, { recursive: true });
    const parts = [];
    for (let i = 0; i < count; i += 1) {
      const chunk = `${dir}/chunk_${String(i).padStart(4, '0')}`;
      const r = await execJson(bin, base, id, ['cat', chunk], { timeout: 120 });
      if (r.exitCode !== 0) throw new Error(`boat pull: reading ${chunk} failed (${r.exitCode}): ${String(r.stderr || '').trim()}`);
      if (r.stdoutTruncated === true) throw new Error(`boat pull: ${chunk} was truncated by boat exec`);
      if (i < count - 1 ? r.stdout.length !== PULL_CHUNK_BYTES : r.stdout.length === 0 || r.stdout.length > PULL_CHUNK_BYTES) {
        throw new Error(`boat pull: ${chunk} has unexpected length ${r.stdout.length}`);
      }
      parts.push(r.stdout);
    }
    const tgz = Buffer.from(parts.join(''), 'base64');
    const got = createHash('sha256').update(tgz).digest('hex');
    if (got !== sum) throw new Error(`boat pull of ${remotePath}: sha256 mismatch (${got} != ${sum})`);
    const x = await runProcess('tar', ['-xzf', '-', '-C', localPath], { input: tgz });
    if (x.code !== 0) throw new Error(`tar extract failed (${x.code}): ${x.stderr.trim().split('\n').pop()}`);
    return { chunks: count, bytes: tgz.length };
  } finally {
    await execJson(bin, base, id, ['rm', '-rf', dir], { timeout: 60 }).catch(() => {});
  }
}

// Stage these documents as individual text files, including on scoped VMs.
export function contextUploads(files) {
  return ['taste-context.md', 'science-context.md'].map((name) => {
    const content = files[name];
    if (typeof content !== 'string' || content.includes('\0') || !content.isWellFormed()) {
      throw new Error(`Invalid UTF-8 context document: ${name}`);
    }
    return { name, remote: `.evoke/${name}`, content, placeholder: `<${name}>` };
  });
}

export function createBoat(cfg) {
  const bin = cfg.boatBin || 'boat';
  const base = ['--no-update'];
  return {
    /** Argument vector for sandbox creation (also shown by --dry-run). */
    newArgs({ ttl, files = [], scoped = false, env = {} }) {
      const args = [...base, 'new', '--type', cfg.boatType || 'default', '--environment', cfg.boatEnvironment || 'default', '--ttl', String(ttl), '--json'];
      if (scoped) args.push('--no-env');
      for (const [key, value] of Object.entries(env)) args.push('--env', `${key}=${value}`);
      for (const f of files) args.push('--file', `${f.remote}=${f.local}`);
      return args;
    },
    async create(opts) {
      const res = await runProcess(bin, this.newArgs(opts));
      if (res.code !== 0) throw new Error(`boat new failed (${res.code}): ${res.stderr.trim().split('\n').pop() || res.stdout.trim()}`);
      const id = extractSandboxId(res.stdout);
      if (!id) throw new Error('boat new returned no sandbox id');
      return id;
    },
    exec(id, command, opts = {}) {
      return runProcess(bin, [...base, 'exec', id, '--timeout', '0', '--stream', '--', 'bash', '-lc', command], opts);
    },
    /**
     * Pull a directory out of the VM over the Boat API only (no SSH/scp):
     * pack it to base64 chunks in the VM, `cat` each chunk through
     * `boat exec --json`, verify the sha256, and untar locally.
     */
    async copyFrom(id, remotePath, localPath) {
      return pullDir({ bin, base, id, remotePath, localPath });
    },
    prompt(id, { provider, model, effort, text }, opts = {}) {
      return runProcess(bin, [...base, 'prompt', id, '--new', '--provider', provider, '--model', model, '--reasoning-effort', effort, '--', text], opts);
    },
    async destroy(id) {
      const res = await runProcess(bin, [...base, 'delete', id, '--yes', '--json']);
      if (res.code !== 0) throw new Error(`boat delete failed (${res.code}): ${res.stderr.trim().split('\n').pop()}`);
    },
  };
}
