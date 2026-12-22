import { countAnswer, emptyCounts, type TemplateStats } from '../shared/learning.js';
import type { Rule, QuickRecord } from '../shared/quick.js';
import type { AdapterMode, DecisionResult } from '../shared/types.js';
import type { WorkbenchDB } from './db.js';

export interface HistoryRow {
  templateId?: string;
  key: string;
  rule: Rule;
  result: DecisionResult;
  mode: AdapterMode;
  raw?: string;
  quick?: QuickRecord;
}

export function* historyRows(db: WorkbenchDB): Generator<HistoryRow> {
  for (const quick of db.listQuick()) {
    for (const [i, result] of quick.results.entries()) {
      const rule = quick.template.rules[i];
      yield { templateId: quick.template.id, key: rule.key, rule, result, mode: quick.mode,
        raw: quick.reviews[result.ruleId], quick };
    }
  }
  for (const workspace of db.linkedWorkspaces()) {
    const rules = new Map(db.listRules(workspace).map(rule => [rule.id, rule]));
    const manual = db.listHumanReviews(workspace).filter(r => !r.automatic && r.status !== 'flagged');
    const reviews = new Map(manual.map(r => [r.itemId + ':' + r.ruleId, r]));
    for (const result of db.listDecisionResults(workspace)) {
      const rule = rules.get(result.ruleId);
      if (!rule?.templateSource || result.isTrial) continue;
      const review = reviews.get(result.itemId + ':' + result.ruleId);
      yield { templateId: rule.templateSource.id, key: rule.templateSource.key, rule, result,
        mode: result.model.endsWith('(local-mock)') ? 'mock' : 'gemini',
        raw: review?.status === 'approved' ? result.verdictLabel : review?.overrideVerdict };
    }
  }
}

export function templateStats(db: WorkbenchDB): TemplateStats {
  const stats: TemplateStats = Object.create(null);
  for (const { templateId, mode, rule, result, raw } of historyRows(db)) {
    if (!templateId || templateId === 'snapshot') continue;
    const group = stats[templateId] ??= { gemini: emptyCounts(), mock: emptyCounts() };
    countAnswer(group[mode], rule, result, raw);
  }
  return stats;
}
