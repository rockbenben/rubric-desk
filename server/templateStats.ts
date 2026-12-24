import { analyzeDecline } from './declineAnalysis.js';
import { reviewPeriods, reviewTrends, type ReviewSample } from './reviewTrends.js';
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
  reviewedAt?: string;
  quick?: QuickRecord;
  flagged?: boolean;
}

export function* historyRows(db: WorkbenchDB): Generator<HistoryRow> {
  for (const quick of db.listQuick()) {
    for (const [i, result] of quick.results.entries()) {
      const rule = quick.template.rules[i];
      yield { templateId: quick.template.id, version: quick.templateVersion, key: rule.key, rule, result, mode: quick.mode,
        raw: quick.reviews[result.ruleId], reviewedAt: quick.reviewedAt?.[result.ruleId], quick };
    }
  }
  for (const workspace of db.linkedWorkspaces()) {
    const rules = new Map(db.listRules(workspace).map(rule => [rule.id, rule]));
    const manual = db.listHumanReviews(workspace).filter(r => !r.automatic);
    const reviews = new Map(manual.map(r => [r.itemId + ':' + r.ruleId, r]));
    for (const result of db.listDecisionResults(workspace)) {
      const rule = rules.get(result.ruleId);
      if (!rule?.templateSource || result.isTrial) continue;
      const review = reviews.get(result.itemId + ':' + result.ruleId);
      yield { templateId: rule.templateSource.id, version: rule.templateSource.version, key: rule.templateSource.key, rule, result,
        mode: result.model.endsWith('(local-mock)') ? 'mock' : result.model.endsWith('(local)') ? 'local' : 'gemini',
        flagged: review?.status === 'flagged', reviewedAt: review?.updatedAt,
        raw: review?.status === 'approved' ? result.verdictLabel : review?.status === 'overridden' ? review.overrideVerdict : undefined };
    }
  }
}

export function templateStats(db: WorkbenchDB, analysisId?: string, analyze = analyzeDecline): TemplateStats {
  const now = new Date();
  const samples = new Map<string, Array<ReviewSample & { row?: HistoryRow }>>();
  const emptyTrends = reviewTrends([], now);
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
    samples.set(template.id, []);
    stats[template.id] = {
      gemini: emptyCounts(), local: emptyCounts(), mock: emptyCounts(),
      monitor: {
        decline: { ...db.declineSettings(template.id), warning: false },
        minimum: db.warningThreshold(template.id), minSamples: db.warningSamples(template.id),
        head: list[0].number, versions, warning: false, trends: emptyTrends, undated: 0,
      },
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
  for (const row of historyRows(db)) {
    const { templateId, version, mode, rule, result, raw, quick, reviewedAt } = row;
    if (!templateId || templateId === 'snapshot') continue;
    const group = stats[templateId] ??= { gemini: emptyCounts(), local: emptyCounts(), mock: emptyCounts() };
    const bucket = group[mode] ??= emptyCounts();
    countAnswer(bucket, rule, result, raw);
    if (mode === 'mock' || result.isTrial || !group.monitor) continue;
    const number = version ?? (quick && historicalVersion(templateId, quick));
    const release = number && performance.get(templateId)?.get(number);
    if (!release) continue;
    const correct = countAnswer(release.actual, rule, result, raw);
    if (correct !== undefined && release === group.monitor.versions[0]) {
      const time = Date.parse(reviewedAt ?? '');
      if (Number.isFinite(time) && time <= now.getTime()) samples.get(templateId)!.push({ time, correct, row: templateId === analysisId ? row : undefined });
      else group.monitor.undated++;
    }
    countAnswer(quick ? release.quick : release.batch, rule, result, raw);
  }
  for (const [id, { monitor }] of Object.entries(stats)) {
    if (!monitor) continue;
    const { reviewed, correct } = monitor.versions[0].actual;
    const rows = samples.get(id)!;
    const periods = rows.length ? reviewPeriods(rows, now) : undefined;
    if (periods) monitor.trends = periods.trends;
    monitor.warning = reviewed >= monitor.minSamples && 100 * correct / reviewed < monitor.minimum;
    const { decline, trends } = monitor;
    const { current, previous } = trends.hundred;
    if (current.reviewed >= decline.minSamples && previous.reviewed >= decline.minSamples) {
      // Subtract integer cross-products before division so exact thresholds remain inclusive.
      decline.drop = 100 * (previous.correct * current.reviewed - current.correct * previous.reviewed) /
        (previous.reviewed * current.reviewed);
      decline.warning = decline.drop >= decline.points;
      if (periods && id === analysisId) {
        monitor.analysis = analyze(db, periods.current.map(s => s.row!), periods.previous.map(s => s.row!));
      }
    }
  }
  return stats;
}
