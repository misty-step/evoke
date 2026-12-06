#!/usr/bin/env node
// Process-boundary fixture. EVOKE_TEST_MIRARI_BIN exercises the same tests with upstream Mirari.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const [verb, id, , bundleFile] = process.argv.slice(2);
const surface = /^surface: (.+)$/m.exec(readFileSync('intent/journey.md', 'utf8'))[1];
const unit = { surface, id: 'journey', path: 'intent/journey.md', covers: ['README.md'] };
const path = '.mirari/proofs/journey.json';
if (verb === 'view') console.log(JSON.stringify({ units: [unit] }));
else if (verb === 'prove' && id === unit.id) {
  const bundle = JSON.parse(readFileSync(bundleFile));
  mkdirSync('.mirari/proofs', { recursive: true });
  writeFileSync(path, JSON.stringify({ ...bundle, schema: 'mirari.proof/v2', intent: id,
    ground_tree: execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim() }));
} else if (verb === 'check' && existsSync(path) && !process.env.FAIL_MIRARI_CHECK) {
  console.log(JSON.stringify({ ok: true, fresh: 1, total: 1 }));
} else process.exit(1);
