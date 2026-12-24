import * as XLSX from 'xlsx';
import type { DecisionResult, DecisionRule, HumanReview, MaterialItem } from '../../shared/types.js';

const XLSX_MAX_CELL_CHARS = 32767;
const XLSX_TRUNCATED_SUFFIX = '\n…（内容超过 Excel 单元格 32767 字符上限已截断，完整正文请导出 CSV 或 JSON）';

function xlsxCellText(value: string): string {
  if (value.length <= XLSX_MAX_CELL_CHARS) return value;
  return value.slice(0, XLSX_MAX_CELL_CHARS - XLSX_TRUNCATED_SUFFIX.length) + XLSX_TRUNCATED_SUFFIX;
}

function uniqueRuleLabels(rules: DecisionRule[]): string[] {
  const seen = new Map<string, number>();
  return rules.map((rule) => {
    const base = rule.name || rule.key || '规则';
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base} #${count}`;
  });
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

export function exportAsCsv(bundle: ExportBundle): string {
  const { items, rules, results, reviews } = bundle;
  const resultMap = new Map<string, DecisionResult>();
  for (const r of results) resultMap.set(`${r.itemId}:${r.ruleId}`, r);
  const reviewMap = new Map<string, HumanReview>();
  for (const rev of reviews) reviewMap.set(`${rev.itemId}:${rev.ruleId}`, rev);

  const ruleLabels = uniqueRuleLabels(rules);
  const headers = ['条目ID', '标题', '来源路径', '状态', '正文内容'];
  rules.forEach((_rule, idx) => {
    const label = ruleLabels[idx];
    headers.push(
      `${label}（最终结论）`,
      `${label}（AI判定）`,
      `${label}（置信度）`,
      `${label}（人工复核状态）`,
      `${label}（人工备注）`,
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
        rev ? rev.status : '未复核',
        rev ? rev.note : '',
      );
    }
    lines.push(row.map((v) => csvEscape(String(v ?? ''))).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

export function exportAsXlsx(bundle: ExportBundle): Buffer {
  const { items, rules, results, reviews } = bundle;
  const resultMap = new Map<string, DecisionResult>();
  for (const r of results) resultMap.set(`${r.itemId}:${r.ruleId}`, r);
  const reviewMap = new Map<string, HumanReview>();
  for (const rev of reviews) reviewMap.set(`${rev.itemId}:${rev.ruleId}`, rev);

  // Sheet 1: Detailed results
  const ruleLabels = uniqueRuleLabels(rules);
  const detailRows: Record<string, string | number>[] = items.map((item) => {
    const row: Record<string, string | number> = {
      条目ID: item.id,
      标题: xlsxCellText(item.title),
      来源路径: xlsxCellText(item.sourcePath),
      状态: item.status,
      正文内容: xlsxCellText(item.primaryText),
    };
    rules.forEach((rule, idx) => {
      const label = ruleLabels[idx];
      const res = resultMap.get(`${item.id}:${rule.id}`);
      const rev = reviewMap.get(`${item.id}:${rule.id}`);
      const aiVerdict = res ? res.verdictLabel : '';
      const finalVerdict =
        rev && rev.status === 'overridden' && rev.overrideVerdict ? rev.overrideVerdict : aiVerdict;
      row[`${label}（最终结论）`] = xlsxCellText(finalVerdict);
      row[`${label}（AI判定）`] = xlsxCellText(aiVerdict);
      row[`${label}（置信度）`] = res ? `${Math.round(res.confidence * 100)}%` : '';
      row[`${label}（人工复核）`] = rev ? (rev.status === 'overridden' ? '已改判' : '已确认') : '未复核';
      row[`${label}（人工备注）`] = xlsxCellText(rev ? rev.note : '');
    });
    return row;
  });

  // Sheet 2: Per-rule summary distribution
  const summaryRows: Record<string, string | number>[] = [];
  rules.forEach((rule, idx) => {
    const ruleLabel = xlsxCellText(ruleLabels[idx]);
    const ruleResults = results.filter((r) => r.ruleId === rule.id);
    const counts = new Map<string, number>();
    let scoreSum = 0;
    let scoreCount = 0;

    for (const r of ruleResults) {
      const rev = reviewMap.get(`${r.itemId}:${r.ruleId}`);
      const label =
        rev?.status === 'overridden' && rev.overrideVerdict
          ? rev.overrideVerdict
          : rule.questionType === 'noul'
            ? r.verdictLabel.startsWith('是')
              ? '是'
              : '否'
            : r.verdictLabel;
      counts.set(label, (counts.get(label) || 0) + 1);
      if (typeof r.scoreValue === 'number') {
        scoreSum += r.scoreValue;
        scoreCount += 1;
      }
    }

    const avgScore = scoreCount > 0 ? Number((scoreSum / scoreCount).toFixed(2)) : '-';
    if (counts.size === 0) {
      summaryRows.push({
        规则名称: ruleLabel,
        判断类型: rule.questionType,
        已评条目数: 0,
        结论项: '暂无结果',
        数量: 0,
        占比: '0%',
        平均分: avgScore,
      });
    } else {
      for (const [label, count] of Array.from(counts.entries()).sort((a, b) => b[1] - a[1])) {
        summaryRows.push({
          规则名称: ruleLabel,
          判断类型: rule.questionType,
          已评条目数: ruleResults.length,
          结论项: xlsxCellText(label),
          数量: count,
          占比: `${Math.round((count / Math.max(1, ruleResults.length)) * 100)}%`,
          平均分: avgScore,
        });
      }
    }
  });

  const wb = XLSX.utils.book_new();
  const detailSheet = XLSX.utils.json_to_sheet(
    detailRows.length > 0 ? detailRows : [{ 提示: '当前无可导出的材料条目' }],
  );
  detailSheet['!cols'] = [
    { wch: 18 },
    { wch: 24 },
    { wch: 26 },
    { wch: 10 },
    { wch: 48 },
    ...rules.flatMap(() => [{ wch: 18 }, { wch: 18 }, { wch: 10 }, { wch: 12 }, { wch: 22 }]),
  ];
  XLSX.utils.book_append_sheet(wb, detailSheet, '处理结果明细');

  const summarySheet = XLSX.utils.json_to_sheet(
    summaryRows.length > 0 ? summaryRows : [{ 提示: '当前无规则统计数据' }],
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
  XLSX.utils.book_append_sheet(wb, summarySheet, '规则结论统计');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export function exportAsJson(bundle: ExportBundle): string {
  const { items, rules, results, reviews } = bundle;
  const resultMap = new Map<string, DecisionResult>();
  for (const r of results) resultMap.set(`${r.itemId}:${r.ruleId}`, r);
  const reviewMap = new Map<string, HumanReview>();
  for (const rev of reviews) reviewMap.set(`${rev.itemId}:${rev.ruleId}`, rev);

  const records = items.map((item) => {
    const decisions: Record<string, unknown> = {};
    const seenKeys = new Map<string, number>();
    for (const rule of rules) {
      const baseKey = rule.key || rule.id;
      const count = (seenKeys.get(baseKey) || 0) + 1;
      seenKeys.set(baseKey, count);
      const exportKey = count === 1 ? baseKey : `${baseKey}_${count}`;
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

export function exportAsMarkdown(bundle: ExportBundle, workspaceName: string): string {
  const { items, rules, results, reviews } = bundle;
  const resultMap = new Map<string, DecisionResult>();
  for (const r of results) resultMap.set(`${r.itemId}:${r.ruleId}`, r);
  const reviewMap = new Map<string, HumanReview>();
  for (const rev of reviews) reviewMap.set(`${rev.itemId}:${rev.ruleId}`, rev);

  const lines: string[] = [
    `# ${workspaceName} — AI 材料处理导出报告`,
    '',
    `- 导出时间：${new Date().toISOString()}`,
    `- 材料总数：${items.length}`,
    `- 规则数量：${rules.length}`,
    `- 人工复核记录：${reviews.length}`,
    '',
    '## 结果明细',
    '',
  ];

  items.forEach((item, idx) => {
    lines.push(`### ${idx + 1}. ${item.title}`);
    lines.push(`- 来源：\`${item.sourcePath}\` | 状态：${item.status}`);
    lines.push(`- 内容摘要：${item.primaryText.replace(/\n+/g, ' ').slice(0, 180)}`);
    for (const rule of rules) {
      const res = resultMap.get(`${item.id}:${rule.id}`);
      const rev = reviewMap.get(`${item.id}:${rule.id}`);
      const aiStr = res ? `${res.verdictLabel}（置信度 ${Math.round(res.confidence * 100)}%）` : '未评估';
      const revStr = rev
        ? ` → 人工复核：${rev.status === 'overridden' ? rev.overrideVerdict : rev.status}${rev.note ? `（${rev.note}）` : ''}`
        : '';
      lines.push(`- **${rule.name}**：${aiStr}${revStr}`);
    }
    lines.push('');
  });

  return lines.join('\n');
}
