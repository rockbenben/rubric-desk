import type { AccuracyTrend, ReleaseMonitor, ReviewCount } from '../shared/learning.js';

export interface ReviewSample {
  time: number;
  correct: boolean;
}

function sum(rows: ReviewCount[]): ReviewCount {
  return rows.reduce((total, row) => ({
    correct: total.correct + row.correct, reviewed: total.reviewed + row.reviewed,
  }), { correct: 0, reviewed: 0 });
}

export function reviewTrends(samples: ReviewSample[], now: Date): ReleaseMonitor['trends'] {
  return reviewPeriods(samples, now).trends;
}

export function reviewPeriods<T extends ReviewSample>(samples: T[], now: Date) {
  // Local calendar boundaries also handle days shorter or longer than 24 hours.
  const days = new Map<number, AccuracyTrend['points'][number]>();
  for (let offset = 59; offset >= 0; offset--) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    days.set(day.getTime(), { label: (day.getMonth() + 1) + '/' + day.getDate(), correct: 0, reviewed: 0 });
  }
  const sorted = samples.filter(s => s.time <= now.getTime()).sort((a, b) => b.time - a.time);
  for (const sample of sorted) {
    const date = new Date(sample.time);
    const day = days.get(date.setHours(0, 0, 0, 0));
    if (!day) break;
    day.reviewed++;
    if (sample.correct) day.correct++;
  }
  const daily = [...days.values()];
  function period(length: number): AccuracyTrend {
    const points = daily.slice(-length);
    return { points, current: sum(points), previous: sum(daily.slice(-2 * length, -length)) };
  }
  function count(items: ReviewSample[]) {
    return { reviewed: items.length, correct: items.filter(item => item.correct).length };
  }
  const current = sorted.slice(0, 100);
  const previous = sorted.slice(100, 200);
  const recent = [...current].reverse();
  const points: AccuracyTrend['points'] = [];
  for (let i = 0; i < recent.length; i += 10) {
    const group = recent.slice(i, i + 10);
    points.push({ label: (i + 1) + '–' + (i + group.length), ...count(group) });
  }
  const trends = {
    week: period(7), month: period(30),
    hundred: { current: count(current), previous: count(previous), points },
  };
  return { trends, current, previous };
}
