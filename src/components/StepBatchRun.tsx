import * as i18n from '../i18n';
import React, { useEffect, useState } from 'react';
import type { AdapterMode, BatchRunProgress, CloudFieldConfig, MaterialItem } from '../../shared/types';
import { inputCoverage } from '../../shared/inputCoverage';
import { api } from '../api';
import { confirmAction } from '../confirmAction';

interface Props {
  workspaceId: string;
  items: MaterialItem[];
  cloudConfig: CloudFieldConfig;
  onConfigure: () => void;
  adapterMode: AdapterMode;
  onRefresh: () => Promise<void>;
  onNext: () => void;
}

interface LogEntry {
  level: 'info' | 'warn' | 'error';
  message: string;
  ts: string;
  workspaceId?: string;
}

export const StepBatchRun: React.FC<Props> = ({ workspaceId, items, cloudConfig, adapterMode, onConfigure, onRefresh, onNext }) => {
  const [state, setState] = useState<BatchRunProgress | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [error, setError] = useState<i18n.UiMessage>('');

  useEffect(() => {
    const es = new EventSource('/api/batch/events');
    es.addEventListener('state', (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data) as BatchRunProgress;
        setState(next);
        if (next.status === 'idle' && (!next.workspaceId || next.workspaceId === workspaceId)) {
          void onRefresh().catch((err) => setError(i18n.errorMessage(err)));
        }
      } catch {
        // ignore malformed event frames
      }
    });
    es.addEventListener('log', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
        if (entry.workspaceId && entry.workspaceId !== workspaceId) return;
        setLogs((prev) => [entry, ...prev].slice(0, 80));
      } catch {
        // ignore malformed event frames
      }
    });
    return () => es.close();
  }, [onRefresh, workspaceId]);

  const failed = items.filter((i) => i.status === 'failed' || i.status === 'blocked');
  const coverage = inputCoverage(items, cloudConfig);
  const retryCoverage = inputCoverage(failed, cloudConfig);

  const start = async (mode: BatchRunProgress['mode']) => {
    const { missing, truncated } = mode === 'retry_failed' ? retryCoverage : coverage;
    if (missing) return;
    const scope = mode === 'force' ? i18n.t("重新处理全部 {0} 条材料，包括已完成的条目", items.length)
      : mode === 'retry_failed' ? i18n.t("重新处理失败或被拦截的条目") : i18n.t("增量处理，复用输入、引擎和规则均未变的结果");
    const warnings = [];
    if (truncated) warnings.push(i18n.t("{0} 条材料的正文只取前 {1} 字，可能漏掉关键信息。", truncated, cloudConfig.maxTextChars));
    if (adapterMode === 'gemini') warnings.push(i18n.t("将向 Gemini 发送所选字段、规则与示例，已勾选的附件会原样发送。"));
    if (warnings.length && !await confirmAction(i18n.t("{0}\n{1}。确认继续？", warnings.join('\n'), scope))) return;
    setError('');
    try {
      await api.startBatch(workspaceId, mode, adapterMode);
    } catch (err) {
      setError(i18n.errorMessage(err));
    }
  };

  const runControl = async (action: () => Promise<unknown>) => {
    setError('');
    try {
      await action();
    } catch (err) {
      setError(i18n.errorMessage(err));
    }
  };

  const isRunning = state?.status === 'running';
  const isPaused = state?.status === 'paused';
  const isActive = isRunning || isPaused || state?.status === 'stopping';
  const isSameWorkspace = !state?.workspaceId || state.workspaceId === workspaceId;
  const scopedState = isSameWorkspace ? state : null;
  const otherWorkspaceActive = isActive && !isSameWorkspace;
  const processed =
    (scopedState?.done || 0) + (scopedState?.skipped || 0) + (scopedState?.failed || 0) + (scopedState?.blocked || 0);
  const pct = scopedState && scopedState.total > 0 ? Math.min(100, Math.round((processed / scopedState.total) * 100)) : 0;

  const doneInDb = items.filter((i) => i.status === 'done').length;
  const cannotRunAll = isActive || items.length === 0 || coverage.missing > 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">{i18n.t("4. 批量执行与断点控制")}</h2>
            <p className="card-sub">
              {i18n.t("支持增量跳过已处理条目、随时暂停与恢复、安全停止以及仅重试失败条目。所有结果实时写入本机 SQLite。")}
            </p>
          </div>
          <button className="btn btn-soft" onClick={onNext}>
            {i18n.t("前往人工复核与导出 →")}
          </button>
        </div>

        {(coverage.missing > 0 || coverage.truncated > 0) && (
          <div className="row" role="status" style={{ marginBottom: 12, color: 'var(--warn)', fontSize: 13 }}>
            {coverage.missing > 0 && <span>{coverage.missing}{i18n.inline("条材料未包含可判断的内容，请检查正文与附件授权。", 1, 0)}</span>}
            {coverage.truncated > 0 && <span>{coverage.truncated}{i18n.inline("条材料的正文只取前", 1, 1)}{cloudConfig.maxTextChars}{i18n.inline("字。", 1, 0)}</span>}
            <button className="btn btn-sm" onClick={onConfigure}>{i18n.t("返回第 3 步调整")}</button>
          </div>
        )}
        <div className="row" style={{ marginBottom: 16 }}>
          <button className="btn btn-primary" disabled={cannotRunAll} onClick={() => start('incremental')}>
            {i18n.t("开始增量批量处理（跳过已完成）")}
          </button>
          <button className="btn" disabled={isActive || failed.length === 0 || retryCoverage.missing > 0} onClick={() => start('retry_failed')}>
            {i18n.inline("仅重试失败/拦截条目（", 0, 2)}{failed.length}{i18n.t("）")}</button>
          <button className="btn" disabled={cannotRunAll} onClick={() => start('force')}>
            {i18n.t("全部强制重跑")}
          </button>
          {isRunning && isSameWorkspace && (
            <button className="btn" onClick={() => void runControl(() => api.pauseBatch())}>
              {i18n.t("暂停")}
            </button>
          )}
          {isPaused && isSameWorkspace && (
            <button className="btn btn-primary" onClick={() => void runControl(() => api.resumeBatch())}>
              {i18n.t("继续恢复")}
            </button>
          )}
          {isActive && isSameWorkspace && (
            <button className="btn btn-danger" onClick={() => void runControl(() => api.stopBatch())}>
              {i18n.t("停止")}
            </button>
          )}
        </div>

        {error && (
          <div style={{ marginBottom: 12, padding: 10, borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 13 }}>
            {i18n.known(error)}
          </div>
        )}

        <div className="space-between" style={{ marginBottom: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>
            {i18n.inline("状态：", 0, 2)}{otherWorkspaceActive
              ? i18n.t("其他工作区运行中")
              : scopedState?.status === 'running'
                ? i18n.t("运行中")
                : scopedState?.status === 'paused'
                  ? i18n.t("已暂停")
                  : scopedState?.status === 'stopping'
                    ? i18n.t("正在停止")
                    : scopedState && scopedState.total > 0 && processed >= scopedState.total
                      ? (scopedState.failed || scopedState.blocked ? i18n.t("已结束，有未成功的材料") : i18n.t("已完成"))
                      : scopedState?.stopReason || (scopedState?.total ? i18n.t("已停止，可继续增量处理") : i18n.t("空闲"))}
            {scopedState?.currentItemTitle ? i18n.t(" · 当前处理：{0}", scopedState.currentItemTitle) : ''}
            {scopedState?.quotaWait && scopedState.status === 'running' ? ` · ${scopedState.quotaWait}` : ''}
          </span>
          <span className="muted">
            {i18n.inline("本次进度：", 0, 2)}{processed} / {scopedState?.total || items.length} ({pct}%)
          </span>
        </div>
        <div className="progress-track" style={{ marginBottom: 14 }}>
          <div className="progress-fill" style={{ width: `${pct}%` }} />
        </div>

        <div className="grid-3">
          <div className="item-card">
            <span className="muted">{i18n.t("累计已完成 / 总材料")}</span>
            <strong style={{ fontSize: 20 }}>
              {doneInDb} / {items.length}
            </strong>
          </div>
          <div className="item-card">
            <span className="muted">{i18n.t("本次：完成 / 增量跳过 / 失败")}</span>
            <strong style={{ fontSize: 20 }}>
              {scopedState?.done || 0} / {scopedState?.skipped || 0} / {(scopedState?.failed || 0) + (scopedState?.blocked || 0)}
            </strong>
          </div>
          <div className="item-card">
            <span className="muted">{i18n.t("今日请求 (RPD) / 输入 Tokens")}</span>
            <strong style={{ fontSize: 20 }}>
              {state?.usage.rpdUsed || 0} / {state?.usage.todayInputTokens || 0}
            </strong>
          </div>
        </div>
      </div>

      <div className="card">
        <h3 className="card-title" style={{ marginBottom: 10 }}>
          {i18n.t("运行日志")}
        </h3>
        <div className="code-box" style={{ minHeight: 150 }}>
          {logs.length === 0
            ? i18n.t("暂无运行日志。点击上方「开始增量批量处理」即可启动。")
            : logs.map((l) => `[${new Date(l.ts).toLocaleTimeString(i18n.getLocale(), { hour12: false })}] [${l.level.toUpperCase()}] ${i18n.known(l.message)}`).join('\n')}
        </div>
      </div>
    </div>
  );
};
