import { parseArgs } from 'node:util';
import { ApiError, request } from './api.mjs';
import { UsageError } from './errors.mjs';
import { sha256Hex } from './hash.mjs';
import { deckSlug, getVerdictStandings, parseGeneration } from './verdict.mjs';

export const EVOLVE_HELP = `  evoke evolve --deck <slug> --feedback "<owner taste notes>"
               [--survivors <n=2>] [--mutations <n=3>] [--wildcards <n=2>]
               [--generation <n>] [--dry-run] [--apply] [--json]
      --apply  Record the plan in Evoke. --dry-run takes precedence.`;

const COUNTS = { survivors: 2, mutations: 3, wildcards: 2 };
const MUTATION_FOCUS = {
  visual: ['visual hierarchy', 'typography', 'color palette', 'imagery', 'spacing'],
  text: ['information order', 'tone of voice', 'specificity', 'opening', 'sentence rhythm'],
};
const WILDCARD_DIRECTIONS = {
  visual: [
    'Use a state-of-the-art ImageGen model from a different family to build an art-directed editorial concept around original imagery.',
    'Use a different model family to develop a typography-led, grid-based direction with a distinct visual hierarchy.',
    'Use a different model family to build the composition around hand-drawn illustration and a limited palette.',
    'Use a different model family to explore a photographic direction built around documentary detail.',
  ],
  text: [
    'Use a different language model family and structure the argument around a concrete scene.',
    'Use a different language model family and make an evidence-first case with a contrasting voice.',
    'Use a different language model family and explore a direct question-and-answer format.',
    'Use a different language model family to develop a sharply compressed narrative.',
  ],
};

export function parseEvolveArgs(args) {
  const options = Object.fromEntries(['deck', 'feedback', 'generation', ...Object.keys(COUNTS)]
    .map((key) => [key, { type: 'string' }]));
  for (const key of ['dry-run', 'apply', 'json']) options[key] = { type: 'boolean' };
  let flags;
  try {
    ({ values: flags } = parseArgs({ args, options }));
  } catch (error) {
    throw new UsageError(error.message);
  }
  const deck = deckSlug(flags.deck);
  const feedback = flags.feedback?.trim();
  if (!feedback) throw new UsageError('--feedback needs owner taste notes');
  const counts = {};
  for (const [key, fallback] of Object.entries(COUNTS)) {
    const raw = flags[key] ?? String(fallback);
    const count = Number(raw);
    if (!/^\d+$/.test(raw) || count > 100) throw new UsageError(`--${key} must be an integer between 0 and 100`);
    counts[key] = count;
  }
  return { deck, feedback, ...counts, generation: flags.generation === undefined ? undefined : parseGeneration(flags.generation),
    apply: flags.apply && !flags['dry-run'], json: flags.json };
}

function existingGeneration(row) {
  const generation = row.lineage?.generation ?? row.provenance?.lineage?.generation
    ?? row.provenance?.generation ?? row.generation;
  return Number.isSafeInteger(generation) && generation > 0 ? generation : 1;
}

function compareElo(a, b) {
  return b.elo - a.elo || (a.rank ?? Infinity) - (b.rank ?? Infinity)
    || (a.id < b.id ? -1 : Number(a.id > b.id));
}

function mutationBrief(parent, reference, note, focus, judging) {
  const rankNote = Array.isArray(reference.notes)
    ? reference.notes.find((value) => typeof value === 'string' && value.trim())?.trim() : undefined;
  const evidence = rankNote ? `Use the Verdict notes for ${reference.id} to identify strengths to preserve (“${rankNote.slice(0, 240)}”).`
    : `Use the ranked work for ${reference.id} to identify a strength worth preserving.`;
  return `Start from ${parent.id}. Change only ${focus} to address this owner note: “${note}”. ${evidence} Keep the remaining choices fixed. ${judging}`;
}

export function planEvolution(opts, standings) {
  const candidates = standings.rows.map((row) => ({ ...row, generation: existingGeneration(row), elo: row.rating ?? row.elo }));
  // An explicit target can replan a generation while its candidates already exist.
  const eligible = opts.generation === undefined ? candidates : candidates.filter(({ generation }) => generation < opts.generation);
  const from = eligible.reduce((latest, { generation }) => Math.max(latest, generation), opts.generation === 1 ? 0 : 1);
  const generation = opts.generation ?? from + 1;
  if (!Number.isSafeInteger(generation)) throw new UsageError('The next generation exceeds the supported integer range');
  const ranked = eligible.filter((candidate) => candidate.generation === from).sort(compareElo);
  const champions = ranked.slice(0, opts.survivors);
  const parent = ranked[0];
  const references = champions.length ? champions : ranked.slice(0, 1);
  const notes = opts.feedback.split(/\s*(?:[\r\n;]+|(?<=[.!?])\s+)\s*/).filter(Boolean);
  if (!notes.length) notes.push(opts.feedback);
  const kind = standings.list?.meta?.kind === 'text' ? 'text' : 'visual';
  const directions = WILDCARD_DIRECTIONS[kind];
  const focusAreas = MUTATION_FOCUS[kind];
  const available = [];
  const judging = champions.length ? 'Advance only after it beats the surviving baselines head-to-head.'
    : 'Use the owner’s feedback as a judging criterion.';
  const wildcardTest = champions.length ? `${judging} Use the owner’s feedback when judging.`
    : 'Use the owner’s feedback as a judging criterion.';

  return {
    deck: opts.deck, from_generation: from, to_generation: generation, feedback: opts.feedback,
    survivors: champions.map(({ id, elo, media }) => ({
      origin: 'survivor', generation, parent_id: id, elo, media: media ?? {},
      note: `Living baseline champion from Gen ${from}`,
    })),
    mutations: parent ? Array.from({ length: opts.mutations }, (_, index) => {
      const note = notes[index % notes.length];
      if (!available.length) available.push(...focusAreas);
      const match = available.findIndex((focus) => note.toLowerCase().includes(focus));
      const [focus] = available.splice(Math.max(0, match), 1);
      return { origin: 'mutation', generation, parent_id: parent.id,
        brief: mutationBrief(parent, references[index % references.length], note, focus, judging) };
    }) : [],
    wildcards: Array.from({ length: opts.wildcards }, (_, index) => ({
      origin: 'wildcard', generation, parent_id: null,
      brief: `${directions[index % directions.length]} Explore a direction orthogonal to ${parent ? `Gen ${from}'s work and ` : ''}the other briefs. ${wildcardTest}`,
    })),
  };
}

export async function evolve(cfg, opts) {
  const plan = planEvolution(opts, await getVerdictStandings(cfg, opts.deck));
  if (!opts.apply) return { plan };
  const serialized = JSON.stringify(plan);
  if (Buffer.byteLength(serialized) > 256 * 1024) throw new UsageError('The evolution plan is too large to record');
  const eventId = `evolution:${await sha256Hex(serialized)}`;
  const { ack, data } = await request(cfg, 'POST', '/v1/events', { json: {
    source: 'evoke', event_type: 'evoke.evolution.planned', event_id: eventId, payload: plan,
  } });
  if (!ack || data?.ack !== true || data.event_id !== `evoke:${eventId}`) {
    throw new ApiError('The Record did not acknowledge the evolution plan');
  }
  return { plan, recordId: data.event_id };
}

export function formatEvolution(plan, recordId) {
  const lines = [`${plan.deck} · Gen ${plan.from_generation} → Gen ${plan.to_generation}`, `Feedback — ${plan.feedback}`];
  for (const survivor of plan.survivors) {
    lines.push(`  Survivor ${survivor.parent_id} (${survivor.elo} Elo) · ${survivor.note}`);
    for (const media of Object.values(survivor.media).flat()) lines.push(`    ${media}`);
  }
  for (const { brief } of plan.mutations) lines.push(`  Mutation · ${brief}`);
  for (const { brief } of plan.wildcards) lines.push(`  Wildcard · ${brief}`);
  if (recordId) lines.push(`Recorded ${recordId}`);
  return lines.join('\n') + '\n';
}
