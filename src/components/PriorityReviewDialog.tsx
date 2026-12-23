import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { DailyReviews, PriorityReview } from '../../shared/learning';
import { api } from '../api';

export function PriorityReviewDialog({ id, name, target, close, refresh, supplement, daily }: {
  daily?: DailyReviews;
  id: string; name: string; target: number; close: () => void; refresh: () => Promise<void>; supplement: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<PriorityReview>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const task = daily?.tasks[0];
  const selected = data?.selected;
  const choices = selected?.questions.flatMap(q => values[q.id] ? [{ id: q.id, value: values[q.id] }] : []) ?? [];
  const canSupplement = !data?.blocked && data?.questions.some(q => q.missing && q.available);
  const ready = data?.questions.every(q => q.available >= q.missing);
  async function load(item?: string) {
    setBusy(true); setError(''); setValues({});
    try {
      const next = await api.priority(id, task?.item ?? item);
      if (task) {
        if (!next.selected || !task.results.every(r => next.selected!.questions.some(q => q.id === r))) {
          throw new Error('今日任务已变化，请关闭窗口后重新开始。');
        }
        next.selected.questions = next.selected.questions.filter(q => task.results.includes(q.id));
      }
      if (next.target !== target) throw new Error('候选版已变化，请关闭窗口后重新查看。');
      setData(next);
    } catch (e) {
      setData(undefined);
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }
  useEffect(() => { dialog.current?.showModal(); void load(); }, []);
  async function save() {
    if (!selected || !choices.length || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const { saved } = await api.reviewPriority(id, selected.id, selected.revision, choices);
      setNotice('已保存 ' + saved + ' 个问题的人工复核。');
      setData(undefined);
      await refresh();
      if (!daily) await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }
  return <dialog ref={dialog} className="desk-editor priority-review" onCancel={e => busy ? e.preventDefault() : close()}>
    <div className="desk-line">
      <h2>{daily ? '每日复核' : '优先复核'} · {name} V{target}</h2>
      <button className="plain" disabled={busy} aria-label="关闭优先复核" onClick={close}><X size={18}/></button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error} <button className="btn" disabled={busy} onClick={() => void load()}>刷新推荐</button></p>}
    {busy && <p role="status">正在更新复核进度…</p>}
    {data && <>
      <div className="priority-progress">
        {data.questions.filter(q => q.missing).map(q => <span key={q.key}>
          {q.name} · 可用 {q.available} 条 / 缺口 {q.missing} 条
        </span>)}
      </div>
      {data.blocked && <p>{data.blocked}</p>}
      {!daily && canSupplement && <div className="desk-line">
        <strong>{ready ? '验证材料已可补齐' : '可先补充已复核的材料'}</strong>
        <button disabled={busy} className="btn" onClick={supplement}>一键补充验证材料</button>
      </div>}
      {!data.list.length && !ready && <p>暂无可优先复核的材料。请用正式版判断新材料。</p>}
      {data.list.length > 0 && <div className="priority-layout">
        {daily ? <div className="daily-summary">
          <strong>今日已完成 {daily.completed} / {daily.completed + daily.tasks.length} 条</strong>
          <p>本条覆盖 {task!.results.length} 个关键问题，答完后自动进入下一条。</p>
          <p>今日剩余任务预计可补充 {daily.forecast.reduce((n, q) => n + q.added, 0)} 个验证样本。</p>
        </div> : <div>
          <strong>推荐顺序 · {data.list.length} 条</strong>
          <p>优先覆盖更多问题，覆盖数相同时先补较大的缺口。</p>
          <div className="priority-list">
            {data.list.map((item, i) => <button key={item.id} disabled={busy} aria-pressed={item.id === selected?.id}
              onClick={() => { if (item.id !== selected?.id) void load(item.id); }}>
              <b>{i + 1}. {item.source === 'quick' ? '快速判断' : '批量处理'} · 覆盖 {item.coverage} 个问题</b>
              <span>{item.preview}</span>
            </button>)}
          </div>
        </div>}
        {selected ? <div key={selected.id} className="priority-detail">
          <strong>复核材料</strong>
          <section>{typeof selected.input === 'string' ? selected.input : selected.input.map((block, index) =>
            block.type === 'text' ? <div key={index}>{block.text}</div> :
              block.type === 'image' ? <img key={index} alt="材料图片" src={'data:' + block.mime_type + ';base64,' + block.data}/> :
                <a key={index} download={'材料-' + (index + 1) + '.pdf'} href={'data:application/pdf;base64,' + block.data}>下载 PDF 附件</a>
          )}</section>
          {selected.questions.map(q => <article key={q.id}>
            <strong>{q.name}</strong> · 还需积累 {q.needed} 条
            <p>{q.instructions}</p>
            <div className="desk-line">
              <span>模型判断 · {q.predicted}</span>
              <select className="select" aria-label={q.name + '人工答案'} disabled={busy} value={values[q.id] ?? ''}
                onChange={e => setValues({ ...values, [q.id]: e.target.value })}>
                <option value="">选择人工答案</option>
                {q.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          </article>)}
          <small>只保存已选择的答案，未选择的问题保留待复核状态。</small>
          <button className="btn btn-primary" disabled={busy || !choices.length} onClick={save}>保存复核并更新推荐</button>
        </div> : <button className="btn" onClick={() => void load()}>记录已变化，刷新推荐</button>}
      </div>}
    </>}
  </dialog>;
}
