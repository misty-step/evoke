-- Event -> Rule -> Run.
--
-- rule_versions is append-only: every add, apply, or disable inserts a new
-- (rule_id, version) row and nothing is ever updated or deleted, so the full
-- history stays queryable with `evoke sql`. The effective rule is the row with
-- the highest version for its rule_id.
--
-- rule_dispatches records one row per (event, matching active rule version).
-- A consumer such as a scheduler claims queued dispatches and runs them.

CREATE TABLE IF NOT EXISTS rule_versions (
  version_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  source TEXT NOT NULL
    CHECK (source IN ('git', 'mirari', 'sentry', 'feedback', 'clock', 'verdict', '*')),
  event_type TEXT NOT NULL,
  repo TEXT,
  filter_json TEXT NOT NULL DEFAULT '{}',
  action_json TEXT NOT NULL,
  yaml_sha256 TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (rule_id, version)
);
CREATE INDEX IF NOT EXISTS rule_versions_source ON rule_versions (source, event_type);

CREATE TRIGGER IF NOT EXISTS rule_versions_no_update BEFORE UPDATE ON rule_versions BEGIN
  SELECT RAISE(ABORT, 'rule_versions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS rule_versions_no_delete BEFORE DELETE ON rule_versions BEGIN
  SELECT RAISE(ABORT, 'rule_versions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS rule_versions_fts_ai AFTER INSERT ON rule_versions BEGIN
  INSERT INTO record_fts (kind, ref_id, repo, body)
  VALUES ('rule', new.rule_id || '@v' || new.version, new.repo,
    'rule ' || new.rule_id || ' ' || new.status || ' ' || new.source || ' ' || new.event_type || ' ' ||
    new.filter_json || ' ' || new.action_json);
END;

CREATE TABLE IF NOT EXISTS rule_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  event_seq INTEGER NOT NULL,
  rule_id TEXT NOT NULL,
  rule_version INTEGER NOT NULL,
  run_id TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rule_dispatches_event ON rule_dispatches (event_seq);
CREATE INDEX IF NOT EXISTS rule_dispatches_rule ON rule_dispatches (rule_id, rule_version);
CREATE INDEX IF NOT EXISTS rule_dispatches_status ON rule_dispatches (status, created_at);
