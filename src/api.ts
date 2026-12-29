import * as i18n from './i18n';
import type { LocalRuleSummary } from '../shared/i18n-core';
import type { SupplementPlan, SupplementEvent, ValidationScore, CriteriaApproval, HoldoutInfo, RankingPlan, RankingEvent, TestEvent, TestPlan } from '../shared/backtest';
import type { DailyReviews, PriorityReview, DeclineSettings, ExamplePool, TemplateStats } from '../shared/learning';
import type { QuickInput, QuickRecord } from '../shared/quick';
import type {
  AdapterMode,
  AppSettings,
  AppSettingsView,
  BatchRunProgress,
  CloudFieldConfig,
  CloudPayloadPreview,
  DecisionResult,
  DecisionRule,
  HumanReview,
  MaterialItem,
  ParsePreviewResult,
  ProcessingScheme,
  SchemeVersion,
  VersionDetail,
  RawInputFile,
  RawSourceRecord,
  RecommendedAction,
  SplitMode,
  WorkspaceSummary,
} from '../shared/types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw i18n.error((data as { error?: string }).error || i18n.message("请求失败 ({0})", resp.status));
  }
  return data as T;
}

async function readEvents<T extends TestEvent | RankingEvent | SupplementEvent>(response: Response, emit: (event: T) => void) {
  if (!response.ok || !response.body) {
    const data = await response.json().catch(() => ({})) as { error?: string };
    throw i18n.error(data.error || i18n.message("无法启动回测 ({0})。", response.status));
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw i18n.error(i18n.message("连接已中断，请重新回测。"));
    const lines = (pending + value).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      const event: T = JSON.parse(line);
      if ('error' in event) throw i18n.error(event.error);
      emit(event);
      if ('summary' in event || 'report' in event || 'ranking' in event || 'validated' in event) return;
    }
  }
}

export interface WorkspaceDetailResponse {
  workspace: WorkspaceSummary;
  rawSources: Array<Omit<RawSourceRecord, 'rawContent'> & { preview: string }>;
  items: MaterialItem[];
  rules: DecisionRule[];
  results: DecisionResult[];
  reviews: HumanReview[];
}

export const api = {
  judge: (input: QuickInput) => request<QuickRecord>('/api/quick', { method: 'POST', body: JSON.stringify(input) }),
  history: () => request<QuickRecord[]>('/api/quick'),
  getQuick: (id: string) => request<QuickRecord>(`/api/quick/${id}`),
  reviewQuick: (id: string, ruleId: string, verdict: string) =>
    request<QuickRecord>(`/api/quick/${id}`, { method: 'PATCH', body: JSON.stringify({ ruleId, verdict }) }),
  deleteQuick: (id: string) => request(`/api/quick/${id}`, { method: 'DELETE' }),
  getSettings: () => request<AppSettingsView>('/api/settings'),
  saveSettings: (patch: Partial<AppSettings>) =>
    request<AppSettingsView>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  testSettings: (body: Partial<AppSettings>) =>
    request<{
      ok: boolean;
      model: string;
      latencyMs: number;
      sampleNoul: number;
      sampleConfidence: number;
      note: string;
    }>('/api/settings/test', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  testRefiner: (body: Partial<AppSettings>) =>
    request<{ ok: boolean; engineUsed: string; latencyMs: number; note: string }>('/api/settings/test-refiner', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  importRefinerSettings: (rawJson: unknown) =>
    request<{
      refinerMode: AppSettings['refinerMode'];
      refinerProviderKey: string;
      refinerUrl: string;
      refinerApiKey: string;
      refinerModel: string;
      refinerProviderLabel: string;
    }>('/api/settings/import-refiner-config', {
      method: 'POST',
      body: JSON.stringify(rawJson),
    }),

  listWorkspaces: () => request<{ workspaces: WorkspaceSummary[] }>('/api/workspaces'),
  createWorkspace: (name: string, description = '') =>
    request<WorkspaceSummary>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name, description }),
    }),
  renameWorkspace: (id: string, name: string, description?: string) =>
    request<WorkspaceSummary>(`/api/workspaces/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name, ...(description !== undefined ? { description } : {}) }),
    }),
  deleteWorkspace: (id: string) =>
    request<{ ok: boolean; workspaces: WorkspaceSummary[] }>(`/api/workspaces/${id}`, {
      method: 'DELETE',
    }),
  getWorkspace: (id: string) => request<WorkspaceDetailResponse>(`/api/workspaces/${id}`),
  getRawSource: (workspaceId: string, rawId: string) =>
    request<RawSourceRecord>(`/api/workspaces/${workspaceId}/raw-sources/${rawId}`),
  updateCloudConfig: (id: string, config: CloudFieldConfig) =>
    request<WorkspaceSummary>(`/api/workspaces/${id}/cloud-config`, {
      method: 'PATCH',
      body: JSON.stringify(config),
    }),

  previewParse: (files: RawInputFile[], splitMode: SplitMode) =>
    request<ParsePreviewResult>('/api/parse/preview', {
      method: 'POST',
      body: JSON.stringify({ files, splitMode }),
    }),
  scanLocalPath: (localPath: string, splitMode: SplitMode = 'auto') =>
    request<{
      rootPath: string;
      files: RawInputFile[];
      skippedCount: number;
      truncated: boolean;
      preview: ParsePreviewResult;
    }>('/api/local/scan-path', {
      method: 'POST',
      body: JSON.stringify({ path: localPath, splitMode }),
    }),
  ingest: (workspaceId: string, files: RawInputFile[], splitMode: SplitMode, localPath?: string) =>
    request<{ detectedStructure: string; structureLabel: string; insertedCount: number }>(
      `/api/workspaces/${workspaceId}/ingest`,
      {
        method: 'POST',
        body: JSON.stringify(localPath ? { localPath, splitMode } : { files, splitMode }),
      },
    ),

  getRecommendations: (workspaceId: string) =>
    request<{ recommendations: RecommendedAction[] }>(`/api/workspaces/${workspaceId}/recommendations`),

  createRule: (
    workspaceId: string,
    rule: Omit<DecisionRule, 'id' | 'workspaceId' | 'version' | 'createdAt' | 'updatedAt'>,
  ) =>
    request<DecisionRule>(`/api/workspaces/${workspaceId}/rules`, {
      method: 'POST',
      body: JSON.stringify(rule),
    }),
  updateRule: (ruleId: string, patch: Partial<DecisionRule>) =>
    request<DecisionRule>(`/api/rules/${ruleId}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  deleteRule: (ruleId: string) => request<{ ok: boolean }>(`/api/rules/${ruleId}`, { method: 'DELETE' }),
  synthesizeRules: (workspaceId: string, goal: string, applyNow = true) =>
    request<{ summary: string; localSummary?: LocalRuleSummary; externalFailure?: string; engineUsed?: string; domainScene?: string; needsCustomCategories?: boolean; rules: DecisionRule[] }>(`/api/workspaces/${workspaceId}/synthesize-rules`, {
      method: 'POST',
      body: JSON.stringify({ goal, applyNow }),
    }),
  addRuleExample: (ruleId: string, payload: { sourceItemId?: string; polarity: 'positive' | 'negative'; text: string; note?: string }) =>
    request<DecisionRule>(`/api/rules/${ruleId}/examples`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  bulkApproveReviews: (workspaceId: string, minConfidence?: number, itemIds?: string[]) =>
    request<{ approvedCount: number }>(`/api/workspaces/${workspaceId}/reviews/bulk-approve`, {
      method: 'POST',
      body: JSON.stringify({ minConfidence, itemIds }),
    }),

  applyScheme: (
    workspaceId: string,
    scheme: Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'> & { replaceExisting?: boolean },
  ) =>
    request<{ rules: DecisionRule[] }>(`/api/workspaces/${workspaceId}/apply-scheme`, {
      method: 'POST',
      body: JSON.stringify(scheme),
    }),

  getPayloadPreview: (workspaceId: string, itemId?: string) =>
    request<{ preview: CloudPayloadPreview | null }>(
      `/api/workspaces/${workspaceId}/payload-preview${itemId ? `?itemId=${encodeURIComponent(itemId)}` : ''}`,
    ),

  runTrial: (workspaceId: string, adapterMode: AdapterMode, sampleSize = 4, itemIds?: string[]) =>
    request<{ evaluatedItems: number; inputTokens: number; results: DecisionResult[] }>(
      `/api/workspaces/${workspaceId}/trial`,
      {
        method: 'POST',
        body: JSON.stringify({ itemIds, sampleSize, adapterMode }),
      },
    ),

  startBatch: (workspaceId: string, mode: BatchRunProgress['mode'], adapterMode: AdapterMode) =>
    request<{ ok: boolean; state: BatchRunProgress }>(`/api/workspaces/${workspaceId}/batch/start`, {
      method: 'POST',
      body: JSON.stringify({ mode, adapterMode }),
    }),
  pauseBatch: () => request<{ ok: boolean; state: BatchRunProgress }>('/api/batch/pause', { method: 'POST' }),
  resumeBatch: () => request<{ ok: boolean; state: BatchRunProgress }>('/api/batch/resume', { method: 'POST' }),
  stopBatch: () => request<{ ok: boolean; state: BatchRunProgress }>('/api/batch/stop', { method: 'POST' }),

  saveReview: (
    workspaceId: string,
    payload: {
      itemId: string;
      ruleId: string;
      overrideVerdict: string;
      status: HumanReview['status'];
      note: string;
    },
  ) =>
    request<HumanReview>(`/api/workspaces/${workspaceId}/reviews`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  exportWorkspace: async (
    workspaceId: string,
    format: 'xlsx' | 'csv' | 'json' | 'md',
    itemIds?: string[],
  ): Promise<{ blob: Blob; filename: string }> => {
    const resp = await fetch(`/api/workspaces/${workspaceId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format, locale: i18n.getLocale(), ...(itemIds !== undefined ? { itemIds } : {}) }),
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({})) as { error?: string };
      throw i18n.error(data.error || i18n.message("导出失败 ({0})", resp.status));
    }
    const disposition = resp.headers.get('Content-Disposition') || '';
    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const plainMatch = disposition.match(/filename="([^"]+)"/i);
    let filename = `rubric-desk.${format}`;
    if (utf8Match) {
      try {
        filename = decodeURIComponent(utf8Match[1]);
      } catch {
        filename = plainMatch?.[1] || filename;
      }
    } else if (plainMatch) {
      filename = plainMatch[1];
    }
    return { blob: await resp.blob(), filename };
  },

  backtestPlan: (id: string, query = '') => request<TestPlan>(`/api/backtests/${id}${query}`),
  examplePool: (id: string) => request<ExamplePool>(`/api/backtests/${id}/examples`),
  addExamples: (id: string, revision: string, ids: string[]) =>
    request<{ template: ProcessingScheme; added: number }>(`/api/backtests/${id}/examples`, {
      method: 'POST', body: JSON.stringify({ revision, ids }),
    }),
  restoreBest: (id: string, setId: string, revision: string, undo: boolean) =>
    request<ProcessingScheme>(`/api/backtests/${id}/sets/${setId}/restore`, {
      method: 'POST', body: JSON.stringify({ revision, undo }),
    }),
  undoExamples: (id: string, setId: string, batchId: string, exampleId?: string) =>
    request<ProcessingScheme>(`/api/backtests/${id}/sets/${setId}/undo`, {
      method: 'POST', body: JSON.stringify({ batchId, exampleId }),
    }),
  holdouts: (id: string) => request<HoldoutInfo[]>(`/api/backtests/${id}/sets`),
  validationScores: (id: string, setId: string) =>
    request<ValidationScore[]>(`/api/backtests/${id}/sets/${setId}/validation`),
  createHoldout: (id: string, revision: string, ids: string[], name: string, purpose: HoldoutInfo['purpose'] = 'test') =>
    request<HoldoutInfo>(`/api/backtests/${id}/sets`, { method: 'POST', body: JSON.stringify({ revision, ids, name, purpose }) }),
  deleteHoldout: (id: string, setId: string) =>
    request(`/api/backtests/${id}/sets/${setId}`, { method: 'DELETE' }),
  runBacktest: async (id: string, plan: TestPlan, ids: string[], signal: AbortSignal, emit: (event: TestEvent) => void,
    batch?: { ids: string[]; revision: string; analyze: boolean },
    removeNegative?: { batchId: string; digest: string }) => {
    const response = await fetch(`/api/backtests/${id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ ids, batch, removeNegative, setId: plan.holdout?.id, revision: plan.revision, confirmCloud: plan.mode === 'gemini' }),
    });
    await readEvents(response, emit);
  },
  priority: (id: string, item?: string) =>
    request<PriorityReview>(`/api/backtests/${id}/priority` + (item ? '?item=' + encodeURIComponent(item) : '')),
  reviewPriority: (id: string, item: string, revision: string, choices: Array<{ id: string; value: string }>) =>
    request<{ saved: number }>(`/api/backtests/${id}/priority`, {
      method: 'POST', body: JSON.stringify({ item, revision, choices }),
    }),
  supplementPlan: (id: string) => request<SupplementPlan>(`/api/backtests/${id}/supplement`),
  supplement: async (id: string, plan: SupplementPlan, signal: AbortSignal, emit: (event: SupplementEvent) => void) => {
    const response = await fetch(`/api/backtests/${id}/supplement`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ confirmed: true, revision: plan.revision, confirmCloud: plan.mode === 'gemini' }),
    });
    await readEvents(response, emit);
  },
  repairPlan: (id: string) => request<RankingPlan>(`/api/backtests/${id}/repair`),
  rankingPlan: (id: string, ids: string[]) => request<RankingPlan>(`/api/backtests/${id}/sets/${ids.join(',')}/versions`),
  rankVersions: async (id: string, plan: RankingPlan, numbers: number[], signal: AbortSignal,
    emit: (event: RankingEvent) => void, approval?: CriteriaApproval) => {
    const path = plan.repair ? 'repair' : `sets/${plan.sets.map(s => s.id).join(',')}/versions`;
    const response = await fetch(`/api/backtests/${id}/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ numbers, approval, revision: plan.revision, confirmCloud: plan.mode === 'gemini' }),
    });
    await readEvents(response, emit);
  },
  saveWarning: (id: string, minimum: number, minSamples: number, decline: DeclineSettings) =>
    request<{ minimum: number; minSamples: number; decline: DeclineSettings }>(`/api/schemes/${id}/warning`, {
      method: 'PUT', body: JSON.stringify({ minimum, minSamples, decline }),
    }),
  setDailyLimit: (limit: number) => request<{ limit: number }>('/api/daily-reviews', {
    method: 'PUT', body: JSON.stringify({ limit }),
  }),
  dashboard: (id?: string) => request<{ stats: TemplateStats; daily: DailyReviews }>('/api/template-stats?daily=1' +
    (id ? '&analysis=' + encodeURIComponent(id) : '')),
  versions: (id: string) => request<SchemeVersion[]>(`/api/schemes/${id}/versions`),
  versionDetail: (id: string, number: number) => request<VersionDetail>(`/api/schemes/${id}/versions/${number}`),
  publishVersion: (id: string, number: number) =>
    request<{ number: number }>(`/api/schemes/${id}/versions/${number}/publish`, {
      method: 'POST', body: JSON.stringify({ confirmed: true }),
    }),
  restoreVersion: (id: string, number: number, head: number, rollbackFrom?: number) =>
    request<ProcessingScheme>(`/api/schemes/${id}/versions/${number}/restore`, {
      method: 'POST', body: JSON.stringify({ head, rollbackFrom }),
    }),
  listSchemes: () => request<{ schemes: ProcessingScheme[] }>('/api/schemes'),
  saveScheme: (scheme: Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>, editId?: string) =>
    request<ProcessingScheme>('/api/schemes', {
      method: 'POST',
      body: JSON.stringify({ ...scheme, editId }),
    }),
  deleteScheme: (id: string) => request<{ ok: boolean }>(`/api/schemes/${id}`, { method: 'DELETE' }),
};
