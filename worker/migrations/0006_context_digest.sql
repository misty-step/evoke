ALTER TABLE runs ADD COLUMN context_digest TEXT;
CREATE INDEX IF NOT EXISTS idx_runs_context_digest ON runs(context_digest);
