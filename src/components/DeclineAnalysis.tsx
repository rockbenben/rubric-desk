import * as i18n from '../i18n';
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
  if (!analysis) return <p>{i18n.t("正在对比两组错题…")}</p>;
  const [dimension, label] = dimensions[tab];
  const rows = analysis[dimension];
  const active = rows[index] ?? rows[0];
  const { previous, current } = trends.hundred;
  return <div className="decline-analysis">
    <h3>{decline.drop > 0 ? i18n.t("准确率下滑原因分析") : i18n.t("近期错题对比")}</h3>
    <p>{i18n.inline("此前", 0, 1)}{previous.reviewed}{i18n.inline("条中错", 1, 1)}{analysis.mistakes.length - analysis.recentErrors}{i18n.inline("条，最近", 1, 1)}{current.reviewed}{i18n.inline("条中错", 1, 1)}{analysis.recentErrors}{i18n.inline("条。", 1, 2)}
      {decline.drop <= 0 && i18n.t("整体准确率未下降。")}</p>
    {!active ? <small>{i18n.t("两组均无错题。")}</small> : <>
      <div className="trend-ranges" role="group" aria-label={i18n.t("错题分析维度")}>
        {dimensions.map(([key, name], i) => <button className="plain" key={key} aria-pressed={i === tab}
          onClick={() => { setTab(i); setIndex(0); }}>{i18n.known(name)}</button>)}
      </div>
      <div className="cause-table" key={dimension}>
        <div className="cause-row">
          <b>{i18n.known(label)}</b><b>{i18n.t("此前")}</b><b>{i18n.t("最近")}</b><b>{i18n.t("影响")}</b>
        </div>
        {rows.map((row, i) => <button key={i} className="cause-row" aria-pressed={row === active}
          onClick={() => setIndex(i)}>
          <span>{dimension === "materials" ? i18n.known(row.label) : row.label}</span>
          <ErrorRate count={row.previous}/><ErrorRate count={row.current}/>
          <b className={row.contribution > 0 ? 'below-limit' : ''}>{row.contribution === 0 ? i18n.t("持平") :
            (row.contribution > 0 ? i18n.t("拉低 ") : i18n.t("拉高 ")) + rounded(Math.abs(row.contribution))}</b>
        </button>)}
      </div>
      <small>{i18n.inline("表中为错题数 / 复核数及错误率。", 0, 2)}{dimension === 'directions' && i18n.t("方向为模型 → 人工，分母为同一问题、同一人工答案的复核数。")}
        {i18n.inline("影响是该类错题占全部复核的比例变化，单位为百分点。三个维度分别统计，不能相加。", 2, 0)}</small>
      <section className="cause-detail" key={dimension + index}>
        <strong>{active.label} · {active.advice.length ? i18n.t("优化建议") : i18n.t("错题明细")}</strong>
        {active.advice.length > 0 && <ul>{active.advice.map(text => <li key={text}>{i18n.known(text)}</li>)}</ul>}
        {(['current', 'previous'] as const).map(period => {
          const ids = active.mistakes.filter(i => (i < analysis.recentErrors) === (period === 'current'));
          return ids.length > 0 && <details key={period}>
            <summary>{period === 'current' ? i18n.t("最近") : i18n.t("此前")}{i18n.inline("错题（", 2, 2)}{ids.length}{i18n.t("）")}</summary>
            {ids.map(i => {
              const m = analysis.mistakes[i];
              return <div className="cause-case" key={i}>
                <small>{new Date(m.time).toLocaleString(i18n.getLocale(), { hour12: false })} · {m.material}</small>
                <p>{m.preview || i18n.t("无文字预览")}</p>
                {m.question}{i18n.inline("· 模型「", 1, 2)}{m.predicted}{i18n.inline("」 → 人工「", 2, 2)}{m.expected}{i18n.t("」")}</div>;
            })}
          </details>;
        })}
      </section>
      <small>{i18n.t("选择任意一行查看对应错题。统计只能提示排查方向，请核对原材料并用独立验证集检验修改。")}</small>
    </>}
  </div>;
}
