import * as i18n from '../i18n';
import { useState } from 'react';
import { CalendarCheck } from 'lucide-react';
import type { DailyReviews } from '../../shared/learning';
import type { ProcessingScheme } from '../../shared/types';

export function DailyReviewCard({ daily, schemes, start, save, library }: {
  library: boolean;
  daily: DailyReviews; schemes: ProcessingScheme[]; start: () => void; save: (limit: number) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState<i18n.UiMessage>('');
  const [busy, setBusy] = useState(false);
  const { completed, limit, tasks, forecast } = daily;
  const total = completed + tasks.length;
  const samples = forecast.reduce((n, q) => n + q.added, 0);
  const filled = forecast.filter(q => q.needed === q.added).length;
  const update = async () => {
    const value = Number(draft);
    if (!Number.isSafeInteger(value) || value < 1) return setError(i18n.message("请输入正整数。"));
    setBusy(true);
    setError('');
    try { await save(value); setDraft(undefined); }
    catch (e) { setError(i18n.errorMessage(e)); }
    finally { setBusy(false); }
  };
  return <section className="daily-reviews">
    <div className="desk-line">
      <strong><CalendarCheck size={17}/>{i18n.inline("每日复核 ·", 2, 1)}{daily.date}</strong>
      {draft === undefined ? <button className="btn" onClick={() => setDraft(String(limit))}>{i18n.inline("每天", 0, 1)}{limit}{i18n.inline("条 · 调整", 1, 0)}</button> :
        <form onSubmit={e => { e.preventDefault(); void update(); }}>
          <label>{i18n.inline("每日复核数量", 0, 1)}<input type="number" required min="1" step="1" value={draft}
            onChange={e => setDraft(e.target.value)}/></label>
          <button className="btn" disabled={busy}>{i18n.t("保存数量")}</button>
          <button type="button" className="btn" disabled={busy} onClick={() => { setDraft(undefined); setError(''); }}>{i18n.t("取消")}</button>
        </form>}
    </div>
    {error && <p role="alert">{i18n.known(error)}</p>}
    <div className="daily-meter" aria-live="polite">
      <b>{total ? i18n.t("今日已完成 ") + completed + ' / ' + total + i18n.t(" 条") : i18n.t("今天暂无可推荐的材料")}</b>
      {!!total && <progress aria-label={i18n.t("今日复核进度")} value={completed} max={total}/>}
      {tasks.length > 0 ? <button disabled={busy} className="btn btn-primary" onClick={start}>
        {completed ? i18n.t("继续今日复核") : i18n.t("开始今日复核")}</button> : completed > 0 && <span>{i18n.t("今日任务已完成")}</span>}
    </div>
    {total > 0 && total < limit && <small>{i18n.inline("按当前缺口和可用材料，今日共安排", 0, 1)}{total}{i18n.inline("条。", 1, 0)}</small>}
    {samples > 0 && <details>
      <summary>{i18n.inline("剩余任务预计可补充", 0, 1)}{samples}{i18n.inline("个验证样本，补齐", 1, 1)}{filled}{i18n.inline("个关键问题的缺口", 1, 0)}</summary>
      {forecast.map((q, i) => <div className="validation-count" key={i}>
        <span>{schemes.find(s => s.id === q.templateId)?.name} · {q.name}</span>
        <span>{i18n.inline("还需积累", 0, 1)}{q.needed}{i18n.inline("条 · 预计新增", 1, 1)}{q.added}{i18n.inline("条", 1, 0)}</span>
        <b>{q.needed === q.added ? i18n.t("预计可补齐") : i18n.t("预计仍差 ") + (q.needed - q.added) + i18n.t(" 条")}</b>
      </div>)}
      <small>{i18n.t("同一份材料可为多个问题各提供一个样本。加入验证集前仍需确认。")}</small>
    </details>}
    <details className="contribution" open={library}>
      <summary>{i18n.t("复核贡献统计 · 最近 7 天和 30 天")}</summary>
      <div className="contribution-table">
        <table aria-label={i18n.t("复核贡献统计")}>
          <thead><tr>
            <th scope="col">{i18n.t("时间")}</th><th scope="col">{i18n.t("人工复核材料")}</th><th scope="col">{i18n.t("实际补入样本")}</th>
            <th scope="col">{i18n.t("补齐缺口的问题")}</th><th scope="col">{i18n.t("通过验收的候选版")}</th>
          </tr></thead>
          <tbody>{daily.contributions.map(c => <tr key={c.days}>
            <th scope="row">{i18n.inline("最近", 0, 1)}{c.days}{i18n.inline("天", 1, 0)}</th>
            <td><b>{c.quick + c.batch}{i18n.inline("条", 1, 0)}</b><small>{i18n.inline("快速", 0, 1)}{c.quick}{i18n.inline("· 批量", 1, 1)}{c.batch}</small></td>
            <td><b>{c.samples}{i18n.inline("个", 1, 0)}</b></td>
            <td><b>{c.closed}{i18n.inline("个", 1, 0)}</b></td>
            <td><b>{c.passed}{i18n.inline("个", 1, 0)}</b>{c.simulated > 0 && <small>{i18n.inline("含模拟验收", 0, 1)}{c.simulated}{i18n.inline("个", 1, 0)}</small>}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>{i18n.inline("每日任务完成量 ·", 0, 1)}{daily.contributions.map(c => i18n.t("近 ") + c.days + i18n.t(" 天 ") + c.daily + i18n.t(" 条")).join('，')}</p>
      <small>{i18n.t("含今天。每条材料有一次有效人工复核即计入，期内多题或重复复核只算一次。 样本和问题按实际补充日期统计，候选版仅计补充后首次通过验收的版本。通过验收仍需确认上线。")}</small>
    </details>
  </section>;
}
