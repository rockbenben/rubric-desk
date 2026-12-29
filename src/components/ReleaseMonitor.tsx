import * as i18n from '../i18n';
import { useEffect, useRef, useState } from 'react';
import { Activity, X } from 'lucide-react';
import type { ReviewCount, ReleaseMonitor } from '../../shared/learning';
import { RepairPanel } from './RepairPanel';
import { DeclineAnalysis } from './DeclineAnalysis';
import { api } from '../api';

export const accuracy = ({ correct, reviewed }: ReviewCount) =>
  reviewed ? Number((100 * correct / reviewed).toFixed(2)) + '%' : i18n.t("暂无复核");

export function DeclineSummary({ monitor }: { monitor: ReleaseMonitor }) {
  const { current, previous } = monitor.trends.hundred;
  const { drop, minSamples, warning } = monitor.decline;
  if (drop === undefined) {
    return <span className="trend-wait">{i18n.inline("还需", 0, 1)}{100 + minSamples - current.reviewed - previous.reviewed}{i18n.inline("条有复核时间的记录才能比较 （最近", 1, 1)}{current.reviewed}{i18n.inline("条，此前", 1, 1)}{previous.reviewed}{i18n.inline("条）。", 1, 0)}</span>;
  }
  const change = drop === 0 ? i18n.t("持平") : (drop > 0 ? i18n.t("下降 ") : i18n.t("提高 ")) + Number(Math.abs(drop).toFixed(2)) + i18n.t(" 个百分点");
  return <span>{i18n.inline("此前", 0, 1)}{previous.reviewed}{i18n.inline("条", 1, 1)}{accuracy(previous)}{i18n.inline("→ 最近", 1, 1)}{current.reviewed}{i18n.inline("条", 1, 1)}{accuracy(current)} ·
    <b className={warning ? 'below-limit' : ''}> {change}</b></span>;
}

const windows = [
  ['week', '最近 7 天', '前 7 天'],
  ['month', '最近 30 天', '前 30 天'],
  ['hundred', '最近 100 条', '此前 100 条'],
] as const;

function AccuracyChart({ monitor }: { monitor: ReleaseMonitor }) {
  const [range, setRange] = useState(monitor.decline.warning ? 2 : 0);
  const [index, setIndex] = useState<number>();
  const [key, label, prior] = windows[range];
  const { current, previous, points } = monitor.trends[key];
  const difference = current.reviewed && previous.reviewed ?
    Number(((current.correct / current.reviewed - previous.correct / previous.reviewed) * 100).toFixed(2)) : undefined;
  const selected = points[index ?? -1] ?? points[points.length - 1];
  const details = (p: typeof selected) => (key === 'hundred' ? i18n.t("第 ") + p.label + i18n.t(" 条") : p.label) +
    ' · ' + accuracy(p) + (p.reviewed ? '（' + p.correct + '/' + p.reviewed + '）' : '');
  return <div className="review-trend">
    <div className="desk-line">
      <h3>{i18n.inline("准确率趋势 · V", 0, 2)}{monitor.versions[0].number}</h3>
      <div className="trend-ranges" role="group" aria-label={i18n.t("趋势范围")}>
        {windows.map(([id, name], i) => <button key={id} className="plain" aria-pressed={i === range}
          onClick={() => { setIndex(undefined); setRange(i); }}>{i18n.known(name)}</button>)}
      </div>
    </div>
    <div className="trend-summary">
      <strong>{accuracy(current)}</strong>{i18n.inline("答对", 1, 1)}{current.correct}{i18n.inline("/ 复核", 1, 1)}{current.reviewed}
      {difference !== undefined && <b className={difference < 0 ? 'below-limit' : ''}>
        {difference === 0 ? i18n.t("持平") : (difference > 0 ? i18n.t("提高 ") : i18n.t("下降 ")) + Math.abs(difference) + i18n.t(" 个百分点")}
      </b>}
    </div>
    <small>{i18n.known(prior)} · {accuracy(previous)}{previous.reviewed > 0 && '（' + previous.correct + '/' + previous.reviewed + '）'}
      {difference === undefined && i18n.t(" · 暂无法比较")}</small>
    {current.reviewed > 0 && <>
      <div className="trend-plot" role="group" aria-label={i18n.known(label) + " " + i18n.t("准确率")}>
        <div className="trend-axis"><span>100%</span><span>50%</span><span>0%</span></div>
        <div className="trend-bars">
          {points.map((p, i) => <button key={p.label} aria-label={details(p)} title={details(p)}
            onFocus={() => setIndex(i)} onMouseEnter={() => setIndex(i)} onClick={() => setIndex(i)}
            aria-pressed={p === selected}>
            {p.reviewed > 0 && <span style={{ height: 100 * p.correct / p.reviewed + '%' }}/>}
          </button>)}
        </div>
      </div>
      <div className="trend-caption"><span>{points[0].label}</span><b aria-live="polite">{details(selected)}</b>
        <span>{points[points.length - 1].label}</span></div>
    </>}
    <small>{key === 'hundred' ? i18n.t("按复核时间从早到晚，每 10 条一组，不足按实际条数计算。") :
      i18n.t("含今天，按本地日期分组。空白表示当天没有有效复核。")}
      {!!monitor.undated && i18n.t("另有 ") + monitor.undated + i18n.t(" 条缺少有效复核时间，仅计入累计统计。")}</small>
  </div>;
}

export function MonitorButton({ monitor, open }: { monitor: ReleaseMonitor; open: () => void }) {
  const current = monitor.versions[0];
  return <button className="plain monitor-link" onClick={open}>
    <Activity size={15}/>{i18n.inline("上线监控 · V", 2, 2)}{current.number} · {accuracy(current.actual)}
  </button>;
}

export function MonitorDialog({ id, name, monitor, reload, close, rollback, pending }: {
  id: string; name: string; monitor: ReleaseMonitor; reload: () => Promise<void>; close: () => void;
  rollback: () => Promise<void>; pending: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [minimum, setMinimum] = useState(String(monitor.minimum));
  const [sampleSize, setSampleSize] = useState(String(monitor.minSamples));
  const [points, setPoints] = useState(String(monitor.decline.points));
  const [groupSize, setGroupSize] = useState(String(monitor.decline.minSamples));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<i18n.UiMessage>('');
  const [notice, setNotice] = useState<i18n.UiMessage>('');
  const [current, previous] = monitor.versions;
  const valid = minimum !== '' && Number(minimum) >= 0 && Number(minimum) <= 100;
  const validSize = Number.isSafeInteger(Number(sampleSize)) && Number(sampleSize) > 0;
  const validDecline = Number(points) > 0 && Number(points) <= 100 && Number.isInteger(Number(groupSize)) &&
    Number(groupSize) >= 1 && Number(groupSize) <= 100;
  const unchanged = Number(minimum) === monitor.minimum && Number(sampleSize) === monitor.minSamples &&
    Number(points) === monitor.decline.points && Number(groupSize) === monitor.decline.minSamples;
  const remaining = monitor.minSamples - current.actual.reviewed;
  const [repairing, setRepairing] = useState(false);
  const busy = pending || saving || repairing;
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function save() {
    if (!valid || !validSize || !validDecline || busy) return;
    setSaving(true); setError(''); setNotice('');
    try {
      await api.saveWarning(id, Number(minimum), Number(sampleSize), {
        points: Number(points), minSamples: Number(groupSize),
      });
      await reload();
      setNotice(i18n.message("预警门槛已保存。"));
    } catch (e) { setError(i18n.errorMessage(e)); }
    finally { setSaving(false); }
  }
  return <dialog ref={dialog} className="desk-editor monitor-dialog" onCancel={e => busy ? e.preventDefault() : close()}>
    <div className="desk-line">
      <h2>{i18n.inline("上线监控 ·", 0, 1)}{name}</h2>
      <button className="plain" aria-label={i18n.t("关闭上线监控")} disabled={busy} onClick={close}><X size={18}/></button>
    </div>
    <section>
      <div className="desk-line"><strong>{i18n.inline("正式版 V", 0, 2)}{current.number}{i18n.inline("· 累计复核准确率", 1, 0)}</strong>
        <b className={monitor.warning ? 'below-limit' : ''}>{accuracy(current.actual)}</b></div>
      <div>{i18n.inline("答对", 0, 1)}{current.actual.correct}{i18n.inline("题 · 有效复核", 1, 1)}{current.actual.reviewed}{i18n.inline("题 · 共判断", 1, 1)}{current.actual.total}{i18n.inline("题", 1, 0)}</div>
      {monitor.warning && <strong role="alert">{i18n.inline("准确率低于", 0, 1)}{monitor.minimum}{i18n.inline("% 的预警门槛", 2, 0)}</strong>}
      {remaining > 0 && <div className="trend-wait">{i18n.inline("还需", 0, 1)}{remaining}{i18n.inline("条有效复核才开始累计预警（", 1, 2)}{current.actual.reviewed}/{monitor.minSamples}{i18n.t("）")}</div>}
      <div className="desk-line">
        <label>{i18n.inline("预警门槛（%）", 0, 1)}<input type="number" className="input" min="0" max="100" step="any"
          value={minimum} disabled={busy} onChange={e => { setMinimum(e.target.value); setNotice(''); }}/></label>
        <label>{i18n.inline("最低复核样本量", 0, 1)}<input type="number" className="input" min="1" step="1"
          value={sampleSize} disabled={busy} onChange={e => { setSampleSize(e.target.value); setNotice(''); }}/></label>
      </div>
      {(!valid || !validSize) && <small role="alert">{i18n.t("门槛须在 0 至 100 之间，样本量须为正整数。")}</small>}
      <div className="desk-line decline-heading">
        <strong>{i18n.t("近期准确率下滑预警")}</strong>
        {monitor.decline.warning && <strong role="alert">{i18n.t("已触发下滑预警")}</strong>}
      </div>
      <DeclineSummary monitor={monitor}/>
      <div className="desk-line">
        <label>{i18n.inline("下降幅度（百分点）", 0, 1)}<input type="number" className="input" min="0" max="100" step="any"
          value={points} disabled={busy} onChange={e => { setPoints(e.target.value); setNotice(''); }}/></label>
        <label>{i18n.inline("每组最低样本量", 0, 1)}<input type="number" className="input" min="1" max="100" step="1"
          value={groupSize} disabled={busy} onChange={e => { setGroupSize(e.target.value); setNotice(''); }}/></label>
      </div>
      {!validDecline && <small role="alert">{i18n.t("下降幅度须大于 0 且不超过 100，每组样本量须为 1 至 100 的整数。")}</small>}
      <small>{i18n.t("最近 100 条与此前最多 100 条比较。两组样本都足够且下降达到门槛就预警，即使累计准确率达标。")}</small>
      <div className="desk-line">
        <small>{i18n.t("仅统计当前正式版的真实模型人工复核。")}</small>
        <button className="btn" disabled={busy || !valid || !validSize || !validDecline || unchanged}
          onClick={save}>{i18n.t("保存门槛")}</button>
      </div>
    </section>
    {notice && <p role="status">{i18n.known(notice)}</p>}
    {error && <p role="alert">{i18n.known(error)}</p>}
    <DeclineAnalysis key={current.number} monitor={monitor}/>
    <RepairPanel id={id} available={(monitor.decline.drop ?? 0) > 0 && !!monitor.analysis}
      busy={busy} setBusy={setRepairing} reload={reload}/>
    <AccuracyChart key={current.number} monitor={monitor}/>
    <h3>{i18n.t("正式版本记录")}</h3>
    <div className="monitor-table">
      <table><thead><tr><th>{i18n.t("版本")}</th><th>{i18n.t("快速判断")}</th><th>{i18n.t("批量处理")}</th><th>{i18n.t("综合准确率")}</th></tr></thead>
        <tbody>{monitor.versions.map(v => <tr key={v.number}>
          <th>V{v.number}</th>
          {[v.quick, v.batch].map((c, i) => <td key={i}>{c.reviewed ? c.correct + ' / ' + c.reviewed : '—'}</td>)}
          <td>{accuracy(v.actual)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <small>{i18n.t("分项显示答对数 / 有效复核数。重复复核以最后一次为准，无法确定版本的旧记录仅计入历版总统计。")}</small>
    {previous && <div className="desk-line monitor-footer">
      <small>{i18n.t("回退会另存为新正式版，保留历史和已有工作区。")}</small>
      <button className="btn btn-primary" disabled={busy} onClick={async () => {
        try { await rollback(); close(); }
        catch (e) { setError(i18n.errorMessage(e)); }
      }}>{i18n.inline("回退到 V", 0, 2)}{previous.number}</button>
    </div>}
  </dialog>;
}
