import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJson, MAX_DOCUMENT_BYTES, parseYaml, RulesError, SCHEMA, validateDocument } from './rules.mjs';

export const FLEET_SCHEMA = 'evoke.fleet/v1';

export function expandFleet(file, manifest) {
  if (Object.keys(manifest).some(key => !['schema', 'repos'].includes(key)) || !Array.isArray(manifest.repos)) {
    throw new RulesError('fleet requires a repos list');
  }
  const repoNames = new Set();
  const templates = new Map();
  const rules = [];
  for (const binding of manifest.repos) {
    if (!binding || Object.keys(binding).some(key => !['repo', 'ref', 'loops'].includes(key))
        || typeof binding.repo !== 'string' || !/^[a-z0-9_-]+\/[a-z0-9_-]+$/.test(binding.repo)
        || typeof binding.ref !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(binding.ref)
        || !Array.isArray(binding.loops) || !binding.loops.length || repoNames.has(binding.repo)) {
      throw new RulesError('invalid or duplicate fleet repository binding');
    }
    const { repo, ref } = binding;
    repoNames.add(repo);
    for (const name of binding.loops) {
      const match = typeof name === 'string' && /^([a-z0-9-]+)-v([1-9][0-9]*)$/.exec(name);
      if (!match) throw new RulesError('invalid versioned fleet loop name');
      if (!templates.has(name)) {
        const text = readFileSync(join(dirname(file), 'loops', `${name}.yaml`), 'utf8');
        if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw new RulesError(`fleet template ${name} is too large`);
        const template = parseYaml(text);
        if (!template || Object.keys(template).some(key => !['id', 'version', 'source', 'event', 'action', 'filter'].includes(key))
            || template.id !== match[1] || template.version !== Number(match[2]) || !template.action || typeof template.action !== 'object' || Array.isArray(template.action)) {
          throw new RulesError(`invalid fleet template ${name}`);
        }
        templates.set(name, template);
      }
      const { id, source, event, action, filter } = templates.get(name);
      const expand = fields => Object.fromEntries(Object.entries(fields).map(([key, value]) => [
        key, typeof value === 'string'
          ? value.replaceAll('{repo}', repo).replaceAll('{ref}', ref).replaceAll('{name}', repo.split('/')[1])
          : value,
      ]));
      rules.push({
        id: `${repo.replace('/', '.')}.${id}`, source, event,
        ...(source === 'clock' || source === 'sentry' ? {} : { repo }),
        ...(filter ? { filter: expand(filter) } : {}),
        action: expand(action),
      });
    }
  }
  const doc = validateDocument({ schema: SCHEMA, rules });
  return { doc, text: canonicalJson({ manifest, templates: Object.fromEntries(templates) }) };
}
