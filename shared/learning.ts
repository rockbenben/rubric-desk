import type { Rule } from './quick.js';
import type { ContentBlock, DecisionResult, DecisionRule, HumanReview, ProcessingScheme, RuleExample } from './types.js';

export function answers(rule: Rule): string[] {
  if (rule.questionType === 'noul') return ['是', '否'];
  if (rule.questionType === 'choice') return Object.keys(rule.choiceCriteria ?? {});
  return Array.from({ length: rule.scoreCriteria?.length || 4 }, (_, i) => String(i));
}

export function prediction(rule: Rule, result: Pick<DecisionResult, 'scoreValue' | 'choiceValue' | 'noulProb'>): string {
  if (rule.questionType === 'score') return String(Math.round(result.scoreValue ?? NaN));
  if (rule.questionType === 'choice') return result.choiceValue ?? '';
  return (result.noulProb ?? 0) >= (rule.noulThreshold ?? 0.5) ? '是' : '否';
}

// Older confirmations saved the entire rendered label, including the model probability.
export function reviewedAnswer(rule: Rule, result: DecisionResult, raw?: string): string | undefined {
  if (!raw) return;
  const value = raw === result.verdictLabel ? prediction(rule, result) : raw.trim();
  return answers(rule).includes(value) ? value : undefined;
}

export function effectiveVerdict(rule: DecisionRule, result: DecisionResult, review?: HumanReview) {
  const override = review?.status === 'overridden' && review.overrideVerdict.trim();
  if (rule.questionType !== 'score') {
    return { label: override || prediction(rule, result) || result.verdictLabel, score: undefined };
  }
  if (override) {
    const value = Number(override);
    const valid = value >= 0 && value <= answers(rule).length - 1 &&
      (!rule.templateSource || Number.isInteger(value));
    return { label: override, score: valid ? value : undefined };
  }
  if (!rule.templateSource) return { label: result.verdictLabel, score: result.scoreValue };
  const label = prediction(rule, result);
  return { label, score: Number(label) };
}

export function exampleLabel(ex: RuleExample) {
  return ex.expected !== undefined ? '期望答案 · ' + ex.expected : ex.polarity === 'positive' ? '正例' : '反例';
}

export function criteria(rule: Rule) {
  const scale = rule.questionType === 'noul' ? [rule.noulThreshold ?? 0.5, rule.noulCriteria] :
    rule.questionType === 'score' ? rule.scoreCriteria : rule.choiceCriteria;
  return JSON.stringify([rule.questionType, rule.instructions.trim(), scale]);
}

export function exampleDestination(
  schemes: ProcessingScheme[], sourceId: string, templateId: string | undefined, rule: Rule, expected: string,
) {
  const compatible = (candidate: Rule) => candidate.key === rule.key &&
    criteria(candidate) === criteria(rule) &&
    answers(candidate).includes(expected);
  const candidates = schemes.filter(t => t.rules.some(compatible));
  const target = candidates.find(t => t.id === templateId) ??
    candidates.find(t => t.rules.some(r => r.examples.some(ex => ex.sourceId === sourceId))) ??
    candidates.find(t => templateId && t.rules.some(r => r.templateSource?.id === templateId || r.examples.some(ex => ex.sourceTemplateId === templateId)));
  return { target, compatible };
}

export function addExample(rule: Rule, example: RuleExample): Rule {
  if (!example.expected || !answers(rule).includes(example.expected)) throw new Error('答案与模板不匹配，请检查题型和选项。');
  if (!example.text.trim()) throw new Error('请填写示例内容。');
  const others = rule.examples.filter(e => !example.sourceId || e.sourceId !== example.sourceId);
  if (others.some(e => e.text.trim() === example.text.trim())) {
    throw new Error('这个问题已有相同材料，请先在模板中检查已有示例。');
  }
  return { ...rule, examples: [...others, example] };
}

export interface Counts {
  total: number;
  reviewed: number;
  correct: number;
  invalid: number;
}

export interface ReleasePerformance {
  number: number;
  quick: Counts;
  batch: Counts;
  actual: Counts;
}

export interface ReviewCount {
  correct: number;
  reviewed: number;
}

export interface AccuracyTrend {
  current: ReviewCount;
  previous: ReviewCount;
  points: Array<ReviewCount & { label: string }>;
}

export interface DeclineSettings {
  points: number;
  minSamples: number;
}

export interface ReviewMistake {
  question: string;
  material: string;
  expected: string;
  predicted: string;
  preview: string;
  time: number;
}

export interface ErrorGroup {
  ruleKey?: string;
  label: string;
  previous: { errors: number; reviewed: number };
  current: { errors: number; reviewed: number };
  contribution: number;
  advice: string[];
  mistakes: number[];
}

export interface DeclineAnalysis {
  questions: ErrorGroup[];
  materials: ErrorGroup[];
  directions: ErrorGroup[];
  mistakes: ReviewMistake[];
  recentErrors: number;
}

export interface ReviewContribution {
  days: 7 | 30;
  quick: number;
  batch: number;
  daily: number;
  samples: number;
  closed: number;
  passed: number;
  simulated: number;
}

export interface DailyReviews {
  contributions: ReviewContribution[];
  date: string;
  limit: number;
  completed: number;
  tasks: Array<{ templateId: string; target: number; item: string; results: string[] }>;
  forecast: Array<{ templateId: string; name: string; needed: number; added: number }>;
}

export interface PriorityReview {
  target: number;
  questions: ValidationProgress['questions'];
  blocked?: string;
  list: Array<{ id: string; source: 'quick' | 'batch'; preview: string; coverage: number }>;
  selected?: {
    id: string;
    revision: string;
    input: string | ContentBlock[];
    questions: Array<{ id: string; name: string; instructions: string; needed: number;
      predicted: string; options: Array<{ value: string; label: string }> }>;
  };
}

export interface ValidationProgress {
  priority?: { count: number; coverage: number };
  questions: Array<{ key: string; name: string; missing: number; available: number }>;
  blocked?: string;
}

export interface ReleaseMonitor {
  validationProgress?: ValidationProgress;
  analysis?: DeclineAnalysis;
  decline: DeclineSettings & { warning: boolean; drop?: number };
  minSamples: number;
  trends: Record<'week' | 'month' | 'hundred', AccuracyTrend>;
  undated: number;
  minimum: number;
  head: number;
  versions: ReleasePerformance[];
  warning: boolean;
}

export type TemplateStats = Record<string, { gemini: Counts; local?: Counts; mock: Counts; monitor?: ReleaseMonitor }>;

export const emptyCounts = (): Counts => ({ total: 0, reviewed: 0, correct: 0, invalid: 0 });

export function countAnswer(counts: Counts, rule: Rule, result: DecisionResult, raw?: string) {
  counts.total++;
  if (!raw) return;
  const expected = reviewedAnswer(rule, result, raw);
  const predicted = prediction(rule, result);
  if (!expected || !answers(rule).includes(predicted)) {
    counts.invalid++;
    return;
  }
  counts.reviewed++;
  if (expected === predicted) counts.correct++;
  return expected === predicted;
}

export interface ExamplePool {
  revision: string;
  destination: string;
  create: boolean;
  samples: Array<{ id: string; question: string; text: string; expected: string; source: 'quick' | 'batch' }>;
  skipped: { reserved: number; duplicate: number; conflict: number; unavailable: number };
}
