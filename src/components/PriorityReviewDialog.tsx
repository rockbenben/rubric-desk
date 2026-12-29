import * as i18n from '../i18n';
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
  const [error, setError] = useState<i18n.UiMessage>('');
  const [notice, setNotice] = useState<i18n.UiMessage>('');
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
          throw i18n.error(i18n.message("今日任务已变化，请关闭窗口后重新开始。"));
        }
        next.selected.questions = next.selected.questions.filter(q => task.results.includes(q.id));
      }
      if (next.target !== target) throw i18n.error(i18n.message("候选版已变化，请关闭窗口后重新查看。"));
      setData(next);
    } catch (e) {
      setData(undefined);
      setError(i18n.errorMessage(e));
    } finally { setBusy(false); }
  }
  useEffect(() => { dialog.current?.showModal(); void load(); }, []);
  async function save() {
    if (!selected || !choices.length || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const { saved } = await api.reviewPriority(id, selected.id, selected.revision, choices);
      setNotice(i18n.parts(i18n.message("已保存 "), saved, i18n.message(" 个问题的人工复核。")));
      setData(undefined);
      await refresh();
      if (!daily) await load();
    } catch (e) {
      setError(i18n.errorMessage(e));
      setBusy(false);
    }
  }
  return <dialog ref={dialog} className="desk-editor priority-review" onCancel={e => busy ? e.preventDefault() : close()}>
    <div className="desk-line">
      <h2>{daily ? i18n.t("每日复核") : i18n.t("优先复核")} · {name} V{target}</h2>
      <button className="plain" disabled={busy} aria-label={i18n.t("关闭优先复核")} onClick={close}><X size={18}/></button>
    </div>
    {notice && <p role="status">{i18n.known(notice)}</p>}
    {error && <p role="alert">{i18n.known(error)} <button className="btn" disabled={busy} onClick={() => void load()}>{i18n.t("刷新推荐")}</button></p>}
    {busy && <p role="status">{i18n.t("正在更新复核进度…")}</p>}
    {data && <>
      <div className="priority-progress">
        {data.questions.filter(q => q.missing).map(q => <span key={q.key}>
          {q.name}{i18n.inline("· 可用", 1, 1)}{q.available}{i18n.inline("条 / 缺口", 1, 1)}{q.missing}{i18n.inline("条", 1, 0)}
        </span>)}
      </div>
      {data.blocked && <p>{data.blocked}</p>}
      {!daily && canSupplement && <div className="desk-line">
        <strong>{ready ? i18n.t("验证材料已可补齐") : i18n.t("可先补充已复核的材料")}</strong>
        <button disabled={busy} className="btn" onClick={supplement}>{i18n.t("一键补充验证材料")}</button>
      </div>}
      {!data.list.length && !ready && <p>{i18n.t("暂无可优先复核的材料。请用正式版判断新材料。")}</p>}
      {data.list.length > 0 && <div className="priority-layout">
        {daily ? <div className="daily-summary">
          <strong>{i18n.inline("今日已完成", 0, 1)}{daily.completed} / {daily.completed + daily.tasks.length}{i18n.inline("条", 1, 0)}</strong>
          <p>{i18n.inline("本条覆盖", 0, 1)}{task!.results.length}{i18n.inline("个关键问题，答完后自动进入下一条。", 1, 0)}</p>
          <p>{i18n.inline("今日剩余任务预计可补充", 0, 1)}{daily.forecast.reduce((n, q) => n + q.added, 0)}{i18n.inline("个验证样本。", 1, 0)}</p>
        </div> : <div>
          <strong>{i18n.inline("推荐顺序 ·", 0, 1)}{data.list.length}{i18n.inline("条", 1, 0)}</strong>
          <p>{i18n.t("优先覆盖更多问题，覆盖数相同时先补较大的缺口。")}</p>
          <div className="priority-list">
            {data.list.map((item, i) => <button key={item.id} disabled={busy} aria-pressed={item.id === selected?.id}
              onClick={() => { if (item.id !== selected?.id) void load(item.id); }}>
              <b>{i + 1}. {item.source === 'quick' ? i18n.t("快速判断") : i18n.t("批量处理")}{i18n.inline("· 覆盖", 1, 1)}{item.coverage}{i18n.inline("个问题", 1, 0)}</b>
              <span>{item.preview}</span>
            </button>)}
          </div>
        </div>}
        {selected ? <div key={selected.id} className="priority-detail">
          <strong>{i18n.t("复核材料")}</strong>
          <section>{typeof selected.input === 'string' ? selected.input : selected.input.map((block, index) =>
            block.type === 'text' ? <div key={index}>{block.text}</div> :
              block.type === 'image' ? <img key={index} alt={i18n.t("材料图片")} src={'data:' + block.mime_type + ';base64,' + block.data}/> :
                <a key={index} download={i18n.t("材料-") + (index + 1) + '.pdf'} href={'data:application/pdf;base64,' + block.data}>{i18n.t("下载 PDF 附件")}</a>
          )}</section>
          {selected.questions.map(q => <article key={q.id}>
            <strong>{q.name}</strong>{i18n.inline("· 还需积累", 1, 1)}{q.needed}{i18n.inline("条", 1, 2)}
            <p>{q.instructions}</p>
            <div className="desk-line">
              <span>{i18n.inline("模型判断 ·", 0, 1)}{q.predicted}</span>
              <select className="select" aria-label={q.name + i18n.t("人工答案")} disabled={busy} value={values[q.id] ?? ''}
                onChange={e => setValues({ ...values, [q.id]: e.target.value })}>
                <option value="">{i18n.t("选择人工答案")}</option>
                {q.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          </article>)}
          <small>{i18n.t("只保存已选择的答案，未选择的问题保留待复核状态。")}</small>
          <button className="btn btn-primary" disabled={busy || !choices.length} onClick={save}>{i18n.t("保存复核并更新推荐")}</button>
        </div> : <button className="btn" onClick={() => void load()}>{i18n.t("记录已变化，刷新推荐")}</button>}
      </div>}
    </>}
  </dialog>;
}
