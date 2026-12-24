import { answers, prediction, type PriorityReview, type ValidationProgress } from '../../shared/learning.js';
import { sha256, type WorkbenchDB } from '../db.js';
import { groupMaterials, type Pair, type PendingReview } from './backtestPlan.js';

export function rankPending({ pairs, unreviewed, questions, exposedPairIds }: {
  pairs: Pair[]; unreviewed: PendingReview[]; questions: ValidationProgress['questions']; exposedPairIds?: Set<string>;
}) {
  const needs = new Map(questions.map(q => [q.key, q.missing - q.available]));
  const pending = unreviewed.filter(p => (needs.get(p.row.key) ?? 0) > 0);
  if (!pending.length) return [];
  // Use the same material identity as validation, but never merge answers from different records.
  const reviewed = pairs.map(p => ({ ...p, sample: { ...p.sample } }));
  groupMaterials([...reviewed, ...pending]);
  const excludedGroups = exposedPairIds?.size
    ? new Set(reviewed.filter(p => exposedPairIds.has(p.sample.id)).map(p => p.sample.materialGroup))
    : new Set<string | undefined>();
  const done = new Set(reviewed.map(p => JSON.stringify([p.sample.materialGroup, p.rule.key])));
  const records = new Map<string, Map<string, PendingReview>>();
  for (const p of pending) {
    const { key, result, rule } = p.row;
    if (excludedGroups.has(p.sample.materialGroup) ||
        done.has(JSON.stringify([p.sample.materialGroup, key])) ||
        !answers(rule).includes(prediction(rule, result))) continue;
    const record = records.get(result.itemId) ?? new Map<string, PendingReview>();
    record.set(key, p);
    records.set(result.itemId, record);
  }
  const ranked = [...records.values()].map(record => {
    const rows = [...record.values()];
    return { rows, coverage: rows.length, id: rows[0].row.result.itemId,
      deficit: rows.reduce((n, p) => n + needs.get(p.row.key)!, 0),
      createdAt: rows[0].row.result.createdAt };
  }).sort((a, b) => b.coverage - a.coverage || b.deficit - a.deficit ||
    b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  return ranked.filter(item => {
    const group = item.rows[0].sample.materialGroup!;
    if (seen.has(group)) return false;
    seen.add(group);
    return true;
  });
}

export function priorityPlan(target: number, progress: ValidationProgress,
  ranked: ReturnType<typeof rankPending>, item?: string) {
  const { questions, blocked } = progress;
  const plan: PriorityReview = { target, questions, blocked, list: ranked.map(({ rows, id, coverage }) => {
    const { input, row } = rows[0];
    const text = typeof input === 'string' ? input : input.map(b => b.type === 'text' ? b.text : '').join('');
    return { id, coverage, source: row.quick ? 'quick' : 'batch', preview: text.slice(0, 90) || '附件材料' };
  }) };
  const selected = item ? ranked.find(r => r.id === item) : ranked[0];
  if (selected) {
    const { rows, id } = selected;
    const input = rows[0].input;
    const details = rows.map(({ row }) => {
      const { result, rule } = row;
      const q = questions.find(q => q.key === row.key)!;
      const options = answers(rule).map(value => ({ value, label: rule.questionType === 'score'
        ? rule.scoreCriteria?.[Number(value)] ?? value : value }));
      return { id: result.id, name: q.name, instructions: rule.instructions, needed: q.missing - q.available,
        predicted: prediction(rule, result), options };
    });
    plan.selected = { id, input, questions: details, revision: sha256(JSON.stringify([target, id, input, details])) };
  }
  return { plan, rows: selected?.rows };
}

export function savePriority(db: WorkbenchDB, rows: PendingReview[], values: unknown) {
  if (!Array.isArray(values) || !values.length || values.length > rows.length) return false;
  const choices = new Map<PendingReview, string>();
  for (const choice of values) {
    const p = rows.find(r => r.row.result.id === choice?.id);
    if (!p || choices.has(p) || !answers(p.row.rule).includes(choice.value)) return false;
    choices.set(p, choice.value);
  }
  const quick = rows[0].row.quick;
  if (quick) {
    const now = new Date().toISOString();
    for (const [{ row }, value] of choices) {
      quick.reviews[row.result.ruleId] = value;
      (quick.reviewedAt ??= {})[row.result.ruleId] = now;
    }
    db.saveQuick(quick);
  } else {
    db.saveHumanReviews([...choices].map(([{ row }, value]) => {
      const { workspaceId, ruleId, itemId } = row.result;
      const approved = prediction(row.rule, row.result) === value;
      return { workspaceId, itemId, ruleId, status: approved ? 'approved' : 'overridden',
        overrideVerdict: approved ? '' : value, note: '' };
    }));
  }
  return true;
}
