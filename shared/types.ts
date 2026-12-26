export type SourceKind = 'file' | 'folder_entry' | 'paste';

export type DetectedStructure =
  | 'csv_table'
  | 'json_records'
  | 'subtitle_entries'
  | 'chat_log'
  | 'markdown_sections'
  | 'freeform_paragraphs'
  | 'folder_collection'
  | 'single_document';

export type SplitMode =
  | 'auto'
  | 'long_text'
  | 'table_row'
  | 'json_record'
  | 'subtitle_cue'
  | 'chat_turn'
  | 'heading'
  | 'paragraph'
  | 'line'
  | 'whole_document';

export type QuestionType = 'noul' | 'choice' | 'score';

export type ModelId = string;

export type AdapterMode = 'gemini' | 'local' | 'mock';

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mime_type: string }
  | { type: 'document'; data: string; mime_type: string };

export interface RawInputFile {
  name: string;
  relativePath?: string;
  mimeType?: string;
  content: string;
  base64Data?: string;
  size?: number;
  kind?: SourceKind;
}

export interface AttachmentMeta {
  kind: 'image' | 'pdf' | 'audio' | 'binary';
  name: string;
  mimeType: string;
  size: number;
  base64Data?: string;
}

export interface RawSourceRecord {
  id: string;
  workspaceId: string;
  kind: SourceKind;
  name: string;
  relativePath: string;
  mimeType: string;
  byteSize: number;
  rawContent: string;
  contentHash: string;
  createdAt: string;
}

export interface MaterialItem {
  id: string;
  workspaceId: string;
  rawSourceId: string;
  sourceKind: SourceKind;
  sourcePath: string;
  mimeType: string;
  title: string;
  primaryText: string;
  fields: Record<string, string>;
  attachments: AttachmentMeta[];
  contentHash: string;
  itemOrder: number;
  status: 'pending' | 'done' | 'failed' | 'blocked';
  lastError: string;
  createdAt: string;
}

export interface ParsePreviewResult {
  detectedStructure: DetectedStructure;
  structureLabel: string;
  confidenceNote: string;
  recommendedSplitMode: SplitMode;
  appliedSplitMode: SplitMode;
  availableSplitModes: Array<{ value: SplitMode; label: string }>;
  detectedFields: string[];
  totalItems: number;
  items: Array<{
    sourceKind: SourceKind;
    sourcePath: string;
    mimeType: string;
    title: string;
    primaryText: string;
    fields: Record<string, string>;
    attachments: AttachmentMeta[];
  }>;
}

export interface RuleExample {
  id: string;
  polarity: 'positive' | 'negative';
  expected?: string;
  sourceId?: string;
  sourceItemId?: string;
  sourceTemplateId?: string;
  text: string;
  note?: string;
}

export interface NoulCriteria {
  true_description: string;
  false_description: string;
}

export interface DecisionRule {
  templateSource?: { id: string; key: string; version?: number };
  id: string;
  workspaceId: string;
  key: string; // strict ASCII ^[A-Za-z0-9_-]{1,64}$
  name: string;
  questionType: QuestionType;
  instructions: string;
  noulCriteria?: NoulCriteria;
  noulThreshold?: number; // default 0.5
  choiceCriteria?: Record<string, string>;
  scoreCriteria?: string[];
  examples: RuleExample[];
  enabled: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionResult {
  id: string;
  workspaceId: string;
  itemId: string;
  ruleId: string;
  ruleVersion: number;
  inputSignature?: string;
  questionType: QuestionType;
  noulProb?: number;
  choiceValue?: string;
  scoreValue?: number;
  normalizedScore?: number;
  confidence: number;
  probabilities?: Record<string, number>;
  legend?: Record<string, string>;
  verdictLabel: string;
  model: string;
  inputTokens: number;
  isTrial: boolean;
  createdAt: string;
}

export interface HumanReview {
  automatic?: boolean;
  id: string;
  workspaceId: string;
  itemId: string;
  ruleId: string;
  overrideVerdict: string;
  status: 'approved' | 'overridden' | 'flagged';
  note: string;
  updatedAt: string;
}

export interface ProcessingScheme {
  id: string;
  name: string;
  description: string;
  category: string;
  selectedFields: string[];
  rules: Array<Omit<DecisionRule, 'id' | 'workspaceId' | 'version' | 'createdAt' | 'updatedAt'>>;
  createdAt: string;
  updatedAt: string;
}

export interface RecommendedAction {
  id: string;
  title: string;
  reason: string;
  badge: string;
  scheme: Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>;
}

export interface PiiRedactionConfig {
  maskPhone: boolean;
  maskEmail: boolean;
  maskIdCard: boolean;
}

export interface CloudFieldConfig {
  includeTitle: boolean;
  includePrimaryText: boolean;
  includeAttachments?: boolean;
  selectedFields: string[];
  maxTextChars: number;
  piiRedaction?: PiiRedactionConfig;
}

export interface CloudPayloadPreview {
  itemId: string;
  itemTitle: string;
  model: ModelId;
  adapterMode: AdapterMode;
  sentFieldNames: string[];
  localOnlyFieldNames: string[];
  sentAttachments: Array<{ name: string; kind: string; mimeType: string; size: number }>;
  redactionSummary: {
    phoneCount: number;
    emailCount: number;
    idCardCount: number;
    totalMasked: number;
  };
  payloadText: string;
  estimatedInputTokens: number;
  questionCount: number;
}

export type RuleRefinerMode = 'd2_only' | 'openai_compat' | 'gemini_generate';

export interface RefinerProviderConfig {
  url?: string;
  apiKey?: string;
  model?: string;
  label?: string;
}

export interface RefinerProviderConfigView extends RefinerProviderConfig {
  hasApiKey?: boolean;
}

export interface AppSettings {
  geminiApiKey: string;
  model: ModelId;
  adapterMode: AdapterMode;
  localDecisionUrl?: string;
  localDecisionModel?: string;
  localDecisionApiKey?: string;
  rpm: number;
  tpm: number;
  rpd: number;
  concurrency: number;
  lowConfidenceThreshold: number;
  refinerMode?: RuleRefinerMode;
  refinerProviderKey?: string;
  refinerUrl?: string;
  refinerApiKey?: string;
  refinerModel?: string;
  refinerProviderLabel?: string;
  refinerProviderConfigs?: Record<string, RefinerProviderConfig>;
}

export interface AppSettingsView extends Omit<AppSettings, 'refinerProviderConfigs'> {
  hasApiKey: boolean;
  hasLocalDecisionApiKey?: boolean;
  hasRefinerApiKey?: boolean;
  refinerProviderConfigs?: Record<string, RefinerProviderConfigView>;
}

export interface UsageSnapshot {
  quotaDay: string;
  todayRequests: number;
  todayInputTokens: number;
  totalRequests: number;
  totalInputTokens: number;
  rpmUsed: number;
  rpmLimit: number;
  tpmUsed: number;
  tpmLimit: number;
  rpdUsed: number;
  rpdLimit: number;
}

export interface BatchRunProgress {
  workspaceId?: string;
  status: 'idle' | 'running' | 'paused' | 'stopping';
  mode: 'incremental' | 'force' | 'retry_failed';
  total: number;
  done: number;
  skipped: number;
  failed: number;
  blocked: number;
  inputTokens: number;
  currentItemTitle: string;
  quotaWait: string;
  stopReason?: string;
  startedAt: string;
  usage: UsageSnapshot;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  description: string;
  detectedStructure: DetectedStructure | null;
  cloudConfig: CloudFieldConfig;
  itemCount: number;
  ruleCount: number;
  doneCount: number;
  failedCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface QuestionMinimum {
  minSamples?: number;
  key: string;
  minimum: number;
}

export interface QuestionReview extends QuestionMinimum {
  samples?: number;
  name: string;
  size: number;
  before?: number;
  after?: number;
}

export interface ReleaseReview {
  before?: number;
  critical?: QuestionReview[];
  repair?: boolean;
  base: number;
  minimum: number;
  mode: AdapterMode;
  model: ModelId;
  sets: string[];
  published?: string;
  blocked?: string;
  correct?: number;
  size?: number;
}

export interface SchemeVersion {
  review?: ReleaseReview;
  number: number;
  at: string;
  reason: string;
  examples: number;
}

export interface VersionScore {
  setId: string;
  setName: string;
  mode: AdapterMode;
  model: ModelId;
  at: string;
  correct: number;
  size: number;
}

export interface VersionDetail {
  template: ProcessingScheme;
  scores: VersionScore[];
}
