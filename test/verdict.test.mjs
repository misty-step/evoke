import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { blindText, postVerdictDuel, verdictPayload } from '../src/verdict.mjs';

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
