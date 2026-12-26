import type { ContentBlock, ModelId } from '../../shared/types.js';
import type {
  AdapterCallResult,
  AdapterTestResult,
  CompiledQuestion,
  DecisionModelAdapter,
  RawDecisionAnswer,
} from './base.js';

function overlapScore(input: string, hint: string): number {
  const terms = hint.toLowerCase().match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{2,}/g) ?? [];
  let score = 0;
  for (const term of new Set(terms)) {
    if (input.includes(term)) score += Math.min(4, term.length) / 2;
  }
  return Math.min(4, score);
}

function flattenInputText(input: string | ContentBlock[]): { text: string; mediaCount: number } {
  if (typeof input === 'string') return { text: input, mediaCount: 0 };
  const textParts: string[] = [];
  let mediaCount = 0;
  for (const block of input) {
    if (block.type === 'text') textParts.push(block.text);
    else mediaCount += 1;
  }
  return { text: textParts.join('\n'), mediaCount };
}

export class LocalMockDecisionAdapter implements DecisionModelAdapter {
  readonly id = 'local-mock-decision';

  async evaluate(params: {
    model: ModelId;
    input: string | ContentBlock[];
    questions: Record<string, CompiledQuestion>;
    signal?: AbortSignal;
  }): Promise<AdapterCallResult> {
    if (params.signal?.aborted) {
      throw new Error('Aborted');
    }
    await new Promise((r) => setTimeout(r, 45));

    const answers: Record<string, RawDecisionAnswer> = {};
    const { text, mediaCount } = flattenInputText(params.input);
    const input = text.toLowerCase();

    for (const [qkey, q] of Object.entries(params.questions)) {
      if (q.type === 'noul') {
        const pos = overlapScore(input, q.criteria?.true_description || '') || overlapScore(input, q.instructions);
        const neg = overlapScore(input, q.criteria?.false_description || '');
        const raw = 0.4 + (pos - neg) * 0.2;
        const prob = Math.max(0.02, Math.min(0.98, Number(raw.toFixed(4))));
        const confidence = Number(Math.max(prob, 1 - prob).toFixed(4));
        answers[qkey] = { type: 'noul', noul: prob, confidence };
      } else if (q.type === 'choice') {
        const keys = Object.keys(q.criteria);
        const rawScores = keys.map(k => overlapScore(input, k + ' ' + q.criteria[k]));
        const expScores = rawScores.map((s) => Math.exp(s * 2.2));
        const sum = expScores.reduce((a, b) => a + b, 0);
        const probs: Record<string, number> = {};
        const bestKey = rawScores.some(Boolean)
          ? keys[rawScores.indexOf(Math.max(...rawScores))]
          : keys.find(key => key === '其他' || key === '跳过') ?? keys[0];
        keys.forEach((k, idx) => {
          probs[k] = Number((expScores[idx] / sum).toFixed(4));
        });
        answers[qkey] = {
          type: 'choice',
          choice: bestKey,
          probabilities: probs,
          confidence: probs[bestKey],
        };
      } else {
        const levels = q.criteria;
        const legend: Record<string, string> = {};
        levels.forEach((desc, idx) => {
          legend[String(idx)] = desc;
        });
        const rawScores = levels.map(desc => overlapScore(input, desc) * 1.6);
        const expScores = rawScores.map((s) => Math.exp(s * 1.8));
        const sum = expScores.reduce((a, b) => a + b, 0);
        const probs: Record<string, number> = {};
        let weighted = 0;
        let maxProb = 0;
        levels.forEach((_, idx) => {
          const p = expScores[idx] / sum;
          probs[String(idx)] = Number(p.toFixed(4));
          weighted += idx * p;
          if (p > maxProb) maxProb = p;
        });
        answers[qkey] = {
          type: 'score',
          score: Number(weighted.toFixed(3)),
          probabilities: probs,
          legend,
          confidence: Number(Math.min(0.98, maxProb + 0.12).toFixed(4)),
        };
      }
    }

    const inputTokens = Math.max(
      40,
      Math.floor((input.length + JSON.stringify(params.questions).length) * 0.6) + mediaCount * 300,
    );

    return {
      answers,
      inputTokens,
      outputTokens: 0,
      model: `${params.model} (local-mock)`,
    };
  }

  async testConnection(model: ModelId): Promise<AdapterTestResult> {
    const t0 = Date.now();
    return {
      ok: true,
      model: `${model} (local-mock)`,
      latencyMs: Date.now() - t0 + 12,
      sampleNoul: 0.94,
      sampleConfidence: 0.94,
      inputTokens: 86,
      note: '本地模拟仅匹配文字关键词，不能理解语义或识别图片。结果和置信度仅用于试用流程，不消耗云端额度。',
    };
  }
}
