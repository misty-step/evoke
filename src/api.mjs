// Minimal HTTP client for the evoke edge API (Node 22+ global fetch).

export class ApiError extends Error {
  constructor(message, { status = 0, data = null, retryable = true } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
    this.retryable = retryable;
  }
}

/** Only an explicit 200/201 counts as a durable acknowledgement. */
export const isAck = (status) => status === 200 || status === 201;

/** 4xx other than auth/rate-limit/timeouts will never succeed on retry. */
export const isPermanentFailure = (status) =>
  status >= 400 && status < 500 && ![401, 403, 404, 408, 409, 425, 429].includes(status);

/**
 * @param {{url: string, token: string, timeoutMs?: number, accessClientId?: string, accessClientSecret?: string, verdictClientId?: string, verdictClientSecret?: string}} cfg
 * @param {string} method
 * @param {string} path
 * @param {{ json?: unknown, body?: Uint8Array|string, headers?: Record<string,string>, auth?: boolean, redirect?: RequestRedirect }} [opts]
 */
export async function request(cfg, method, path, opts = {}) {
  const headers = new Headers({ accept: 'application/json', ...opts.headers });
  const [clientId, clientSecret] = cfg.accessClientId && cfg.accessClientSecret
    ? [cfg.accessClientId, cfg.accessClientSecret]
    : [cfg.verdictClientId, cfg.verdictClientSecret];
  const hasAccess = Boolean(clientId && clientSecret);
  if (hasAccess) {
    headers.set('CF-Access-Client-Id', clientId);
    headers.set('CF-Access-Client-Secret', clientSecret);
  }
  if (opts.auth !== false) {
    if (!cfg.token) throw new ApiError('EVOKE_API_TOKEN is not set (env or ~/.config/evoke/evoke.env)', { retryable: false });
    headers.set('authorization', `Bearer ${cfg.token}`);
  }
  let body;
  if (opts.json !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(opts.json);
  } else if (opts.body !== undefined) {
    body = opts.body;
  }
  let res;
  try {
    res = await fetch(`${cfg.url}${path}`, {
      method,
      headers,
      body,
      redirect: opts.redirect ?? (hasAccess ? 'error' : undefined),
      signal: AbortSignal.timeout(cfg.timeoutMs || 30_000),
    });
  } catch (err) {
    throw new ApiError(`network error: ${err.cause?.code || err.name || err.message}`, { retryable: true });
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 500) };
  }
  if (!res.ok) {
    throw new ApiError(`HTTP ${res.status}: ${data?.error || res.statusText}`, {
      status: res.status,
      data,
      retryable: !isPermanentFailure(res.status),
    });
  }
  return { status: res.status, data, ack: isAck(res.status) };
}
