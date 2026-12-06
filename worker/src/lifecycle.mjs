// Each transition is a conditional write. A scheduler replay or concurrent
// claimant cannot replace the winning receipt or debit.
export async function reapLeases(db, at) {
  return reapStatement(db, at).run();
}

function reapStatement(db, at, runId) {
  const predicate = runId === undefined ? '' : ' AND run_id = ?';
  return db.prepare(`UPDATE run_lifecycle SET previous_phase = phase, phase = 'expired',
    receipt = 'lease_expired' WHERE phase = 'running' AND lease_until <= ?${predicate}`)
    .bind(at, ...(runId === undefined ? [] : [runId]));
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const family = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export async function transitionRun(db, input, at = Date.now()) {
  const { action, run_id, builder_family, verifier_family, operation_id, amount_microusd } = input;
  if (typeof run_id !== 'string' || !identifier.test(run_id)) return null;
  let statement;
  switch (action) {
    case 'dispatchRun':
      if (typeof builder_family !== 'string' || !family.test(builder_family)) return null;
      statement = db.prepare('INSERT OR IGNORE INTO run_lifecycle (run_id, builder_family) VALUES (?, ?)')
        .bind(run_id, builder_family);
      break;
    case 'claimSandbox':
      if (!Number.isSafeInteger(input.lease_ms) || input.lease_ms < 1 || input.lease_ms > 3_600_000) return null;
      statement = db.prepare(`UPDATE run_lifecycle SET previous_phase = phase, phase = 'running',
        lease_until = ? WHERE run_id = ? AND phase = 'queued'`).bind(at + input.lease_ms, run_id);
      break;
    case 'completeBuild':
      if (typeof input.ok !== 'boolean') return null;
      statement = db.prepare(`UPDATE run_lifecycle SET previous_phase = phase, phase = ?, receipt = ?
        WHERE run_id = ? AND phase = 'running' AND lease_until > ?`)
        .bind(input.ok ? 'completed' : 'failed', input.ok ? 'build_completed' : 'build_failed', run_id, at);
      break;
    case 'dispatchColdVerifier':
      if (typeof verifier_family !== 'string' || !family.test(verifier_family)) return null;
      statement = db.prepare(`UPDATE run_lifecycle SET verifier_family = ?
        WHERE run_id = ? AND phase = 'completed' AND verifier_family IS NULL AND builder_family <> ?`)
        .bind(verifier_family, run_id, verifier_family);
      break;
    case 'completeVerification': {
      const digest = input.walkthrough_sha256;
      if (typeof verifier_family !== 'string' || typeof input.ok !== 'boolean'
          || (input.ok && (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)))) return null;
      statement = db.prepare(`UPDATE run_lifecycle SET verification_passed = ?, verification_sha256 = ?
        WHERE run_id = ? AND phase = 'completed' AND verifier_family = ? AND verification_passed IS NULL
          AND (? = 0 OR EXISTS (SELECT 1 FROM artifacts WHERE sha256 = ? AND kind = 'video'))`)
        .bind(Number(input.ok), input.ok ? digest : null, run_id, verifier_family, Number(input.ok), input.ok ? digest : null);
      break;
    }
    case 'settleRun':
      statement = db.prepare(`UPDATE run_lifecycle SET previous_phase = phase, phase = 'settled', settled_at = ?
        WHERE run_id = ? AND (phase IN ('expired', 'failed') OR (phase = 'completed' AND verification_passed IS NOT NULL))`)
        .bind(at, run_id);
      break;
    case 'cancelRun':
      statement = db.prepare(`UPDATE run_lifecycle SET previous_phase = phase, phase = 'failed', receipt = 'cancelled'
        WHERE run_id = ? AND (phase = 'queued' OR (phase = 'running' AND lease_until > ?))`).bind(run_id, at);
      break;
    case 'recordCostDebit':
      if (typeof operation_id !== 'string' || !identifier.test(operation_id)
          || !Number.isSafeInteger(amount_microusd) || amount_microusd < 0) return null;
      statement = db.prepare(`INSERT OR IGNORE INTO run_cost_debits (run_id, operation_id, amount_microusd)
        SELECT run_id, ?, ? FROM run_lifecycle WHERE run_id = ?`).bind(operation_id, amount_microusd, run_id);
      break;
    default:
      return null;
  }
  // With D1 batch, the reaper and transition use the same time and commit together.
  const [, result, state] = await db.batch([
    reapStatement(db, at, run_id),
    statement,
    db.prepare('SELECT * FROM run_lifecycle WHERE run_id = ?').bind(run_id),
  ]);
  return { changed: result.meta.changes === 1, run: state.results[0] ?? null };
}

export async function debitLedger(db, runId) {
  const { results: debits } = await db.prepare(`SELECT operation_id, amount_microusd
    FROM run_cost_debits WHERE run_id = ? ORDER BY operation_id`).bind(runId).all();
  const total_microusd = debits.reduce((total, debit) => total + BigInt(debit.amount_microusd), 0n).toString();
  return { debits, total_microusd };
}
