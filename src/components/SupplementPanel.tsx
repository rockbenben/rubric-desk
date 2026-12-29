import * as i18n from '../i18n';
import { confirmAction } from '../confirmAction';
import { useEffect, useState } from 'react';
import type { SupplementPlan } from '../../shared/backtest';
import type { ReleaseReview } from '../../shared/types';
import { api } from '../api';

export function SupplementPanel({ id, target, review, busy, setBusy, refresh, autoPreview }: {
  autoPreview?: boolean;
  id: string; target: number; review: ReleaseReview; busy: boolean;
  setBusy: (busy: boolean) => void; refresh: () => Promise<void>;
}) {
  const [plan, setPlan] = useState<SupplementPlan>();
  const [session, setSession] = useState<AbortController>();
  const [progress, setProgress] = useState<i18n.UiMessage>('');
  const [error, setError] = useState<i18n.UiMessage>('');
  const missing = review.critical?.some(q => (q.samples ?? q.size) < (q.minSamples ?? 1));
  const [loading, setLoading] = useState(!!autoPreview);
  useEffect(() => {
    if (!loading || !missing) return;
    let current = true;
    setPlan(undefined); setError(''); setProgress(i18n.message("正在筛选人工复核材料…"));
    api.supplementPlan(id).then(next => {
      if (next.target !== target) throw i18n.error(i18n.message("候选版已变化，请重新打开审核。"));
      if (current) setPlan(next);
    }).catch(e => { if (current) setError(i18n.errorMessage(e)); })
      .finally(() => {
        if (current) { setLoading(false); setProgress(''); }
      });
    return () => { current = false; };
  }, [id, target, loading, missing]);
  if (!missing && !progress && !error) return null;
  async function confirmPlan() {
    if (!plan || busy || !plan.size) return;
    if (plan.mode === 'gemini' && !await confirmAction(i18n.t("将向 ") + plan.model + i18n.t(" 发送两版规则、示例及全部验证题的脱敏输入，每版含 ") +
      plan.local + i18n.t(" 道原模拟题和 ") + plan.attachments + i18n.t(" 份未脱敏附件。共 ") + plan.total * 2 + i18n.t(" 次判断，确认发送？"))) return;
    const controller = new AbortController();
    setSession(controller); setBusy(true); setError(''); setProgress(i18n.message("正在重新验收…"));
    try {
      await api.supplement(id, plan, controller.signal, event => {
        if ('completed' in event) setProgress(i18n.parts(i18n.message("独立验证 · V"), event.version, ' · ', event.completed, '/', plan.total * 2));
      });
      setPlan(undefined);
      setProgress(i18n.parts(i18n.message("已新增 "), plan.materials.length, i18n.message(" 条材料，完成 "), plan.total, i18n.message(" 道题的新旧版验收。正式版未切换。")));
      await refresh();
    } catch (e) {
      setProgress(''); setPlan(undefined);
      setError(controller.signal.aborted ? i18n.message("已停止，请刷新审核状态。") : i18n.errorMessage(e));
    } finally { setSession(undefined); setBusy(false); }
  }
  return <div className="supplement">
    {missing && <button className="btn" disabled={busy || loading}
      onClick={() => setLoading(true)}>{plan ? i18n.t("重新推荐") : i18n.t("一键补充验证材料")}</button>}
    {plan && <div>
      {plan.gaps.map(g => <p key={g.key}>{g.name}{i18n.inline("· 缺", 1, 1)}{g.missing}{i18n.inline("条，推荐", 1, 1)}{g.added}{i18n.inline("条，补充后还缺", 1, 1)}{g.missing - g.added}{i18n.inline("条", 1, 0)}</p>)}
      {plan.size ? <>
        <details open>
          <summary>{i18n.inline("推荐", 0, 1)}{plan.materials.length}{i18n.inline("条材料，共", 1, 1)}{plan.size}{i18n.inline("道验证题", 1, 0)}</summary>
          <ol>{plan.materials.map((m, i) => <li key={i}>
            <strong>{m.source === 'batch' ? i18n.t("批量处理") : i18n.t("快速判断")} · {m.questions.join('、')}</strong>
            <div>{m.preview || i18n.t("无文字预览")}</div>
          </li>)}</ol>
        </details>
        <p>{i18n.inline("确认后用", 0, 2)}{plan.mode === 'mock' ? i18n.t("本地模拟") : plan.model}{i18n.inline("重测 V", 2, 2)}{plan.base}{i18n.inline("和 V", 1, 2)}{target}{i18n.inline("，每版共", 2, 1)}{plan.total}{i18n.inline("道独立验证题。 全部完成后保存为新验证集并更新审核成绩。上线仍需确认。", 1, 0)}</p>
        <button className="btn btn-primary" disabled={busy} onClick={confirmPlan}>{i18n.t("确认补充并重新验收")}</button>
      </> : <p>{i18n.t("暂无可补充材料。请用正式版判断新材料并完成人工复核，再重新推荐。")}</p>}
    </div>}
    {progress && <p role="status">{i18n.known(progress)}</p>}
    {session && <button className="btn" onClick={() => session.abort()}>{i18n.t("停止验收")}</button>}
    {error && <p role="alert">{i18n.known(error)}</p>}
  </div>;
}
