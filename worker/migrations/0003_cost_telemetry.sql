ALTER TABLE runs ADD COLUMN cost_usd REAL;
ALTER TABLE runs ADD COLUMN credits_used REAL;
ALTER TABLE runs ADD COLUMN cost_source TEXT;
ALTER TABLE runs ADD COLUMN cost_detail_json TEXT;

CREATE TABLE IF NOT EXISTS cost_events (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  repo TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  generation_id TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  images_generated INTEGER,
  cost_usd REAL NOT NULL,
  credits_used REAL,
  estimated INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_cost_events_gen ON cost_events(provider, generation_id) WHERE generation_id IS NOT NULL;
CREATE INDEX idx_cost_events_created ON cost_events(created_at);
CREATE INDEX idx_cost_events_run ON cost_events(run_id) WHERE run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS foundations_audits (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  audited_at TEXT NOT NULL,
  snapshot_json TEXT NOT NULL
);

CREATE INDEX idx_foundations_audits_latest ON foundations_audits(audited_at DESC, seq DESC);
