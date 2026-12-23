import { isDeepStrictEqual } from 'node:util';
import { countAnswer, emptyCounts, type ReleasePerformance, type TemplateStats } from '../shared/learning.js';
import type { Rule, QuickRecord } from '../shared/quick.js';
import type { AdapterMode, DecisionResult } from '../shared/types.js';
import type { WorkbenchDB } from './db.js';

export interface HistoryRow {
  templateId?: string;
  version?: number;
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
      yield { templateId: quick.template.id, version: quick.templateVersion, key: rule.key, rule, result, mode: quick.mode,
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
      yield { templateId: rule.templateSource.id, version: rule.templateSource.version, key: rule.templateSource.key, rule, result,
        mode: result.model.endsWith('(local-mock)') ? 'mock' : 'gemini',
        raw: review?.status === 'approved' ? result.verdictLabel : review?.overrideVerdict };
    }
  }
}

export function templateStats(db: WorkbenchDB): TemplateStats {
  const stats: TemplateStats = Object.create(null);
  const performance = new Map<string, Map<number, ReleasePerformance>>();
  const legacy = new Map<string, Map<string, number>>();
  for (const template of db.listSchemes()) {
    const list = db.listVersions(template.id);
    const live = list.filter(v => !v.review || v.review.published);
    if (!live.length) continue;
    const versions = live.map(v => ({
      number: v.number, quick: emptyCounts(), batch: emptyCounts(), actual: emptyCounts(),
    }));
    stats[template.id] = {
      gemini: emptyCounts(), mock: emptyCounts(),
      monitor: { minimum: db.warningThreshold(template.id), head: list[0].number, versions, warning: false },
    };
    performance.set(template.id, new Map(versions.map(v => [v.number, v])));
    legacy.set(template.id, new Map(live.map(v => [v.at, v.number])));
  }
  const snapshots = new Map<string, Rule[]>();
  const historicalVersion = (id: string, record: QuickRecord) => {
    const at = record.template.updatedAt;
    const number = at && legacy.get(id)?.get(at);
    if (!number) return;
    const key = id + ':' + number;
    if (!snapshots.has(key)) snapshots.set(key, db.versionSnapshot(id, number)!.rules.filter(r => r.enabled));
    return isDeepStrictEqual(snapshots.get(key), record.template.rules) ? number : undefined;
  };
  for (const { templateId, version, mode, rule, result, raw, quick } of historyRows(db)) {
    if (!templateId || templateId === 'snapshot') continue;
    const group = stats[templateId] ??= { gemini: emptyCounts(), mock: emptyCounts() };
    countAnswer(group[mode], rule, result, raw);
    if (mode !== 'gemini' || result.isTrial || !group.monitor) continue;
    const number = version ?? (quick && historicalVersion(templateId, quick));
    const release = number && performance.get(templateId)?.get(number);
    if (!release) continue;
    countAnswer(release.actual, rule, result, raw);
    countAnswer(quick ? release.quick : release.batch, rule, result, raw);
  }
  for (const { monitor } of Object.values(stats)) {
    if (!monitor) continue;
    const { reviewed, correct } = monitor.versions[0].actual;
    monitor.warning = reviewed > 0 && 100 * correct / reviewed < monitor.minimum;
  }
  return stats;
}
