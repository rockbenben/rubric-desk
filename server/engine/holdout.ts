import type { HoldoutInfo, HoldoutRun, TestCase, TestPlan, TestResult } from '../../shared/backtest.js';
import type { ProcessingScheme, RuleExample } from '../../shared/types.js';
import { presets, type Rule } from '../../shared/quick.js';
import { answers } from '../../shared/learning.js';
import { sha256, type WorkbenchDB } from '../db.js';
import { resolveDecisionModel } from '../adapters/registry.js';
import { canonical, personal, type Pair } from './backtestPlan.js';

export interface FrozenCase {
  sample: TestCase;
  input: Pair['input'];
  guards: string[];
  key: string;
  scale: string;
}

function scale(rule: Rule) {
  // Instructions and thresholds may change. A new label space needs a new test set.
  return JSON.stringify([rule.questionType, rule.questionType === 'score' ? rule.scoreCriteria : answers(rule).sort()]);
}

export function freeze({ sample, input, guards, rule }: Pair): FrozenCase {
  return { sample, input, guards, key: rule.key, scale: scale(rule) };
}

export function conflicts(guards: Set<string>, examples: RuleExample[]) {
  return examples.some(e => (e?.sourceItemId && guards.has(e.sourceItemId)) || (e?.sourceId && guards.has(e.sourceId)) ||
    (typeof e?.text === 'string' && guards.has(sha256(canonical(e.text)))));
}

export const reservedMessage = '该材料已留作独立测试，不能用作示例。请换一条材料。';

export function holdoutRevision(id: string, template: ProcessingScheme,
  engine: Pick<TestPlan, 'mode' | 'model'>, count: number) {
  return sha256(JSON.stringify([id, template, engine.mode, engine.model, count]));
}

export function matchCases(template: ProcessingScheme, info: HoldoutInfo, cases: FrozenCase[],
  guards = new Set(cases.flatMap(c => c.guards))) {
  const pairs: Pair[] = [];
  let blocked: string | undefined;
  const active = template.rules.filter(r => r.enabled);
  if (info.templateId !== template.id && !presets.some(t => t.id === info.templateId) &&
      !active.some(rule => rule.examples.some(e => e.sourceTemplateId === info.templateId))) {
    blocked = '请从来源模板打开这套题，避免混用不同模板的成绩。';
  }
  if (conflicts(guards, active.flatMap(r => r.examples))) blocked = '模板示例与测试集重合，请移除重合示例后再测。';
  for (const c of cases) {
    const matches = active.filter(r => r.key === c.key && scale(r) === c.scale && answers(r).includes(c.sample.expected));
    if (matches.length !== 1) {
      blocked = '部分原问题已停用、移除或答案范围已变化。请恢复原题型和选项，或另建测试集。';
      break;
    }
    pairs.push({ ...c, rule: matches[0] });
  }
  return { pairs, blocked };
}

export function fixedPlan(db: WorkbenchDB, template: ProcessingScheme, info: HoldoutInfo) {
  const cases = db.holdoutCases(info.id);
  const settings = db.getSettings();
  const mode = settings.adapterMode;
  const model = resolveDecisionModel(settings);
  const { pairs, blocked } = matchCases(template, info, cases);
  const runs = db.holdoutRuns(info.id);
  const plan: TestPlan = {
    holdout: info, mode, model, runs, blocked,
    best: db.bestVersion(info.id, template, { mode, model })?.info,
    revision: holdoutRevision(info.id, template, { mode, model }, runs.length),
    samples: cases.map(c => c.sample),
    examples: [...new Set(pairs.map(p => p.rule))].flatMap(r => r.examples).filter(personal).length,
    skipped: { used: 0, duplicate: 0, unavailable: 0, incompatible: 0 },
  };
  return { plan, pairs };
}

export const ruleVersion = (rules: ProcessingScheme['rules']) => sha256(JSON.stringify(rules)).slice(0, 8);

export function report(plan: Pick<TestPlan, 'samples' | 'mode' | 'model' | 'examples'>, template: ProcessingScheme, results: TestResult[]): HoldoutRun {
  const predictions = Object.fromEntries(results.map(r => [r.id, r.after]));
  if (results.length !== plan.samples.length || plan.samples.some(s => !predictions[s.id])) {
    throw new Error('有题目未取得有效答案，未纳入历次对比。请重试整套题。');
  }
  return {
    at: new Date().toISOString(), mode: plan.mode, model: plan.model, templateName: template.name,
    version: ruleVersion(template.rules), examples: plan.examples,
    predictions: predictions as Record<string, string>,
    correct: plan.samples.filter(s => predictions[s.id] === s.expected).length,
  };
}
