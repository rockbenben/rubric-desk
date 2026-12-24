import type { ContentBlock, ModelId } from '../../shared/types.js';
import type {
  AdapterCallResult,
  AdapterTestResult,
  CompiledQuestion,
  DecisionModelAdapter,
  RawDecisionAnswer,
} from './base.js';

export interface LocalDecisionAdapterOptions {
  endpoint: string;
  apiKey?: string;
}

/**
 * Local/self-hosted HTTP decision model adapter.
 *
 * Contract:
 *   POST <endpoint>
 *   Body:     { model: string, input: string | ContentBlock[], questions: Record<string, CompiledQuestion> }
 *   Response: { answers: Record<string, RawDecisionAnswer>, usage?: { total_input_tokens?: number, total_output_tokens?: number }, model?: string }
 */
export class LocalDecisionAdapter implements DecisionModelAdapter {
  readonly id = 'local-decision-http';

  constructor(private readonly opts: LocalDecisionAdapterOptions) {}

  async evaluate(params: {
    model: ModelId;
    input: string | ContentBlock[];
    questions: Record<string, CompiledQuestion>;
    signal?: AbortSignal;
  }): Promise<AdapterCallResult> {
    const endpoint = (this.opts.endpoint || '').trim();
    if (!endpoint) {
      throw new Error('尚未填写本地判断模型接口地址，请先在「模型与配额设置」中配置（如 http://127.0.0.1:8080/v1/decisions）。');
    }
    try {
      const parsedUrl = new URL(endpoint);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('invalid protocol');
      }
    } catch {
      throw new Error('本地判断模型接口地址格式无效，请填写以 http:// 或 https:// 开头的完整地址。');
    }
    const apiKey = (this.opts.apiKey || '').trim();
    const modelId = (params.model || '').trim() || 'local-decision';

    const timeoutSignal = AbortSignal.timeout(90_000);
    const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: modelId,
        input: params.input,
        questions: params.questions,
      }),
      signal,
    });

    const rawText = await resp.text();
    if (!resp.ok) {
      const err = new Error(
        `本地判断模型接口错误 (HTTP ${resp.status}): ${rawText.slice(0, 300)}`,
      ) as Error & { status?: number };
      err.status = resp.status;
      throw err;
    }

    let data: {
      answers?: Record<string, RawDecisionAnswer>;
      usage?: {
        total_input_tokens?: number;
        total_output_tokens?: number;
        prompt_token_count?: number;
      };
      model?: string;
    };
    try {
      data = JSON.parse(rawText) as typeof data;
    } catch {
      throw new Error('本地判断模型接口未返回有效 JSON 响应。');
    }

    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.answers || typeof data.answers !== 'object' || Array.isArray(data.answers)) {
      throw new Error('本地判断模型接口响应缺少有效的 answers 对象。');
    }

    const returnedModel = (typeof data.model === 'string' && data.model.trim() ? data.model : modelId).trim();
    const rawIn = Number(data.usage?.total_input_tokens ?? data.usage?.prompt_token_count ?? 0);
    const rawOut = Number(data.usage?.total_output_tokens ?? 0);
    return {
      answers: data.answers,
      inputTokens: Number.isFinite(rawIn) && rawIn >= 0 ? rawIn : 0,
      outputTokens: Number.isFinite(rawOut) && rawOut >= 0 ? rawOut : 0,
      model: returnedModel.endsWith('(local)') ? returnedModel : `${returnedModel} (local)`,
    };
  }

  async testConnection(model: ModelId): Promise<AdapterTestResult> {
    const t0 = Date.now();
    const res = await this.evaluate({
      model,
      input: '用户反馈：昨天收到的保温杯盖子有裂纹，希望尽快更换。',
      questions: {
        is_damaged: {
          type: 'noul',
          instructions: '这条反馈是否提到商品破损或质量问题？',
        },
      },
      signal: AbortSignal.timeout(20_000),
    });
    const ans = res.answers.is_damaged;
    const sampleNoulVal = Number(ans?.noul ?? 0);
    const sampleConfVal = Number(ans?.confidence ?? 0);
    return {
      ok: true,
      model: res.model,
      latencyMs: Date.now() - t0,
      sampleNoul: Number((Number.isFinite(sampleNoulVal) ? sampleNoulVal : 0).toFixed(4)),
      sampleConfidence: Number((Number.isFinite(sampleConfVal) ? sampleConfVal : 0).toFixed(4)),
      inputTokens: res.inputTokens,
      note: '本地判断模型接口连接正常。',
    };
  }
}
