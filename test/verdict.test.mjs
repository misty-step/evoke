import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { addVerdictCandidates, blindText, initiativeDeck, postVerdictDuel, verdictPayload } from '../src/verdict.mjs';

const hypothesis = 'mistystep.io Gen-2 dual-track studio redesign vs structured spec';
const summary = {
  hypothesis,
  judge: 'verdict:human',
  varied_factor: 'model',
  arms: [
    { factors: { model: 'gpt-6.2-sol' }, exit_code: 0 },
    { factors: { model: 'juice-1' }, exit_code: 0 },
  ],
};
const runnerExit = '{"exitCode":0,"type":"exit"}';
const captured = (output_text) => ({ record: { output_text } });

test('blinding preserves product domains and strips provenance inline', () => {
  assert.equal(blindText(hypothesis), hypothesis);
  assert.equal(blindText('scry.mistystep.io overmind.mistystep.io overmind spellbook verdict'),
    'scry.mistystep.io overmind.mistystep.io overmind spellbook verdict');
  assert.equal(blindText(`gpt-6.2-sol and juice-1 compare ${hypothesis}   using experimental_blueprint.`,
    ['experimental blueprint']), `and compare ${hypothesis} using.`);
  assert.equal(blindText('OpenAI Anthropic Google tryjuice Codex agy Claude Gemini done'), 'done');
});

test('Verdict rejects empty, provenance-only, and too-short hypotheses', async () => {
  for (const hypothesis of ['', 'gpt-6.2-sol / juice-1!', 'gpt-6.2-sol OK?']) {
    await assert.rejects(verdictPayload({ ...summary, hypothesis }, []), {
      name: 'UsageError', message: /hypothesis.*four meaningful characters/,
    });
  }
});

test('human gate blocks raw Boat JSON, legacy titles and missing content before sending requests', async () => {
  const valid = captured('The layout is ready to review.');
  const payload = await verdictPayload(summary, [valid, captured(runnerExit)]);
  assert.equal(payload.arm_b_manifest.payload.body, '');
  for (const bad of [payload.arm_b_manifest.payload,
    { title: 'Candidate', body: runnerExit, media: { video: 'https://assets.example/demo.mp4' } },
    { title: 'Build result', body: 'Readable prose.' },
    { title: 'Candidate', body: '{"status":"ok"}' },
    { title: 'Candidate', body: '', media: { video: 'javascript:alert(1)' } }]) {
    const duel = { ...payload, arm_b_manifest: { payload: bad } };
    // Missing URL would raise a different error if validation reached the HTTP path.
    await assert.rejects(postVerdictDuel({}, duel), {
      name: 'UsageError', message: /human arm B.*raw runner output/, retryable: false,
    });
  }
});

test('human duel POST sends blind prose, screenshots, walkthrough and live preview', async (t) => {
  const requests = [];
  let legacy = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    if (legacy && requests.at(-1).body.arm_a_manifest.payload.media) {
      res.writeHead(400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: 'Each blinded payload needs a plain-text title and body.' }));
      return;
    }
    res.writeHead(201, { 'content-type': 'application/json' }).end('{"id":"test-duel"}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const light = 'https://assets.example/desktop-light.png';
  const dark = 'https://assets.example/desktop-dark.webp';
  const mobile = 'https://assets.example/mobile.jpg';
  const image = 'https://assets.example/detail.jpeg';
  const video = `https://assets.example/v1/blobs/${'b'.repeat(64)}`;
  const preview = 'https://scry.mistystep.io';
  const output = [
    '{"processId":"boat-process"}',
    '{"data":"A gpt-6.2-sol design ","type":"stdout"}',
    '{"data":"is ready.\\n","type":"stdout"}',
    runnerExit,
  ].join('\n');
  const first = {
    record: {
      output_text: output,
      artifacts: [{ filename: 'juice-1/walkthrough.mp4', sha256: 'b'.repeat(64) }],
      artifact_urls: [light, dark, mobile, image, video,
        'https://assets.example/%67pt-6.2-sol.png', 'https://assets.example/other.png?token=secret'],
    },
    media: { preview_url: preview },
  };
  const second = { ...captured(runnerExit), media: { images: [image] } };
  const duel = await verdictPayload(summary, [first, second]);
  assert.equal((await postVerdictDuel({ verdictUrl: `http://127.0.0.1:${server.address().port}` }, duel)).data.id, 'test-duel');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/duels');
  assert.equal(requests[0].body.title, hypothesis);
  const { payload } = requests[0].body.arm_a_manifest;
  assert.equal(payload.title, 'Candidate submission');
  assert.equal(payload.body, 'A design is ready.');
  assert.deepEqual(payload.media, { desktop: [light, dark], mobile, video, images: [image], preview_url: preview });
  assert.deepEqual(payload.links, [
    { href: preview, label: 'Live preview', kind: 'link' },
    { href: video, label: 'Walkthrough video', kind: 'video' },
    { href: light, label: 'Desktop screenshot (light)', kind: 'image' },
    { href: dark, label: 'Desktop screenshot (dark)', kind: 'image' },
    { href: mobile, label: 'Mobile screenshot', kind: 'image' },
    { href: image, label: 'Screenshot', kind: 'image' },
  ]);
  assert.doesNotMatch(JSON.stringify(payload), /gpt|juice|secret|exitCode|processId/);

  legacy = true;
  const armB = duel.arm_b_manifest;
  await postVerdictDuel({ verdictUrl: `http://127.0.0.1:${server.address().port}` }, {
    ...duel, arm_b_manifest: { ...armB, payload: { ...armB.payload, links: undefined } },
  });
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].body.arm_a_manifest.payload, {
    title: payload.title, body: payload.body, links: payload.links.map(({ href }) => href),
  });
  assert.deepEqual(requests[1].body.arm_b_manifest.payload.media, { images: [image] });
  assert.deepEqual(requests[2].body.arm_b_manifest.payload.links, []);
});

async function initiativeServer(t) {
  const calls = [];
  const decks = [{ id: 'landing/default', list: 'landing', title: 'Editorial landing', kind: 'ranking',
    entries: 5, unjudged: 10, href: '/app/judge/landing/default' },
  { id: 'duel-1', title: 'Homepage duel', kind: 'duel', entries: 2, unjudged: 1, href: '/app/duel/duel-1' }];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ method: req.method, path: req.url, body, headers: req.headers });
    const data = req.method === 'GET' ? { decks }
      : ['/api/lists', '/api/decks'].includes(req.url) ? { list: body, lens: {}, href: '/app/judge/landing/default', rank_href: '/app/rank/landing' }
        : { items: body.candidates, count: body.candidates.length };
    res.writeHead(req.method === 'GET' || body?.id ? 200 : 201, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = isolatedEnv({ VERDICT_URL: url, EVOKE_API_TOKEN: 'edge-token',
    CF_ACCESS_CLIENT_ID: 'verdict-client', CF_ACCESS_CLIENT_SECRET: 'verdict-secret' });
  t.after(() => rmSync(dirname(env.EVOKE_STATE_DIR), { recursive: true, force: true }));
  return { calls, decks, url, cli: (args) => runCli(['verdict', ...args], env), dir: dirname(env.EVOKE_STATE_DIR) };
}

test('Verdict CLI creates a named initiative and lists rankings and duels', async (t) => {
  const { calls, cli, decks, url } = await initiativeServer(t);
  const created = await cli(['deck-create', '--id', 'landing', '--title', 'Editorial landing', '--json']);
  assert.equal(created.code, 0, created.stderr || created.stdout);
  assert.deepEqual(created.json.list, { id: 'landing', title: 'Editorial landing',
    question: 'Which is better?', kind: 'visual', blind: true });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/lists');
  const open = await cli(['deck-create', '--title', 'Copy review', '--kind', 'text', '--open',
    '--question', 'Which reads better?', '--description', 'Homepage copy', '--json']);
  assert.equal(open.code, 0, open.stdout);
  assert.deepEqual(open.json.list, { title: 'Copy review', kind: 'text', blind: false,
    question: 'Which reads better?', description: 'Homepage copy' });
  for (const title of ['', 'A - B!', 'Build comparison']) {
    const bad = await cli(['deck-create', '--title', title, '--json']);
    assert.equal(bad.code, 2, bad.stdout);
    assert.match(bad.json.error, /Deck title/);
  }
  const listing = await cli(['decks']);
  assert.match(listing.stdout, /landing\)  ranking  5 candidates  10 unjudged pairs/);
  assert.match(listing.stdout, /duel-1\)  duel  2 candidates  1 unjudged pairs/);
  assert.ok(listing.stdout.includes(`${url}/app/judge/landing/default`));
  assert.deepEqual((await cli(['decks', '--json'])).json, { decks });
  assert.deepEqual(calls.map(({ method, path }) => [method, path]),
    [['POST', '/api/lists'], ['POST', '/api/lists'], ['GET', '/api/decks'], ['GET', '/api/decks']]);
  for (const { headers } of calls) {
    assert.equal(headers['cf-access-client-id'], 'verdict-client');
    assert.equal(headers['cf-access-client-secret'], 'verdict-secret');
    assert.equal(headers.authorization, undefined);
  }
});

test('Verdict deck-create sends explicit cadence and rejects invalid values before posting', async (t) => {
  const { calls, cli } = await initiativeServer(t);
  const args = ['deck-create', '--title', 'Editorial landing', '--json', '--cadence'];
  for (const cadence of ['forever', 'finite']) {
    const created = await cli([...args, cadence]);
    assert.equal(created.code, 0, created.stdout + created.stderr);
    assert.equal(created.json.list.cadence, cadence);
  }
  for (const cadence of ['infinite', 'Forever', '']) {
    const invalid = await cli([...args, cadence]);
    assert.equal(invalid.code, 2, invalid.stdout + invalid.stderr);
    assert.match(invalid.json.error, /--cadence must be finite or forever/);
  }
  assert.equal((await cli(args)).code, 2);
  assert.deepEqual(calls.map(({ method, path, body }) => [method, path, body.cadence]), [
    ['POST', '/api/decks', 'forever'], ['POST', '/api/decks', 'finite'],
  ]);
  assert.match((await cli(['--help'])).stdout, /--cadence finite\|forever/);
});

test('Verdict CLI sends rich visual candidates and repeated adds to the same deck', async (t) => {
  const { calls, cli } = await initiativeServer(t);
  const asset = (name) => `https://assets.example/a/${name}`;
  const reply = await cli(['add-candidate', '--deck', 'landing', '--id', 'cand-01', '--title', 'Visual candidate',
    '--body', 'A calm editorial composition.', '--desktop', asset('desktop-light.png'),
    '--desktop-dark', asset('desktop-dark.png'), '--mobile', asset('phone.png'), '--video', asset('walkthrough.mp4'),
    '--preview', asset('preview.html'), '--image', asset('detail.png'), '--image', asset('section.png'),
    '--label', 'Linen Design + Codex (v1)', '--engine', 'linen', '--model', 'linen-design-v1',
    '--cost-usd', '0.19', '--run-id', 'run_abc', '--artifact-url', asset('linen'), '--json']);
  assert.equal(reply.code, 0, reply.stdout);
  assert.deepEqual(calls[0].body.candidates, [{
    id: 'cand-01', title: 'Visual candidate', body: 'A calm editorial composition.',
    media: { desktop: asset('desktop-light.png'), desktop_dark: asset('desktop-dark.png'), mobile: asset('phone.png'),
      video: asset('walkthrough.mp4'), preview_url: asset('preview.html'), images: [asset('detail.png'), asset('section.png')] },
    provenance: { label: 'Linen Design + Codex (v1)', engine: 'linen', model: 'linen-design-v1',
      cost_usd: 0.19, run_id: 'run_abc', artifact_url: asset('linen') },
  }]);
  assert.equal(reply.json.count, 1);
  const repeated = await cli(['add-candidate', '--deck', 'landing', '--title', 'A Claude design', '--open',
    '--desktop', 'https://assets.example/claude.png']);
  assert.equal(repeated.code, 0, repeated.stderr);
  assert.match(repeated.stdout, /Added 1 candidate to landing/);
  assert.deepEqual(calls.map(({ method, path }) => [method, path]),
    Array(2).fill(['POST', '/api/lists/landing/items']));
});

test('Verdict rejects invalid candidate flags and blind provenance locally', async (t) => {
  const { calls, cli } = await initiativeServer(t);
  const base = ['add-candidate', '--deck', 'landing', '--json'];
  const goodMedia = ['--desktop', 'https://assets.example/neutral.png'];
  for (const [args, error] of [
    [['--title', 'Build result', ...goodMedia], /human-readable/],
    [['--body', '{"exitCode":0}', ...goodMedia], /raw runner/],
    [['--body', '{"stderrOffset":42}', ...goodMedia], /raw runner/],
    [['--body', '{"type": "exit"}', '--open', ...goodMedia], /raw runner/],
    [['--body', 'Short prose'], /at least 12/],
    [[], /at least 12/],
    [['--desktop', 'javascript:alert(1)'], /HTTP/],
    [['--desktop-dark', 'https://assets.example/%2563odex.png'], /provenance/],
    [['--preview', 'https://assets.example/linen-design.html'], /provenance/],
    [['--image', 'https://assets.example/tryjuice.png'], /provenance/],
    [['--desktop', 'https://assets.example/gpt-next.png'], /provenance/],
    [['--preview', 'https://assets.example/gen-2/preview.html'], /provenance/],
    [['--engine', 'custom-engine', '--body', 'The custom_engine layout.', ...goodMedia], /provenance/],
    [['--model', 'unnamed-model', '--desktop', 'https://assets.example/unnamed-model.png'], /provenance/],
    [['--label', 'Secret Designer', '--title', 'Secret Designer draft', ...goodMedia], /provenance/],
  ]) {
    const reply = await cli([...base, ...args]);
    assert.equal(reply.code, 2, reply.stdout || reply.stderr);
    assert.match(reply.json.error, error);
  }
  assert.deepEqual(calls, []);
});

test('Verdict CLI sends batches of 5, 10 and 20 and validates the whole batch before POST', async (t) => {
  const { calls, cli, dir } = await initiativeServer(t);
  const file = join(dir, 'candidates.json');
  const base = ['add-candidate', '--deck', 'landing', '--file', file, '--json'];
  for (const size of [5, 10, 20]) {
    const candidates = Array.from({ length: size }, (_, i) => ({
      id: `cand-${i}`, title: 'Visual candidate', media: { desktop: `https://assets.example/${i}.png` },
    }));
    writeFileSync(file, JSON.stringify({ candidates }));
    const reply = await cli(base);
    assert.equal(reply.code, 0, reply.stdout);
    assert.equal(reply.json.count, size);
    assert.deepEqual(calls.at(-1).body, { candidates });
    candidates.at(-1).title = 'Gemini design';
    writeFileSync(file, JSON.stringify({ candidates }));
    assert.equal((await cli(base)).code, 2);
  }
  assert.deepEqual(calls.map(({ path, body }) => [path, body.candidates.length]),
    [5, 10, 20].map((size) => ['/api/lists/landing/items', size]));
});

test('Verdict stores flag and file lineage in private provenance without changing blind content', async (t) => {
  const { calls, cli, dir } = await initiativeServer(t);
  const base = ['add-candidate', '--deck', 'landing', '--json'];
  const title = 'Editorial layout';
  const body = 'A compact composition with a clear starting point.';
  const desktop = 'https://assets.example/screen.png';
  const fields = ['--id', 'candidate-02', '--title', title, '--body', body, '--desktop', desktop];
  const flags = ['--generation', '2', '--parent-id', 'candidate-01', '--origin', 'mutation'];
  assert.equal((await cli([...base, ...fields, ...flags])).code, 0);
  const lineage = { generation: 2, parent_id: 'candidate-01', origin: 'mutation' };
  assert.deepEqual(calls[0].body.candidates[0], {
    id: 'candidate-02', title, body, media: { desktop }, lineage, provenance: { lineage },
  });

  const file = join(dir, 'lineage.json');
  const wildcard = { generation: 2, parent_id: null, origin: 'wildcard' };
  const write = (candidates) => writeFileSync(file, JSON.stringify({ candidates }));
  const batch = [...base, '--file', file];
  const survivor = { generation: 2, parent_id: 'candidate-04', origin: 'survivor' };
  write([{ id: 'candidate-03', title, body, lineage: wildcard }, {
    id: 'candidate-04', title, body, provenance: { engine: 'custom-engine', lineage: { generation: 1 } },
  }, { id: 'candidate-05', title, body, lineage: survivor }]);
  assert.equal((await cli(batch)).code, 0);
  assert.deepEqual(calls[1].body.candidates, [{ id: 'candidate-03', title, body, lineage: wildcard, provenance: { lineage: wildcard } }, {
    id: 'candidate-04', title, body, lineage: { generation: 1 }, provenance: { engine: 'custom-engine', lineage: { generation: 1 } },
  }, { id: 'candidate-05', title, body, lineage: survivor, provenance: { lineage: survivor } }]);

  for (const [extra, expected] of [
    [['--generation', '0'], /positive integer/],
    [['--generation', '1.5'], /positive integer/],
    [['--origin', 'crossover'], /origin must be/],
    [['--origin', 'wildcard', '--parent-id', 'candidate-01'], /cannot have a parent/],
    [['--parent-id', 'candidate-02'], /different candidate ID/],
    [['--parent-id', '../candidate-01'], /candidate ID/],
    [[...flags, '--title', 'Mutation study'], /provenance/],
    [[...flags, '--body', 'A new concept from candidate-01.'], /provenance/],
    [[...flags, '--body', 'The concept for Gen 2.'], /provenance/],
    [[...flags, '--image', 'https://assets.example/candidate%252D01/screen.png'], /provenance/],
    [[...flags, '--preview', 'https://assets.example/screen.html?origin=survivor'], /provenance/],
  ]) {
    const result = await cli([...base, ...fields, ...extra]);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.json.error, expected);
  }
  assert.equal((await cli([...batch, '--generation', '2'])).code, 2);
  write([{ title, body, lineage: { generation: '2' } }]);
  assert.match((await cli(batch)).json.error, /positive integer/);
  write([{ title, body, lineage, provenance: { lineage: wildcard } }]);
  assert.match((await cli(batch)).json.error, /conflict/);
  write([{ title, body: 'A new wildcard composition.', lineage: wildcard }]);
  assert.match((await cli(batch)).json.error, /provenance/);
  assert.equal(calls.length, 2);
});

test('initiative defaults and batch validation apply to direct callers before any HTTP request', async () => {
  assert.deepEqual(initiativeDeck({ title: '  Landing review  ' }), {
    title: 'Landing review', question: 'Which is better?', description: undefined, kind: 'visual', blind: true,
  });
  const clean = { id: 'cand-1', title: 'Candidate', body: 'A clear editorial layout.' };
  const create = { title: 'Landing review' };
  await assert.rejects(addVerdictCandidates({}, '../other', [clean]), { name: 'UsageError', message: /slug/ });
  await assert.rejects(addVerdictCandidates({}, 'landing', [clean, clean], { create }), {
    name: 'UsageError', message: /unique/,
  });
  await assert.rejects(addVerdictCandidates({}, 'landing', [
    { ...clean, provenance: { label: 'Private Designer' } },
    { ...clean, id: 'cand-2', media: { images: ['https://assets.example/private-designer/screen.png'] } },
  ], { create }), { name: 'UsageError', message: /provenance/ });
});
