CREATE TABLE run_lifecycle (
  run_id TEXT PRIMARY KEY,
  phase TEXT NOT NULL DEFAULT 'queued',
  previous_phase TEXT NOT NULL DEFAULT 'absent',
  builder_family TEXT NOT NULL,
  verifier_family TEXT CHECK (verifier_family <> builder_family),
  verification_passed INTEGER CHECK (verification_passed IS NULL OR (verification_passed IN (0, 1)
    AND verifier_family IS NOT NULL)),
  verification_sha256 TEXT REFERENCES artifacts (sha256),
  lease_until INTEGER,
  receipt TEXT,
  settled_at INTEGER,
  CHECK (verification_passed IS NOT 1 OR verification_sha256 IS NOT NULL)
);
CREATE INDEX run_lifecycle_deadlines ON run_lifecycle (phase, lease_until);

CREATE TABLE run_cost_debits (
  run_id TEXT NOT NULL REFERENCES run_lifecycle (run_id),
  operation_id TEXT NOT NULL,
  amount_microusd INTEGER NOT NULL CHECK (amount_microusd >= 0),
  PRIMARY KEY (run_id, operation_id)
);

-- An ingress attempt and its dispatches commit in a single D1 batch.
ALTER TABLE events ADD COLUMN route_token TEXT;

-- A dispatcher can use its dispatch_id as the lifecycle run_id, so replays and
-- expirations are reflected in the same queue the scheduler reads.
CREATE TRIGGER lifecycle_dispatch_insert AFTER INSERT ON run_lifecycle BEGIN
  UPDATE rule_dispatches SET run_id = new.run_id
  WHERE dispatch_id = new.run_id AND status = 'queued';
END;
CREATE TRIGGER lifecycle_dispatch_phase AFTER UPDATE OF phase ON run_lifecycle BEGIN
  UPDATE rule_dispatches SET status = new.phase WHERE run_id = new.run_id AND dispatch_id = new.run_id;
END;
