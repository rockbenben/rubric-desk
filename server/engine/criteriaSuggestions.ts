import type { CriteriaChange, CriteriaSuggestion, RankingMistake } from '../../shared/backtest.js';
import type { ProcessingScheme } from '../../shared/types.js';
import type { FrozenCase } from './holdout.js';

type Rule = ProcessingScheme['rules'][number];

export const signals: Array<[RegExp, string]> = [
  [/已完成|已处理|完毕|归档|存档|已解决|已关闭|已回复|resolved|completed/i, '区分已完成的记录和仍需处理的事项，检查是否还有后续要求。'],
  [/无需|不用|取消|不必|并非|没有|不是|未曾|no longer/i, '先确定否定词影响的动作，不能把已取消或被否定的动作当成事实。'],
  [/请|能否|麻烦|帮忙|希望|需要|please|could you/i, '核对请求指向的对象和具体动作，区分直接请求、转述和泛泛提及。'],
  [/截止|之前|尽快|紧急|立刻|马上|urgent|deadline/i, '核对时限约束的是哪项任务及其负责人，区分实际期限和紧迫措辞。'],
  [/如果|假如|可能|预计|计划|拟于|假设|maybe/i, '区分假设、计划和已发生的事实，核对前提是否成立。'],
  [/通知|公告|周报|抄送|供参考|知悉|FYI/i, '区分信息通报与明确要求，检查通知中是否另有行动项。'],
];

export function boundary(rule: Rule, actual: string, expected: string) {
  if (rule.questionType === 'noul') return expected === '是'
    ? '检查是否有直接或同义表达满足判断条件，不要因缺少固定关键词而漏判。'
    : '先核实主体、动作和适用条件，只有相关词而缺少事实支持时，不据此判为「是」。';
  if (rule.questionType === 'choice') {
    const criteria = rule.choiceCriteria?.[expected];
    return '区分「' + expected + '」和「' + actual + '」时，优先核对材料的主要诉求和直接证据，' +
      (criteria ? '满足「' + criteria + '」时选「' + expected + '」。' : '不要只依据两个类别共有的关键词。');
  }
  const level = rule.scoreCriteria?.[Number(expected)] ?? expected;
  return '核对第 ' + expected + ' 档「' + level + '」的证据，' +
    (Number(actual) > Number(expected) ? '只有满足更高档的额外条件才上调。' : '达到该档要求时，不因缺少更高档的证据而下调。');
}

export function suggestCriteria(template: ProcessingScheme, head: number, mistakes: RankingMistake[],
  groups: Array<{ set: { id: string }; cases: FrozenCase[] }>) {
  const keys = new Map(groups.map(g => [g.set.id, new Map(g.cases.map(c => [c.sample.id, c.key]))]));
  const suggestions: CriteriaSuggestion[] = [];
  for (const rule of template.rules.filter(r => r.enabled)) {
    const errors = mistakes.filter(m => m.wrong[head] !== undefined && Object.keys(m.wrong).length >= 2 &&
      keys.get(m.setId)?.get(m.id) === rule.key);
    if (!errors.length) continue;
    suggestions.push(buildSuggestion(rule, errors.map(m => ({ ...m, predicted: m.wrong[head] }))));
  }
  return suggestions;
}

export function buildSuggestion(rule: Rule, errors: Array<{ predicted: string; expected: string; preview: string }>): CriteriaSuggestion {
  const findings: string[] = [];
  const additions = new Set<string>();
  const directions = new Map<string, number>();
  for (const m of errors) {
    const label = '把「' + m.expected + '」判为「' + m.predicted + '」';
    directions.set(label, (directions.get(label) ?? 0) + 1);
    additions.add(boundary(rule, m.predicted, m.expected));
  }
  for (const [label, count] of directions) findings.push(label + '，共 ' + count + ' 题。');
  for (const [pattern, hint] of signals) {
    const count = errors.filter(m => pattern.test(m.preview)).length;
    if (!count) continue;
    findings.push(count + ' 题可能涉及以下边界。' + hint);
    additions.add(hint);
  }
  const originalThreshold = rule.questionType === 'noul' ? rule.noulThreshold ?? 0.5 : undefined;
  let threshold = originalThreshold;
  if ((threshold === 0 && errors.some(m => m.expected === '否')) ||
      (threshold === 1 && errors.some(m => m.expected === '是'))) {
    findings.push(threshold === 0 ? '阈值为 0，所有有效概率都会判为「是」。建议先试用默认阈值。'
      : '阈值为 1，只有概率为 1 才能判为「是」。建议先试用默认阈值。');
    threshold = 0.5;
  }
  const original = rule.instructions;
  const lines = [...additions].filter(line => !original.includes(line));
  return { key: rule.key, name: rule.name, original, originalThreshold, threshold, findings,
    count: errors.length, instructions: [original, ...lines].filter(Boolean).join('\n') };
}

export function applyCriteria(template: ProcessingScheme, suggestions: CriteriaSuggestion[], changes: CriteriaChange[]) {
  if (!Array.isArray(changes) || !changes.length || changes.length > suggestions.length) return;
  const rules = [...template.rules];
  const seen = new Set<string>();
  for (const change of changes) {
    const suggestion = suggestions.find(s => s.key === change?.key);
    if (!suggestion || seen.has(change.key) || typeof change.instructions !== 'string') return;
    seen.add(change.key);
    const instructions = change.instructions.trim();
    const threshold = change.threshold;
    if (!instructions || instructions.length > 20000 ||
        (threshold !== undefined && (suggestion.originalThreshold === undefined || !Number.isFinite(threshold) ||
          threshold < 0 || threshold > 1))) return;
    const changeThreshold = threshold !== undefined && threshold !== suggestion.originalThreshold;
    if (!changeThreshold && instructions === suggestion.original.trim()) return;
    const index = rules.findIndex(r => r.enabled && r.key === change.key);
    if (index < 0) return;
    rules[index] = { ...rules[index], instructions, ...(changeThreshold ? { noulThreshold: threshold } : {}) };
  }
  return rules;
}
