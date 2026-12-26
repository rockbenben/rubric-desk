import { confirmAction } from './confirmAction';
import { Layers, LayoutGrid, Settings, History, Upload, Zap } from 'lucide-react';
import { Daily, type Page } from './components/Daily';
import { presets } from '../shared/quick';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppSettingsView,
  ProcessingScheme,
  RecommendedAction,
  WorkspaceSummary,
} from '../shared/types';
import { api, type WorkspaceDetailResponse } from './api';
import {
  captureDataTransfer,
  hasDraggedFiles,
  isInteractiveDialogOpen,
  markDropEventHandled,
  resolveSingleDropRoute,
  type PendingBatchDrop,
  type PendingQuickDrop,
} from './fileDrop';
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
  const [windowDragging, setWindowDragging] = useState(false);
  const [pendingQuickDrop, setPendingQuickDrop] = useState<PendingQuickDrop | null>(null);
  const [pendingBatchDrop, setPendingBatchDrop] = useState<PendingBatchDrop | null>(null);
  const pageRef = useRef<Page>(page);
  const dragDepthRef = useRef(0);
  const dropSeqRef = useRef(0);
  const workspaceReqRef = useRef(0);

  useEffect(() => {
    pageRef.current = page;
  }, [page]);

  const handleConsumeQuickDrop = useCallback(
    (id: number) => setPendingQuickDrop((prev) => (prev?.id === id ? null : prev)),
    [],
  );
  const handleConsumeBatchDrop = useCallback(
    (id: number) => setPendingBatchDrop((prev) => (prev?.id === id ? null : prev)),
    [],
  );

  const handleFileDrop = useCallback(async (event: DragEvent) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setWindowDragging(false);
    if (!markDropEventHandled(event)) return;
    if (isInteractiveDialogOpen() || !event.dataTransfer) return;

    const captured = captureDataTransfer(event.dataTransfer);
    if (captured.entries.length === 0 && captured.files.length === 0) return;

    const id = ++dropSeqRef.current;
    if (pageRef.current === 'batch') {
      setStep('import');
      setPendingBatchDrop({ id, captured, autoSwitched: false });
      return;
    }

    if (captured.hasDirectory || captured.files.length > 1 || captured.entries.length > 1) {
      setPage('batch');
      setStep('import');
      setPendingBatchDrop({ id, captured, autoSwitched: true });
      return;
    }

    let singleFile = captured.files[0];
    if (!singleFile && captured.entries.length === 1 && captured.entries[0].isFile) {
      try {
        singleFile = await new Promise<File>((resolve, reject) =>
          (captured.entries[0] as FileSystemFileEntry).file(resolve, reject),
        );
      } catch {
        setPage('quick');
        setPendingQuickDrop({
          id,
          error: '无法读取该文件（可能被占用或缺少读取权限）。',
        });
        return;
      }
    }

    if (!singleFile) {
      setPage('batch');
      setStep('import');
      setPendingBatchDrop({ id, captured, autoSwitched: true });
      return;
    }

    const route = await resolveSingleDropRoute(singleFile);
    if (route.target === 'quick') {
      setPage('quick');
      setPendingQuickDrop({ id, file: singleFile });
      return;
    }
    if (route.target === 'batch') {
      setPage('batch');
      setStep('import');
      setPendingBatchDrop({ id, captured, autoSwitched: true });
      return;
    }
    setPage('quick');
    setPendingQuickDrop({ id, error: route.message });
  }, []);

  useEffect(() => {
    const onDragEnter = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      if (!isInteractiveDialogOpen()) {
        setWindowDragging(true);
      }
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      const blocked = isInteractiveDialogOpen();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = blocked ? 'none' : 'copy';
      }
      setWindowDragging(!blocked);
    };
    const onDragLeave = (e: DragEvent) => {
      if (dragDepthRef.current <= 0) return;
      if (!e.relatedTarget) {
        dragDepthRef.current = 0;
        setWindowDragging(false);
        return;
      }
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setWindowDragging(false);
      }
    };
    const onDrop = (e: DragEvent) => {
      void handleFileDrop(e);
    };
    const resetDrag = () => {
      dragDepthRef.current = 0;
      setWindowDragging(false);
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragend', resetDrag);
    window.addEventListener('blur', resetDrag);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragend', resetDrag);
      window.removeEventListener('blur', resetDrag);
    };
  }, [handleFileDrop]);

  const loadWorkspaceDetail = useCallback(async (wsId: string) => {
    const reqId = ++workspaceReqRef.current;
    const [d, rec, sch, wsList] = await Promise.all([
      api.getWorkspace(wsId),
      api.getRecommendations(wsId),
      api.listSchemes(),
      api.listWorkspaces(),
    ]);
    if (reqId !== workspaceReqRef.current) return;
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
    const ok = await confirmAction(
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
            <rect x="2" y="2" width="32" height="32" rx="9" fill="currentColor"/>
            <rect x="6.5" y="10.5" width="9.5" height="2.8" rx="1.4" fill="white"/>
            <rect x="6.5" y="16.6" width="6.5" height="2.8" rx="1.4" fill="white" opacity="0.72"/>
            <rect x="6.5" y="22.7" width="8" height="2.8" rx="1.4" fill="white" opacity="0.72"/>
            <circle cx="23" cy="18.5" r="6.8" fill="white"/>
            <path d="M19.8 18.7 22 20.9 26.3 16.3" stroke="currentColor" fill="none" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>RubricDesk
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
        pendingDrop={pendingQuickDrop}
        onConsumeDrop={handleConsumeQuickDrop}
        onDropNative={handleFileDrop}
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
                key={detail.workspace.id}
                workspaceId={detail.workspace.id}
                existingItems={detail.items}
                rawSources={detail.rawSources}
                pendingDrop={pendingBatchDrop}
                onConsumeDrop={handleConsumeBatchDrop}
                onDropNative={handleFileDrop}
                onIngested={() => loadWorkspaceDetail(detail.workspace.id)}
                onNext={() => setStep('rules')}
              />
            )}

            {step === 'rules' && (
              <StepRules
                key={detail.workspace.id}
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
                key={detail.workspace.id + settings?.adapterMode}
                workspaceId={detail.workspace.id}
                cloudConfig={detail.workspace.cloudConfig}
                items={detail.items}
                rules={detail.rules}
                results={detail.results}
                lowConfidenceThreshold={settings?.lowConfidenceThreshold ?? 0.75}
                onUpdated={() => loadWorkspaceDetail(detail.workspace.id)}
                onNext={() => setStep('batch')}
              />
            )}

            {step === 'batch' && settings && (
              <StepBatchRun
                key={detail.workspace.id}
                workspaceId={detail.workspace.id}
                cloudConfig={detail.workspace.cloudConfig}
                onConfigure={() => setStep('trial')}
                adapterMode={settings.adapterMode}
                items={detail.items}
                onRefresh={refreshBatch}
                onNext={() => setStep('review')}
              />
            )}

            {step === 'review' && (
              <StepReviewExport
                key={detail.workspace.id}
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

      {windowDragging && (
        <div className="window-drop-overlay" aria-hidden="true">
          <div className="window-drop-card">
            <Upload size={28} />
            <strong>{page === 'batch' ? '松开即可导入文件或文件夹' : '松开即可直接拖入文件'}</strong>
            <span>
              {page === 'batch'
                ? '支持多文件、文件夹、DOCX / XLSX / ODS / PDF / 字幕 / 文本与图片，将在批量处理中自动整理'
                : '单张图片或纯文本将直接进入快速判断；字幕文件、多文件、文件夹或 PDF / Office 将自动转入批量处理'}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
