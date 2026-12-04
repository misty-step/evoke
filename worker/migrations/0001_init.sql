-- evoke Record: immutable runs, edge events, scrubbed transcripts, artifacts,
-- and one FTS5 index kept in sync by triggers on every write.

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'run',
  repo TEXT,
  ref TEXT,
  base_sha TEXT,
  head_sha TEXT,
  command TEXT,
  seat TEXT,
  skill_hashes_json TEXT NOT NULL DEFAULT '{}',
  exit_code INTEGER,
  evidence_status TEXT NOT NULL DEFAULT 'none'
    CHECK (evidence_status IN ('verified', 'unverified', 'failed', 'none')),
  wall_ms INTEGER,
  artifact_urls_json TEXT NOT NULL DEFAULT '[]',
  transcript_key TEXT,
  host TEXT,
  duel_id TEXT,
  group_id TEXT,
  output_text TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  redactions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS runs_repo_created ON runs (repo, created_at);
CREATE INDEX IF NOT EXISTS runs_duel ON runs (duel_id);
CREATE INDEX IF NOT EXISTS runs_group ON runs (group_id);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  repo TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  acked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS events_type_seq ON events (event_type, seq);

CREATE TABLE IF NOT EXISTS transcripts (
  transcript_id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  harness TEXT NOT NULL,
  session_id TEXT NOT NULL,
  source_path TEXT,
  seq_start INTEGER NOT NULL,
  seq_end INTEGER NOT NULL,
  content_text TEXT NOT NULL DEFAULT '',
  blob_key TEXT,
  redactions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS transcripts_session ON transcripts (host, harness, session_id, seq_start);

CREATE TABLE IF NOT EXISTS artifacts (
  sha256 TEXT PRIMARY KEY,
  run_id TEXT,
  kind TEXT NOT NULL DEFAULT 'blob',
  filename TEXT,
  content_type TEXT,
  bytes INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS artifacts_run ON artifacts (run_id);

CREATE VIRTUAL TABLE IF NOT EXISTS record_fts USING fts5(kind, ref_id, repo, body, tokenize='porter unicode61');

CREATE TRIGGER IF NOT EXISTS runs_fts_ai AFTER INSERT ON runs BEGIN
  INSERT INTO record_fts (kind, ref_id, repo, body)
  VALUES ('run', new.run_id, new.repo,
    trim(coalesce(new.kind, '') || ' ' || coalesce(new.seat, '') || ' ' || coalesce(new.command, '') || ' ' ||
         coalesce(new.evidence_status, '') || ' ' || coalesce(new.output_text, '')));
END;

CREATE TRIGGER IF NOT EXISTS events_fts_ai AFTER INSERT ON events BEGIN
  INSERT INTO record_fts (kind, ref_id, repo, body)
  VALUES ('event', new.event_id, new.repo, new.source || ' ' || new.event_type || ' ' || new.payload_json);
END;

CREATE TRIGGER IF NOT EXISTS transcripts_fts_ai AFTER INSERT ON transcripts BEGIN
  INSERT INTO record_fts (kind, ref_id, repo, body)
  VALUES ('transcript', new.transcript_id, NULL, new.host || ' ' || new.harness || ' ' || new.content_text);
END;
