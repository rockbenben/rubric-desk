import { Layers, LayoutGrid, Settings, History, Zap } from 'lucide-react';
import { Daily, type Page } from './components/Daily';
import { presets } from '../shared/quick';
import React, { useCallback, useEffect, useState } from 'react';
import type {
  AppSettingsView,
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
  const [page, setPage] = useState<Page>('quick');
  const [step, setStep] = useState<StepId>('import');
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [activeId, setActiveId] = useState<string>('');
  const [detail, setDetail] = useState<WorkspaceDetailResponse | null>(null);
  const [recommendations, setRecommendations] = useState<RecommendedAction[]>([]);
  const [schemes, setSchemes] = useState<ProcessingScheme[]>([]);
  const [settings, setSettings] = useState<AppSettingsView | null>(null);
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

  const refreshBatch = useCallback(() => loadWorkspaceDetail(activeId), [activeId, loadWorkspaceDetail]);
  const reloadTemplates = async () => setSchemes((await api.listSchemes()).schemes);

  const [startupError, setStartupError] = useState('');
  useEffect(() => {
    Promise.all([api.getSettings(), api.listSchemes()]).then(([s, list]) => {
      setSettings(s);
      setSchemes(list.schemes);
    }).catch(e => setStartupError(String(e)));
  }, []);

  const refreshAll = useCallback(async () => {
    const { workspaces: list } = await api.listWorkspaces();
    setWorkspaces(list);
    const targetId = activeId && list.some((w) => w.id === activeId) ? activeId : list[0]?.id || '';
    if (targetId) {
      setActiveId(targetId);
      await loadWorkspaceDetail(targetId);
    }
  }, [activeId, loadWorkspaceDetail]);

  useEffect(() => {
    if (page === 'batch' && !detail) void refreshAll().catch(e => setStartupError(String(e)));
  }, [page, detail, refreshAll]);

  const handleCreateWorkspace = async () => {
    const name = window.prompt('请输入新工作区名称：', `材料处理 ${workspaces.length + 1}`);
    if (!name?.trim()) return;
    setStartupError('');
    try {
      const created = await api.createWorkspace(name.trim());
      setWorkspaces([created, ...workspaces]);
      setActiveId(created.id);
      await loadWorkspaceDetail(created.id);
      setStep('import');
    } catch (e) {
      setStartupError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRenameWorkspace = async () => {
    if (!detail) return;
    const nextName = window.prompt('修改当前工作区名称：', detail.workspace.name);
    if (!nextName?.trim() || nextName.trim() === detail.workspace.name) return;
    setStartupError('');
    try {
      await api.renameWorkspace(detail.workspace.id, nextName.trim());
      await loadWorkspaceDetail(detail.workspace.id);
    } catch (e) {
      setStartupError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDeleteWorkspace = async () => {
    if (!detail) return;
    const ok = window.confirm(
      `确定删除工作区「${detail.workspace.name}」吗？\n这会移除该工作区在本地 SQLite 中的分析记录与快照，不会影响您磁盘上的原始文件。独立测试集中的副本会保留。`,
    );
    if (!ok) return;
    setStartupError('');
    try {
      const res = await api.deleteWorkspace(detail.workspace.id);
      setWorkspaces(res.workspaces);
      const nextId = res.workspaces[0]?.id || '';
      if (nextId) {
        setActiveId(nextId);
        await loadWorkspaceDetail(nextId);
        setStep('import');
      }
    } catch (e) {
      setStartupError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="app-shell">
      <header className="desk-header">
        <div className="wordmark">
          <svg width="34" height="34" viewBox="0 0 36 36" aria-hidden="true">
            <path fill="currentColor" d="M3 8Q3 2 9 2H18A16 16 0 1 1 18 34H9Q3 34 3 28Z"/>
            <path d="m10 18 5 5 11-12" stroke="white" fill="none" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>DecisionDesk
        </div>
        <nav aria-label="主导航">
          {([['quick', '快速判断', Zap], ['library', '模板库', LayoutGrid], ['batch', '批量处理', Layers],
            ['history', '判断历史', History]] as const).map(([key, label, Icon]) =>
            <button key={key} aria-current={page === key ? 'page' : undefined} onClick={() => setPage(key)}>
              <Icon size={17}/>{label}
            </button>)}
        </nav>
        <button className="engine" onClick={() => setShowSettings(true)} aria-label="引擎设置">
          <span>
            {settings?.adapterMode === 'gemini'
              ? settings.model
              : settings?.adapterMode === 'local'
                ? `本地模型 · ${settings.localDecisionModel || 'local'}`
                : '本地模拟'}
          </span>
          <Settings size={18}/>
        </button>
      </header>
      {startupError && <p role="alert" className="card">本地服务加载失败，请刷新重试。{startupError}</p>}
      {settings && <Daily page={page} navigate={setPage} schemes={schemes} reload={reloadTemplates} settings={settings}
        refreshReviews={() => detail ? loadWorkspaceDetail(detail.workspace.id) : reloadTemplates()}/>}
      <div hidden={page !== 'batch'}>
        <div className="topbar-controls batch-controls">
          <select
            className="select"
            style={{ width: 'auto', minWidth: 180 }}
            value={activeId}
            onChange={async (e) => {
              setStartupError('');
              const nextId = e.target.value;
              setActiveId(nextId);
              try {
                await loadWorkspaceDetail(nextId);
              } catch (err) {
                setStartupError(err instanceof Error ? err.message : String(err));
              }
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
        </div>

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
                schemes={[...schemes, ...presets]}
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
                onRefresh={refreshBatch}
                onNext={() => setStep('review')}
              />
            )}

            {step === 'review' && (
              <StepReviewExport
                schemes={schemes}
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
      </div>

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
