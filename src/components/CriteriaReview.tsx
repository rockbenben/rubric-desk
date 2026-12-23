import { useState } from 'react';
import type { CriteriaChange, RankingPlan, VersionRanking } from '../../shared/backtest';

export function OptimizationResult({ ranking, size }: { ranking: VersionRanking; size: number }) {
  const base = ranking.optimizedFrom;
  if (!base) return null;
  const before = ranking.rows.find(row => row.number === base)!;
  const after = ranking.rows.find(row => row.number === base + 1)!;
  const delta = after.correct - before.correct;
  const percent = (n: number) => Number((100 * n / size).toFixed(2));
  const outcome = delta ? (delta > 0 ? '提升' : '下降') + percent(Math.abs(delta)) + ' 个百分点' : '准确率持平';
  return <div className="optimization-result">
    <strong>优化前 V{base} {percent(before.correct)}% → 优化后 V{base + 1} {percent(after.correct)}% · {outcome}</strong>
    <p>两版均重新判断了 {size} 题。建议参考了这批错题，请另用未参与优化的材料验证效果。</p>
  </div>;
}

export function CriteriaReview({ plan, pending, size, onApprove }: {
  plan: RankingPlan; pending: boolean; size: number; onApprove: (changes: CriteriaChange[]) => void;
}) {
  const [drafts, setDrafts] = useState(() => plan.suggestions.map(s => ({
    ...s, selected: true, value: s.threshold?.toString() ?? '',
  })));
  const [open, setOpen] = useState(false);
  if (!plan.last?.mistakes?.length || plan.blocked[plan.head]) return null;
  if (!plan.last.rows.some(row => row.number === plan.head)) {
    return <p>勾选当前版本 V{plan.head} 和历史版本一起回测后，可分析当前判断标准。</p>;
  }
  if (!drafts.length) return <p>当前版本没有仍在反复出错的题目，暂无优化建议。</p>;
  const update = (key: string, patch: Partial<typeof drafts[number]>) =>
    setDrafts(prev => prev.map(d => d.key === key ? { ...d, ...patch } : d));
  const selected = drafts.filter(d => d.selected);
  const valid = selected.length > 0 && selected.every(d => d.instructions.trim() &&
    (d.threshold === undefined || (d.value !== '' && Number(d.value) >= 0 && Number(d.value) <= 1)) &&
    (d.instructions.trim() !== d.original.trim() || (d.threshold !== undefined && Number(d.value) !== d.originalThreshold)));
  return <div className="criteria-review">
    <div className="desk-line">
      <b>判断标准优化建议 · {drafts.length} 个问题</b>
      <button className="btn" disabled={pending} onClick={() => setOpen(!open)}>{open ? '收起建议' : '查看修改建议'}</button>
    </div>
    <small>根据 V{plan.head} 仍答错的重复错题在本地归纳。请核对推测的原因，测试材料不会加入示例。</small>
    {open && <>
      {drafts.map(d => <article key={d.key}>
        <label><input type="checkbox" checked={d.selected} disabled={pending}
          onChange={e => update(d.key, { selected: e.target.checked })}/> {d.name} · {d.count} 道反复错题</label>
        <ul>{d.findings.map(line => <li key={line}>{line}</li>)}</ul>
        <small>当前标准</small><p className="snapshot">{d.original || '未填写'}</p>
        <label>建议标准（可编辑）
          <textarea className="input" rows={5} value={d.instructions} maxLength={20000} disabled={pending || !d.selected}
            onChange={e => update(d.key, { instructions: e.target.value })}/>
        </label>
        {d.threshold !== undefined && <label>是非题阈值 · 原值 {d.originalThreshold} →
          <input className="input" type="number" min="0" max="1" step="any" value={d.value}
            disabled={pending || !d.selected} onChange={e => update(d.key, { value: e.target.value })}/>
        </label>}
      </article>)}
      <p>确认后创建 V{plan.head + 1}，用相同模型和 {plan.sets.length} 套题重测修改前后两版，共 {2 * size} 次判断。
        停止回测也会保留新版本。{!valid && '请勾选有修改的问题，填写标准并检查阈值。'}</p>
      <button className="btn btn-primary" disabled={!valid || pending} onClick={() => onApprove(selected.map(d => ({
        key: d.key, instructions: d.instructions, threshold: d.threshold === undefined ? undefined : Number(d.value),
      })))}>确认创建新版本并回测</button>
    </>}
  </div>;
}
