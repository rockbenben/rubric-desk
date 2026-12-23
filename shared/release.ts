import type { QuestionReview, ReleaseReview } from './types.js';

function scoreIssue(size: number, before: number | undefined, after: number | undefined, minimum: number) {
  if (!Number.isSafeInteger(size) || size <= 0 || before === undefined || after === undefined ||
      ![before, after].every(n => Number.isSafeInteger(n) && n >= 0 && n <= size)) return '缺少完整的新旧版验证成绩';
  if (!Number.isFinite(minimum) || minimum < 0 || minimum > 100) return '门槛无效';
  const reasons = [];
  if (100 * after / size < minimum) reasons.push('未达到 ' + minimum + '% 门槛');
  if (after < before) reasons.push('低于正式版');
  return reasons.join('，');
}

export function validSampleMinimum(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

export function sampleIssue(samples: number, minSamples: number) {
  if (!validSampleMinimum(minSamples)) return '最低验证样本量须为正整数';
  if (!Number.isSafeInteger(samples) || samples < 0) return '缺少有效的验证材料统计';
  return samples < minSamples ? '还需补充 ' + (minSamples - samples) + ' 条独立验证材料' : '';
}

export function questionIssue(question: QuestionReview) {
  // Legacy reviews only recorded the number of questions and required at least one.
  const samples = question.samples ?? (question.minSamples === undefined ? question.size : 0);
  return [
    sampleIssue(samples, question.minSamples ?? 1),
    scoreIssue(question.size, question.before, question.after, question.minimum),
  ].filter(Boolean).join('，');
}

export function releaseIssue(review: ReleaseReview) {
  const overall = scoreIssue(review.size ?? 0, review.before, review.correct, review.minimum);
  const reasons = overall ? ['综合准确率' + overall] : [];
  for (const question of review.critical ?? []) {
    const issue = questionIssue(question);
    if (issue) reasons.push('「' + question.name + '」' + issue);
  }
  return reasons.join('。');
}
