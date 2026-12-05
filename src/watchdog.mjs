import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { request } from './api.mjs';
import { UsageError } from './errors.mjs';
import { EXIT, SURFACES, overallStatus } from './surfaces.mjs';
import { readFlagValue, verifyLive } from './verify-live.mjs';

const exec = promisify(execFile);
const INCIDENTS = new Set(['OPEN_RED', 'BLIND_CREDENTIAL']);

export function parseWatchdogArgs(args, env = process.env) {
  const [action, ...flags] = args;
  if (action !== 'run') throw new UsageError('usage: evoke watchdog run [--surfaces all|<id>] [--record] [--json]');
  const opts = { selection: 'all', cooldownMin: 120 };
  const valued = { '--surfaces': 'selection', '--alert-log': 'alertLog', '--triage-cmd': 'triageCmd', '--cooldown-min': 'cooldownMin' };
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    if (flag === '--record') opts.record = true;
    else if (flag === '--json') opts.json = true;
    else if (Object.hasOwn(valued, flag)) opts[valued[flag]] = readFlagValue(flags, i++);
    else throw new UsageError(`unknown flag for evoke watchdog: ${flag}`);
  }
  opts.surfaces = opts.selection === 'all' ? SURFACES : SURFACES.filter(({ id }) => id === opts.selection);
  if (!opts.surfaces.length) throw new UsageError('unknown surface ID');
  opts.cooldownMin = Number(opts.cooldownMin);
  if (!Number.isSafeInteger(opts.cooldownMin) || opts.cooldownMin < 0 || opts.cooldownMin > 10_080) {
    throw new UsageError('--cooldown-min must be an integer between 0 and 10080');
  }
  opts.alertLog = resolve(opts.alertLog ?? join(homedir(), '.local/share/supercortex/coo-alerts.jsonl'));
  opts.triageCmd ??= env.EVOKE_WATCHDOG_TRIAGE_CMD;
  if (opts.triageCmd && !opts.record) throw new UsageError('--triage-cmd requires --record for incident deduplication and cooldown');
  return opts;
}

function summarize(result) {
  return result.failures.map(({ message }) => message).join(' | ').slice(0, 1800);
}

function tickResult(initial, confirmation) {
  const changed = confirmation && initial.status !== confirmation.status;
  const status = changed ? 'UNCONFIRMED' : initial.status;
  return {
    surface_id: initial.surface_id, status, initial_status: initial.status,
    ...(confirmation ? { confirmation_status: confirmation.status } : {}),
    failure_summary: changed
      ? `First probe ${initial.status}, confirmation ${confirmation.status}. ${summarize(initial)}`.slice(0, 2000)
      : summarize(confirmation ?? initial),
  };
}

async function triage(command, incident) {
  // Give the operator's hook a fresh filesystem, PID namespace and empty
  // credential environment. Its only inputs are validated incident identifiers.
  const paths = ['/usr', '/bin', '/lib', '/lib64', '/etc/ssl/certs', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'];
  const mounts = paths.filter((path) => existsSync(path)).flatMap((path) => ['--ro-bind', path, path]);
  try {
    await exec('/usr/bin/bwrap', [
      '--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc',
      ...mounts, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/tmp',
      '--', '/bin/sh', '-c', command,
    ], {
      env: {
        PATH: '/usr/bin:/bin', HOME: '/tmp', EVOKE_TRIAGE_MODE: 'read-pr-only',
        EVOKE_SURFACE_ID: incident.surface_id, EVOKE_INCIDENT_ID: incident.id,
        EVOKE_TRIAGE_RUN_ID: incident.triage_run_id,
      },
      timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
    });
    return { id: incident.triage_run_id, status: 'completed' };
  } catch {
    return { id: incident.triage_run_id, status: 'failed' };
  }
}

async function postTick(cfg, tick) {
  const send = async () => {
    const { ack, data } = await request(cfg, 'POST', '/v1/watchdog/runs', { json: tick });
    if (!ack || !data?.ok || !Array.isArray(data.opened_incidents)) throw new Error('Watchdog tick was not acknowledged');
    return data.opened_incidents;
  };
  try {
    return await send();
  } catch (error) {
    if (error.retryable === false || error.status === 401 || error.status === 403) throw error;
    return send();
  }
}

async function alert(path, incident, tick, recorded) {
  const entry = {
    schema: 'evoke.watchdog.alert/v1', level: 'CRITICAL', kind: 'OPEN_RED', surface_id: incident.surface_id,
    incident_id: incident.id ?? null, watchdog_run_id: tick.id, checked_at: tick.checked_at,
    failure_summary: incident.failure_summary, recorded,
  };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

export async function runWatchdog(cfg, opts, env = process.env, {
  verify = verifyLive, wait = sleep, record = postTick, wake = triage,
} = {}) {
  const started = Date.now();
  // Pass the full registry entries on both attempts so verifyLive runs their journeys.
  const probe = (surfaces) => verify(cfg, { surfaces, mobile: opts.selection === 'all' }, env);
  const first = await probe(opts.surfaces);
  const retryIds = new Set(first.report.results.filter(({ status }) => status !== 'PASS').map(({ surface_id }) => surface_id));
  let second;
  if (retryIds.size) {
    await wait(5_000);
    second = await probe(opts.surfaces.filter(({ id }) => retryIds.has(id)));
  }
  const confirmed = new Map(second?.report.results.map((result) => [result.surface_id, result]));
  const results = first.report.results.map((result) => tickResult(result, confirmed.get(result.surface_id)));
  const tick = {
    id: `watchdog_${randomUUID()}`, checked_at: new Date(started).toISOString(),
    duration_ms: Date.now() - started, results,
    ...(opts.triageCmd ? { triage_cooldown_min: opts.cooldownMin } : {}),
  };
  const report = {
    ...tick, overall_status: overallStatus(results),
    verification_reports: [first.path, second?.path].filter(Boolean),
    recorded: false, opened_incidents: [], triage: [],
  };
  if (opts.record) {
    try {
      report.opened_incidents = await record(cfg, tick);
      report.recorded = true;
    } catch {
      report.record_error = 'Watchdog tick could not be recorded';
    }
    const reds = (report.recorded ? report.opened_incidents : results).filter((entry) => (entry.kind ?? entry.status) === 'OPEN_RED');
    const actions = await Promise.all(reds.map(async (incident) => {
      try {
        await alert(opts.alertLog, incident, tick, report.recorded);
      } catch {
        report.alert_error = 'Could not append the OPEN_RED alert log';
      }
      return opts.triageCmd && incident.triage_run_id ? wake(opts.triageCmd, incident) : null;
    }));
    report.triage = actions.filter(Boolean);
  }
  return {
    report,
    exitCode: report.record_error || report.alert_error || report.triage.some(({ status }) => status === 'failed')
      ? EXIT.RUNNER_ERROR : EXIT[report.overall_status] ?? EXIT.RUNNER_ERROR,
  };
}
