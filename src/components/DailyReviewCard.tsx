import { useState } from 'react';
import { CalendarCheck } from 'lucide-react';
import type { DailyReviews } from '../../shared/learning';
import type { ProcessingScheme } from '../../shared/types';

export function DailyReviewCard({ daily, schemes, start, save, library }: {
  library: boolean;
  daily: DailyReviews; schemes: ProcessingScheme[]; start: () => void; save: (limit: number) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { completed, limit, tasks, forecast } = daily;
  const total = completed + tasks.length;
  const samples = forecast.reduce((n, q) => n + q.added, 0);
  const filled = forecast.filter(q => q.needed === q.added).length;
  const update = async () => {
    const value = Number(draft);
    if (!Number.isSafeInteger(value) || value < 1) return setError('请输入正整数。');
    setBusy(true);
    setError('');
    try { await save(value); setDraft(undefined); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <section className="daily-reviews">
    <div className="desk-line">
      <strong><CalendarCheck size={17}/>每日复核 · {daily.date}</strong>
      {draft === undefined ? <button className="btn" onClick={() => setDraft(String(limit))}>每天 {limit} 条 · 调整</button> :
        <form onSubmit={e => { e.preventDefault(); void update(); }}>
          <label>每日复核数量 <input type="number" required min="1" step="1" value={draft}
            onChange={e => setDraft(e.target.value)}/></label>
          <button className="btn" disabled={busy}>保存数量</button>
          <button type="button" className="btn" disabled={busy} onClick={() => { setDraft(undefined); setError(''); }}>取消</button>
        </form>}
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="daily-meter" aria-live="polite">
      <b>{total ? '今日已完成 ' + completed + ' / ' + total + ' 条' : '今天暂无可推荐的材料'}</b>
      {!!total && <progress aria-label="今日复核进度" value={completed} max={total}/>}
      {tasks.length > 0 ? <button disabled={busy} className="btn btn-primary" onClick={start}>
        {completed ? '继续今日复核' : '开始今日复核'}</button> : completed > 0 && <span>今日任务已完成</span>}
    </div>
    {total > 0 && total < limit && <small>按当前缺口和可用材料，今日共安排 {total} 条。</small>}
    {samples > 0 && <details>
      <summary>剩余任务预计可补充 {samples} 个验证样本，补齐 {filled} 个关键问题的缺口</summary>
      {forecast.map((q, i) => <div className="validation-count" key={i}>
        <span>{schemes.find(s => s.id === q.templateId)?.name} · {q.name}</span>
        <span>还需积累 {q.needed} 条 · 预计新增 {q.added} 条</span>
        <b>{q.needed === q.added ? '预计可补齐' : '预计仍差 ' + (q.needed - q.added) + ' 条'}</b>
      </div>)}
      <small>同一份材料可为多个问题各提供一个样本。加入验证集前仍需确认。</small>
    </details>}
    <details className="contribution" open={library}>
      <summary>复核贡献统计 · 最近 7 天和 30 天</summary>
      <div className="contribution-table">
        <table aria-label="复核贡献统计">
          <thead><tr>
            <th scope="col">时间</th><th scope="col">人工复核材料</th><th scope="col">实际补入样本</th>
            <th scope="col">补齐缺口的问题</th><th scope="col">通过验收的候选版</th>
          </tr></thead>
          <tbody>{daily.contributions.map(c => <tr key={c.days}>
            <th scope="row">最近 {c.days} 天</th>
            <td><b>{c.quick + c.batch} 条</b><small>快速 {c.quick} · 批量 {c.batch}</small></td>
            <td><b>{c.samples} 个</b></td>
            <td><b>{c.closed} 个</b></td>
            <td><b>{c.passed} 个</b>{c.simulated > 0 && <small>含模拟验收 {c.simulated} 个</small>}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>每日任务完成量 · {daily.contributions.map(c => '近 ' + c.days + ' 天 ' + c.daily + ' 条').join('，')}</p>
      <small>含今天。每条材料有一次有效人工复核即计入，期内多题或重复复核只算一次。
        样本和问题按实际补充日期统计，候选版仅计补充后首次通过验收的版本。通过验收仍需确认上线。</small>
    </details>
  </section>;
}
