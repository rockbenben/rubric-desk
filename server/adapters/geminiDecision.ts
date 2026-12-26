import type { ContentBlock, ModelId } from '../../shared/types.js';
import type {
  AdapterCallResult,
  AdapterTestResult,
  CompiledQuestion,
  DecisionModelAdapter,
  RawDecisionAnswer,
} from './base.js';

export const DECISIONS_API_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const SUPPORTED_MODELS: readonly ModelId[] = ['gemini-decision-2'];
export const DEFAULT_MODEL_ID: ModelId = 'gemini-decision-2';
export const MAX_QUESTIONS_PER_BATCH = 900;

export function resolveModelId(model?: string): ModelId {
  const trimmed = (model || '').trim();
  if (!trimmed || trimmed === 'gemini-decision-1') return DEFAULT_MODEL_ID;
  return trimmed;
}

export class DailyQuotaReachedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DailyQuotaReachedError';
  }
}

export class SafetyBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyBlockedError';
  }
}

const RETRY_DELAY_RE = /(?:retry\s+in\s+|"retryDelay"\s*:\s*")(\d+(?:\.\d+)?)s/i;

export function parseRetryDelaySeconds(message: string): number | null {
  const m = message.match(RETRY_DELAY_RE);
  if (!m) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) ? val : null;
}

export function modelHttpError(provider: string, response: Response, body: string) {
  if (isDailyQuotaError(response.status, body)) {
    return new DailyQuotaReachedError('模型今日配额已用完，配额重置后可继续增量处理。');
  }
  const header = response.headers.get('retry-after')?.trim();
  const seconds = header && /^\d+$/.test(header) ? Number(header)
    : header ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : NaN;
  const fromBody = parseRetryDelaySeconds(body);
  const retryAfter = Number.isFinite(seconds) && seconds >= 0 ? Math.max(seconds, fromBody ?? 0) : fromBody;
  return Object.assign(new Error(`${provider}错误 (HTTP ${response.status}): ${body.slice(0, 300)}`), {
    status: response.status, retryAfter,
  });
}

export function isNetworkError(error: unknown): boolean {
  return error instanceof Error && !('status' in error) &&
    (error.name === 'TimeoutError' || /timeout|timed out|fetch failed|terminated|ECONNRESET|ENOTFOUND/i.test(error.message));
}

export function detectSafetyError(message: string): string | null {
  const low = message.toLowerCase();
  for (const code of ['safety', 'prohibited_content', 'blocklist', 'image_safety', 'content_blocked']) {
    if (low.includes(code)) {
      return `安全策略拦截 (${code}): ${message.slice(0, 220)}`;
    }
  }
  return null;
}

export function isRateLimitError(status: number, message: string): boolean {
  if (status === 429) return true;
  const low = message.toLowerCase();
  return (!status && /\b429\b/.test(low)) || ['resource_exhausted', 'rate limit', 'ratelimit', 'quota'].some((s) => low.includes(s));
}

export function isDailyQuotaError(status: number, message: string): boolean {
  if (!isRateLimitError(status, message)) return false;
  const low = message.toLowerCase();
  return /per[ _-]?day|daily|\brpd\b/.test(low);
}

export interface TokenReservation {
  ts: number;
  tokens: number;
  requestCounted: boolean;
}

export class QuotaRateLimiter {
  readonly rpm: number;
  readonly tpm: number;
  readonly effectiveTpm: number;
  readonly rpd: number;
  readonly windowMs = 60_000;
  readonly minIntervalMs: number;

  private reqTimestamps: number[] = [];
  private tokenEntries: TokenReservation[] = [];
  private nextReqTs = 0;
  private cooldownUntil = 0;
  private quotaDay: string;
  private dailyRequests: number;
  private tokensPerChar = 0.7;

  constructor(opts: {
    rpm: number;
    tpm: number;
    rpd: number;
    initialDailyRequests?: number;
    initialQuotaDay?: string;
    safetyRatio?: number;
  }) {
    this.rpm = Math.max(1, Math.floor(opts.rpm));
    this.tpm = Math.max(1000, Math.floor(opts.tpm));
    this.effectiveTpm = Math.max(500, Math.floor(this.tpm * (opts.safetyRatio ?? 0.92)));
    this.rpd = Math.max(1, Math.floor(opts.rpd));
    this.minIntervalMs = this.windowMs / this.rpm;
    this.quotaDay = opts.initialQuotaDay || new Date().toISOString().slice(0, 10);
    this.dailyRequests = Math.max(0, Math.floor(opts.initialDailyRequests ?? 0));
  }

  private prune(now: number): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.quotaDay) {
      this.quotaDay = today;
      this.dailyRequests = 0;
    }
    const cutoff = now - this.windowMs;
    while (this.reqTimestamps.length > 0 && this.reqTimestamps[0] <= cutoff) {
      this.reqTimestamps.shift();
    }
    this.tokenEntries = this.tokenEntries.filter((e) => e.ts > cutoff && e.tokens > 0);
  }

  estimateTokens(input: string | ContentBlock[], questions: Record<string, CompiledQuestion>): { tokens: number; chars: number } {
    const textChars = typeof input === 'string' ? input.length : input.reduce((acc, b) => acc + (b.type === 'text' ? b.text.length : 450), 0);
    const chars = textChars + JSON.stringify(questions).length;
    return { tokens: Math.max(80, Math.floor(chars * this.tokensPerChar)), chars };
  }

  async acquire(
    estimatedTokens: number,
    hooks?: {
      shouldStop?: () => boolean;
      waitIfPaused?: () => Promise<void>;
      onWait?: (waitSec: number, reason: string) => void;
    },
  ): Promise<TokenReservation | null> {
    const est = Math.max(1, Math.floor(estimatedTokens));
    while (true) {
      if (hooks?.waitIfPaused) await hooks.waitIfPaused();
      if (hooks?.shouldStop?.()) return null;

      const now = Date.now();
      this.prune(now);
      if (this.dailyRequests >= this.rpd) {
        throw new DailyQuotaReachedError(`已达今日 RPD 请求上限 (${this.dailyRequests}/${this.rpd})`);
      }

      const waitCooldown = Math.max(0, this.cooldownUntil - now);
      const waitRpm =
        this.reqTimestamps.length >= this.rpm ? Math.max(0, this.reqTimestamps[0] + this.windowMs - now) : 0;
      const waitPace = Math.max(0, this.nextReqTs - now);

      let waitTpm = 0;
      const usedTpm = this.tokenEntries.reduce((acc, e) => acc + e.tokens, 0);
      if (this.tokenEntries.length > 0 && usedTpm + est > this.effectiveTpm) {
        const sorted = [...this.tokenEntries].sort((a, b) => a.ts - b.ts);
        let expired = 0;
        let found = false;
        for (const entry of sorted) {
          expired += entry.tokens;
          if (usedTpm - expired + est <= this.effectiveTpm) {
            waitTpm = Math.max(50, entry.ts + this.windowMs - now);
            found = true;
            break;
          }
        }
        if (!found) {
          waitTpm = Math.max(50, sorted[sorted.length - 1].ts + this.windowMs - now);
        }
      }

      const waitMs = Math.max(waitCooldown, waitRpm, waitPace, waitTpm);
      if (waitMs <= 0) {
        this.reqTimestamps.push(now);
        this.nextReqTs = now + this.minIntervalMs;
        const reservation: TokenReservation = { ts: now, tokens: est, requestCounted: true };
        this.tokenEntries.push(reservation);
        this.dailyRequests += 1;
        return reservation;
      }

      let reason = 'RPM 配额';
      if (waitCooldown >= Math.max(waitRpm, waitPace, waitTpm) && waitCooldown > 0) reason = '429 冷却';
      else if (waitTpm >= Math.max(waitRpm, waitPace) && waitTpm > 0) reason = 'TPM 配额';

      if (waitMs >= 1000) {
        hooks?.onWait?.(waitMs / 1000, reason);
      }
      await new Promise((r) => setTimeout(r, Math.min(waitMs, 400)));
    }
  }

  reconcile(reservation: TokenReservation | null, actualTokens: number, payloadChars = 0): void {
    if (!reservation) return;
    reservation.tokens = Math.max(0, Math.floor(actualTokens));
    reservation.ts = Date.now();
    if (actualTokens > 0 && payloadChars > 0) {
      const ratio = actualTokens / payloadChars;
      this.tokensPerChar = Math.max(0.25, Math.min(2.0, 0.7 * this.tokensPerChar + 0.3 * ratio));
    }
  }

  releaseOnError(reservation: TokenReservation | null, countRequest = false): void {
    if (!reservation) return;
    reservation.tokens = 0;
    if (!countRequest && reservation.requestCounted) {
      this.dailyRequests = Math.max(0, this.dailyRequests - 1);
      reservation.requestCounted = false;
    }
  }

  notifyRateLimited(cooldownSeconds: number): void {
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + Math.max(1000, cooldownSeconds * 1000));
  }

  snapshot() {
    this.prune(Date.now());
    return {
      rpmUsed: this.reqTimestamps.length,
      rpmLimit: this.rpm,
      tpmUsed: this.tokenEntries.reduce((acc, e) => acc + e.tokens, 0),
      tpmLimit: this.tpm,
      rpdUsed: this.dailyRequests,
      rpdLimit: this.rpd,
      quotaDay: this.quotaDay,
    };
  }
}

export class GeminiDecisionAdapter implements DecisionModelAdapter {
  readonly id = 'gemini-decisions-v1beta';

  constructor(private readonly apiKey: string) {}

  async evaluate(params: {
    model: ModelId;
    input: string | ContentBlock[];
    questions: Record<string, CompiledQuestion>;
    signal?: AbortSignal;
  }): Promise<AdapterCallResult> {
    const key = this.apiKey.trim();
    if (!key) {
      throw new Error('尚未填写 Gemini API Key，请先在右上角「模型设置」中配置，或切换为本地模拟模式体验。');
    }

    const modelId = resolveModelId(params.model);
    const timeoutSignal = AbortSignal.timeout(90_000);
    const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;
    const resp = await fetch(DECISIONS_API_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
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
      const safety = detectSafetyError(rawText);
      if (safety) throw new SafetyBlockedError(safety);
      throw modelHttpError('Gemini Decisions API ', resp, rawText);
    }

    let data: {
      answers?: Record<string, RawDecisionAnswer>;
      usage?: {
        total_input_tokens?: number;
        total_output_tokens?: number;
        prompt_token_count?: number;
      };
    };
    try {
      data = JSON.parse(rawText) as typeof data;
    } catch {
      throw new Error(`Gemini Decisions API 返回了非 JSON 响应：${rawText.slice(0, 200)}`);
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Gemini Decisions API 返回了无效的 JSON 结构。');
    }
    const answers =
      data.answers && typeof data.answers === 'object' && !Array.isArray(data.answers) ? data.answers : {};
    const rawIn = Number(data.usage?.total_input_tokens ?? data.usage?.prompt_token_count ?? 0);
    const rawOut = Number(data.usage?.total_output_tokens ?? 0);
    const inputTokens = Number.isFinite(rawIn) && rawIn >= 0 ? rawIn : 0;
    const outputTokens = Number.isFinite(rawOut) && rawOut >= 0 ? rawOut : 0;

    return {
      answers,
      inputTokens,
      outputTokens,
      model: modelId,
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
      note: 'Gemini Decisions API 连接正常。',
    };
  }
}
