import { formatMessage, type Locale, type MessageKey } from '../../shared/i18n-core.js';
import * as XLSX from 'xlsx';
import { effectiveVerdict } from '../../shared/learning.js';
import type { DecisionResult, DecisionRule, HumanReview, MaterialItem } from '../../shared/types.js';

const XLSX_MAX_CELL_CHARS = 32767;
const reportT = (locale: Locale, key: MessageKey, ...args: unknown[]) => formatMessage(locale, key, ...args);

function xlsxCellText(value: string, locale: Locale): string {
  const suffix = '\n' + reportT(locale, '…（内容超过 Excel 单元格 32767 字符上限已截断，完整正文请导出 CSV 或 JSON）');
  if (value.length <= XLSX_MAX_CELL_CHARS) return value;
  return value.slice(0, XLSX_MAX_CELL_CHARS - suffix.length) + suffix;
}

function uniqueNames(names: string[], separator: string): string[] {
  const used = new Set<string>();
  const reserved = new Set(names);
  return names.map(base => {
    let name = base;
    let suffix = 2;
    if (used.has(name)) {
      do {
        name = `${base}${separator}${suffix++}`;
      } while (used.has(name) || reserved.has(name));
    }
    used.add(name);
    return name;
  });
}

function uniqueRuleLabels(rules: DecisionRule[], locale: Locale): string[] {
  return uniqueNames(rules.map(rule => rule.name || rule.key || reportT(locale, '规则')), ' #');
}

function csvEscape(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export interface ExportBundle {
  items: MaterialItem[];
  rules: DecisionRule[];
  results: DecisionResult[];
  reviews: HumanReview[];
}

export function exportAsCsv(bundle: ExportBundle, locale: Locale = 'zh-CN'): string {
  const t = (key: MessageKey, ...args: unknown[]) => reportT(locale, key, ...args);
  const { items, rules, results, reviews } = bundle;
  const resultMap = new Map<string, DecisionResult>();
  for (const r of results) resultMap.set(`${r.itemId}:${r.ruleId}`, r);
  const reviewMap = new Map<string, HumanReview>();
  for (const rev of reviews) reviewMap.set(`${rev.itemId}:${rev.ruleId}`, rev);

  const ruleLabels = uniqueRuleLabels(rules, locale);
  const headers = [t('条目ID'), t('标题'), t('来源路径'), t('状态'), t('正文内容')];
  rules.forEach((_rule, idx) => {
    const label = ruleLabels[idx];
    headers.push(
      t('{0}（最终结论）', label),
      t('{0}（AI判定）', label),
      t('{0}（置信度）', label),
      t('{0}（人工复核状态）', label),
      t('{0}（人工备注）', label),
    );
  });

  const lines: string[] = [headers.map(csvEscape).join(',')];
  for (const item of items) {
    const row = [item.id, item.title, item.sourcePath, item.status, item.primaryText];
    for (const rule of rules) {
      const res = resultMap.get(`${item.id}:${rule.id}`);
      const rev = reviewMap.get(`${item.id}:${rule.id}`);
      const aiVerdict = res ? res.verdictLabel : '';
      const finalVerdict = rev && rev.status === 'overridden' && rev.overrideVerdict ? rev.overrideVerdict : aiVerdict;
      row.push(
        finalVerdict,
        aiVerdict,
        res ? `${Math.round(res.confidence * 100)}%` : '',
        rev ? rev.status : t('未复核'),
        rev ? rev.note : '',
      );
    }
    lines.push(row.map((v) => csvEscape(String(v ?? ''))).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

export function exportAsXlsx(bundle: ExportBundle, locale: Locale = 'zh-CN'): Buffer {
  const t = (key: MessageKey, ...args: unknown[]) => reportT(locale, key, ...args);
  const cell = (value: string) => xlsxCellText(value, locale);
  const { items, rules, results, reviews } = bundle;
  const resultMap = new Map<string, DecisionResult>();
  for (const r of results) resultMap.set(`${r.itemId}:${r.ruleId}`, r);
  const reviewMap = new Map<string, HumanReview>();
  for (const rev of reviews) reviewMap.set(`${rev.itemId}:${rev.ruleId}`, rev);

  // Sheet 1: Detailed results
  const ruleLabels = uniqueRuleLabels(rules, locale);
  const detailRows: Record<string, string | number>[] = items.map((item) => {
    const row: Record<string, string | number> = {
      [t('条目ID')]: item.id,
      [t('标题')]: cell(item.title),
      [t('来源路径')]: cell(item.sourcePath),
      [t('状态')]: item.status,
      [t('正文内容')]: cell(item.primaryText),
    };
    rules.forEach((rule, idx) => {
      const label = ruleLabels[idx];
      const res = resultMap.get(`${item.id}:${rule.id}`);
      const rev = reviewMap.get(`${item.id}:${rule.id}`);
      const aiVerdict = res ? res.verdictLabel : '';
      const finalVerdict =
        rev && rev.status === 'overridden' && rev.overrideVerdict ? rev.overrideVerdict : aiVerdict;
      row[t('{0}（最终结论）', label)] = cell(finalVerdict);
      row[t('{0}（AI判定）', label)] = cell(aiVerdict);
      row[t('{0}（置信度）', label)] = res ? `${Math.round(res.confidence * 100)}%` : '';
      row[t('{0}（人工复核）', label)] = rev ? (rev.status === 'overridden' ? t('已改判') : t('已确认')) : t('未复核');
      row[t('{0}（人工备注）', label)] = cell(rev ? rev.note : '');
    });
    return row;
  });

  // Sheet 2: Per-rule summary distribution
  const summaryRows: Record<string, string | number>[] = [];
  rules.forEach((rule, idx) => {
    const ruleLabel = cell(ruleLabels[idx]);
    const ruleResults = results.filter((r) => r.ruleId === rule.id);
    const counts = new Map<string, number>();
    let scoreSum = 0;
    let scoreCount = 0;

    for (const r of ruleResults) {
      const rev = reviewMap.get(`${r.itemId}:${r.ruleId}`);
      const { label, score } = effectiveVerdict(rule, r, rev);
      counts.set(label, (counts.get(label) || 0) + 1);
      if (score !== undefined) {
        scoreSum += score;
        scoreCount += 1;
      }
    }

    const avgScore = scoreCount > 0 ? Number((scoreSum / scoreCount).toFixed(2)) : '-';
    if (counts.size === 0) {
      summaryRows.push({
        [t('规则名称')]: ruleLabel,
        [t('判断类型')]: rule.questionType,
        [t('已评条目数')]: 0,
        [t('结论项')]: t('暂无结果'),
        [t('数量')]: 0,
        [t('占比')]: '0%',
        [t('平均分')]: avgScore,
      });
    } else {
      for (const [label, count] of Array.from(counts.entries()).sort((a, b) => b[1] - a[1])) {
        summaryRows.push({
          [t('规则名称')]: ruleLabel,
          [t('判断类型')]: rule.questionType,
          [t('已评条目数')]: ruleResults.length,
          [t('结论项')]: cell(label),
          [t('数量')]: count,
          [t('占比')]: `${Math.round((count / Math.max(1, ruleResults.length)) * 100)}%`,
          [t('平均分')]: avgScore,
        });
      }
    }
  });

  const wb = XLSX.utils.book_new();
  const detailSheet = XLSX.utils.json_to_sheet(
    detailRows.length > 0 ? detailRows : [{ [t('提示')]: t('当前无可导出的材料条目') }],
  );
  detailSheet['!cols'] = [
    { wch: 18 },
    { wch: 24 },
    { wch: 26 },
    { wch: 10 },
    { wch: 48 },
    ...rules.flatMap(() => [{ wch: 18 }, { wch: 18 }, { wch: 10 }, { wch: 12 }, { wch: 22 }]),
  ];
  XLSX.utils.book_append_sheet(wb, detailSheet, t('处理结果明细'));

  const summarySheet = XLSX.utils.json_to_sheet(
    summaryRows.length > 0 ? summaryRows : [{ [t('提示')]: t('当前无规则统计数据') }],
  );
  summarySheet['!cols'] = [
    { wch: 24 },
    { wch: 10 },
    { wch: 12 },
    { wch: 22 },
    { wch: 10 },
    { wch: 10 },
    { wch: 10 },
  ];
  XLSX.utils.book_append_sheet(wb, summarySheet, t('规则结论统计'));

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export function exportAsJson(bundle: ExportBundle): string {
  const { items, rules, results, reviews } = bundle;
  const resultMap = new Map<string, DecisionResult>();
  for (const r of results) resultMap.set(`${r.itemId}:${r.ruleId}`, r);
  const reviewMap = new Map<string, HumanReview>();
  for (const rev of reviews) reviewMap.set(`${rev.itemId}:${rev.ruleId}`, rev);

  const exportKeys = uniqueNames(rules.map(rule => rule.key || rule.id), '_');
  const records = items.map((item) => {
    const decisions: Record<string, unknown> = Object.create(null);
    for (const [index, rule] of rules.entries()) {
      const exportKey = exportKeys[index];
      const res = resultMap.get(`${item.id}:${rule.id}`);
      const rev = reviewMap.get(`${item.id}:${rule.id}`);
      decisions[exportKey] = {
        ruleName: rule.name,
        questionType: rule.questionType,
        aiVerdict: res?.verdictLabel ?? null,
        confidence: res?.confidence ?? null,
        noulProb: res?.noulProb ?? null,
        choiceValue: res?.choiceValue ?? null,
        scoreValue: res?.scoreValue ?? null,
        probabilities: res?.probabilities ?? null,
        humanReview: rev
          ? {
              status: rev.status,
              overrideVerdict: rev.overrideVerdict,
              note: rev.note,
              updatedAt: rev.updatedAt,
            }
          : null,
        finalVerdict:
          rev && rev.status === 'overridden' && rev.overrideVerdict
            ? rev.overrideVerdict
            : (res?.verdictLabel ?? null),
      };
    }
    return {
      id: item.id,
      title: item.title,
      sourcePath: item.sourcePath,
      sourceKind: item.sourceKind,
      status: item.status,
      primaryText: item.primaryText,
      fields: item.fields,
      decisions,
    };
  });

  return JSON.stringify({ exportedAt: new Date().toISOString(), count: records.length, items: records }, null, 2);
}

export function exportAsMarkdown(bundle: ExportBundle, workspaceName: string, locale: Locale = 'zh-CN'): string {
  const t = (key: MessageKey, ...args: unknown[]) => reportT(locale, key, ...args);
  const { items, rules, results, reviews } = bundle;
  const resultMap = new Map<string, DecisionResult>();
  for (const r of results) resultMap.set(`${r.itemId}:${r.ruleId}`, r);
  const reviewMap = new Map<string, HumanReview>();
  for (const rev of reviews) reviewMap.set(`${rev.itemId}:${rev.ruleId}`, rev);

  const lines: string[] = [
    `# ${t('{0} — AI 材料处理导出报告', workspaceName)}`,
    '',
    `- ${t('导出时间：{0}', new Date().toISOString())}`,
    `- ${t('材料总数：{0}', items.length)}`,
    `- ${t('规则数量：{0}', rules.length)}`,
    `- ${t('人工复核记录：{0}', reviews.length)}`,
    '',
    '## ' + t('结果明细'),
    '',
  ];

  items.forEach((item, idx) => {
    lines.push(`### ${idx + 1}. ${item.title}`);
    lines.push(`- ${t('来源：{0} | 状态：{1}', '`' + item.sourcePath + '`', item.status)}`);
    lines.push(`- ${t('内容摘要：{0}', item.primaryText.replace(/\n+/g, ' ').slice(0, 180))}`);
    for (const rule of rules) {
      const res = resultMap.get(`${item.id}:${rule.id}`);
      const rev = reviewMap.get(`${item.id}:${rule.id}`);
      const aiStr = res ? t('{0}（置信度 {1}%）', res.verdictLabel, Math.round(res.confidence * 100)) : t('未评估');
      const revStr = rev
        ? t(' → 人工复核：{0}{1}', rev.status === 'overridden' ? rev.overrideVerdict : rev.status, rev.note ? t('（{0}）', rev.note) : '')
        : '';
      lines.push(`- **${rule.name}**${t('：')}${aiStr}${revStr}`);
    }
    lines.push('');
  });

  return lines.join('\n');
}
