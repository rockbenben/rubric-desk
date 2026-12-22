import type { AdapterMode, ModelId, ProcessingScheme } from './types.js';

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

export interface TestPlan {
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

export type TestEvent = { analyzing: number } | { report: HoldoutRun; revision: string; saved?: ProcessingScheme } | { result: TestResult } | { summary: TestSummary } | { error: string };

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
