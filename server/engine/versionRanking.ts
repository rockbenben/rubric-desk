import type { HoldoutInfo, HoldoutRun, RankingMistake, RankingPlan, TestCase } from '../../shared/backtest.js';
import { templateStats, type HistoryRow } from '../templateStats.js';
import { analyzeDecline, materialHint } from '../declineAnalysis.js';
import { inputFingerprints, restoreInput } from './backtestPlan.js';
import { buildSuggestion, suggestCriteria } from './criteriaSuggestions.js';
import { resolveModelId } from '../adapters/geminiDecision.js';
import { sha256, type WorkbenchDB } from '../db.js';
import { conflicts, matchCases, reservedMessage } from './holdout.js';

export function rankingMistakes(groups: Array<{ set: HoldoutInfo; cases: Array<{ sample: TestCase }> }>,
  entries: Array<{ number: number; runs: Array<{ run: HoldoutRun }> }>) {
  const mistakes: RankingMistake[] = [];
  // Runs follow the frozen group order. A completed report has one valid answer per question.
  groups.forEach(({ set, cases }, index) => {
    for (const { sample } of cases) {
      const { id, materialGroup, question, expected, preview } = sample;
      const wrong: Record<number, string> = {};
      for (const entry of entries) {
        const answer = entry.runs[index].run.predictions[id];
        if (answer !== expected) wrong[entry.number] = answer;
      }
      if (Object.keys(wrong).length) mistakes.push({ setId: set.id, id, materialGroup, question, expected, preview, wrong });
    }
  });
  return mistakes;
}

export function rankingPlan(db: WorkbenchDB, id: string, sets: HoldoutInfo[]) {
  const versions = db.listVersions(id);
  const groups = sets.map(set => ({ set, cases: db.holdoutCases(set.id) }));
  if (!versions.length || !groups.length || groups.some(g => !g.cases.length || g.cases.length !== g.set.size)) return;
  const key = sets.map(s => s.id).sort().join(',');
  const settings = db.getSettings();
  const mode = settings.adapterMode;
  const model = resolveModelId(settings.model);
  const guards = db.holdoutGuards();
  const blocked: Record<number, string> = {};
  const samples = groups.flatMap(g => g.cases.map(c => c.sample));
  for (const { number } of versions) {
    const template = db.versionSnapshot(id, number)!;
    if (conflicts(guards, template.rules.flatMap(r => r.examples))) {
      blocked[number] = reservedMessage;
      continue;
    }
    for (const { set, cases } of groups) {
      const reason = matchCases(template, set, cases, guards).blocked;
      if (reason) {
        blocked[number] = sets.length > 1 ? '「' + set.name + '」' + reason : reason;
        break;
      }
    }
  }
  const head = versions[0].number;
  const active = versions.find(v => !v.review || v.review.published)!.number;
  const previousReview = versions.find(v => v.review)?.review;
  const minimum = previousReview?.minimum ?? 90;
  const current = db.versionSnapshot(id, active)!;
  const skipped: string[] = [];
  const validationGroups = db.listHoldouts()
    .filter(s => s.purpose === 'validation' && s.templateId === id)
    .map(set => ({ set, cases: db.holdoutCases(set.id) }))
    .filter(({ set, cases }) => {
      if (cases.length === set.size && cases.length && !matchCases(current, set, cases, guards).blocked) return true;
      skipped.push(set.name);
      return false;
    });
  // Accuracy uses all questions, but one material can only cover a given rule once.
  const counts = new Map<string, { size: number; materials: Set<string> }>();
  for (const { cases } of validationGroups) {
    for (const { key, sample } of cases) {
      const count = counts.get(key) ?? { size: 0, materials: new Set<string>() };
      count.size++;
      count.materials.add(sample.materialGroup ?? sample.id);
      counts.set(key, count);
    }
  }
  const questions = current.rules.filter(r => r.enabled).map(({ key, name }) => {
    const count = counts.get(key);
    const prior = previousReview?.critical?.find(c => c.key === key);
    return { key, name, size: count?.size ?? 0, samples: count?.materials.size ?? 0,
      minimum: prior?.minimum, minSamples: prior ? prior.minSamples ?? 1 : undefined };
  });
  const validationSamples = validationGroups.flatMap(g => g.cases.map(c => c.sample));
  const validation = {
    sets: validationGroups.map(g => g.set), skipped, size: validationSamples.length,
    attachments: validationSamples.reduce((n, s) => n + s.attachments, 0),
    local: validationSamples.filter(s => s.originalMode === 'mock').length,
  };
  const last = db.lastRanking(id, key, mode, model);
  const plan: RankingPlan = {
    head, active, minimum, last, validation, questions,
    suggestions: last?.mistakes?.length && !blocked[active]
      ? suggestCriteria(current, active, last.mistakes, groups) : [],
    set: sets[0], sets, mode, model, blocked,
    attachments: samples.reduce((n, s) => n + s.attachments, 0),
    local: samples.filter(s => s.originalMode === 'mock').length,
    revision: sha256(JSON.stringify([id, head, active, key, mode, model, blocked, validation, questions])),
  };
  return { plan, key, settings, groups, guards, validationGroups };
}

export function prepareRepair(db: WorkbenchDB, plan: RankingPlan, guards: Set<string>, evidence: string[] = []) {
  if (plan.blocked[plan.active]) return plan.blocked[plan.active];
  if (plan.validation.skipped.length) return '存在不兼容的验证集，请先检查「' + plan.validation.skipped.join('」「') + '」。';
  if (!plan.validation.size) return '请先在「独立测试集」中新建一套独立验证集。';
  const id = plan.set.templateId;
  const template = db.versionSnapshot(id, plan.active)!;
  let excluded = 0;
  const available = (row: HistoryRow) => {
    if (guards.has(row.result.itemId) || guards.has(row.result.id)) return false;
    const restored = restoreInput(db, row);
    if (!restored) return false;
    const keys = inputFingerprints(restored.original, restored.input).fingerprints.map(sha256);
    if (keys.some(key => guards.has(key))) return false;
    evidence.push(row.result.id, row.result.itemId, ...keys);
    return true;
  };
  // Preserve the two original windows. Never replace excluded reviews with older ones.
  const monitor = templateStats(db, id, (source, current, previous) => {
    const recent = current.filter(available);
    const prior = previous.filter(available);
    excluded = current.length + previous.length - recent.length - prior.length;
    return analyzeDecline(source, recent, prior);
  })[id]?.monitor;
  if (!monitor?.analysis || (monitor.decline.drop ?? 0) <= 0) return '当前正式版暂无可分析的准确率下滑，请刷新监控。';
  const analysis = monitor.analysis;
  plan.suggestions = [];
  for (const group of analysis.questions) {
    if (group.contribution <= 0) continue;
    const rule = template.rules.find(r => r.enabled && r.key === group.ruleKey);
    if (!rule) continue;
    const errors = group.mistakes.filter(i => i < analysis.recentErrors).map(i => analysis.mistakes[i]);
    const draft = buildSuggestion(rule, errors);
    const material = analysis.materials.find(m => m.contribution > 0 && errors.some(e => e.material === m.label));
    if (material) {
      const hint = materialHint(material.label);
      draft.findings.push(material.label + ' · ' + hint);
      const condition = /图片|图文|PDF|附件|音频/.test(material.label)
        ? '涉及附件时，只依据可读取的内容判断，不推测缺失或模糊的信息。'
        : /表格|JSON/.test(material.label)
          ? '核对字段含义，空值或默认值不能直接视为明确的否定。'
          : material.label.startsWith('批量') ? '若材料是片段，检查上下文是否足以确定主体和适用条件。' : hint;
      if (!draft.instructions.includes(condition)) draft.instructions += '\n' + condition;
    }
    const prior = group.previous.reviewed ? '此前错 ' + group.previous.errors + '/' + group.previous.reviewed + '，' : '';
    draft.findings.unshift(prior + '最近错 ' + group.current.errors + '/' + group.current.reviewed + '。');
    if (!group.previous.reviewed || group.current.errors * group.previous.reviewed <= group.previous.errors * group.current.reviewed) {
      draft.findings.unshift(group.advice[0]);
    }
    plan.suggestions.push(draft);
  }
  if (!plan.suggestions.length) return '排除留出材料和无法还原的记录后，没有可用于修复的下滑问题。';
  plan.repair = { excluded };
  plan.revision = sha256(JSON.stringify(['repair', plan.revision, monitor.decline, analysis, plan.suggestions, excluded]));
  delete plan.last;
}
