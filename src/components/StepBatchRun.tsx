import React, { useEffect, useState } from 'react';
import type { BatchRunProgress, MaterialItem } from '../../shared/types';
import { api } from '../api';

interface Props {
  workspaceId: string;
  items: MaterialItem[];
  onRefresh: () => Promise<void>;
  onNext: () => void;
}

interface LogEntry {
  level: 'info' | 'warn' | 'error';
  message: string;
  ts: string;
}

export const StepBatchRun: React.FC<Props> = ({ workspaceId, items, onRefresh, onNext }) => {
  const [state, setState] = useState<BatchRunProgress | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    const es = new EventSource('/api/batch/events');
    es.addEventListener('state', (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data) as BatchRunProgress;
        setState(next);
        if (next.status === 'idle') {
          void onRefresh().catch((err) => setError(err instanceof Error ? err.message : String(err)));
        }
      } catch {
        // ignore malformed event frames
      }
    });
    es.addEventListener('log', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
        setLogs((prev) => [entry, ...prev].slice(0, 80));
      } catch {
        // ignore malformed event frames
      }
    });
    return () => es.close();
  }, [onRefresh]);

  const start = async (mode: BatchRunProgress['mode']) => {
    setError('');
    try {
      await api.startBatch(workspaceId, mode);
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
  const processed = (state?.done || 0) + (state?.skipped || 0) + (state?.failed || 0) + (state?.blocked || 0);
  const pct = state && state.total > 0 ? Math.min(100, Math.round((processed / state.total) * 100)) : 0;

  const doneInDb = items.filter((i) => i.status === 'done').length;
  const failedInDb = items.filter((i) => i.status === 'failed' || i.status === 'blocked').length;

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

        <div className="row" style={{ marginBottom: 16 }}>
          <button className="btn btn-primary" disabled={isActive || items.length === 0} onClick={() => start('incremental')}>
            开始增量批量处理（跳过已完成）
          </button>
          <button className="btn" disabled={isActive || failedInDb === 0} onClick={() => start('retry_failed')}>
            仅重试失败/拦截条目（{failedInDb}）
          </button>
          <button className="btn" disabled={isActive || items.length === 0} onClick={() => start('force')}>
            全部强制重跑
          </button>
          {isRunning && (
            <button className="btn" onClick={() => void runControl(() => api.pauseBatch())}>
              暂停
            </button>
          )}
          {isPaused && (
            <button className="btn btn-primary" onClick={() => void runControl(() => api.resumeBatch())}>
              继续恢复
            </button>
          )}
          {isActive && (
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
            状态：{state?.status || 'idle'}
            {state?.currentItemTitle ? ` · 当前处理：${state.currentItemTitle}` : ''}
            {state?.quotaWait ? ` · 限流等待：${state.quotaWait}` : ''}
          </span>
          <span className="muted">
            本次进度：{processed} / {state?.total || items.length} ({pct}%)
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
              {state?.done || 0} / {state?.skipped || 0} / {(state?.failed || 0) + (state?.blocked || 0)}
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
            : logs.map((l) => `[${l.ts.slice(11, 19)}] [${l.level.toUpperCase()}] ${l.message}`).join('\n')}
        </div>
      </div>
    </div>
  );
};
