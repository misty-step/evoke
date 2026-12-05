import { ApiError, request } from './api.mjs';
import { sha256Hex } from './hash.mjs';

// Verdict accepts plain text and rejects visible builder or file provenance.
// Keep matching lines out of the public samples. The Record has the transcript.
const PROVENANCE = /claude|\b(?:opus|fable|sonnet|haiku)\b|\bgpt[-_ ]?[a-z0-9._-]+|gemini|\b(?:grok|deepseek|llama|mistral|qwen)\b|open[\s_-]*ai|anthropic|deep[\s_-]*mind|\bgoogle\b|codex|antigravity|\[REDACTED|[\w.%+-]+@[\w.-]+\.[a-z]{2,}|[\w/-]+\.[a-z0-9]{1,6}\b|\S+[\\/]\S+|(?:^|\s)[/~][\w.-]+|\b[a-f0-9]{40,64}\b/i;

function blindText(text, declared) {
  const tokenize = (value) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const terms = declared.map(tokenize).filter((term) => term.length >= 3).map((term) => ` ${term} `);
  return text.split(/\r?\n/).filter((line) => {
    const normalized = ` ${tokenize(line)} `;
    return !PROVENANCE.test(line) && !terms.some((term) => normalized.includes(term));
  }).join('\n').trim();
}

function builderFamily(model = '') {
  if (/^(?:claude|anthropic)(?:[-/_:.]|$)/i.test(model)) return 'anthropic';
  if (/^(?:gpt|openai|o[134])(?:[-/_:.]|$)/i.test(model)) return 'openai';
  if (/^(?:gemini|google|deepmind)(?:[-/_:.]|$)/i.test(model)) return 'google';
  return 'unknown';
}

export async function verdictPayload(summary, results) {
  const declared = summary.arms.flatMap(({ factors }) => Object.values(factors).flat().filter(Boolean));
  const title = blindText(summary.hypothesis, declared).slice(0, 160).trim() || 'Build comparison';
  const manifests = await Promise.all(summary.arms.map(async (arm, i) => {
    const factors = {};
    for (const [key, value] of Object.entries(arm.factors)) {
      if (key === 'cmd' && summary.varied_factor !== key) continue;
      if (value == null || value.length === 0) continue;
      const label = typeof value === 'string' ? value : JSON.stringify(value);
      factors[key] = label.length <= 120 ? label : `sha256:${await sha256Hex(label)}`;
    }
    const model = arm.factors.model;
    const output = results[i].record?.output_text ?? '';
    const body = blindText(output, declared).slice(-12_000).trim() || `Execution finished with exit code ${arm.exit_code}.`;
    return {
      builder_family: builderFamily(model ?? ''),
      ...(model && model.length <= 120 ? { builder_model: model } : {}),
      factors,
      payload: { title: 'Build result', body },
    };
  }));

  // Verdict treats manifest a as control for its paired statistics. Its API
  // assigns its own random public slots and keeps the manifests private.
  return {
    title, lane: summary.judge.endsWith('frontier') ? 'frontier_agent' : 'human',
    varied_factor: summary.varied_factor, base_sha: summary.base_sha,
    arm_a_manifest: manifests[0], arm_b_manifest: manifests[1],
  };
}

export async function postVerdictDuel(cfg, payload) {
  if (!cfg.verdictUrl) throw new ApiError('VERDICT_URL is unset');
  const headers = {};
  if (cfg.verdictClientId) headers['CF-Access-Client-Id'] = cfg.verdictClientId;
  if (cfg.verdictClientSecret) headers['CF-Access-Client-Secret'] = cfg.verdictClientSecret;
  let res;
  try {
    res = await request({ url: cfg.verdictUrl, timeoutMs: cfg.timeoutMs }, 'POST', '/api/duels', {
      json: payload, headers, auth: false, redirect: 'error',
    });
  } catch (err) {
    // The response body and request details may contain credentials.
    throw new ApiError(err.status ? `Verdict returned HTTP ${err.status}` : 'Verdict is unreachable', {
      status: err.status, retryable: err.retryable,
    });
  }
  if (!res.ack || typeof res.data?.id !== 'string' || !/^[\w-]{1,128}$/.test(res.data.id)) {
    throw new ApiError('Verdict did not acknowledge the twincast');
  }
  return res;
}
