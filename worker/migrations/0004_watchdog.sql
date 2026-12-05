CREATE TABLE watchdog_runs (
  id TEXT PRIMARY KEY NOT NULL,
  checked_at TEXT NOT NULL,
  overall_status TEXT NOT NULL,
  pass_count INTEGER NOT NULL,
  red_count INTEGER NOT NULL,
  blind_count INTEGER NOT NULL,
  results_json TEXT NOT NULL,
  duration_ms INTEGER
);

CREATE INDEX watchdog_runs_checked_at ON watchdog_runs (checked_at);

CREATE TABLE watchdog_incidents (
  id TEXT PRIMARY KEY NOT NULL,
  surface_id TEXT NOT NULL,
  status TEXT NOT NULL,
  kind TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT,
  failure_summary TEXT NOT NULL,
  triage_run_id TEXT,
  consecutive_passes INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX watchdog_incidents_surface_status ON watchdog_incidents (surface_id, status);
CREATE UNIQUE INDEX watchdog_incidents_active ON watchdog_incidents (surface_id, kind) WHERE resolved_at IS NULL;

-- Apply each tick atomically with its run insert. Retries of the same ID do
-- nothing. A late tick remains in history without rewinding incident state.
CREATE TRIGGER watchdog_apply_tick AFTER INSERT ON watchdog_runs
BEGIN
  UPDATE watchdog_incidents AS incident
    SET consecutive_passes = CASE WHEN tick.status = 'PASS' THEN incident.consecutive_passes + 1 ELSE 0 END,
        status = CASE WHEN tick.status = 'PASS' AND incident.consecutive_passes = 1 THEN 'RESOLVED' ELSE incident.status END,
        resolved_at = CASE WHEN tick.status = 'PASS' AND incident.consecutive_passes = 1 THEN NEW.checked_at END,
        last_seen_at = CASE WHEN tick.status = incident.kind THEN NEW.checked_at ELSE incident.last_seen_at END,
        failure_summary = CASE WHEN tick.status = incident.kind THEN tick.summary ELSE incident.failure_summary END
    FROM (
      SELECT key AS surface_id, value ->> '$.status' AS status, value ->> '$.failure_summary' AS summary
      FROM json_each(NEW.results_json)
    ) AS tick
    WHERE incident.surface_id = tick.surface_id AND incident.resolved_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM watchdog_runs AS newer
        WHERE newer.checked_at >= NEW.checked_at AND newer.id <> NEW.id
          AND json_type(newer.results_json, '$."' || tick.surface_id || '"') IS NOT NULL
      );

  INSERT INTO watchdog_incidents (id, surface_id, status, kind, first_seen_at, last_seen_at, failure_summary)
    SELECT NEW.id || ':' || tick.key || ':' || (tick.value ->> '$.status'), tick.key,
           tick.value ->> '$.status', tick.value ->> '$.status', NEW.checked_at, NEW.checked_at,
           tick.value ->> '$.failure_summary'
    FROM json_each(NEW.results_json) AS tick
    WHERE (tick.value ->> '$.status') IN ('OPEN_RED', 'BLIND_CREDENTIAL')
      AND NOT EXISTS (
        SELECT 1 FROM watchdog_runs AS newer
        WHERE newer.checked_at >= NEW.checked_at AND newer.id <> NEW.id
          AND json_type(newer.results_json, '$."' || tick.key || '"') IS NOT NULL
      )
    ON CONFLICT (surface_id, kind) WHERE resolved_at IS NULL DO NOTHING;
END;
