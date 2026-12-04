// `evoke council`: three blind Frontier seats + a Frontier chair.
//
// The seat roster is a frozen constant. There is deliberately no flag that can
// change a model, provider, or effort: a council that can be quietly
// downgraded is not a council. Unknown flags (including --model) fail closed.

import { scrub } from './scrub.mjs';
import { newId, sha256Hex } from './hash.mjs';
import { createBoat } from './boat.mjs';
import { postRunRecord } from './run.mjs';
import { request } from './api.mjs';
import { flushOutbox } from './outbox.mjs';

export const FRONTIER_EFFORT = 'high';

export const FRONTIER_SEATS = Object.freeze([
  Object.freeze({ seat: 'fable', model: 'claude-fable-5-2', provider: 'claude', effort: FRONTIER_EFFORT }),
  Object.freeze({ seat: 'astra', model: 'gpt-6.2-astra', provider: 'codex', effort: FRONTIER_EFFORT }),
  Object.freeze({ seat: 'carbon', model: 'gemini-4-carbon-high', provider: 'antigravity', effort: FRONTIER_EFFORT }),
]);

export const CHAIRS = Object.freeze(['fable', 'astra']);

const DOWNGRADE_FLAGS = new Set(['--model', '--models', '--effort', '--reasoning-effort', '--provider', '--seat', '--seats', '--tier', '--fast', '--cheap', '--chair-model']);

export class UsageError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'UsageError';
    this.details = details;
  }
}

export function parseCouncilArgs(argv) {
  const opts = { question: null, chair: 'fable', dryRun: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const [flag, inline] = raw.startsWith('--') && raw.includes('=') ? [raw.slice(0, raw.indexOf('=')), raw.slice(raw.indexOf('=') + 1)] : [raw, undefined];
    const val = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new UsageError(`${flag} needs a value`);
      return argv[++i];
    };
    if (DOWNGRADE_FLAGS.has(flag)) {
      throw new UsageError(`${flag} is not accepted: the council roster is hardcoded to Frontier seats at effort "${FRONTIER_EFFORT}"`, { rejected_flag: flag });
    }
    if (flag === '--question' || flag === '-q') opts.question = val();
    else if (flag === '--chair') opts.chair = val();
    else if (flag === '--dry-run') opts.dryRun = true;
    else if (flag === '--json') opts.json = true;
    else throw new UsageError(`unknown flag for evoke council: ${raw}`, { rejected_flag: flag });
  }
  if (!opts.question || !opts.question.trim()) throw new UsageError('usage: evoke council --question "..." [--chair fable|astra] [--dry-run] [--json]');
  if (!CHAIRS.includes(opts.chair)) throw new UsageError(`--chair must be one of: ${CHAIRS.join(', ')}`);
  return opts;
}

export function seatPrompt(question) {
  return [
    'You are one seat on a blind three-seat council. You will not see the other seats.',
    'Write a short, decisive position paper answering the question below.',
    'Structure: 1) answer in one sentence, 2) reasoning, 3) strongest counter-argument, 4) confidence 0-100.',
    '',
    `Question: ${question}`,
  ].join('\n');
}

export function chairPrompt(question, papers) {
  return [
    'You chair a council. Three anonymous position papers follow, in random order.',
    'Synthesize a verdict: the decision, the reasons that survived disagreement, dissent worth keeping, and confidence 0-100.',
    'Judge arguments, not authors. Do not guess which model wrote which paper.',
    '',
    `Question: ${question}`,
    ...papers.map((p, i) => `\n--- Paper ${i + 1} ---\n${p}`),
  ].join('\n');
}

function shuffle(list) {
  const a = [...list];
  const r = new Uint32Array(a.length);
  crypto.getRandomValues(r);
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = r[i] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function councilPlan(opts) {
  const chairSeat = FRONTIER_SEATS.find((s) => s.seat === opts.chair);
  const question = scrub(opts.question).text;
  return {
    council_id: opts.councilId || newId('council'),
    question,
    seats: FRONTIER_SEATS.map((s) => ({ ...s, blind: true })),
    chair: { seat: chairSeat.seat, model: chairSeat.model, provider: chairSeat.provider, effort: FRONTIER_EFFORT, role: 'chair' },
    steps: [
      'boat --no-update new --type default --environment default --ttl 3600 --json',
      ...FRONTIER_SEATS.map((s) => `boat --no-update prompt <sandbox> --new --provider ${s.provider} --model ${s.model} --reasoning-effort ${s.effort} (blind, parallel)`),
      `boat --no-update prompt <sandbox> --new --provider ${chairSeat.provider} --model ${chairSeat.model} --reasoning-effort ${FRONTIER_EFFORT} (chair synthesis over shuffled papers)`,
      'POST /v1/runs x4 (papers + verdict, group_id = council_id) -> wait for ack',
      'boat --no-update delete <sandbox> --yes',
    ],
  };
}

export async function runCouncil(cfg, opts, io) {
  const plan = councilPlan(opts);
  if (opts.dryRun) return { exitCode: 0, result: { dry_run: true, ...plan } };

  await flushOutbox(cfg).catch(() => {});
  const boat = createBoat(cfg);
  const started = Date.now();
  let sandbox = null;
  try {
    sandbox = await boat.create({ ttl: 3600 });
    io.err(`evoke: council ${plan.council_id} on sandbox ${sandbox}\n`);
    const prompt = seatPrompt(plan.question);
    const papers = await Promise.all(FRONTIER_SEATS.map(async (s) => {
      const t0 = Date.now();
      const res = await boat.prompt(sandbox, { provider: s.provider, model: s.model, effort: s.effort, text: prompt });
      const paper = scrub(res.stdout).text.trim();
      return { seat: s, exit_code: res.code, paper, wall_ms: Date.now() - t0 };
    }));
    const order = shuffle(papers.filter((p) => p.exit_code === 0 && p.paper));
    const chair = FRONTIER_SEATS.find((s) => s.seat === opts.chair);
    let verdict = '';
    let chairCode = 1;
    if (order.length > 0) {
      const res = await boat.prompt(sandbox, { provider: chair.provider, model: chair.model, effort: FRONTIER_EFFORT, text: chairPrompt(plan.question, order.map((p) => p.paper)) });
      verdict = scrub(res.stdout).text.trim();
      chairCode = res.code;
    }
    const blindOrder = order.map((p) => p.seat.seat);
    const commitment = await sha256Hex(`${plan.council_id}:${blindOrder.join(',')}`);
    const acks = [];
    for (const p of papers) {
      acks.push(await postRunRecord(cfg, {
        run_id: `${plan.council_id}.${p.seat.seat}`,
        kind: 'council_paper',
        command: `council seat ${p.seat.seat}`,
        seat: p.seat.seat,
        exit_code: p.exit_code,
        evidence_status: p.exit_code === 0 && p.paper ? 'unverified' : 'failed',
        wall_ms: p.wall_ms,
        host: cfg.host,
        group_id: plan.council_id,
        output_text: p.paper,
        meta: { model: p.seat.model, provider: p.seat.provider, effort: p.seat.effort, question: plan.question, sandbox },
        created_at: new Date().toISOString(),
      }));
    }
    acks.push(await postRunRecord(cfg, {
      run_id: `${plan.council_id}.chair`,
      kind: 'council_verdict',
      command: `council chair ${chair.seat}`,
      seat: `chair:${chair.seat}`,
      exit_code: chairCode,
      evidence_status: chairCode === 0 && verdict ? 'unverified' : 'failed',
      wall_ms: Date.now() - started,
      host: cfg.host,
      group_id: plan.council_id,
      output_text: verdict,
      meta: { model: chair.model, effort: FRONTIER_EFFORT, question: plan.question, papers: papers.length, blind_order_commitment: commitment, sandbox },
      created_at: new Date().toISOString(),
    }));
    await request(cfg, 'POST', '/v1/events', { json: { event_type: 'council.verdict', source: 'evoke', event_id: `${plan.council_id}.verdict`, payload: { council_id: plan.council_id, chair: chair.seat, exit_code: chairCode } } }).catch(() => {});
    const ok = papers.every((p) => p.exit_code === 0) && chairCode === 0;
    return {
      exitCode: ok ? 0 : 1,
      result: { council_id: plan.council_id, papers: papers.map((p) => ({ seat: p.seat.seat, model: p.seat.model, exit_code: p.exit_code })), chair: chair.seat, verdict, recorded: acks.every((a) => a.acked), queued: acks.filter((a) => a.queued).length },
    };
  } finally {
    if (sandbox) await boat.destroy(sandbox).catch((err) => io.err(`evoke: WARNING could not delete sandbox ${sandbox}: ${err.message}\n`));
  }
}
