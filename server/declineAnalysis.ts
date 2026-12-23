import { prediction, reviewedAnswer, type DeclineAnalysis, type ErrorGroup } from '../shared/learning.js';
import type { WorkbenchDB } from './db.js';
import type { HistoryRow } from './templateStats.js';
import { boundary, signals } from './engine/criteriaSuggestions.js';
import { applyLocalPiiRedaction } from './engine/payloadBuilder.js';

function material(db: WorkbenchDB, row: HistoryRow) {
  if (row.quick) {
    const text = row.quick.text;
    return { kind: row.quick.hasImage ? (text.trim() ? '快速判断 · 图文' : '快速判断 · 图片') : '快速判断 · 文本', text };
  }
  const item = db.getMaterialItem(row.result.itemId);
  if (!item) return { kind: '批量 · 未知类型', text: '' };
  const format = (item.mimeType + ' ' + item.sourcePath).toLowerCase();
  const has = (kind: string) => item.attachments.some(a => a.kind === kind);
  const type = has('pdf') || /application\/pdf|\.pdf$/.test(format) ? 'PDF' :
    has('image') || format.startsWith('image/') ? '图片' :
    has('audio') || format.startsWith('audio/') ? '音频' :
    item.attachments.length ? '其他附件' :
    /csv|spreadsheet|\.xlsx?$/.test(format) ? '表格' :
    /json/.test(format) ? 'JSON 记录' :
    /\.(srt|vtt|ass)$/.test(format) ? '字幕' :
    /wordprocessing|\.docx?$/.test(format) ? '文档' : '文本';
  return { kind: '批量 · ' + type, text: item.primaryText };
}

function preview(text: string) {
  const masked = applyLocalPiiRedaction(text, { maskEmail: true, maskPhone: true, maskIdCard: true }).text;
  return masked.length > 140 ? masked.slice(0, 140) + '…' : masked;
}

export function materialHint(kind: string) {
  if (/图片|图文|PDF|附件|音频/.test(kind)) return '核实判断所需信息是否包含在已发送的附件中，明确证据缺失时的处理方式。';
  if (/表格|JSON/.test(kind)) return '检查列映射和发送字段，区分空值、默认值和明确的否定结论。';
  if (kind.startsWith('批量')) return '检查批量切分是否截断上下文，尤其是前后句和限定条件。';
  return '逐条检查正文中的主语、时间和例外条件是否足以支持结论。';
}

export function analyzeDecline(db: WorkbenchDB, current: HistoryRow[], previous: HistoryRow[]): DeclineAnalysis {
  const output: DeclineAnalysis = { questions: [], materials: [], directions: [], mistakes: [], recentErrors: 0 };
  if (!current.length || !previous.length) return output;
  const cache = new Map<string, ReturnType<typeof material>>();
  const samples = [...current, ...previous].map((row, i) => {
    const id = row.result.itemId;
    const input = cache.get(id) ?? material(db, row);
    cache.set(id, input);
    const expected = reviewedAnswer(row.rule, row.result, row.raw)!;
    const predicted = prediction(row.rule, row.result);
    const period = i < current.length ? 'current' : 'previous';
    let error: number | undefined;
    if (expected !== predicted) {
      error = output.mistakes.length;
      if (period === 'current') output.recentErrors++;
      output.mistakes.push({
        question: row.rule.name, material: input.kind, expected, predicted,
        preview: preview(input.text), time: Date.parse(row.reviewedAt!),
      });
    }
    return { period, error, key: row.key, rule: row.rule, kind: input.kind, expected, predicted };
  });
  type Sample = typeof samples[number];
  function compare(key: (s: Sample) => string, label: (s: Sample) => string, dimension: 'question' | 'material' | 'direction'): ErrorGroup[] {
    const groups = new Map<string, ErrorGroup>();
    for (const sample of samples) {
      if (sample.error === undefined || groups.has(key(sample))) continue;
      // For a confusion pair, the denominator is all reviews with that question and human answer.
      const eligible = samples.filter(s => dimension === 'direction' ? s.key === sample.key && s.expected === sample.expected :
        key(s) === key(sample));
      const errors = eligible.filter(s => s.error !== undefined && key(s) === key(sample));
      const counts = (period: string) => ({
        reviewed: eligible.filter(s => s.period === period).length,
        errors: errors.filter(s => s.period === period).length,
      });
      const before = counts('previous');
      const after = counts('current');
      const contribution = 100 * (after.errors * previous.length - before.errors * current.length) /
        (current.length * previous.length);
      const advice: string[] = [];
      if (contribution > 0) {
        const recent = errors.filter(s => s.period === 'current');
        const frequency = (s: Sample) => recent.filter(r =>
          r.key === s.key && r.predicted === s.predicted && r.expected === s.expected).length;
        const top = recent.reduce((a, b) => frequency(b) > frequency(a) ? b : a);
        if (!before.reviewed) advice.push('此前没有同类复核，先补充可比样本，再判断标准是否需要调整。');
        else if (after.errors * before.reviewed <= before.errors * after.reviewed) {
          advice.push('组内错误率未升高，近期这类材料或问题占比增加。先按相近的样本比例复测。');
        }
        advice.push('「' + top.rule.name + '」有 ' + frequency(top) + ' 条把「' + top.expected + '」判为「' +
          top.predicted + '」。' + boundary(top.rule, top.predicted, top.expected));
        const hint = signals.map(([pattern, text]) => ({
          text, count: recent.filter(s => pattern.test(output.mistakes[s.error!].preview)).length,
        })).sort((a, b) => b.count - a.count)[0];
        if (hint?.count) advice.push(hint.count + ' 条错题出现相关措辞。' + hint.text);
        else advice.push(materialHint(top.kind));
      }
      groups.set(key(sample), {
        ruleKey: dimension === 'question' ? sample.key : undefined, label: label(sample), previous: before, current: after, contribution,
        advice, mistakes: errors.map(s => s.error!) });
    }
    return [...groups.values()].sort((a, b) => b.contribution - a.contribution || b.current.errors - a.current.errors);
  }
  output.questions = compare(s => s.key, s => s.rule.name, 'question');
  output.materials = compare(s => s.kind, s => s.kind, 'material');
  output.directions = compare(s => JSON.stringify([s.key, s.predicted, s.expected]),
    s => s.rule.name + ' · ' + s.predicted + ' → ' + s.expected, 'direction');
  return output;
}
