import React, { useEffect, useMemo, useState } from 'react';
import type { DecisionResult, DecisionRule, HumanReview, MaterialItem, ProcessingScheme } from '../../shared/types';
import { presets } from '../../shared/quick';
import { answers, prediction, reviewedAnswer } from '../../shared/learning';
import { LearnExample } from './LearnExample';
import { api } from '../api';

interface Props {
  schemes: ProcessingScheme[];
  workspaceId: string;
  items: MaterialItem[];
  rules: DecisionRule[];
  results: DecisionResult[];
  reviews: HumanReview[];
  lowConfidenceThreshold: number;
  onReviewed: () => Promise<void>;
}

export const StepReviewExport: React.FC<Props> = ({
  workspaceId,
  schemes,
  items,
  rules,
  results,
  reviews,
  lowConfidenceThreshold,
  onReviewed,
}) => {
  const [filter, setFilter] = useState<'all' | 'low_conf' | 'failed' | 'reviewed'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [verdictFilterRuleId, setVerdictFilterRuleId] = useState('');
  const [verdictFilterValue, setVerdictFilterValue] = useState('');
  const [exportFilteredOnly, setExportFilteredOnly] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [overrideVal, setOverrideVal] = useState('');
  const [noteVal, setNoteVal] = useState('');
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const resultMap = useMemo(() => {
    const m = new Map<string, DecisionResult>();
    results.forEach((r) => m.set(`${r.itemId}:${r.ruleId}`, r));
    return m;
  }, [results]);

  const reviewMap = useMemo(() => {
    const m = new Map<string, HumanReview>();
    reviews.forEach((r) => m.set(`${r.itemId}:${r.ruleId}`, r));
    return m;
  }, [reviews]);

  const getEffectiveLabel = (itemId: string, rule: DecisionRule): string => {
    const res = resultMap.get(`${itemId}:${rule.id}`);
    const rev = reviewMap.get(`${itemId}:${rule.id}`);
    if (rev?.status === 'overridden' && rev.overrideVerdict) return rev.overrideVerdict;
    if (!res) return '';
    if (rule.questionType === 'noul') return res.verdictLabel.startsWith('是') ? '是' : '否';
    return res.verdictLabel;
  };

  // Per-rule outcome distribution summary
  const ruleStats = useMemo(() => {
    return rules.map((rule) => {
      const ruleResults = results.filter((r) => r.ruleId === rule.id);
      const counts = new Map<string, number>();
      let scoreSum = 0;
      let scoreCount = 0;
      let lowConfCount = 0;

      for (const r of ruleResults) {
        if (r.confidence < lowConfidenceThreshold) lowConfCount += 1;
        const effectiveLabel = getEffectiveLabel(r.itemId, rule) || r.verdictLabel;
        counts.set(effectiveLabel, (counts.get(effectiveLabel) || 0) + 1);
        if (typeof r.scoreValue === 'number') {
          scoreSum += r.scoreValue;
          scoreCount += 1;
        }
      }

      const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
      const breakdown = sorted.slice(0, 6);
      const allVerdicts = sorted.map(([label]) => label);
      const avgScore = scoreCount > 0 ? (scoreSum / scoreCount).toFixed(2) : null;
      return {
        rule,
        total: ruleResults.length,
        lowConfCount,
        avgScore,
        breakdown,
        allVerdicts,
      };
    });
  }, [rules, results, reviewMap, lowConfidenceThreshold]);

  const lowConfItemCount = useMemo(
    () =>
      items.filter((item) =>
        rules.some((r) => {
          const res = resultMap.get(`${item.id}:${r.id}`);
          return res && res.confidence < lowConfidenceThreshold;
        }),
      ).length,
    [items, rules, resultMap, lowConfidenceThreshold],
  );

  const failedItemCount = useMemo(
    () => items.filter((item) => item.status === 'failed' || item.status === 'blocked').length,
    [items],
  );

  const reviewedItemCount = useMemo(
    () => items.filter((item) => rules.some((r) => reviewMap.has(`${item.id}:${r.id}`))).length,
    [items, rules, reviewMap],
  );

  const availableVerdictsForSelectedRule = useMemo(() => {
    if (!verdictFilterRuleId) return [];
    const stat = ruleStats.find((s) => s.rule.id === verdictFilterRuleId);
    return stat ? stat.allVerdicts : [];
  }, [verdictFilterRuleId, ruleStats]);

  useEffect(() => {
    if (verdictFilterValue && !availableVerdictsForSelectedRule.includes(verdictFilterValue)) {
      setVerdictFilterValue('');
    }
  }, [verdictFilterValue, availableVerdictsForSelectedRule]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const selectedRule = rules.find((r) => r.id === verdictFilterRuleId);
    return items.filter((item) => {
      const itemResults = rules.map((r) => resultMap.get(`${item.id}:${r.id}`)).filter(Boolean) as DecisionResult[];
      const itemReviews = rules.map((r) => reviewMap.get(`${item.id}:${r.id}`)).filter(Boolean) as HumanReview[];
      if (filter === 'low_conf' && !itemResults.some((r) => r.confidence < lowConfidenceThreshold)) {
        return false;
      }
      if (filter === 'failed' && item.status !== 'failed' && item.status !== 'blocked') {
        return false;
      }
      if (filter === 'reviewed' && itemReviews.length === 0) {
        return false;
      }
      if (selectedRule && verdictFilterValue) {
        const eff = getEffectiveLabel(item.id, selectedRule);
        if (eff !== verdictFilterValue) return false;
      }
      if (q) {
        const haystack = `${item.title} ${item.sourcePath} ${item.primaryText} ${Object.values(item.fields || {}).join(' ')}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [
    items,
    rules,
    resultMap,
    reviewMap,
    filter,
    lowConfidenceThreshold,
    searchQuery,
    verdictFilterRuleId,
    verdictFilterValue,
  ]);

  const isFiltered =
    filter !== 'all' || Boolean(searchQuery.trim()) || Boolean(verdictFilterRuleId && verdictFilterValue);

  const handleExport = async (format: 'xlsx' | 'csv' | 'json' | 'md') => {
    if (exporting || (exportFilteredOnly && !filteredItems.length)) return;
    setExporting(true);
    setError('');
    try {
      const itemIds =
        exportFilteredOnly && isFiltered && filteredItems.length < items.length
          ? filteredItems.map((i) => i.id)
          : undefined;
      const { blob, filename } = await api.exportWorkspace(workspaceId, format, itemIds);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const handleSaveReview = async (
    itemId: string,
    ruleId: string,
    status: HumanReview['status'],
    overrideVerdict: string,
    note: string,
  ) => {
    setSaving(true);
    setNotice('');
    setError('');
    try {
      await api.saveReview(workspaceId, { itemId, ruleId, status, overrideVerdict, note });
      setEditingKey(null);
      setOverrideVal('');
      setNoteVal('');
      await onReviewed();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleFeedbackExample = async (
    rule: DecisionRule,
    item: MaterialItem,
    polarity: 'positive' | 'negative',
  ) => {
    setSaving(true);
    setNotice('');
    setError('');
    try {
      const sampleText = `${item.title}: ${item.primaryText}`.slice(0, 260);
      await api.addRuleExample(rule.id, {
        sourceItemId: item.id,
        polarity,
        text: sampleText,
        note: '来自人工复核反哺',
      });
      await onReviewed();
      setNotice(
        `已将该条目加入「${rule.name}」的${polarity === 'positive' ? '正例' : '反例'}示范，规则版本已自动递增，回到「批量执行」可一键增量重评。`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleBulkApprove = async () => {
    setSaving(true);
    setNotice('');
    setError('');
    try {
      const threshold = Math.max(0.85, lowConfidenceThreshold);
      const res = await api.bulkApproveReviews(workspaceId, threshold, filteredItems.map(item => item.id));
      await onReviewed();
      setNotice(`已一键批量确认 ${res.approvedCount} 条高置信度（≥${Math.round(threshold * 100)}%）结果，剩余低置信度条目可重点复核。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {ruleStats.length > 0 && results.length > 0 && (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">规则结论分布总览</h3>
              <p className="card-sub">已自动融合人工改判结论，点击任意结论条可快速筛选对应材料。</p>
            </div>
            <button className="btn btn-soft btn-sm" disabled={saving || !filteredItems.length} onClick={handleBulkApprove}>
              确认{isFiltered ? "筛选范围" : "全部材料"}内高置信度结果（≥{Math.round(Math.max(0.85, lowConfidenceThreshold) * 100)}%）
            </button>
          </div>
          <div className="grid-3">
            {ruleStats.map((st) => (
              <div key={st.rule.id} className="item-card">
                <div className="space-between">
                  <strong style={{ fontSize: 13 }}>{st.rule.name}</strong>
                  <span className="badge badge-blue">
                    {st.rule.questionType === 'noul' ? '是非' : st.rule.questionType === 'choice' ? '分类' : '评分'}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: 12 }}>
                  已评 {st.total} 条 · 低置信度 {st.lowConfCount} 条
                  {st.avgScore !== null ? ` · 平均分 ${st.avgScore}` : ''}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                  {st.breakdown.map(([label, count]) => {
                    const pct = st.total > 0 ? Math.round((count / st.total) * 100) : 0;
                    const active = verdictFilterRuleId === st.rule.id && verdictFilterValue === label;
                    return (
                      <div
                        key={label}
                        style={{
                          fontSize: 12,
                          cursor: 'pointer',
                          padding: '2px 4px',
                          borderRadius: 4,
                          background: active ? 'var(--accent-soft)' : 'transparent',
                        }}
                        title="点击筛选该结论下的全部材料"
                        onClick={() => {
                          if (active) {
                            setVerdictFilterRuleId('');
                            setVerdictFilterValue('');
                          } else {
                            setVerdictFilterRuleId(st.rule.id);
                            setVerdictFilterValue(label);
                          }
                        }}
                      >
                        <div className="space-between">
                          <span>{label}</span>
                          <span>
                            {count} ({pct}%)
                          </span>
                        </div>
                        <div className="progress-track" style={{ height: 5, marginTop: 2 }}>
                          <div className="progress-fill" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
          {notice && (
            <div style={{ marginTop: 12, padding: '8px 12px', borderRadius: 8, background: 'var(--success-soft)', color: 'var(--success)', fontSize: 13 }}>
              {notice}
            </div>
          )}
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">5. 人工复核与结果导出</h2>
            <p className="card-sub">
              支持关键词搜索、按规则结论筛选与低置信度优先复核；导出生成全新文件，原始材料始终保持不变。
            </p>
          </div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {isFiltered && (
              <label className="row" style={{ fontSize: 12, cursor: 'pointer', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={exportFilteredOnly}
                  onChange={(e) => setExportFilteredOnly(e.target.checked)}
                />
                仅导出当前筛选（{filteredItems.length} 条）
              </label>
            )}
            <button
              className="btn btn-primary btn-sm"
              disabled={exporting || (exportFilteredOnly && !filteredItems.length)}
              onClick={() => void handleExport('xlsx')}
            >
              导出 Excel (.xlsx)
            </button>
            <button
              className="btn btn-soft btn-sm"
              disabled={exporting || (exportFilteredOnly && !filteredItems.length)}
              onClick={() => void handleExport('csv')}
            >
              导出 CSV
            </button>
            <button
              className="btn btn-sm"
              disabled={exporting || (exportFilteredOnly && !filteredItems.length)}
              onClick={() => void handleExport('json')}
            >
              导出 JSON
            </button>
            <button
              className="btn btn-sm"
              disabled={exporting || (exportFilteredOnly && !filteredItems.length)}
              onClick={() => void handleExport('md')}
            >
              导出 Markdown
            </button>
          </div>
        </div>

        {error && (
          <div style={{ marginBottom: 12, padding: '8px 12px', borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 13 }}>
            {error}
          </div>
        )}

        <div className="row" style={{ marginBottom: 10, flexWrap: 'wrap' }}>
          <button className={`btn btn-sm ${filter === 'all' ? 'btn-soft' : ''}`} onClick={() => setFilter('all')}>
            全部材料（{items.length}）
          </button>
          <button className={`btn btn-sm ${filter === 'low_conf' ? 'btn-soft' : ''}`} onClick={() => setFilter('low_conf')}>
            低置信度优先（{lowConfItemCount}）
          </button>
          <button className={`btn btn-sm ${filter === 'failed' ? 'btn-soft' : ''}`} onClick={() => setFilter('failed')}>
            失败/安全拦截（{failedItemCount}）
          </button>
          <button className={`btn btn-sm ${filter === 'reviewed' ? 'btn-soft' : ''}`} onClick={() => setFilter('reviewed')}>
            已人工复核（{reviewedItemCount}）
          </button>
        </div>

        <div className="row" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
          <input
            className="input"
            style={{ flex: 1, minWidth: 200 }}
            placeholder="搜索标题、正文、路径或字段关键词..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {rules.length > 0 && (
            <>
              <select
                className="select"
                style={{ width: 'auto', minWidth: 160 }}
                value={verdictFilterRuleId}
                onChange={(e) => {
                  setVerdictFilterRuleId(e.target.value);
                  setVerdictFilterValue('');
                }}
              >
                <option value="">按规则筛选：全部规则</option>
                {rules.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              {verdictFilterRuleId && (
                <select
                  className="select"
                  style={{ width: 'auto', minWidth: 140 }}
                  value={verdictFilterValue}
                  onChange={(e) => setVerdictFilterValue(e.target.value)}
                >
                  <option value="">全部结论</option>
                  {availableVerdictsForSelectedRule.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          {isFiltered && (
            <button
              className="btn btn-sm"
              onClick={() => {
                setFilter('all');
                setSearchQuery('');
                setVerdictFilterRuleId('');
                setVerdictFilterValue('');
                setExportFilteredOnly(false);
              }}
            >
              重置筛选
            </button>
          )}
        </div>

        {filteredItems.length === 0 ? (
          <p className="muted">当前筛选条件下没有条目。</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {filteredItems.map((item) => (
              <div key={item.id} className="item-card">
                <div className="space-between">
                  <div className="row">
                    <strong>{item.title}</strong>
                    <span className="badge">{item.sourcePath}</span>
                    <span
                      className={`badge ${
                        item.status === 'done'
                          ? 'badge-green'
                          : item.status === 'failed' || item.status === 'blocked'
                            ? 'badge-danger'
                            : ''
                      }`}
                    >
                      {item.status}
                    </span>
                  </div>
                </div>
                <p className="muted" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                  {item.primaryText.slice(0, 260)}
                  {item.primaryText.length > 260 ? '...' : ''}
                </p>
                {item.lastError && (
                  <div style={{ fontSize: 12, color: 'var(--danger)' }}>错误记录：{item.lastError}</div>
                )}

                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                  {rules.map((rule) => {
                    const key = `${item.id}:${rule.id}`;
                    const res = resultMap.get(key);
                    const rev = reviewMap.get(key);
                    const isEditing = editingKey === key;
                    const source = rule.templateSource;
                    const template = source && [...schemes, ...presets].find(t => t.id === source.id);
                    const expected = res && rev && !rev.automatic && rev.status !== 'flagged'
                      ? reviewedAnswer(rule, res, rev.status === 'approved' ? res.verdictLabel : rev.overrideVerdict)
                      : undefined;

                    return (
                      <div
                        key={rule.id}
                        style={{
                          background: 'var(--surface-subtle)',
                          padding: '8px 10px',
                          borderRadius: 8,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <div className="space-between" style={{ flexWrap: 'wrap', gap: 6 }}>
                          <div className="row" style={{ fontSize: 13, flexWrap: 'wrap' }}>
                            <strong>{rule.name}</strong>
                            <span>AI：{res ? (source && rule.questionType === 'score'
                              ? res.verdictLabel.split(' (')[0] + ' · 按 ' + prediction(rule, res) + ' 分统计'
                              : res.verdictLabel) : '未评估'}</span>
                            {res && (
                              <span
                                className={`badge ${
                                  res.confidence < lowConfidenceThreshold ? 'badge-warn' : 'badge-green'
                                }`}
                              >
                                置信度 {Math.round(res.confidence * 100)}%
                              </span>
                            )}
                            {rev && (
                              <span className="badge badge-blue">
                                {rev.automatic ? '批量确认 · 未计入准确率' : rev.status === 'overridden' ? `人工改判为 ${rev.overrideVerdict}` : '人工已确认'}
                                {rev.note ? `（${rev.note}）` : ''}
                              </span>
                            )}
                          </div>
                          <div className="row">
                            <button
                              className="btn btn-sm"
                              disabled={saving || !res}
                              onClick={() => handleSaveReview(item.id, rule.id, 'approved', res?.verdictLabel || '', '')}
                            >
                              确认无误
                            </button>
                            <button
                              className="btn btn-sm"
                              disabled={saving || !res}
                              onClick={() => {
                                setEditingKey(isEditing ? null : key);
                                setOverrideVal(source ? expected ?? '' : rev?.overrideVerdict || res?.verdictLabel || '');
                                setNoteVal(rev?.note || '');
                              }}
                            >
                              人工改判
                            </button>
                            <button
                              className="btn btn-sm"
                              disabled={saving}
                              title="将此条目作为正例示范教给该规则"
                              onClick={() => handleFeedbackExample(rule, item, 'positive')}
                            >
                              +正例
                            </button>
                            <button
                              className="btn btn-sm"
                              disabled={saving}
                              title="将此条目作为反例示范教给该规则"
                              onClick={() => handleFeedbackExample(rule, item, 'negative')}
                            >
                              +反例
                            </button>
                          </div>
                        </div>

                        {res && expected && source && template && !isEditing && <LearnExample
                          source={template} sourceId={res.id} sourceItemId={item.id} rule={{ ...rule, key: source.key }} material={item.primaryText}
                          expected={expected} schemes={schemes} onSaved={onReviewed} reason={rev?.note}/>}
                        {isEditing && (
                          <div className="row">
                            {source ? <select aria-label="正确答案" className="select" style={{ flex: 1 }}
                              value={overrideVal} onChange={e => setOverrideVal(e.target.value)}>
                              <option value="">选择正确答案</option>
                              {answers(rule).map(answer => <option key={answer}>{answer}</option>)}
                            </select> : <input
                              className="input"
                              style={{ flex: 1 }}
                              placeholder="输入人工最终结论..."
                              value={overrideVal}
                              onChange={(e) => setOverrideVal(e.target.value)}
                            />}
                            <input
                              className="input"
                              style={{ flex: 1 }}
                              placeholder="复核备注（可选）"
                              value={noteVal}
                              onChange={(e) => setNoteVal(e.target.value)}
                            />
                            <button
                              className="btn btn-primary btn-sm"
                              disabled={saving || !overrideVal.trim()}
                              onClick={() =>
                                handleSaveReview(item.id, rule.id, 'overridden', overrideVal.trim(), noteVal.trim())
                              }
                            >
                              保存改判
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
