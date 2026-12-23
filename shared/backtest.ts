import type { AdapterMode, ModelId, ProcessingScheme, QuestionMinimum } from './types.js';

export interface SupplementPlan {
  revision: string;
  target: number;
  base: number;
  mode: AdapterMode;
  model: ModelId;
  gaps: Array<{ key: string; name: string; missing: number; added: number }>;
  materials: Array<{ preview: string; source: 'quick' | 'batch'; questions: string[] }>;
  size: number;
  total: number;
  attachments: number;
  local: number;
}

export type SupplementEvent = { completed: number; version: number } | { validated: true } | { error: string };

export interface TestCase {
  id: string;
  materialGroup?: string;
  question: string;
  expected: string;
  preview: string;
  createdAt: string;
  source: 'quick' | 'batch';
  attachments: number;
  originalMode: AdapterMode;
}

export function shuffleMaterials(samples: TestCase[], random = Math.random): string[] {
  const order = [...new Set(samples.map(s => s.materialGroup ?? s.id))];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

export function splitCount(size: number, percent: number) {
  if (size < 2 || !Number.isInteger(percent) || percent < 1 || percent > 99) return 0;
  return Math.max(1, Math.min(size - 1, Math.round(size * percent / 100)));
}

export interface HoldoutInfo {
  id: string;
  name: string;
  createdAt: string;
  templateId: string;
  templateName: string;
  size: number;
  materials?: number;
  poolSize?: number;
  purpose?: 'test' | 'validation';
}

export interface ExampleEffect {
  id: string;
  question: string;
  text: string;
  expected: string;
  covered: number;
  correct?: number;
  changes: Array<{ id: string; prediction: string }>;
  removed?: boolean;
}

export interface HoldoutRun {
  baselineFor?: string;
  rollback?: { batchId: string; removed: number; previouslyRemoved: number };
  batch?: { id: string; templateId: string; added: number; digest: string; effects?: ExampleEffect[]; undone?: boolean };
  at: string;
  model: ModelId;
  mode: AdapterMode;
  templateName: string;
  version: string;
  examples: number;
  correct: number;
  predictions: Record<string, string>;
}

export function negativeEffects(run: HoldoutRun) {
  return run.batch?.effects?.filter(e => !e.removed && e.covered > 0 &&
    e.correct !== undefined && e.correct > run.correct) ?? [];
}

export interface BestScore {
  at: string;
  version: string;
  correct: number;
  examples: number;
  stage: '加入前' | '加入后' | '撤销后' | '独立回测';
}

export interface TestPlan {
  best?: BestScore & { current: boolean; canUndo: boolean };
  holdout?: HoldoutInfo;
  runs?: HoldoutRun[];
  blocked?: string;
  revision: string;
  mode: AdapterMode;
  model: ModelId;
  examples: number;
  samples: TestCase[];
  skipped: { reserved?: number; incompatible: number; used: number; duplicate: number; unavailable: number };
  last?: TestSummary;
}

export interface TestResult {
  id: string;
  before?: string;
  after?: string;
  error?: string;
}

export interface TestSummary {
  at: string;
  mode: AdapterMode;
  model: ModelId;
  before: number;
  after: number;
  improved: number;
  regressed: number;
  paired: number;
  failed: number;
}

export type TestEvent = { analyzing: number } | { report: HoldoutRun; revision: string; saved?: ProcessingScheme; best?: TestPlan['best'] } | { result: TestResult } | { summary: TestSummary } | { error: string };

export function summarize(plan: TestPlan, results: TestResult[]): TestSummary {
  const summary: TestSummary = {
    at: new Date().toISOString(), mode: plan.mode, model: plan.model,
    before: 0, after: 0, improved: 0, regressed: 0, paired: 0, failed: 0,
  };
  const expected = new Map(plan.samples.map(s => [s.id, s.expected]));
  for (const result of results) {
    if (result.error || !result.before || !result.after) {
      summary.failed++;
      continue;
    }
    const answer = expected.get(result.id);
    const before = result.before === answer;
    const after = result.after === answer;
    summary.paired++;
    if (before) summary.before++;
    if (after) summary.after++;
    if (before && !after) summary.regressed++;
    if (!before && after) summary.improved++;
  }
  return summary;
}

export interface RankingMistake extends Pick<TestCase, 'id' | 'materialGroup' | 'question' | 'expected' | 'preview'> {
  setId: string;
  wrong: Record<number, string>;
}

export function mistakeKind(item: RankingMistake, base: number, target: number) {
  const before = item.wrong[base] !== undefined;
  const after = item.wrong[target] !== undefined;
  if (before) return after ? '共同错误' : '已纠正错误';
  return after ? '新增错误' : '其他版本出错';
}

export interface CriteriaChange {
  key: string;
  instructions: string;
  threshold?: number;
}

export interface CriteriaSuggestion extends CriteriaChange {
  name: string;
  original: string;
  originalThreshold?: number;
  findings: string[];
  count: number;
}

export interface CriteriaApproval {
  critical?: QuestionMinimum[];
  minimum?: number;
  confirmed: true;
  rankingAt?: string;
  changes: CriteriaChange[];
}

export interface ValidationScore {
  target?: number;
  at: string;
  setId: string;
  name: string;
  mode: AdapterMode;
  model: ModelId;
  base: number;
  size: number;
  before: number;
  after: number;
}

export interface VersionRanking {
  repair?: boolean;
  validation?: ValidationScore[];
  optimizedFrom?: number;
  optimizedTo?: number;
  mistakes?: RankingMistake[];
  at: string;
  rows: Array<{ number: number; correct: number; rank: number; bySet?: Record<string, number>; spread?: number; minimum?: number }>;
}

export interface RankingPlan {
  questions: Array<{ key: string; name: string; size: number; samples: number; minimum?: number; minSamples?: number }>;
  repair?: { excluded: number };
  revision: string;
  set: HoldoutInfo;
  sets: HoldoutInfo[];
  mode: AdapterMode;
  model: ModelId;
  attachments: number;
  local: number;
  blocked: Record<number, string>;
  last?: VersionRanking;
  validation: {
    sets: HoldoutInfo[];
    skipped: string[];
    size: number;
    attachments: number;
    local: number;
  };
  suggestions: CriteriaSuggestion[];
  head: number;
  active: number;
  minimum: number;
}

export type RankingEvent = { savedVersion: number } | { version: number; completed: number; setName?: string } | { ranking: VersionRanking } | { error: string };
