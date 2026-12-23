import type { DailyReviews, TemplateStats } from '../../shared/learning.js';
import type { WorkbenchDB } from '../db.js';
import { historyRows } from '../templateStats.js';

export interface DailyCandidate {
  templateId: string;
  target: number;
  item: string;
  createdAt: string;
  questions: { key: string; id: string }[];
}

function localDate(now: Date) {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function dailyReviews(db: WorkbenchDB, stats: TemplateStats, candidates: DailyCandidate[],
  now = new Date()): DailyReviews {
  const date = localDate(now);
  const previous = db.dailyReviews();
  const { limit } = previous;
  const today = previous.date === date;
  const completed = new Set(today ? previous.completed : []);
  const started = new Set<string>();
  // Reconcile assignments with manual answers from every entry point, including batch review.
  if (today && previous.tasks.length) {
    const answered = new Set<string>();
    for (const { result, raw, reviewedAt } of historyRows(db)) {
      if (raw && reviewedAt && Number.isFinite(Date.parse(reviewedAt)) && localDate(new Date(reviewedAt)) === date) {
        answered.add(result.id);
      }
    }
    for (const task of previous.tasks) {
      if (task.results.every(id => answered.has(id))) completed.add(task.item);
      else if (task.started || task.results.some(id => answered.has(id))) started.add(task.item);
    }
  }

  const gaps = new Map<string, DailyReviews['forecast'][number]>();
  const keyOf = (template: string, key: string) => JSON.stringify([template, key]);
  for (const [templateId, { monitor }] of Object.entries(stats)) {
    for (const q of monitor?.validationProgress?.questions ?? []) {
      const needed = q.missing - q.available;
      if (needed > 0) gaps.set(keyOf(templateId, q.key), { templateId, name: q.name, needed, added: 0 });
    }
  }
  const tasks: DailyReviews['tasks'] = [];
  const used = new Set(completed);
  const pool = candidates.map(c => ({ ...c, questions: c.questions.map(q =>
    ({ id: q.id, gap: gaps.get(keyOf(c.templateId, q.key))! })) }));
  // Re-score marginal coverage after each pick. A nearly filled gap cannot consume the whole day.
  while (tasks.length + completed.size < limit) {
    let best: typeof pool[number] | undefined;
    let coverage = 0;
    let deficit = 0;
    for (const c of pool) {
      if (used.has(c.item)) continue;
      let count = 0;
      let need = 0;
      for (const { gap } of c.questions) {
        if (gap.added >= gap.needed) continue;
        count++;
        need += gap.needed - gap.added;
      }
      if (!count) continue;
      const priority = best ? Number(started.has(c.item)) - Number(started.has(best.item)) ||
        count - coverage || need - deficit || c.createdAt.localeCompare(best.createdAt) : 1;
      if (priority > 0) {
        best = c;
        coverage = count;
        deficit = need;
      }
    }
    if (!best) break;
    const { templateId, target, item } = best;
    const results = best.questions.filter(q => q.gap.added < q.gap.needed).map(q => {
      q.gap.added++;
      return q.id;
    });
    tasks.push({ templateId, target, item, results });
    used.add(item);
  }
  const next = { date, limit, completed: [...completed],
    tasks: tasks.map(({ item, results }) => ({ item, results, started: started.has(item) })) };
  if ((today || tasks.length || previous.date) && JSON.stringify(previous) !== JSON.stringify(next)) db.saveDailyReviews(next);
  return { date, limit, completed: completed.size, tasks, forecast: [...gaps.values()],
    contributions: db.reviewContributions(now) };
}
