// Thin wrapper over the Boat CLI. Every call is argv-based (no shell), and
// every sandbox is created with an explicit TTL so a crashed client can never
// leak a VM forever.

import { spawn } from 'node:child_process';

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

export function createBoat(cfg) {
  const bin = cfg.boatBin || 'boat';
  const base = ['--no-update'];
  return {
    /** Argument vector for sandbox creation (also shown by --dry-run). */
    newArgs({ ttl, files = [] }) {
      const args = [...base, 'new', '--type', cfg.boatType || 'default', '--environment', cfg.boatEnvironment || 'default', '--ttl', String(ttl), '--json'];
      for (const f of files) args.push('--file', `${f.remote}=${f.local}`);
      return args;
    },
    async create({ ttl, files = [] }) {
      const res = await runProcess(bin, this.newArgs({ ttl, files }));
      if (res.code !== 0) throw new Error(`boat new failed (${res.code}): ${res.stderr.trim().split('\n').pop() || res.stdout.trim()}`);
      const id = extractSandboxId(res.stdout);
      if (!id) throw new Error('boat new returned no sandbox id');
      return id;
    },
    exec(id, command, opts = {}) {
      return runProcess(bin, [...base, 'exec', id, '--timeout', '0', '--stream', '--', 'bash', '-lc', command], opts);
    },
    async copyFrom(id, remotePath, localPath) {
      const res = await runProcess(bin, [...base, 'scp', '-r', `${id}:${remotePath}`, localPath]);
      if (res.code !== 0) throw new Error(`boat scp failed (${res.code}): ${res.stderr.trim().split('\n').pop()}`);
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
