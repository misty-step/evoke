import { scrub } from '../../src/scrub.mjs';

// Sentry's envelope transport needs only a DSN and a newline-delimited event.
// Request URLs, headers and bodies are deliberately excluded from the payload.
export async function reportError(env, err, fetcher = fetch) {
  if (!env.SENTRY_DSN) return false;
  try {
    const dsn = new URL(env.SENTRY_DSN);
    const match = /^(.*)\/(\d+)\/?$/.exec(dsn.pathname);
    if (dsn.protocol !== 'https:' || !dsn.username || !match) return false;
    const [, prefix, project] = match;
    const endpoint = `${dsn.origin}${prefix}/api/${project}/envelope/`;
    const event_id = crypto.randomUUID().replaceAll('-', '');
    const timestamp = new Date().toISOString();
    const publicDsn = `https://${dsn.username}@${dsn.host}${prefix}/${project}`;
    const event = {
      event_id, timestamp, platform: 'javascript', level: 'error', logger: 'evoke.worker',
      environment: env.ENVIRONMENT || 'unknown', release: env.RELEASE || 'dev',
      exception: { values: [{ type: scrub(String(err?.name || 'Error')).text, value: scrub(String(err?.message || err)).text.slice(0, 2048) }] },
    };
    const body = [{ event_id, dsn: publicDsn, sent_at: timestamp }, { type: 'event' }, event].map((line) => JSON.stringify(line)).join('\n');
    const response = await fetcher(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-sentry-envelope' }, body,
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  }
}
