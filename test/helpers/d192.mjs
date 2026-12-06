import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { git } from './gitrepo.mjs';

export const mirariBin = process.env.EVOKE_TEST_MIRARI_BIN || resolve('test/fixtures/d192/mirari.mjs');
export async function addIntent(cwd, surface) {
  git(cwd, 'remote', 'add', 'origin', 'https://github.com/misty-step/evoke.git');
  await mkdir(join(cwd, 'intent'));
  const overview = `---\nsurface: ${surface}\n---\n# Product\n\nExercise the real product.\n`;
  await writeFile(join(cwd, 'mirari.yaml'), 'version: 2\n');
  await writeFile(join(cwd, 'intent/overview.md'), overview);
  await writeFile(join(cwd, 'intent/journey.md'), overview.replace('\n---\n#', '\ncovers: [README.md]\n---\n#')
    + '\n## Journey\n\n1. Complete the end-user journey.\n\n## Contracts\n\n- Observe the result.\n');
}
