import type { ContentBlock, ModelId } from '../../shared/types.js';
import type {
  AdapterCallResult,
  AdapterTestResult,
  CompiledQuestion,
  DecisionModelAdapter,
  RawDecisionAnswer,
} from './base.js';

function tokenize(text: string): string[] {
  const cleaned = text.toLowerCase();
  const latin = cleaned.match(/[a-z0-9_]{2,}/g) || [];
  const cjk = cleaned.match(/[\u4e00-\u9fa5]{2,4}/g) || [];
  const cjkBigrams: string[] = [];
  for (const seg of cjk) {
    cjkBigrams.push(seg);
    for (let i = 0; i < seg.length - 1; i += 1) {
      cjkBigrams.push(seg.slice(i, i + 2));
    }
  }
  return Array.from(new Set([...latin, ...cjkBigrams]));
}

function overlapScore(input: string, hint: string): number {
  const inputLower = input.toLowerCase();
  const tokens = tokenize(hint).filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;
  let hits = 0;
  for (const tok of tokens) {
    if (inputLower.includes(tok)) hits += 1;
  }
  return hits / Math.sqrt(tokens.length);
}

function hashFloat(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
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
    const { text: input, mediaCount } = flattenInputText(params.input);

    for (const [qkey, q] of Object.entries(params.questions)) {
      const jitter = (hashFloat(`${qkey}:${input.slice(0, 80)}`) - 0.5) * 0.12;

      if (q.type === 'noul') {
        const posHint = `${q.instructions} ${q.criteria?.true_description || ''}`;
        const negHint = q.criteria?.false_description || '';
        const pos = overlapScore(input, posHint);
        const neg = overlapScore(input, negHint);
        const urgentBoost = /(紧急|退款|投诉|崩溃|无法|失败|报错|破损|立刻|马上|严重|urgent|refund|broken|crash)/i.test(
          input,
        )
          ? 0.25
          : 0;
        const raw = 0.35 + pos * 0.55 - neg * 0.35 + urgentBoost + jitter;
        const prob = Math.max(0.02, Math.min(0.98, Number(raw.toFixed(4))));
        const confidence = Number(Math.max(prob, 1 - prob).toFixed(4));
        answers[qkey] = { type: 'noul', noul: prob, confidence };
      } else if (q.type === 'choice') {
        const keys = Object.keys(q.criteria).sort();
        const rawScores = keys.map((k) => {
          const hint = `${k} ${q.criteria[k] || ''}`;
          return Math.max(0.05, 0.2 + overlapScore(input, hint) * 1.4 + hashFloat(`${qkey}:${k}:${input}`) * 0.25);
        });
        const expScores = rawScores.map((s) => Math.exp(s * 2.2));
        const sum = expScores.reduce((a, b) => a + b, 0);
        const probs: Record<string, number> = {};
        let bestKey = keys[0];
        let bestProb = -1;
        keys.forEach((k, idx) => {
          const p = Number((expScores[idx] / sum).toFixed(4));
          probs[k] = p;
          if (p > bestProb) {
            bestProb = p;
            bestKey = k;
          }
        });
        answers[qkey] = {
          type: 'choice',
          choice: bestKey,
          probabilities: probs,
          confidence: Number(bestProb.toFixed(4)),
        };
      } else {
        const levels = q.criteria;
        const legend: Record<string, string> = {};
        levels.forEach((desc, idx) => {
          legend[String(idx)] = desc;
        });
        const rawScores = levels.map((desc, idx) => {
          const base = 0.25 + overlapScore(input, desc) * 1.6;
          const levelBias =
            /(严重|崩溃|退款|立刻|极高|阻断|critical|urgent)/i.test(input)
              ? idx * 0.35
              : /(建议|优化|轻微|一般|普通)/i.test(input)
                ? (levels.length - 1 - idx) * 0.25
                : 0.1;
          return base + levelBias + hashFloat(`${qkey}:${idx}:${input}`) * 0.2;
        });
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
      note: '当前为本地模拟模式（不消耗云端额度），填写 Gemini API Key 后可随时切换为真实 Gemini Decision 2。',
    };
  }
}
