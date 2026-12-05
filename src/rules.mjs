// Event -> Rule -> Run: the declarative rule model shared by the CLI and the
// Worker (Wrangler bundles this file from ../../src, like the scrubber).
//
//   schema: evoke.rules/v1
//   rules:
//     - id: api-tests-on-push
//       source: git                # git | mirari | sentry | feedback | clock | verdict | *
//       event: push                # exact type, "prefix.*", or "*"
//       repo: acme/api             # optional; "owner/repo" or "owner/*"
//       filter: { ref: refs/heads/main }   # optional; dotted payload path -> value | [values]
//       action: { kind: run, target: acme/api@main, cmd: npm test }
//
// Pure ECMAScript, zero dependencies. Everything fails closed: an unknown key,
// a missing field, or an unsupported YAML feature is an error, never ignored.

export const SCHEMA = 'evoke.rules/v1';
export const SOURCES = Object.freeze(['git', 'mirari', 'sentry', 'feedback', 'clock', 'verdict']);
export const RULE_SOURCES = Object.freeze([...SOURCES, '*']);
export const ACTION_KINDS = Object.freeze(['run', 'council', 'twincast', 'duel']);
export const STATUSES = Object.freeze(['active', 'disabled']);
/** Event sources only the Worker itself may assign (signed webhooks and cron). */
export const RESERVED_SOURCES = Object.freeze(['git', 'sentry', 'feedback', 'clock', 'github', 'scry', 'schedule']);

export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const MAX_RULES = 500;
const MAX_FILTER_KEYS = 16;

export const RULE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const EVENT_SOURCE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const EVENT_RE = /^(?:\*|[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,95}(?:\.\*)?)$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/(?:\*|[A-Za-z0-9_.-]{1,100})$/;
const TARGET_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}(?:@[A-Za-z0-9_./^~-]{1,255})?$/;
const PRESET_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const PATH_RE = /^[A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64}){0,7}$/;

const RULE_KEYS = new Set(['id', 'source', 'event', 'repo', 'filter', 'action', 'status']);
const ACTION_KEYS = new Set(['kind', 'target', 'cmd', 'preset', 'question', 'seat', 'skills', 'vary', 'a', 'b', 'judge']);

export class RulesError extends Error {
  constructor(message, details = undefined) {
    super(message);
    this.name = 'RulesError';
    if (details) this.details = details;
  }
}

// ------------------------------------------------------------ YAML subset

function yamlError(line, msg) {
  return new RulesError(`evoke.yaml line ${line}: ${msg}`);
}

/** Cut a trailing `# comment` that sits outside quotes. */
function stripComment(text) {
  let q = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (q) {
      if (c === '\\' && q === '"') i += 1;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      if (i === 0 || /[\s[{,:-]/.test(text[i - 1])) q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i);
    }
  }
  return text;
}

function lines(src) {
  const out = [];
  const raw = src.replace(/^﻿/, '').split(/\r?\n/);
  let docStarts = 0;
  raw.forEach((l, idx) => {
    const n = idx + 1;
    if (/^\s*$/.test(l) || /^\s*#/.test(l)) return;
    const indentMatch = /^([ \t]*)/.exec(l)[1];
    if (indentMatch.includes('\t')) throw yamlError(n, 'tabs are not allowed for indentation');
    const body = stripComment(l.slice(indentMatch.length)).trimEnd();
    if (!body) return;
    if (indentMatch.length === 0 && body === '---') {
      docStarts += 1;
      if (docStarts > 1 || out.length) throw yamlError(n, 'multiple YAML documents are not supported');
      return;
    }
    if (indentMatch.length === 0 && body === '...') throw yamlError(n, 'document end markers are not supported');
    if (/^%/.test(body)) throw yamlError(n, 'YAML directives are not supported');
    out.push({ n, indent: indentMatch.length, text: body });
  });
  return out;
}

/** Index of the `:` that separates a mapping key, or -1. */
function keySplit(text) {
  let i = 0;
  if (text[0] === '"' || text[0] === "'") {
    const q = text[0];
    i = 1;
    while (i < text.length) {
      if (q === '"' && text[i] === '\\') { i += 2; continue; }
      if (text[i] === q) {
        if (q === "'" && text[i + 1] === "'") { i += 2; continue; }
        break;
      }
      i += 1;
    }
    if (i >= text.length) return -1;
    i += 1;
    while (text[i] === ' ') i += 1;
    return text[i] === ':' && (i + 1 === text.length || text[i + 1] === ' ') ? i : -1;
  }
  if (text[0] === '[' || text[0] === '{') return -1;
  for (; i < text.length; i += 1) {
    if (text[i] === ':' && (i + 1 === text.length || text[i + 1] === ' ')) return i;
  }
  return -1;
}

function parseKey(raw, n) {
  const k = raw.trim();
  if (!k) throw yamlError(n, 'empty mapping key');
  if (k[0] === '"' || k[0] === "'") {
    const v = parseScalar(k, n);
    if (typeof v !== 'string') throw yamlError(n, 'invalid quoted key');
    if (v === '__proto__') throw yamlError(n, 'unsupported mapping key "__proto__"');
    return v;
  }
  if (/^[?&*!|>%@`]/.test(k)) throw yamlError(n, `unsupported YAML key syntax "${k}"`);
  if (k === '__proto__') throw yamlError(n, 'unsupported mapping key "__proto__"');
  return k;
}

function parseQuoted(s, n) {
  if (s[0] === '"') {
    if (s.length < 2 || s[s.length - 1] !== '"') throw yamlError(n, 'unterminated double-quoted string');
    try {
      const v = JSON.parse(s);
      if (typeof v === 'string') return v;
    } catch { /* fall through */ }
    throw yamlError(n, `invalid double-quoted string ${s}`);
  }
  if (s.length < 2 || s[s.length - 1] !== "'") throw yamlError(n, 'unterminated single-quoted string');
  const inner = s.slice(1, -1);
  if (/(^|[^'])'(?!')/.test(inner.replace(/''/g, ''))) throw yamlError(n, 'stray quote in single-quoted string');
  return inner.replace(/''/g, "'");
}

/** Split a flow collection body on top-level commas. */
function splitFlow(body, n) {
  const parts = [];
  let depth = 0;
  let q = null;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (q) {
      if (c === '\\' && q === '"') i += 1;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === '[' || c === '{') depth += 1;
    else if (c === ']' || c === '}') depth -= 1;
    else if (c === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
    if (depth < 0) throw yamlError(n, 'unbalanced flow collection');
  }
  if (q || depth !== 0) throw yamlError(n, 'unbalanced flow collection');
  parts.push(body.slice(start));
  const trimmed = parts.map((p) => p.trim());
  if (trimmed.length === 1 && trimmed[0] === '') return [];
  if (trimmed[trimmed.length - 1] === '') trimmed.pop(); // trailing comma
  if (trimmed.some((p) => p === '')) throw yamlError(n, 'empty item in flow collection');
  return trimmed;
}

function parseScalar(raw, n) {
  const s = raw.trim();
  if (s === '') return null;
  if (s[0] === '"' || s[0] === "'") return parseQuoted(s, n);
  if (s[0] === '[') {
    if (s[s.length - 1] !== ']') throw yamlError(n, 'unterminated flow sequence');
    return splitFlow(s.slice(1, -1), n).map((p) => parseScalar(p, n));
  }
  if (s[0] === '{') {
    if (s[s.length - 1] !== '}') throw yamlError(n, 'unterminated flow mapping');
    const out = {};
    for (const p of splitFlow(s.slice(1, -1), n)) {
      const at = keySplit(p);
      if (at === -1) throw yamlError(n, `flow mapping entry "${p}" needs "key: value"`);
      const k = parseKey(p.slice(0, at), n);
      if (Object.hasOwn(out, k)) throw yamlError(n, `duplicate key "${k}"`);
      out[k] = parseScalar(p.slice(at + 1), n);
    }
    return out;
  }
  if (/^[&*!|>%@`]/.test(s)) throw yamlError(n, `unsupported YAML feature in "${s.slice(0, 20)}" (anchors, aliases, tags, and block scalars are not allowed)`);
  if (/^(?:null|Null|NULL|~)$/.test(s)) return null;
  if (/^(?:true|True|TRUE)$/.test(s)) return true;
  if (/^(?:false|False|FALSE)$/.test(s)) return false;
  if (/^[-+]?(?:0|[1-9][0-9]*)$/.test(s)) {
    const v = Number(s);
    if (!Number.isSafeInteger(v)) throw yamlError(n, `integer out of range: ${s}`);
    return v;
  }
  if (/^[-+]?(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/.test(s)) return Number(s);
  return s;
}

/**
 * Parse the YAML subset evoke.yaml uses: block mappings and sequences, plain
 * and quoted scalars, flow `[a, b]` / `{k: v}`, and comments. Anything else
 * (anchors, aliases, tags, block scalars, multiple documents) is an error.
 */
export function parseYaml(src) {
  if (typeof src !== 'string') throw new RulesError('evoke.yaml must be text');
  const ls = lines(src);
  let pos = 0;

  function block(indent) {
    const l = ls[pos];
    if (/^-(?: |$)/.test(l.text)) return seq(l.indent);
    return map(l.indent, indent);
  }

  function seq(indent) {
    const out = [];
    while (pos < ls.length && ls[pos].indent === indent && /^-(?: |$)/.test(ls[pos].text)) {
      const l = ls[pos];
      const rest = l.text.slice(1).replace(/^ +/, '');
      if (rest === '') {
        pos += 1;
        if (pos < ls.length && ls[pos].indent > indent) out.push(block(indent));
        else out.push(null);
      } else if (/^-(?: |$)/.test(rest) || keySplit(rest) !== -1) {
        // "- key: value" opens a mapping (or "- - x" a sequence) at the item's column.
        const col = l.indent + (l.text.length - rest.length);
        ls[pos] = { n: l.n, indent: col, text: rest };
        out.push(block(indent));
      } else {
        out.push(parseScalar(rest, l.n));
        pos += 1;
      }
    }
    if (pos < ls.length && ls[pos].indent > indent) throw yamlError(ls[pos].n, 'unexpected indentation');
    return out;
  }

  function map(indent, parentIndent) {
    if (indent <= parentIndent) throw yamlError(ls[pos].n, 'expected an indented block');
    const out = {};
    while (pos < ls.length && ls[pos].indent === indent) {
      const l = ls[pos];
      if (/^-(?: |$)/.test(l.text)) throw yamlError(l.n, 'sequence item where a mapping key was expected');
      const at = keySplit(l.text);
      if (at === -1) throw yamlError(l.n, `expected "key: value", got "${l.text.slice(0, 40)}"`);
      const key = parseKey(l.text.slice(0, at), l.n);
      if (Object.hasOwn(out, key)) throw yamlError(l.n, `duplicate key "${key}"`);
      const rest = l.text.slice(at + 1).trim();
      pos += 1;
      if (rest !== '') {
        out[key] = parseScalar(rest, l.n);
      } else if (pos < ls.length && ls[pos].indent > indent) {
        out[key] = block(indent);
      } else if (pos < ls.length && ls[pos].indent === indent && /^-(?: |$)/.test(ls[pos].text)) {
        out[key] = seq(indent); // "key:\n- item" at the same column
      } else {
        out[key] = null;
      }
    }
    if (pos < ls.length && ls[pos].indent > indent) throw yamlError(ls[pos].n, 'unexpected indentation');
    return out;
  }

  if (!ls.length) return null;
  if (ls[0].indent !== 0) throw yamlError(ls[0].n, 'the document must start at column 0');
  const doc = /^-(?: |$)/.test(ls[0].text) ? seq(0) : map(0, -1);
  if (pos < ls.length) throw yamlError(ls[pos].n, 'unexpected content after the document');
  return doc;
}

// ------------------------------------------------------------- validation

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isScalar = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

function str(v, what, re, max = 4096) {
  if (typeof v !== 'string' || v.length === 0) throw new RulesError(`${what} is required`);
  if (v.length > max) throw new RulesError(`${what} is longer than ${max} characters`);
  if (re && !re.test(v)) throw new RulesError(`${what} "${v.slice(0, 80)}" is invalid`);
  return v;
}

function validateAction(raw, where) {
  if (!isPlainObject(raw)) throw new RulesError(`${where}.action must be a mapping`);
  for (const k of Object.keys(raw)) if (!ACTION_KEYS.has(k)) throw new RulesError(`${where}.action has unknown key "${k}"`);
  const kind = raw.kind;
  if (!ACTION_KINDS.includes(kind)) throw new RulesError(`${where}.action.kind must be one of ${ACTION_KINDS.join(', ')}`);
  const a = { kind };
  if (raw.target != null) a.target = str(raw.target, `${where}.action.target`, TARGET_RE, 400);
  if (raw.cmd != null) a.cmd = str(raw.cmd, `${where}.action.cmd`, /^[^\0\r\n]+$/, 4096);
  if (raw.preset != null) a.preset = str(raw.preset, `${where}.action.preset`, PRESET_RE, 64);
  if (raw.question != null) a.question = str(raw.question, `${where}.action.question`, /^[^\0]+$/, 4096);
  if (raw.seat != null) a.seat = str(raw.seat, `${where}.action.seat`, /^[a-z0-9_-]{1,32}$/, 32);
  if (raw.judge != null) {
    if (!['human', 'frontier'].includes(raw.judge)) throw new RulesError(`${where}.action.judge must be human or frontier`);
    a.judge = raw.judge;
  }
  if (raw.skills != null) {
    const list = Array.isArray(raw.skills) ? raw.skills : typeof raw.skills === 'string' ? raw.skills.split(',').map((s) => s.trim()).filter(Boolean) : null;
    if (!list || !list.length || list.some((s) => typeof s !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(s))) throw new RulesError(`${where}.action.skills must be a list of skill names`);
    a.skills = list;
  }
  for (const k of ['vary', 'a', 'b']) if (raw[k] != null) a[k] = str(raw[k], `${where}.action.${k}`, /^[^\0\r\n]+$/, 2048);

  if (kind === 'run') {
    if (!a.target) throw new RulesError(`${where}.action.target (owner/repo@ref) is required for kind run`);
    if (!a.cmd) throw new RulesError(`${where}.action.cmd is required for kind run`);
  } else if (kind === 'council') {
    if (!a.preset && !a.question) throw new RulesError(`${where}.action needs a preset or a question for kind council`);
    for (const k of ['target', 'cmd', 'vary', 'a', 'b']) if (a[k]) throw new RulesError(`${where}.action.${k} is not used by kind council`);
  } else if (kind === 'twincast' || kind === 'duel') {
    if (!a.target) throw new RulesError(`${where}.action.target (owner/repo@ref) is required for kind twincast`);
    const arms = ['vary', 'a', 'b'].filter((k) => a[k]).length;
    if (!a.preset && arms !== 3) throw new RulesError(`${where}.action needs a preset, or all of vary, a, and b, for kind twincast`);
    if (arms !== 0 && arms !== 3) throw new RulesError(`${where}.action must set all of vary, a, and b, or none`);
  }
  return a;
}

function validateFilter(raw, where) {
  if (raw == null) return {};
  if (!isPlainObject(raw)) throw new RulesError(`${where}.filter must be a mapping of payload path -> value`);
  const keys = Object.keys(raw);
  if (keys.length > MAX_FILTER_KEYS) throw new RulesError(`${where}.filter has more than ${MAX_FILTER_KEYS} keys`);
  const out = {};
  for (const k of keys) {
    if (!PATH_RE.test(k)) throw new RulesError(`${where}.filter key "${k}" must be a dotted payload path`);
    const v = raw[k];
    if (Array.isArray(v)) {
      if (!v.length || !v.every(isScalar)) throw new RulesError(`${where}.filter.${k} must be a scalar or a non-empty list of scalars`);
      out[k] = v;
    } else if (isScalar(v)) {
      out[k] = v;
    } else {
      throw new RulesError(`${where}.filter.${k} must be a scalar or a list of scalars`);
    }
  }
  return out;
}

/** Validate one rule; returns its normalized definition. Throws RulesError. */
export function validateRule(raw, where = 'rule') {
  if (!isPlainObject(raw)) throw new RulesError(`${where} must be a mapping`);
  for (const k of Object.keys(raw)) if (!RULE_KEYS.has(k)) throw new RulesError(`${where} has unknown key "${k}"`);
  const id = str(raw.id, `${where}.id`, RULE_ID_RE, 64);
  const at = `rules[${id}]`;
  if (!RULE_SOURCES.includes(raw.source)) throw new RulesError(`${at}.source must be one of ${RULE_SOURCES.join(', ')}`);
  const event = str(raw.event, `${at}.event`, EVENT_RE, 98);
  const repo = raw.repo == null ? null : str(raw.repo, `${at}.repo`, REPO_RE, 201);
  const status = raw.status == null ? 'active' : raw.status;
  if (!STATUSES.includes(status)) throw new RulesError(`${at}.status must be active or disabled`);
  if (raw.action == null) throw new RulesError(`${at}.action is required`);
  return { id, status, source: raw.source, event, repo, filter: validateFilter(raw.filter, at), action: validateAction(raw.action, at) };
}

/** Validate a whole evoke.yaml document (already parsed). */
export function validateDocument(doc) {
  if (!isPlainObject(doc)) throw new RulesError('evoke.yaml must be a mapping with "schema" and "rules"');
  for (const k of Object.keys(doc)) if (!['schema', 'rules'].includes(k)) throw new RulesError(`evoke.yaml has unknown top-level key "${k}"`);
  if (doc.schema !== SCHEMA) throw new RulesError(`schema must be "${SCHEMA}" (got ${JSON.stringify(doc.schema ?? null)})`);
  if (!Array.isArray(doc.rules)) throw new RulesError('rules must be a list');
  if (doc.rules.length > MAX_RULES) throw new RulesError(`at most ${MAX_RULES} rules per document`);
  const seen = new Set();
  const rules = doc.rules.map((r, i) => {
    const rule = validateRule(r, `rules[${i}]`);
    if (seen.has(rule.id)) throw new RulesError(`duplicate rule id "${rule.id}"`);
    seen.add(rule.id);
    return rule;
  });
  return { schema: SCHEMA, rules };
}

/** Parse evoke.yaml (or its JSON equivalent) and validate it. */
export function parseRulesDocument(text) {
  if (typeof text !== 'string') throw new RulesError('evoke.yaml must be text');
  if (new TextEncoder().encode(text).byteLength > MAX_DOCUMENT_BYTES) throw new RulesError(`evoke.yaml is larger than ${MAX_DOCUMENT_BYTES} bytes`);
  const trimmed = text.replace(/^﻿/, '').trim();
  let doc;
  if (trimmed.startsWith('{')) {
    try {
      doc = JSON.parse(trimmed);
    } catch (err) {
      throw new RulesError(`invalid JSON: ${err.message}`);
    }
  } else {
    doc = parseYaml(text);
  }
  return validateDocument(doc);
}

// ---------------------------------------------------- canonical form, match

/** JSON with recursively sorted object keys: stable bytes for comparisons. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isPlainObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

/** The columns that define a version. Two versions with equal keys are the same rule. */
export function definitionKey(rule) {
  return canonicalJson({
    status: rule.status,
    source: rule.source,
    event: rule.event ?? rule.event_type,
    repo: rule.repo ?? null,
    filter: rule.filter ?? (rule.filter_json ? JSON.parse(rule.filter_json) : {}),
    action: rule.action ?? JSON.parse(rule.action_json),
  });
}

/** A stored rule_versions row -> the rule shape. */
export function rowToRule(row) {
  return {
    id: row.rule_id,
    version: row.version,
    version_seq: row.version_seq,
    status: row.status,
    source: row.source,
    event: row.event_type,
    repo: row.repo ?? null,
    filter: JSON.parse(row.filter_json || '{}'),
    action: JSON.parse(row.action_json),
    yaml_sha256: row.yaml_sha256 ?? null,
    created_at: row.created_at,
  };
}

export function matchEventType(pattern, type) {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return type.startsWith(pattern.slice(0, -1));
  return pattern === type;
}

export function matchRepo(pattern, repo) {
  if (pattern == null) return true;
  if (typeof repo !== 'string') return false;
  const p = pattern.toLowerCase();
  const r = repo.toLowerCase();
  if (p.endsWith('/*')) return r.startsWith(p.slice(0, -1)) && !r.slice(p.length - 1).includes('/');
  return p === r;
}

function getPath(obj, path) {
  let cur = obj;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function matchFilter(filter, payload) {
  for (const [path, want] of Object.entries(filter || {})) {
    const got = getPath(payload, path);
    if (got === undefined || !isScalar(got)) return false;
    const options = Array.isArray(want) ? want : [want];
    if (!options.some((w) => w === got)) return false;
  }
  return true;
}

/** Does an active rule fire for this event? Event: { source, event_type, repo, payload }. */
export function matchRule(rule, event) {
  if (rule.status !== 'active') return false;
  if (rule.source !== '*' && rule.source !== event.source) return false;
  if (!matchEventType(rule.event ?? rule.event_type, event.event_type)) return false;
  if (!matchRepo(rule.repo ?? null, event.repo ?? null)) return false;
  return matchFilter(rule.filter ?? JSON.parse(rule.filter_json || '{}'), event.payload ?? {});
}

/** Build a rule from `evoke rules add` flags. */
export function ruleFromFlags(f) {
  const action = { kind: f.actionKind };
  if (f.target != null) action.target = f.target;
  if (f.cmd != null) action.cmd = f.cmd;
  if (f.preset != null) action.preset = f.preset;
  const raw = { id: f.id, source: f.source, event: f.event, action };
  if (f.repo != null) raw.repo = f.repo;
  if (f.filter && Object.keys(f.filter).length) raw.filter = f.filter;
  return validateRule(raw, 'rule');
}
