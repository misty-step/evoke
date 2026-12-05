import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/src/index.mjs';
import { reportError } from '../worker/src/sentry.mjs';
import { makeEnv } from './helpers/edge.mjs';

const DSN = 'https://public-key:obsolete-secret@ingest.example.test/sentry/42';

test('Sentry envelopes use the configured ingest project and scrub the exception', async () => {
  const env = { SENTRY_DSN: DSN, ENVIRONMENT: 'test', RELEASE: 'commit' };
  let calls = 0;
  const fetcher = (url, opts) => {
    calls += 1;
    assert.equal(url, 'https://ingest.example.test/sentry/api/42/envelope/');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.headers['content-type'], 'application/x-sentry-envelope');
    const [header, item, event] = opts.body.split('\n').map((line) => JSON.parse(line));
    assert.match(header.event_id, /^[0-9a-f]{32}$/);
    assert.deepEqual(item, { type: 'event' });
    assert.equal(header.dsn, 'https://public-key@ingest.example.test/sentry/42');
    assert.equal(event.event_id, header.event_id);
    assert.equal(event.release, 'commit');
    assert.equal(event.environment, 'test');
    assert.match(event.exception.values[0].value, /REDACTED/);
    assert.doesNotMatch(opts.body, /obsolete-secret|fixture-secret/);
    return new Response(null, { status: 200 });
  };
  assert.equal(await reportError(env, new Error('API_TOKEN=fixture-secret'), fetcher), true);
  assert.equal(await reportError({}, new Error('off'), fetcher), false);
  assert.equal(await reportError({ SENTRY_DSN: 'invalid' }, new Error('bad DSN'), fetcher), false);
  assert.equal(calls, 1);
  assert.equal(await reportError(env, new Error('offline'), () => { throw new Error('network error'); }), false);
});

test('unhandled Worker 500 schedules Sentry via waitUntil without sending request data', async (t) => {
  const env = makeEnv({ SENTRY_DSN: DSN, ASSETS: { fetch: () => { throw new Error('asset broke'); } } });
  const scheduled = [];
  const ingest = t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    assert.doesNotMatch(opts.body, /query-secret|cookie-secret/);
    return new Response(null, { status: 200 });
  });
  t.mock.method(console, 'error', () => {});
  const res = await worker.fetch(new Request('https://evoke.test/?search=query-secret', {
    headers: { cookie: 'cookie-secret' },
  }), env, { waitUntil: (promise) => scheduled.push(promise) });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, error: 'internal error' });
  assert.deepEqual(await Promise.all(scheduled), [true]);
  assert.equal(ingest.mock.callCount(), 1);
});
