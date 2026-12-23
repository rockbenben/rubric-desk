import { useState } from 'react';
import type { ErrorGroup, ReleaseMonitor } from '../../shared/learning';

const dimensions = [['questions', '判断问题'], ['materials', '材料类型'], ['directions', '误判方向']] as const;
const rounded = (n: number) => Number(n.toFixed(2));

function ErrorRate({ count }: { count: ErrorGroup['current'] }) {
  return <span>{count.reviewed ? <>{count.errors}/{count.reviewed}
    <small>{rounded(100 * count.errors / count.reviewed)}%</small></> : '—'}</span>;
}

export function DeclineAnalysis({ monitor }: { monitor: ReleaseMonitor }) {
  const [tab, setTab] = useState(0);
  const [index, setIndex] = useState(0);
  const { analysis, decline, trends } = monitor;
  if (decline.drop === undefined) return null;
  if (!analysis) return <p>正在对比两组错题…</p>;
  const [dimension, label] = dimensions[tab];
  const rows = analysis[dimension];
  const active = rows[index] ?? rows[0];
  const { previous, current } = trends.hundred;
  return <div className="decline-analysis">
    <h3>{decline.drop > 0 ? '准确率下滑原因分析' : '近期错题对比'}</h3>
    <p>此前 {previous.reviewed} 条中错 {analysis.mistakes.length - analysis.recentErrors} 条，最近 {current.reviewed} 条中错 {analysis.recentErrors} 条。
      {decline.drop <= 0 && '整体准确率未下降。'}</p>
    {!active ? <small>两组均无错题。</small> : <>
      <div className="trend-ranges" role="group" aria-label="错题分析维度">
        {dimensions.map(([key, name], i) => <button className="plain" key={key} aria-pressed={i === tab}
          onClick={() => { setTab(i); setIndex(0); }}>{name}</button>)}
      </div>
      <div className="cause-table" key={dimension}>
        <div className="cause-row">
          <b>{label}</b><b>此前</b><b>最近</b><b>影响</b>
        </div>
        {rows.map((row, i) => <button key={i} className="cause-row" aria-pressed={row === active}
          onClick={() => setIndex(i)}>
          <span>{row.label}</span>
          <ErrorRate count={row.previous}/><ErrorRate count={row.current}/>
          <b className={row.contribution > 0 ? 'below-limit' : ''}>{row.contribution === 0 ? '持平' :
            (row.contribution > 0 ? '拉低 ' : '拉高 ') + rounded(Math.abs(row.contribution))}</b>
        </button>)}
      </div>
      <small>表中为错题数 / 复核数及错误率。{dimension === 'directions' && '方向为模型 → 人工，分母为同一问题、同一人工答案的复核数。'}
        影响是该类错题占全部复核的比例变化，单位为百分点。三个维度分别统计，不能相加。</small>
      <section className="cause-detail" key={dimension + index}>
        <strong>{active.label} · {active.advice.length ? '优化建议' : '错题明细'}</strong>
        {active.advice.length > 0 && <ul>{active.advice.map(text => <li key={text}>{text}</li>)}</ul>}
        {(['current', 'previous'] as const).map(period => {
          const ids = active.mistakes.filter(i => (i < analysis.recentErrors) === (period === 'current'));
          return ids.length > 0 && <details key={period}>
            <summary>{period === 'current' ? '最近' : '此前'}错题（{ids.length}）</summary>
            {ids.map(i => {
              const m = analysis.mistakes[i];
              return <div className="cause-case" key={i}>
                <small>{new Date(m.time).toLocaleString('zh-CN', { hour12: false })} · {m.material}</small>
                <p>{m.preview || '无文字预览'}</p>
                {m.question} · 模型「{m.predicted}」 → 人工「{m.expected}」
              </div>;
            })}
          </details>;
        })}
      </section>
      <small>选择任意一行查看对应错题。统计只能提示排查方向，请核对原材料并用独立验证集检验修改。</small>
    </>}
  </div>;
}
