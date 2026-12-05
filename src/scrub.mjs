// Canonical secret scrubber for evoke.
//
// One module, imported unchanged by the CLI, the Boat run wrapper, the host
// transcript shippers, and the Cloudflare Worker. It is pure ECMAScript (no
// Node or Workers APIs) so every surface redacts byte-for-byte identically,
// which also keeps content hashes of scrubbed artifacts stable end to end.
//
// scrub(text) -> { text, redactions, kinds }
//   text        the redacted string
//   redactions  exact number of secret spans replaced
//   kinds       { [kind]: count } breakdown of those spans

const SENSITIVE_NAME =
  '(?:[A-Za-z0-9_]*_)?(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)' +
  '|[A-Za-z0-9_]*_KEY';

// Order matters: wide, structural spans first (PEM blocks, env assignments,
// headers, URL credentials), then the vendor token families. Every
// replacement is a `[REDACTED:<kind>]` marker that no later rule can match,
// so a span is never counted twice.
const RULES = [
  {
    kind: 'pem_private_key',
    re: /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g,
  },
  {
    // A truncated PEM block (no END line yet) still must not leak.
    kind: 'pem_private_key',
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:[A-Za-z0-9+/=:,\- \t\r\n]|\\[nr])*/g,
  },
  {
    // KEY=VALUE / export KEY="VALUE" for sensitive env names.
    kind: 'env_secret',
    re: new RegExp(
      `(^|[^A-Za-z0-9_])((?:export\\s+)?(?:${SENSITIVE_NAME})\\s*=\\s*)` +
        `("[^"\\n]*"|'[^'\\n]*'|[^\\s"'\`;&|]+)`,
      'gim',
    ),
    replace: (kind, m, lead, prefix, value) => {
      if (isNonSecretValue(value)) return null;
      return `${lead}${prefix}${quoteLike(value, `[REDACTED:${kind}]`)}`;
    },
  },
  {
    // JSON / YAML style "api_key": "value" for the same sensitive names.
    kind: 'env_secret',
    re: new RegExp(
      `(["']?(?:${SENSITIVE_NAME})["']?\\s*:\\s*)("[^"\\n]{4,}"|'[^'\\n]{4,}')`,
      'gi',
    ),
    replace: (kind, m, prefix, value) => {
      if (isNonSecretValue(value)) return null;
      return `${prefix}${quoteLike(value, `[REDACTED:${kind}]`)}`;
    },
  },
  {
    kind: 'authorization_header',
    re: /(Authorization["']?\s*[:=]\s*["']?\s*(?:Bearer|Basic|Token|token|Bot)\s+)([A-Za-z0-9._~+/\-]+=*)/gi,
    replace: (kind, m, prefix, value) => (value.startsWith('[REDACTED') ? null : `${prefix}[REDACTED:${kind}]`),
  },
  {
    kind: 'bearer_token',
    re: /(\bBearer\s+)([A-Za-z0-9._~+/\-]{12,}=*)/g,
    replace: (kind, m, prefix) => `${prefix}[REDACTED:${kind}]`,
  },
  {
    kind: 'url_credentials',
    re: /\b([a-z][a-z0-9+.\-]*:\/\/)([^\s:@/"'<>]+):([^\s@/"'<>]+)@/gi,
    replace: (kind, m, scheme) => `${scheme}[REDACTED:${kind}]@`,
  },
  { kind: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g },
  { kind: 'github_token', re: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g },
  { kind: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_\-]{20,}/g },
  { kind: 'tryjuice_key', re: /\bms_live_[A-Za-z0-9_\-]{16,}/g },
  { kind: 'stripe_key', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { kind: 'openai_key', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{20,}/g },
  { kind: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9\-]{10,}/g },
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g },
  { kind: 'cloudflare_token', re: /\bcf(?:ut|at|k)_[A-Za-z0-9_\-]{32,}/g },
  {
    // Classic Cloudflare API tokens are 40 url-safe chars with no prefix,
    // so only redact them with Cloudflare context on the same line.
    kind: 'cloudflare_token',
    re: /((?:cloudflare|\bcf[_\-]?api|wrangler|X-Auth-Key)[^\n]{0,48}?)(?<![A-Za-z0-9_\-])([A-Za-z0-9_\-]{37,40})(?![A-Za-z0-9_\-])/gi,
    replace: (kind, m, prefix, value) => (/[0-9]/.test(value) && /[A-Za-z]/.test(value) ? `${prefix}[REDACTED:${kind}]` : null),
  },
  {
    kind: 'jwt',
    re: /\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g,
  },
];

function isNonSecretValue(value) {
  const v = value.replace(/^["']|["']$/g, '');
  if (v.length === 0) return true;
  if (v.startsWith('[REDACTED')) return true;
  // References to other variables or templating are not secrets.
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v)) return true;
  if (v.startsWith('<') || v.startsWith('{{')) return true;
  return false;
}

function quoteLike(original, marker) {
  const q = original[0];
  return q === '"' || q === "'" ? `${q}${marker}${q}` : marker;
}

/**
 * Redact secrets from a string.
 * @param {unknown} input
 * @returns {{ text: string, redactions: number, kinds: Record<string, number> }}
 */
export function scrub(input) {
  let text = input == null ? '' : String(input);
  let redactions = 0;
  const kinds = {};
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    text = text.replace(rule.re, (...args) => {
      const match = args[0];
      const groups = args.slice(1, -2).filter((g) => typeof g !== 'number');
      let out;
      if (rule.replace) {
        out = rule.replace(rule.kind, match, ...groups);
        if (out == null) return match;
      } else {
        out = `[REDACTED:${rule.kind}]`;
      }
      redactions += 1;
      kinds[rule.kind] = (kinds[rule.kind] || 0) + 1;
      return out;
    });
  }
  return { text, redactions, kinds };
}

// Object keys whose string value is a credential no matter what it looks like.
// Deliberately narrower than SENSITIVE_NAME: reference fields such as
// `transcript_key` or `r2_key` name storage locations, not secrets.
const SENSITIVE_KEY_RE =
  /^(?:[A-Za-z0-9]+[_-])*(?:token|secret|password|passwd|passphrase|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|signing[_-]?key|client[_-]?secret|authorization|cookie|set-cookie|credentials?)$/i;

/**
 * Deep-scrub a JSON-compatible value. String values are scrubbed; string
 * values stored under sensitive keys are redacted whole.
 * @returns {{ value: any, redactions: number }}
 */
export function scrubValue(value, redact = scrub) {
  let redactions = 0;
  const walk = (v, key) => {
    if (typeof v === 'string') {
      if (key && SENSITIVE_KEY_RE.test(key) && !isNonSecretValue(v)) {
        redactions += 1;
        return '[REDACTED:env_secret]';
      }
      const r = redact(v);
      redactions += r.redactions;
      return r.text;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, k);
      return out;
    }
    return v;
  };
  return { value: walk(value), redactions };
}

/** True when a content type (or filename) should be treated as text and scrubbed. */
export function isTextLike(contentType = '', filename = '') {
  if (/^text\//i.test(contentType)) return true;
  if (/(json|xml|yaml|javascript|x-ndjson|jsonl|csv|markdown|x-sh)/i.test(contentType)) return true;
  return /\.(txt|log|md|json|jsonl|ndjson|ya?ml|csv|tsv|sh|env|cast|html?|xml|ts|js|mjs|py)$/i.test(filename);
}
