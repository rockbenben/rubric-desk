import type {
  AppSettings,
  BatchRunProgress,
  CloudFieldConfig,
  DecisionResult,
  DecisionRule,
  ContentBlock,
  MaterialItem,
} from '../../shared/types.js';
import { sha256, type WorkbenchDB } from '../db.js';
import { inputCoverage } from '../../shared/inputCoverage.js';
import type { DecisionModelAdapter } from '../adapters/base.js';
import {
  DailyQuotaReachedError,
  isRateLimitError,
  isNetworkError,
  MAX_QUESTIONS_PER_BATCH,
  parseRetryDelaySeconds,
  QuotaRateLimiter,
  SafetyBlockedError,
} from '../adapters/geminiDecision.js';
import { createAdapter, resolveDecisionModel } from '../adapters/registry.js';
import { applyLocalPiiRedaction, buildCloudPayload } from './payloadBuilder.js';
import { compileQuestions, normalizeAnswer } from './questionBuilder.js';

export type RunnerEventListener = (event: string, payload: unknown) => void;

export { createAdapter, resolveDecisionModel };

export class BatchRunner {
  private status: BatchRunProgress['status'] = 'idle';
  private mode: BatchRunProgress['mode'] = 'incremental';
  private paused = false;
  private retryUntil = 0;
  private retryReason = '';
  private stopRequested = false;
  private pauseResolvers: Array<() => void> = [];
  private listeners = new Set<RunnerEventListener>();
  private activePromise: Promise<void> | null = null;
  private batchAbortController: AbortController | null = null;
  private progress: BatchRunProgress;

  constructor(private readonly db: WorkbenchDB) {
    this.progress = this.makeInitialProgress('incremental');
  }

  private makeInitialProgress(mode: BatchRunProgress['mode'], workspaceId?: string): BatchRunProgress {
    const settings = this.db.getSettings();
    const usage = this.db.getUsageTotals();
    return {
      workspaceId,
      status: this.status,
      mode,
      total: 0,
      done: 0,
      skipped: 0,
      failed: 0,
      blocked: 0,
      inputTokens: 0,
      currentItemTitle: '',
      quotaWait: '',
      startedAt: new Date().toISOString(),
      usage: {
        ...usage,
        rpmUsed: 0,
        rpmLimit: settings.rpm,
        tpmUsed: 0,
        tpmLimit: settings.tpm,
        rpdUsed: usage.todayRequests,
        rpdLimit: settings.rpd,
      },
    };
  }

  subscribe(listener: RunnerEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: string, payload: unknown): void {
    for (const fn of this.listeners) {
      try {
        fn(event, payload);
      } catch {
        // ignore listener errors
      }
    }
  }

  private emitState(): void {
    this.progress.status = this.status;
    this.emit('state', this.getSnapshot());
  }

  private log(message: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.emit('log', { level, message, ts: new Date().toISOString(), workspaceId: this.progress.workspaceId });
  }

  getSnapshot(): BatchRunProgress {
    const seconds = Math.ceil((this.retryUntil - Date.now()) / 1000);
    return {
      ...this.progress,
      quotaWait: seconds > 0 ? `${this.retryReason}，${seconds} 秒后自动重试` : this.progress.quotaWait,
      status: this.status,
      usage: { ...this.progress.usage },
    };
  }

  private async waitIfPaused(): Promise<void> {
    if (!this.paused) return;
    await new Promise<void>((resolve) => {
      this.pauseResolvers.push(resolve);
    });
  }

  pause(): boolean {
    if (this.status !== 'running') return false;
    this.paused = true;
    this.status = 'paused';
    this.log('已暂停批量处理，当前已完成的结果已安全写入本地数据库。', 'warn');
    this.emitState();
    return true;
  }

  resume(): boolean {
    if (this.status !== 'paused') return false;
    this.paused = false;
    this.status = 'running';
    const resolvers = this.pauseResolvers.splice(0);
    resolvers.forEach((r) => r());
    this.log('已恢复批量处理。');
    this.emitState();
    return true;
  }

  stop(): boolean {
    if (this.status !== 'running' && this.status !== 'paused') return false;
    this.stopRequested = true;
    this.paused = false;
    this.status = 'stopping';
    this.batchAbortController?.abort();
    const resolvers = this.pauseResolvers.splice(0);
    resolvers.forEach((r) => r());
    this.log('正在停止批量处理，等待当前进行中的单条请求结束...', 'warn');
    this.emitState();
    return true;
  }

  private async waitForRetry(): Promise<void> {
    while (true) {
      await this.waitIfPaused();
      if (this.stopRequested) throw new Error('CANCELLED');
      const remaining = this.retryUntil - Date.now();
      if (remaining <= 0) return;
      this.emitState();
      await new Promise((r) => setTimeout(r, Math.min(remaining, 400)));
    }
  }

  async evaluateSingleItem(params: {
    workspaceId: string;
    item: MaterialItem;
    rules: DecisionRule[];
    cloudConfig: CloudFieldConfig;
    settings: AppSettings;
    adapter: DecisionModelAdapter;
    force: boolean;
    isTrial: boolean;
    rateLimiter?: QuotaRateLimiter;
  }): Promise<{
    status: 'done' | 'skipped' | 'cancelled';
    results: Array<Omit<DecisionResult, 'id' | 'createdAt'>>;
    inputTokens: number;
  }> {
    const { workspaceId, item, rules, cloudConfig, settings, adapter, force, isTrial, rateLimiter } = params;
    if (inputCoverage([item], cloudConfig).missing) {
      throw new Error('没有可判断的内容，请检查发送字段。图片和扫描件需要勾选发送原始附件。');
    }
    const { input: cloudInput } = buildCloudPayload(item, cloudConfig);
    const modelId = resolveDecisionModel(settings);
    const inputSignature = sha256(JSON.stringify([adapter.id, modelId, cloudConfig, cloudInput]));
    const existingVersions = this.db.getEvaluatedRuleVersions(item.id, inputSignature);
    if (force && !isTrial && existingVersions.size) this.db.beginRerun(item.id, inputSignature);
    const targetRules = force
      ? rules
      : rules.filter((r) => existingVersions.get(r.id) !== r.version);

    if (targetRules.length === 0) {
      if (!isTrial) {
        this.db.promoteTrialResults(
          item.id,
          inputSignature,
          rules.map((r) => ({ id: r.id, version: r.version })),
        );
      }
      return { status: 'skipped', results: [], inputTokens: 0 };
    }

    const { questions, keyToRule } = compileQuestions(targetRules, settings.adapterMode);
    if (
      cloudConfig.piiRedaction &&
      (cloudConfig.piiRedaction.maskPhone || cloudConfig.piiRedaction.maskEmail || cloudConfig.piiRedaction.maskIdCard)
    ) {
      for (const q of Object.values(questions)) {
        q.instructions = applyLocalPiiRedaction(q.instructions, cloudConfig.piiRedaction).text;
      }
    }
    const allKeys = Object.keys(questions);
    const collected: Array<Omit<DecisionResult, 'id' | 'createdAt'>> = [];
    let totalInputTokens = 0;

    for (let i = 0; i < allKeys.length; i += MAX_QUESTIONS_PER_BATCH) {
      const batchKeys = allKeys.slice(i, i + MAX_QUESTIONS_PER_BATCH);
      const batchQuestions: typeof questions = {};
      for (const k of batchKeys) batchQuestions[k] = questions[k];

      let reservation = null;
      let payloadChars = 0;
      if (rateLimiter) {
        const est = rateLimiter.estimateTokens(cloudInput, batchQuestions);
        payloadChars = est.chars;
        reservation = await rateLimiter.acquire(est.tokens, {
          shouldStop: () => this.stopRequested,
          waitIfPaused: () => this.waitIfPaused(),
          onWait: (waitSec, reason) => {
            this.progress.quotaWait = `${reason}，等待 ${waitSec.toFixed(1)}s`;
            this.emitState();
          },
        });
        this.progress.quotaWait = '';
        if (reservation === null) {
          if (collected.length > 0) this.db.saveDecisionResults(collected);
          return { status: 'cancelled', results: collected, inputTokens: totalInputTokens };
        }
      }

      try {
        const callRes = await this.callWithRetry({
          adapter,
          model: modelId,
          input: cloudInput,
          questions: batchQuestions,
          rateLimiter,
          isBatch: !isTrial,
          signal: !isTrial ? this.batchAbortController?.signal : undefined,
        });

        if (rateLimiter) {
          rateLimiter.reconcile(reservation, callRes.inputTokens, payloadChars);
        }
        totalInputTokens += callRes.inputTokens;
        this.db.addUsage(callRes.inputTokens, 1);

        for (const k of batchKeys) {
          const ans = callRes.answers[k];
          if (!ans) {
            throw new Error(`模型返回的结果缺少问题「${keyToRule[k]?.name || k}」的答案，请重试。`);
          }
          collected.push({
            inputSignature,
            ...normalizeAnswer({
              workspaceId,
              itemId: item.id,
              rule: keyToRule[k],
              answer: ans,
              model: callRes.model,
              inputTokens: callRes.inputTokens,
              isTrial,
            }),
          });
        }
      } catch (err) {
        if (rateLimiter) rateLimiter.releaseOnError(reservation, false);
        if (collected.length > 0) this.db.saveDecisionResults(collected);
        throw err;
      }
    }

    this.db.saveDecisionResults(collected);
    if (!isTrial) {
      this.db.promoteTrialResults(
        item.id,
        inputSignature,
        rules.map((r) => ({ id: r.id, version: r.version })),
      );
      this.db.updateItemStatus(item.id, 'done', '');
    }
    return { status: 'done', results: collected, inputTokens: totalInputTokens };
  }

  private async callWithRetry(params: {
    adapter: DecisionModelAdapter;
    model: AppSettings['model'];
    input: string | ContentBlock[];
    questions: ReturnType<typeof compileQuestions>['questions'];
    rateLimiter?: QuotaRateLimiter;
    maxAttempts?: number;
    isBatch?: boolean;
    signal?: AbortSignal;
  }) {
    const maxAttempts = params.maxAttempts ?? 4;
    const rateDelays = [10, 20, 40, 60];
    let serverDelay = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (params.isBatch) {
        await this.waitForRetry();
        if (this.stopRequested || params.signal?.aborted) throw new Error('CANCELLED');
      }

      try {
        return await params.adapter.evaluate({
          model: params.model,
          input: params.input,
          questions: params.questions,
          signal: params.signal,
        });
      } catch (err) {
        if (params.isBatch && (this.stopRequested || params.signal?.aborted)) {
          throw new Error('CANCELLED');
        }
        if (err instanceof SafetyBlockedError || err instanceof DailyQuotaReachedError) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        const { status = 0, retryAfter } = (err ?? {}) as { status?: number; retryAfter?: number };
        const rateLimited = isRateLimitError(status, message);
        const networkError = isNetworkError(err);
        const serverErr = [408, 500, 502, 503, 504].includes(status) || networkError;

        if (rateLimited || serverErr) {
          const reason = rateLimited ? '模型限流 (429)' : networkError ? '网络连接中断或超时' : `模型服务暂不可用 (HTTP ${status})`;
          const fallback = rateLimited ? rateDelays[Math.min(attempt - 1, rateDelays.length - 1)] : serverDelay;
          const waitSec = Math.max(1, Math.ceil(retryAfter ?? parseRetryDelaySeconds(message) ?? fallback));
          const until = Date.now() + waitSec * 1000;
          if (params.isBatch && until > this.retryUntil) {
            this.retryUntil = until;
            this.retryReason = reason;
          }
          if (attempt === maxAttempts || (!params.isBatch && waitSec > 90)) {
            const next = networkError ? '请检查网络，恢复后重试' : `请在 ${waitSec} 秒后重试`;
            throw new Error(`${reason}，已尝试 ${attempt} 次，${next}。`);
          }
          if (!rateLimited) serverDelay *= 2;
          if (params.isBatch) {
            params.rateLimiter?.notifyRateLimited(waitSec);
            this.log(`${reason}，等待 ${waitSec} 秒后重试（第 ${attempt}/${maxAttempts - 1} 次）。`, 'warn');
          } else {
            await new Promise((r) => setTimeout(r, waitSec * 1000));
          }
          continue;
        }
        throw err;
      }
    }
    throw new Error('超过最大重试次数');
  }

  async runTrial(workspaceId: string, itemIds?: string[], sampleSize = 4): Promise<{
    evaluatedItems: number;
    inputTokens: number;
    results: DecisionResult[];
  }> {
    const ws = this.db.getWorkspace(workspaceId);
    if (!ws) throw new Error('工作区不存在');
    const rules = this.db.listRules(workspaceId, true);
    if (rules.length === 0) throw new Error('请至少启用一条判断规则后再试运行。');

    const allItems = this.db.listMaterialItems(workspaceId);
    const chosen =
      itemIds && itemIds.length > 0
        ? allItems.filter((i) => itemIds.includes(i.id))
        : allItems.slice(0, Math.max(1, Math.min(10, sampleSize)));

    if (chosen.length === 0) throw new Error('当前工作区没有可试运行的材料。');

    const settings = this.db.getSettings();
    const adapter = createAdapter(settings);
    let totalTokens = 0;

    for (const item of chosen) {
      const res = await this.evaluateSingleItem({
        workspaceId,
        item,
        rules,
        cloudConfig: ws.cloudConfig,
        settings,
        adapter,
        force: true,
        isTrial: true,
      });
      totalTokens += res.inputTokens;
    }

    const allResults = this.db.listDecisionResults(workspaceId);
    const chosenIds = new Set(chosen.map((i) => i.id));
    return {
      evaluatedItems: chosen.length,
      inputTokens: totalTokens,
      results: allResults.filter((r) => chosenIds.has(r.itemId)),
    };
  }

  startBatch(workspaceId: string, mode: BatchRunProgress['mode'] = 'incremental'): boolean {
    if (this.status !== 'idle') return false;
    this.mode = mode;
    this.paused = false;
    this.stopRequested = false;
    this.status = 'running';
    this.batchAbortController = new AbortController();
    this.progress = this.makeInitialProgress(mode, workspaceId);
    this.activePromise = this.executeBatch(workspaceId, mode).finally(() => {
      this.status = 'idle';
      this.paused = false;
      this.stopRequested = false;
      this.batchAbortController = null;
      this.retryUntil = 0;
      this.progress.currentItemTitle = '';
      this.progress.quotaWait = '';
      this.emitState();
    });
    return true;
  }

  async waitForIdle(): Promise<void> {
    if (this.activePromise) await this.activePromise;
  }

  private async executeBatch(workspaceId: string, mode: BatchRunProgress['mode']): Promise<void> {
    this.emitState();
    try {
      const ws = this.db.getWorkspace(workspaceId);
      if (!ws) throw new Error('工作区不存在');
      const rules = this.db.listRules(workspaceId, true);
      if (rules.length === 0) throw new Error('当前没有启用的判断规则。');

      const allItems = this.db.listMaterialItems(workspaceId);
      const targets =
        mode === 'retry_failed'
          ? allItems.filter((i) => i.status === 'failed' || i.status === 'blocked')
          : allItems;

      this.progress.total = targets.length;
      if (targets.length === 0) {
        this.log(mode === 'retry_failed' ? '没有需要重试的失败条目。' : '当前工作区暂无可处理的材料。');
        this.emitState();
        return;
      }

      const settings = this.db.getSettings();
      const adapter = createAdapter(settings);
      const usage = this.db.getUsageTotals();
      const limiter =
        settings.adapterMode === 'gemini'
          ? new QuotaRateLimiter({
              rpm: settings.rpm,
              tpm: settings.tpm,
              rpd: settings.rpd,
              initialDailyRequests: usage.todayRequests,
              initialQuotaDay: usage.quotaDay,
            })
          : undefined;

      const force = mode === 'force' || mode === 'retry_failed';
      const concurrency = Math.max(1, Math.min(6, settings.concurrency || 2));
      this.log(
        `开始批量处理：共 ${targets.length} 条材料，${rules.length} 条规则（模式：${mode}，引擎：${adapter.id}）`,
      );

      let cursor = 0;
      const worker = async () => {
        while (true) {
          await this.waitIfPaused();
          if (this.stopRequested) return;
          const idx = cursor;
          cursor += 1;
          if (idx >= targets.length) return;

          const item = targets[idx];
          this.progress.currentItemTitle = item.title;
          this.emitState();

          try {
            const res = await this.evaluateSingleItem({
              workspaceId,
              item,
              rules,
              cloudConfig: ws.cloudConfig,
              settings,
              adapter,
              force,
              isTrial: false,
              rateLimiter: limiter,
            });
            if (res.status === 'skipped') {
              this.progress.skipped += 1;
            } else if (res.status === 'done') {
              this.progress.done += 1;
              this.progress.inputTokens += res.inputTokens;
            }
          } catch (err) {
            if (err instanceof DailyQuotaReachedError) {
              this.progress.stopReason = err.message;
              this.stop();
              this.log(err.message, 'error');
              this.db.updateItemStatus(item.id, 'pending', err.message);
              return;
            }
            if (err instanceof SafetyBlockedError) {
              this.progress.blocked += 1;
              this.db.updateItemStatus(item.id, 'blocked', err.message);
              this.log(`条目「${item.title}」被安全策略拦截：${err.message}`, 'warn');
            } else if (err instanceof Error && err.message === 'CANCELLED') {
              return;
            } else {
              const msg = err instanceof Error ? err.message : String(err);
              this.progress.failed += 1;
              this.db.updateItemStatus(item.id, 'failed', msg);
              this.log(`条目「${item.title}」处理失败：${msg}`, 'error');
            }
          } finally {
            const totals = this.db.getUsageTotals();
            const snap = limiter?.snapshot();
            this.progress.usage = snap
              ? { ...totals, ...snap }
              : {
                  ...this.progress.usage,
                  ...totals,
                  rpdUsed: totals.todayRequests,
                  rpmLimit: settings.rpm,
                  tpmLimit: settings.tpm,
                  rpdLimit: settings.rpd,
                };
            this.emitState();
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      this.log(
        `批量处理结束：完成 ${this.progress.done}，跳过(增量) ${this.progress.skipped}，失败 ${this.progress.failed}，安全拦截 ${this.progress.blocked}。`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`批量任务异常终止：${msg}`, 'error');
    }
  }
}
