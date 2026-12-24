import { rankPending } from './priorityReview.js';
import type { ValidationProgress } from '../../shared/learning.js';
import type { HoldoutInfo, SupplementPlan } from '../../shared/backtest.js';
import { resolveDecisionModel } from '../adapters/registry.js';
import { sha256, uid, type WorkbenchDB } from '../db.js';
import { prepareBacktest, type Pair, type PendingReview } from './backtestPlan.js';
import { conflicts, freeze, matchCases } from './holdout.js';

export function supplementPool(db: WorkbenchDB, id: string, includePending = false) {
  const versions = db.listVersions(id);
  const latest = versions[0];
  const review = latest?.review;
  if (!review || review.published || !review.critical?.length ||
      versions.find(v => !v.review || v.review.published)?.number !== review.base) {
    throw new Error('请刷新版本历史，选择最新的待审核候选版。');
  }
  const settings = db.getSettings();
  const { mode, model, base } = review;
  const blocked = mode !== settings.adapterMode || model !== resolveDecisionModel(settings)
    ? '请切换回候选版验收时的引擎和模型。' : undefined;
  const target = latest.number;
  const live = db.versionSnapshot(id, base)!;
  const candidate = db.versionSnapshot(id, target)!;
  const guards = db.holdoutGuards();
  const groups = db.listHoldouts().filter(s => s.templateId === id && s.purpose === 'validation')
    .map(set => ({ set, cases: db.holdoutCases(set.id) }));
  if (!groups.length || groups.length !== review.sets.length || groups.some(g => !review.sets.includes(g.set.id))) {
    throw new Error('验证集已变化，请重新创建候选版。');
  }
  const questions = review.critical.map(q => ({
    key: q.key, name: q.name, missing: Math.max(0, (q.minSamples ?? 1) - (q.samples ?? q.size)), available: 0,
  }));
  const gaps = questions.filter(q => q.missing > 0).map(({ key, name, missing }) => ({ key, name, missing, added: 0 }));
  if (!gaps.length) throw new Error('当前候选版没有验证材料缺口。');

  const history = db.validationHistory();
  const cutoff = (rows: [string, string][]) => rows.reduce((at, [key, date]) =>
    key === id ? Math.max(at, Date.parse(date)) : at, 0);
  const lastRun = cutoff(history.legacy);
  const lastRepair = cutoff(history.repairs);
  const pending = { keys: new Set(gaps.map(g => g.key)), rows: [] as PendingReview[] };
  const { pairs } = prepareBacktest(db, live, true, includePending ? pending : undefined);
  const exposed = (keys: string[], createdAt: string, mode: string) =>
    keys.some(key => history.used.has(sha256(key))) || Date.parse(createdAt) <= lastRun ||
    (mode !== 'mock' && Date.parse(createdAt) <= lastRepair);
  const pool = new Map<string, Map<string, Pair>>();
  const excluded = new Set<string>();
  const exposedPairIds = new Set<string>();
  for (const pair of pairs) {
    const { sample, rule } = pair;
    const group = sample.materialGroup ?? sample.id;
    if (exposed(pair.guards, sample.createdAt, sample.originalMode)) {
      excluded.add(group);
      exposedPairIds.add(sample.id);
    }
    if (!questions.some(q => q.key === rule.key)) continue;
    const byKey = pool.get(group) ?? new Map<string, Pair>();
    if (!byKey.has(rule.key)) byKey.set(rule.key, pair);
    pool.set(group, byKey);
  }
  for (const key of excluded) pool.delete(key);
  // Count all eligible materials, before capping recommendations at each question's deficit.
  for (const question of questions) {
    for (const byKey of pool.values()) {
      if (byKey.has(question.key)) question.available++;
      if (!question.missing) byKey.delete(question.key);
    }
  }
  for (const template of [live, candidate]) {
    if (conflicts(guards, template.rules.flatMap(r => r.examples))) throw new Error('示例与验证材料重合。');
    for (const g of groups) {
      if (!g.cases.length || g.cases.length !== g.set.size || matchCases(template, g.set, g.cases, guards).blocked) {
        throw new Error('存在不兼容的验证集，请先检查问题和选项。');
      }
    }
  }
  const unreviewed = pending.rows.filter(p => !exposed(p.guards, p.row.result.createdAt, p.row.mode));
  return { latest, review, settings, live, candidate, guards, groups, gaps, pool, questions, blocked, unreviewed, pairs, exposedPairIds };
}

export function validationProgress(db: WorkbenchDB, id: string, head: number,
  collect?: (ranked: ReturnType<typeof rankPending>) => void): ValidationProgress | undefined {
  const review = db.versionReview(id, head);
  if (!review?.critical?.some(q => (q.samples ?? q.size) < (q.minSamples ?? 1))) return;
  try {
    const pool = supplementPool(db, id, true);
    const { questions, blocked } = pool;
    const ranked = rankPending(pool);
    collect?.(ranked);
    return { questions, blocked, priority: { count: ranked.length, coverage: ranked[0]?.coverage ?? 0 } };
  } catch (e) {
    return { questions: [], blocked: e instanceof Error ? e.message : '暂时无法统计验证材料。' };
  }
}

export function prepareSupplement(db: WorkbenchDB, id: string) {
  const { latest, review, settings, live, candidate, guards, groups, gaps, pool, blocked } = supplementPool(db, id);
  if (blocked) throw new Error(blocked);
  const { mode, model, base } = review;
  const target = latest.number;
  // Prefer a material covering several gaps. Never select on the model verdict or human answer.
  const ranked = [...pool].filter(([, byKey]) => byKey.size > 0).sort((a, b) => b[1].size - a[1].size);
  const materials: SupplementPlan['materials'] = [];
  const chosen: Pair[] = [];
  for (const [, questions] of ranked) {
    const selected: Pair[] = [];
    for (const gap of gaps) {
      const pair = questions.get(gap.key);
      if (!pair || gap.added >= gap.missing) continue;
      gap.added++;
      selected.push(pair);
    }
    if (!selected.length) continue;
    chosen.push(...selected);
    const { preview, source } = selected[0].sample;
    materials.push({ preview, source, questions: selected.map(p => p.rule.name) });
  }
  const cases = chosen.map(freeze);
  const set: HoldoutInfo = {
    id: uid('set'), name: 'V' + target + ' 补充验证 · 第 ' + (groups.length + 1) + ' 套', purpose: 'validation',
    templateId: id, templateName: live.name, createdAt: new Date().toISOString(),
    materials: materials.length, poolSize: ranked.length, size: cases.length,
  };
  for (const c of cases) for (const key of c.guards) guards.add(key);
  if (cases.length) {
    for (const template of [live, candidate]) {
      const reason = matchCases(template, set, cases, guards).blocked;
      if (reason) throw new Error(reason);
    }
    groups.push({ set, cases });
  }
  const samples = groups.flatMap(g => g.cases.map(c => c.sample));
  const plan: SupplementPlan = {
    target, base, mode, model, gaps, materials, size: cases.length, total: samples.length,
    attachments: samples.reduce((n, s) => n + s.attachments, 0),
    local: samples.filter(s => s.originalMode === 'mock').length,
    revision: sha256(JSON.stringify([id, latest, live.updatedAt, cases])),
  };
  return { plan, live, candidate, groups, guards, review, settings, set, cases };
}
