import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from '../src/rules.mjs';
import { validateD192ProofBundle } from '../src/mirari.mjs';
import { isolatedEnv, runCli } from './helpers/cli.mjs';
import { git } from './helpers/gitrepo.mjs';
import { addIntent, mirariBin } from './helpers/d192.mjs';
import { startEdge } from './helpers/edge.mjs';

const repo = 'misty-step/evoke';
const desktop = {
  id: 'journey', repo, builder: { family: 'openai', model: 'gpt-6.2-astra', harness: 'codex' },
  verifier: { family: 'anthropic', model: 'claude-opus-5-5', harness: 'claude' }, verdict: 'PASS',
  surface_kind: 'desktop_macos', surface: 'cli:cantrip', target_host: 'macos', screenshots: ['handoff.png'],
  steps: ['Start dictation', 'Play samples/jfk.wav into BlackHole', 'Stop and inspect the copied text'],
  e2e_log: 'cantrip start → recording\nafplay samples/jfk.wav\ncantrip stop → cleanup applied, guest clipboard matched the aliased transcript',
};
const web = { ...desktop, surface_kind: 'web_ui', surface: 'https://evoke.example', headed: true,
  steps: ['Open the landing page in Chrome', 'Click Verbs'], console_errors: 0,
  e2e_log: 'Clicked Verbs in headed Chrome → location.hash === "#verbs"' };

test('desktop proofs reject Linux and process, signing or unit-test shortcuts', () => {
  assert.throws(() => validateD192ProofBundle({ ...desktop, target_host: 'linux' }), /BLOCKED: macOS E2E verifier required/);
  for (const e2e_log of ['runtime_launch_alive: true', 'pgrep Cantrip', 'codesign --verify Cantrip', 'unit tests only', 'verified manually']) {
    assert.throws(() => validateD192ProofBundle({ ...desktop, e2e_log }), /shortcut/);
  }
});
test('canonical family aliases cannot supply a cold verifier', () => {
  for (const [builder, verifier] of [['openai', 'codex'], ['gpt', 'OpenAI'], ['claude', 'anthropic'], ['gemini', 'agy'], ['agy', 'google']]) {
    assert.throws(() => validateD192ProofBundle({ ...desktop, builder: { ...desktop.builder, family: builder },
      verifier: { ...desktop.verifier, family: verifier, model: 'gpt-6.2-sol' } }), /cross-family/);
  }
});
test('web evidence rejects SVG media, curl-only checks, headless steps and console errors', () => {
  for (const change of [{ screenshots: ['screen.SVG?download'] }, { video_url: 'data:image/svg+xml,...' },
    { screenshots: ['screen%2esvg'] }, { e2e_log: 'curl /healthz returned 200' }, { console_errors: 1 }, { headed: false }]) {
    assert.throws(() => validateD192ProofBundle({ ...web, ...change }));
  }
});
test('CLI, service and formal proofs enforce their own evidence requirements', () => {
  for (const surface_kind of ['cli', 'api_service']) {
    assert.equal(validateD192ProofBundle({ ...desktop, surface_kind }), true);
    assert.throws(() => validateD192ProofBundle({ ...desktop, surface_kind, steps: [] }));
    assert.throws(() => validateD192ProofBundle({ ...desktop, surface_kind, e2e_log: ' ' }));
  }
  assert.equal(validateD192ProofBundle({ ...desktop, surface_kind: 'formal_spec', formal_check: { exit_code: 0 } }), true);
  assert.throws(() => validateD192ProofBundle({ ...desktop, surface_kind: 'formal_spec', exit_code: 1 }));
});
test('ship, prove and promotion reject explicit escape hatches before doing work', async () => {
  for (const verb of ['ship', 'prove', 'mirari-check']) {
    for (const flag of ['--skip-verify', '--solo-reason=deadline']) {
      const result = await runCli([verb, flag, '--json']);
      assert.notEqual(result.code, 0);
      assert.match(result.json.error, /--(skip-verify|solo-reason) was removed/);
    }
  }
});

for (const sample of [desktop, web]) {
  test(`${sample.surface_kind} attaches signed artifacts, passes promotion and rejects a stale or altered receipt`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'd192-gate-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cwd = join(dir, 'work');
    await mkdir(cwd);
    git(cwd, 'init', '-q');
    await addIntent(cwd, sample.surface);
    await writeFile(join(cwd, 'README.md'), 'covered product');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'Fixture product');
    const edge = await startEdge();
    t.after(edge.close);
    // Archived media fixtures exercise transport and receipt binding, not a new verification of Cantrip.
    const png = await readFile(new URL(`./fixtures/d192/${sample === desktop ? 'cantrip-handoff' : 'chrome-journey'}.png`, import.meta.url));
    const video = await readFile(new URL(`./fixtures/d192/${sample === desktop ? 'cantrip-journey.mp4' : 'chrome-journey.webm'}`, import.meta.url));
    const digest = createHash('sha256').update(video).digest('hex');
    const key = 'blobs/sha256/' + digest;
    await edge.env.BLOBS.put(key, video);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const env = isolatedEnv({ EVOKE_MIRARI_BIN: mirariBin, EVOKE_URL: edge.url, EVOKE_API_TOKEN: edge.env.EVOKE_API_TOKEN,
      EVOKE_VERIFIER_PK: publicKey.export({ type: 'spki', format: 'pem' }), EVOKE_BUILDER_FAMILY: 'openai',
      EVOKE_COLD_VERIFIER_FAMILY: 'claude',
      EVOKE_D192_SURFACES: JSON.stringify({ [repo]: { journey: sample.surface_kind } }) });
    const input = join(dir, 'bundle.json');
    const unsigned = { ...sample, commit_sha: git(cwd, 'rev-parse', 'HEAD'), video_url: 'r2://' + key, video_sha256: digest,
      screenshots: ['data:image/png;base64,' + png.toString('base64')] };
    const bundle = { ...unsigned, signature: { algorithm: 'Ed25519',
      value: sign(null, Buffer.from(canonicalJson(unsigned)), privateKey).toString('base64') } };
    assert.equal(validateD192ProofBundle(bundle), true);
    await writeFile(input, JSON.stringify(bundle));
    const submit = [sample === desktop ? 'prove' : 'ship', '--repo', repo, '--mirari-bin', mirariBin, '--proof', input, '--json'];
    const check = ['mirari-check', '--repo', repo, '--stage', 'merge', '--json'];
    for (const [invalid, error] of sample === desktop ? [
      [{ target_host: 'linux' }, /BLOCKED: macOS E2E verifier required/],
      [{ e2e_log: 'runtime_launch_alive: true' }, /shortcut/],
      [{ verifier: { ...sample.verifier, family: 'codex' } }, /cross-family/],
    ] : [[{ screenshots: ['image.svg'] }, /SVG/], [{ e2e_log: 'curl /healthz' }, /curl-only/]]) {
      await writeFile(input, JSON.stringify({ ...bundle, ...invalid }));
      const rejection = await runCli(submit, env, cwd);
      assert.notEqual(rejection.code, 0);
      assert.match(rejection.json.error, error);
    }
    const downgrade = { ...unsigned, surface_kind: 'formal_spec', formal_check: { exit_code: 0 } };
    await writeFile(input, JSON.stringify({ ...downgrade, signature: { algorithm: 'Ed25519',
      value: sign(null, Buffer.from(canonicalJson(downgrade)), privateKey).toString('base64') } }));
    const wrongTarget = await runCli(submit, env, cwd);
    assert.notEqual(wrongTarget.code, 0);
    assert.match(wrongTarget.json.error, /differs from target surface/);
    await writeFile(input, JSON.stringify(bundle));
    const result = await runCli(submit, env, cwd);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const receiptPath = join(cwd, '.mirari/proofs/journey.json');
    const receipt = JSON.parse(await readFile(receiptPath));
    assert.deepEqual(JSON.parse(receipt.walkthrough.attestation), bundle);
    for (const stage of ['merge', 'deploy']) {
      const checkResult = await runCli(['mirari-check', '--stage', stage, '--repo', repo, '--json'], env, cwd);
      assert.equal(checkResult.code, 0, checkResult.stdout);
    }
    // Keep view/prove functional while the real check process returns nonzero.
    const rejectingBin = join(dir, 'reject-check');
    await writeFile(rejectingBin, '#!/bin/sh\nif [ "$1" = check ]; then exit 19; fi\nexec "$TEST_NATIVE" "$@"\n', { mode: 0o700 });
    const checkFailure = await runCli(check, { ...env, EVOKE_MIRARI_BIN: rejectingBin, TEST_NATIVE: mirariBin }, cwd);
    assert.notEqual(checkFailure.code, 0);
    assert.match(checkFailure.json.error, /mirari check failed/);
    await writeFile(join(cwd, 'README.md'), 'changed after proof');
    for (const args of [submit, check]) {
      const stale = await runCli(args, env, cwd);
      assert.notEqual(stale.code, 0);
      assert.match(stale.json.error, /stale/i);
    }
    git(cwd, 'restore', 'README.md');
    receipt.walkthrough.attestation = JSON.stringify({ ...bundle, verdict: 'PASS_WITH_MINOR_FINDINGS' });
    await writeFile(receiptPath, JSON.stringify(receipt));
    assert.notEqual((await runCli(check, env, cwd)).code, 0);
    const failed = await runCli([...check, '--mirari-bin', '/bin/false'], env, cwd);
    assert.notEqual(failed.code, 0);
  });
}
