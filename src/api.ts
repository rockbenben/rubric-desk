import type { QuickInput, QuickRecord } from '../shared/quick';
import type {
  AppSettings,
  BatchRunProgress,
  CloudFieldConfig,
  CloudPayloadPreview,
  DecisionResult,
  DecisionRule,
  HumanReview,
  MaterialItem,
  ParsePreviewResult,
  ProcessingScheme,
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
    throw new Error((data as { error?: string }).error || `请求失败 (${resp.status})`);
  }
  return data as T;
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
  getSettings: () => request<AppSettings & { hasApiKey: boolean; hasRefinerApiKey?: boolean }>('/api/settings'),
  saveSettings: (patch: Partial<AppSettings>) =>
    request<AppSettings & { hasApiKey: boolean; hasRefinerApiKey?: boolean }>('/api/settings', {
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
  importWebToolsSettings: (rawJson: unknown) =>
    request<{
      refinerMode: AppSettings['refinerMode'];
      refinerUrl: string;
      refinerApiKey: string;
      refinerModel: string;
      refinerProviderLabel: string;
    }>('/api/settings/import-web-tools', {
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
  ingest: (workspaceId: string, files: RawInputFile[], splitMode: SplitMode) =>
    request<{ detectedStructure: string; structureLabel: string; insertedCount: number }>(
      `/api/workspaces/${workspaceId}/ingest`,
      {
        method: 'POST',
        body: JSON.stringify({ files, splitMode }),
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
    request<{ summary: string; engineUsed?: string; domainScene?: string; needsCustomCategories?: boolean; rules: DecisionRule[] }>(`/api/workspaces/${workspaceId}/synthesize-rules`, {
      method: 'POST',
      body: JSON.stringify({ goal, applyNow }),
    }),
  addRuleExample: (ruleId: string, payload: { polarity: 'positive' | 'negative'; text: string; note?: string }) =>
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

  runTrial: (workspaceId: string, itemIds?: string[], sampleSize = 4) =>
    request<{ evaluatedItems: number; inputTokens: number; results: DecisionResult[] }>(
      `/api/workspaces/${workspaceId}/trial`,
      {
        method: 'POST',
        body: JSON.stringify({ itemIds, sampleSize }),
      },
    ),

  startBatch: (workspaceId: string, mode: BatchRunProgress['mode']) =>
    request<{ ok: boolean; state: BatchRunProgress }>(`/api/workspaces/${workspaceId}/batch/start`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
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

  listSchemes: () => request<{ schemes: ProcessingScheme[] }>('/api/schemes'),
  saveScheme: (scheme: Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>, editId?: string) =>
    request<ProcessingScheme>('/api/schemes', {
      method: 'POST',
      body: JSON.stringify({ ...scheme, editId }),
    }),
  deleteScheme: (id: string) => request<{ ok: boolean }>(`/api/schemes/${id}`, { method: 'DELETE' }),
};
