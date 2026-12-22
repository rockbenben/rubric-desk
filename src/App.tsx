import React, { useCallback, useEffect, useState } from 'react';
import type {
  AppSettings,
  ProcessingScheme,
  RecommendedAction,
  WorkspaceSummary,
} from '../shared/types';
import { api, type WorkspaceDetailResponse } from './api';
import { StepImport } from './components/StepImport';
import { StepRules } from './components/StepRules';
import { StepTrialAndPrivacy } from './components/StepTrialAndPrivacy';
import { StepBatchRun } from './components/StepBatchRun';
import { StepReviewExport } from './components/StepReviewExport';
import { SettingsModal } from './components/SettingsModal';

type StepId = 'import' | 'rules' | 'trial' | 'batch' | 'review';

const STEPS: Array<{ id: StepId; num: number; label: string }> = [
  { id: 'import', num: 1, label: '导入与整理' },
  { id: 'rules', num: 2, label: '目标与规则' },
  { id: 'trial', num: 3, label: '云端透明与试运行' },
  { id: 'batch', num: 4, label: '批量执行' },
  { id: 'review', num: 5, label: '人工复核与导出' },
];

export default function App() {
  const [step, setStep] = useState<StepId>('import');
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [activeId, setActiveId] = useState<string>('');
  const [detail, setDetail] = useState<WorkspaceDetailResponse | null>(null);
  const [recommendations, setRecommendations] = useState<RecommendedAction[]>([]);
  const [schemes, setSchemes] = useState<ProcessingScheme[]>([]);
  const [settings, setSettings] = useState<(AppSettings & { hasApiKey: boolean }) | null>(null);
  const [showSettings, setShowSettings] = useState(false);

  const loadWorkspaceDetail = useCallback(async (wsId: string) => {
    const [d, rec, sch, wsList] = await Promise.all([
      api.getWorkspace(wsId),
      api.getRecommendations(wsId),
      api.listSchemes(),
      api.listWorkspaces(),
    ]);
    setDetail(d);
    setRecommendations(rec.recommendations);
    setSchemes(sch.schemes);
    setWorkspaces(wsList.workspaces);
  }, []);

  const refreshAll = useCallback(async () => {
    const [{ workspaces: list }, s] = await Promise.all([api.listWorkspaces(), api.getSettings()]);
    setWorkspaces(list);
    setSettings(s);
    const targetId = activeId && list.some((w) => w.id === activeId) ? activeId : list[0]?.id || '';
    if (targetId) {
      setActiveId(targetId);
      await loadWorkspaceDetail(targetId);
    }
  }, [activeId, loadWorkspaceDetail]);

  useEffect(() => {
    refreshAll();
  }, []);

  const handleCreateWorkspace = async () => {
    const name = window.prompt('请输入新工作区名称：', `材料处理 ${workspaces.length + 1}`);
    if (!name?.trim()) return;
    const created = await api.createWorkspace(name.trim());
    setWorkspaces([created, ...workspaces]);
    setActiveId(created.id);
    await loadWorkspaceDetail(created.id);
    setStep('import');
  };

  const handleRenameWorkspace = async () => {
    if (!detail) return;
    const nextName = window.prompt('修改当前工作区名称：', detail.workspace.name);
    if (!nextName?.trim() || nextName.trim() === detail.workspace.name) return;
    await api.renameWorkspace(detail.workspace.id, nextName.trim());
    await loadWorkspaceDetail(detail.workspace.id);
  };

  const handleDeleteWorkspace = async () => {
    if (!detail) return;
    const ok = window.confirm(
      `确定删除工作区「${detail.workspace.name}」吗？\n这会移除该工作区在本地 SQLite 中的分析记录与快照，不会影响您磁盘上的原始文件。`,
    );
    if (!ok) return;
    const res = await api.deleteWorkspace(detail.workspace.id);
    setWorkspaces(res.workspaces);
    const nextId = res.workspaces[0]?.id || '';
    if (nextId) {
      setActiveId(nextId);
      await loadWorkspaceDetail(nextId);
      setStep('import');
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-badge">MD</div>
          <div>
            <h1>MaterialDesk</h1>
            <p>本地 AI 材料处理工作台 · Gemini Decision 2</p>
          </div>
        </div>

        <div className="topbar-controls">
          <select
            className="select"
            style={{ width: 'auto', minWidth: 180 }}
            value={activeId}
            onChange={async (e) => {
              setActiveId(e.target.value);
              await loadWorkspaceDetail(e.target.value);
            }}
          >
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}（{w.itemCount} 条）
              </option>
            ))}
          </select>
          <button className="btn btn-sm" onClick={handleCreateWorkspace}>
            + 新建
          </button>
          <button className="btn btn-sm" disabled={!detail} onClick={handleRenameWorkspace}>
            重命名
          </button>
          <button className="btn btn-sm" disabled={!detail} onClick={handleDeleteWorkspace}>
            删除
          </button>
          <button className="btn btn-sm" onClick={() => setShowSettings(true)}>
            {settings?.adapterMode === 'gemini' ? `云端：${settings.model}` : '本地模拟模式'} · 设置
          </button>
        </div>
      </header>

      <nav className="stepper">
        {STEPS.map((s) => (
          <button
            key={s.id}
            className={`step-btn ${step === s.id ? 'active' : ''}`}
            onClick={() => setStep(s.id)}
          >
            <span className="step-num">{s.num}</span>
            {s.label}
          </button>
        ))}
      </nav>

      <main className="main-container">
        {!detail ? (
          <div className="card">正在加载本地工作台...</div>
        ) : (
          <>
            {step === 'import' && (
              <StepImport
                workspaceId={detail.workspace.id}
                existingItems={detail.items}
                rawSources={detail.rawSources}
                onIngested={() => loadWorkspaceDetail(detail.workspace.id)}
                onNext={() => setStep('rules')}
              />
            )}

            {step === 'rules' && (
              <StepRules
                workspaceId={detail.workspace.id}
                rules={detail.rules}
                recommendations={recommendations}
                schemes={schemes}
                selectedFields={detail.workspace.cloudConfig.selectedFields}
                onChanged={() => loadWorkspaceDetail(detail.workspace.id)}
                onNext={() => setStep('trial')}
              />
            )}

            {step === 'trial' && (
              <StepTrialAndPrivacy
                workspaceId={detail.workspace.id}
                cloudConfig={detail.workspace.cloudConfig}
                items={detail.items}
                rules={detail.rules}
                results={detail.results}
                onUpdated={() => loadWorkspaceDetail(detail.workspace.id)}
                onNext={() => setStep('batch')}
              />
            )}

            {step === 'batch' && (
              <StepBatchRun
                workspaceId={detail.workspace.id}
                items={detail.items}
                onRefresh={() => loadWorkspaceDetail(detail.workspace.id)}
                onNext={() => setStep('review')}
              />
            )}

            {step === 'review' && (
              <StepReviewExport
                workspaceId={detail.workspace.id}
                items={detail.items}
                rules={detail.rules}
                results={detail.results}
                reviews={detail.reviews}
                lowConfidenceThreshold={settings?.lowConfidenceThreshold ?? 0.75}
                onReviewed={() => loadWorkspaceDetail(detail.workspace.id)}
              />
            )}
          </>
        )}
      </main>

      {showSettings && settings && (
        <SettingsModal
          settings={settings}
          onClose={() => setShowSettings(false)}
          onSaved={(next) => setSettings(next)}
        />
      )}
    </div>
  );
}
