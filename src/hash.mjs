// WebCrypto helpers shared by the CLI (Node 22+) and the Worker.

const enc = new TextEncoder();

function toBytes(data) {
  if (typeof data === 'string') return enc.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError('expected string or bytes');
}

export function toHex(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 1) s += b[i].toString(16).padStart(2, '0');
  return s;
}

export async function sha256Hex(data) {
  return toHex(await crypto.subtle.digest('SHA-256', toBytes(data)));
}

export async function hmacSha256Hex(secret, data) {
  const key = await crypto.subtle.importKey('raw', toBytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, toBytes(data)));
}

/** Constant-time comparison of two byte arrays of equal length. */
export function timingSafeEqualBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Constant-time string comparison. Both sides are hashed first so the
 * comparison never short-circuits on length or prefix.
 */
export async function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return timingSafeEqualBytes(new Uint8Array(ha), new Uint8Array(hb)) && a.length === b.length;
}

/** Verify a hex HMAC-SHA256 signature (optionally prefixed `sha256=`) in constant time. */
export async function verifyHmacSha256(secret, body, signature) {
  if (!secret || typeof signature !== 'string' || signature === '') return false;
  const provided = signature.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const expected = await hmacSha256Hex(secret, body);
  return timingSafeEqualStr(expected, provided);
}

/** Sortable unique id: <prefix>_<ms base36><random hex>. */
export function newId(prefix) {
  const rnd = new Uint8Array(8);
  crypto.getRandomValues(rnd);
  return `${prefix}_${Date.now().toString(36).padStart(9, '0')}${toHex(rnd)}`;
}
