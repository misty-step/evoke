import { scrub } from '../../src/scrub.mjs';
import { overallStatus, SURFACES, SURFACE_IDS } from '../../src/surfaces.mjs';

const VALID = new Set(['PASS', 'OPEN_RED', 'BLIND_CREDENTIAL', 'RUNNER_ERROR', 'UNCONFIRMED']);
const STALE_MS = 30 * 60_000;

export function parseWatchdogRun(body, now = Date.now()) {
  const { id, checked_at, duration_ms = null, triage_cooldown_min = null } = body;
  const timestamp = Date.parse(checked_at);
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)
      || !Number.isFinite(timestamp) || timestamp > now + 60_000) {
    throw new Error('invalid watchdog id or checked_at');
  }
  if (duration_ms !== null && (!Number.isSafeInteger(duration_ms) || duration_ms < 0)) throw new Error('invalid duration_ms');
  if (triage_cooldown_min !== null && (!Number.isSafeInteger(triage_cooldown_min) || triage_cooldown_min < 0 || triage_cooldown_min > 10_080)) {
    throw new Error('invalid triage_cooldown_min');
  }
  if (!Array.isArray(body.results) || !body.results.length || body.results.length > SURFACES.length) {
    throw new Error('watchdog run needs one result per checked surface');
  }
  const results = new Map();
  for (const result of body.results) {
    const { surface_id, status, initial_status, confirmation_status, failure_summary = '' } = result ?? {};
    if (!SURFACE_IDS.has(surface_id) || results.has(surface_id) || !VALID.has(status)
        || typeof failure_summary !== 'string' || failure_summary.length > 2000) throw new Error('invalid watchdog surface result');
    if (['OPEN_RED', 'BLIND_CREDENTIAL'].includes(status)
        && (initial_status !== status || confirmation_status !== status || !failure_summary.trim())) {
      throw new Error('incident requires two matching failure probes and a summary');
    }
    if (status === 'PASS' && (initial_status !== 'PASS' || confirmation_status != null)) {
      throw new Error('clean watchdog ticks require an initial PASS');
    }
    results.set(surface_id, {
      status, failure_summary: scrub(failure_summary).text,
      ...(VALID.has(initial_status) ? { initial_status } : {}),
      ...(VALID.has(confirmation_status) ? { confirmation_status } : {}),
    });
  }
  const values = [...results.values()];
  const count = (status) => values.filter((result) => result.status === status).length;
  return {
    id, checked_at: new Date(timestamp).toISOString(), duration_ms, triage_cooldown_min,
    overall_status: overallStatus(values), pass_count: count('PASS'), red_count: count('OPEN_RED'),
    blind_count: count('BLIND_CREDENTIAL'), results_json: JSON.stringify(Object.fromEntries([...results].sort())),
  };
}

export async function saveWatchdogRun(db, run) {
  const {
    id, checked_at, overall_status, pass_count, red_count, blind_count, results_json, duration_ms, triage_cooldown_min,
  } = run;
  const statements = [db.prepare(
    `INSERT INTO watchdog_runs (id, checked_at, overall_status, pass_count, red_count, blind_count, results_json, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
  ).bind(id, checked_at, overall_status, pass_count, red_count, blind_count, results_json, duration_ms)];
  if (triage_cooldown_min !== null) {
    const since = new Date(Date.parse(checked_at) - triage_cooldown_min * 60_000).toISOString();
    statements.push(db.prepare(
      `UPDATE watchdog_incidents AS incident SET triage_run_id = 'triage:' || incident.id
       WHERE incident.id GLOB (? || ':*:OPEN_RED') AND incident.resolved_at IS NULL AND incident.triage_run_id IS NULL
         AND EXISTS (SELECT 1 FROM watchdog_runs WHERE id = ? AND checked_at = ? AND results_json = ?)
         AND NOT EXISTS (
           SELECT 1 FROM watchdog_incidents AS previous
           WHERE previous.surface_id = incident.surface_id AND previous.id <> incident.id
             AND previous.triage_run_id IS NOT NULL AND previous.first_seen_at > ?
         )`,
    ).bind(id, id, checked_at, results_json, since));
  }
  const [insert] = await db.batch(statements);
  const created = insert.meta.changes > 0;
  if (!created) {
    const stored = await db.prepare('SELECT checked_at, results_json, duration_ms FROM watchdog_runs WHERE id = ?').bind(id).first();
    if (stored.checked_at !== checked_at || stored.results_json !== results_json || stored.duration_ms !== duration_ms) return null;
  }
  const { results: opened_incidents } = await db.prepare(
    "SELECT * FROM watchdog_incidents WHERE id GLOB (? || ':*') ORDER BY surface_id, kind",
  ).bind(id).all();
  return { created, payload: { ok: true, id, opened_incidents } };
}

export async function watchdogStatus(db, now = Date.now()) {
  const [{ results: latestRuns }, { results: openIncidents }, ...latestBySurface] = await db.batch([
    db.prepare('SELECT * FROM watchdog_runs ORDER BY checked_at DESC, rowid LIMIT 1'),
    db.prepare('SELECT * FROM watchdog_incidents WHERE resolved_at IS NULL ORDER BY first_seen_at, surface_id'),
    ...SURFACES.map(({ id }) => db.prepare(
      `SELECT id AS run_id, checked_at, json_extract(results_json, ?) AS result
       FROM watchdog_runs WHERE json_type(results_json, ?) IS NOT NULL
       ORDER BY checked_at DESC, rowid LIMIT 1`,
    ).bind(`$."${id}"`, `$."${id}"`)),
  ]);
  const active_incidents = openIncidents.filter(({ surface_id }) => SURFACE_IDS.has(surface_id));
  const [latest] = latestRuns;
  let latest_run = null;
  if (latest) {
    const { results_json, ...run } = latest;
    latest_run = { ...run, results: JSON.parse(results_json) };
  }
  const surfaces = Object.fromEntries(SURFACES.map(({ id }, index) => {
    const [row] = latestBySurface[index].results;
    return [id, row ? { run_id: row.run_id, checked_at: row.checked_at, ...JSON.parse(row.result) } : null];
  }));
  return {
    ok: true,
    latest_run,
    active_incidents,
    surfaces,
    stale: !latest || now - Date.parse(latest.checked_at) > STALE_MS,
    incidents: active_incidents,
    live: Object.values(surfaces).filter((surface) => surface?.status === 'PASS').length,
    total: SURFACES.length,
  };
}
