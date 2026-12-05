// Read-only SQL guard shared by `evoke sql` (client) and the Worker (server).
//
// Fail-closed: a statement is accepted only when it is a single SELECT,
// WITH ... SELECT, or EXPLAIN QUERY PLAN SELECT/WITH, and no mutating or
// session-altering keyword appears anywhere outside string literals. Record
// tables such as cost_events, watchdog_runs and watchdog_incidents can be
// queried with the same SELECT rules.

const FORBIDDEN = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'ATTACH', 'DETACH', 'PRAGMA',
  'CREATE', 'VACUUM', 'REINDEX', 'ANALYZE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'END',
  'SAVEPOINT', 'RELEASE', 'TRANSACTION', 'TRUNCATE', 'GRANT', 'REVOKE', 'UPSERT',
  'RETURNING', 'LOAD_EXTENSION', 'READFILE', 'WRITEFILE', 'EDIT', 'FTS3_TOKENIZER',
]);

export const MAX_SQL_LENGTH = 10_000;

/**
 * Tokenize enough SQL to reason about keywords and statement boundaries.
 * Returns words (uppercased, outside quotes) and statement separators.
 */
function lex(sql) {
  const tokens = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === '-' && sql[i + 1] === '-') {
      const j = sql.indexOf('\n', i);
      i = j === -1 ? n : j + 1;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      const j = sql.indexOf('*/', i + 2);
      if (j === -1) throw new Error('unterminated block comment');
      i = j + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      for (;;) {
        if (j >= n) throw new Error('unterminated quoted literal');
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          break;
        }
        j += 1;
      }
      tokens.push({ t: c === "'" ? 'str' : 'ident', v: sql.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    if (c === '[') {
      const j = sql.indexOf(']', i);
      if (j === -1) throw new Error('unterminated bracket identifier');
      tokens.push({ t: 'ident', v: sql.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j])) j += 1;
      tokens.push({ t: 'word', v: sql.slice(i, j).toUpperCase() });
      i = j;
      continue;
    }
    if (c === ';') { tokens.push({ t: 'semi' }); i += 1; continue; }
    if (/\s/.test(c)) { i += 1; continue; }
    tokens.push({ t: 'punct', v: c });
    i += 1;
  }
  return tokens;
}

/**
 * @param {string} sql
 * @returns {{ ok: true, sql: string } | { ok: false, reason: string }}
 */
export function checkReadOnlySql(sql) {
  if (typeof sql !== 'string' || sql.trim() === '') return { ok: false, reason: 'empty query' };
  if (sql.length > MAX_SQL_LENGTH) return { ok: false, reason: `query longer than ${MAX_SQL_LENGTH} chars` };
  if (sql.includes('\u0000')) return { ok: false, reason: 'NUL byte in query' };
  let tokens;
  try {
    tokens = lex(sql);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  // A single trailing semicolon is tolerated; anything after it is a second statement.
  let text = sql;
  const semis = tokens.filter((t) => t.t === 'semi').length;
  if (semis > 0) {
    if (semis > 1 || tokens[tokens.length - 1].t !== 'semi') {
      return { ok: false, reason: 'multiple statements are not allowed' };
    }
    tokens = tokens.slice(0, -1);
    text = sql.slice(0, sql.lastIndexOf(';'));
  }
  if (tokens.length === 0) return { ok: false, reason: 'empty query' };

  const words = tokens.filter((t) => t.t === 'word').map((t) => t.v);
  const first = tokens[0].t === 'word' ? tokens[0].v : '';
  let body = 0;
  if (first === 'EXPLAIN') {
    if (words[1] !== 'QUERY' || words[2] !== 'PLAN') {
      return { ok: false, reason: 'only EXPLAIN QUERY PLAN is allowed' };
    }
    body = 3;
  }
  const lead = tokens[body]?.t === 'word' ? tokens[body].v : '';
  if (lead !== 'SELECT' && lead !== 'WITH') {
    return { ok: false, reason: 'only SELECT, WITH ... SELECT, and EXPLAIN QUERY PLAN SELECT are allowed' };
  }

  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (tok.t === 'ident' && /^_cf_/i.test(tok.v)) return { ok: false, reason: 'internal tables are not readable' };
    if (tok.t !== 'word') continue;
    if (/^_CF_/.test(tok.v)) return { ok: false, reason: 'internal tables are not readable' };
    if (FORBIDDEN.has(tok.v)) {
      // END closes CASE ... END inside SELECT; that use is harmless.
      if (tok.v === 'END' && caseDepthBefore(tokens, k) > 0) continue;
      return { ok: false, reason: `forbidden keyword: ${tok.v}` };
    }
    // REPLACE is a scalar function in SELECT, but a statement after WITH.
    if (tok.v === 'REPLACE' && !(tokens[k + 1]?.t === 'punct' && tokens[k + 1].v === '(')) {
      return { ok: false, reason: 'forbidden keyword: REPLACE' };
    }
  }
  if (lead === 'WITH') {
    // The statement following the CTE list must be SELECT (or VALUES via SELECT).
    if (!words.includes('SELECT')) return { ok: false, reason: 'WITH must be followed by SELECT' };
  }
  return { ok: true, sql: text.trim() };
}

function caseDepthBefore(tokens, k) {
  let depth = 0;
  for (let i = 0; i < k; i += 1) {
    if (tokens[i].t !== 'word') continue;
    if (tokens[i].v === 'CASE') depth += 1;
    else if (tokens[i].v === 'END') depth -= 1;
  }
  return depth;
}
