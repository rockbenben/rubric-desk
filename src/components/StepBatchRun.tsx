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
  const [error, setError] = useState('');

  useEffect(() => {
    const es = new EventSource('/api/batch/events');
    es.addEventListener('state', (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data) as BatchRunProgress;
        setState(next);
        if (next.status === 'idle' && (!next.workspaceId || next.workspaceId === workspaceId)) {
          void onRefresh().catch((err) => setError(err instanceof Error ? err.message : String(err)));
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
    const scope = mode === 'force' ? `重新处理全部 ${items.length} 条材料，包括已完成的条目`
      : mode === 'retry_failed' ? '重新处理失败或被拦截的条目' : '增量处理，复用输入、引擎和规则均未变的结果';
    const warnings = [];
    if (truncated) warnings.push(`${truncated} 条材料的正文只取前 ${cloudConfig.maxTextChars} 字，可能漏掉关键信息。`);
    if (adapterMode === 'gemini') warnings.push('将向 Gemini 发送所选字段、规则与示例，已勾选的附件会原样发送。');
    if (warnings.length && !await confirmAction(`${warnings.join('\n')}\n${scope}。确认继续？`)) return;
    setError('');
    try {
      await api.startBatch(workspaceId, mode, adapterMode);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const runControl = async (action: () => Promise<unknown>) => {
    setError('');
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
            <h2 className="card-title">4. 批量执行与断点控制</h2>
            <p className="card-sub">
              支持增量跳过已处理条目、随时暂停与恢复、安全停止以及仅重试失败条目。所有结果实时写入本机 SQLite。
            </p>
          </div>
          <button className="btn btn-soft" onClick={onNext}>
            前往人工复核与导出 →
          </button>
        </div>

        {(coverage.missing > 0 || coverage.truncated > 0) && (
          <div className="row" role="status" style={{ marginBottom: 12, color: 'var(--warn)', fontSize: 13 }}>
            {coverage.missing > 0 && <span>{coverage.missing} 条材料未包含可判断的内容，请检查正文与附件授权。</span>}
            {coverage.truncated > 0 && <span>{coverage.truncated} 条材料的正文只取前 {cloudConfig.maxTextChars} 字。</span>}
            <button className="btn btn-sm" onClick={onConfigure}>返回第 3 步调整</button>
          </div>
        )}
        <div className="row" style={{ marginBottom: 16 }}>
          <button className="btn btn-primary" disabled={cannotRunAll} onClick={() => start('incremental')}>
            开始增量批量处理（跳过已完成）
          </button>
          <button className="btn" disabled={isActive || failed.length === 0 || retryCoverage.missing > 0} onClick={() => start('retry_failed')}>
            仅重试失败/拦截条目（{failed.length}）
          </button>
          <button className="btn" disabled={cannotRunAll} onClick={() => start('force')}>
            全部强制重跑
          </button>
          {isRunning && isSameWorkspace && (
            <button className="btn" onClick={() => void runControl(() => api.pauseBatch())}>
              暂停
            </button>
          )}
          {isPaused && isSameWorkspace && (
            <button className="btn btn-primary" onClick={() => void runControl(() => api.resumeBatch())}>
              继续恢复
            </button>
          )}
          {isActive && isSameWorkspace && (
            <button className="btn btn-danger" onClick={() => void runControl(() => api.stopBatch())}>
              停止
            </button>
          )}
        </div>

        {error && (
          <div style={{ marginBottom: 12, padding: 10, borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 13 }}>
            {error}
          </div>
        )}

        <div className="space-between" style={{ marginBottom: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>
            状态：{otherWorkspaceActive
              ? '其他工作区运行中'
              : scopedState?.status === 'running'
                ? '运行中'
                : scopedState?.status === 'paused'
                  ? '已暂停'
                  : scopedState?.status === 'stopping'
                    ? '正在停止'
                    : scopedState && scopedState.total > 0 && processed >= scopedState.total
                      ? (scopedState.failed || scopedState.blocked ? '已结束，有未成功的材料' : '已完成')
                      : scopedState?.stopReason || (scopedState?.total ? '已停止，可继续增量处理' : '空闲')}
            {scopedState?.currentItemTitle ? ` · 当前处理：${scopedState.currentItemTitle}` : ''}
            {scopedState?.quotaWait && scopedState.status === 'running' ? ` · ${scopedState.quotaWait}` : ''}
          </span>
          <span className="muted">
            本次进度：{processed} / {scopedState?.total || items.length} ({pct}%)
          </span>
        </div>
        <div className="progress-track" style={{ marginBottom: 14 }}>
          <div className="progress-fill" style={{ width: `${pct}%` }} />
        </div>

        <div className="grid-3">
          <div className="item-card">
            <span className="muted">累计已完成 / 总材料</span>
            <strong style={{ fontSize: 20 }}>
              {doneInDb} / {items.length}
            </strong>
          </div>
          <div className="item-card">
            <span className="muted">本次：完成 / 增量跳过 / 失败</span>
            <strong style={{ fontSize: 20 }}>
              {scopedState?.done || 0} / {scopedState?.skipped || 0} / {(scopedState?.failed || 0) + (scopedState?.blocked || 0)}
            </strong>
          </div>
          <div className="item-card">
            <span className="muted">今日请求 (RPD) / 输入 Tokens</span>
            <strong style={{ fontSize: 20 }}>
              {state?.usage.rpdUsed || 0} / {state?.usage.todayInputTokens || 0}
            </strong>
          </div>
        </div>
      </div>

      <div className="card">
        <h3 className="card-title" style={{ marginBottom: 10 }}>
          运行日志
        </h3>
        <div className="code-box" style={{ minHeight: 150 }}>
          {logs.length === 0
            ? '暂无运行日志。点击上方「开始增量批量处理」即可启动。'
            : logs.map((l) => `[${new Date(l.ts).toLocaleTimeString('zh-CN', { hour12: false })}] [${l.level.toUpperCase()}] ${l.message}`).join('\n')}
        </div>
      </div>
    </div>
  );
};
