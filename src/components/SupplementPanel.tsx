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
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const missing = review.critical?.some(q => (q.samples ?? q.size) < (q.minSamples ?? 1));
  const [loading, setLoading] = useState(!!autoPreview);
  useEffect(() => {
    if (!loading || !missing) return;
    let current = true;
    setPlan(undefined); setError(''); setProgress('正在筛选人工复核材料…');
    api.supplementPlan(id).then(next => {
      if (next.target !== target) throw new Error('候选版已变化，请重新打开审核。');
      if (current) setPlan(next);
    }).catch(e => { if (current) setError(e.message); })
      .finally(() => {
        if (current) { setLoading(false); setProgress(''); }
      });
    return () => { current = false; };
  }, [id, target, loading, missing]);
  if (!missing && !progress && !error) return null;
  async function confirmPlan() {
    if (!plan || busy || !plan.size) return;
    if (plan.mode === 'gemini' && !await confirmAction('将向 ' + plan.model + ' 发送两版规则、示例及全部验证题的脱敏输入，每版含 ' +
      plan.local + ' 道原模拟题和 ' + plan.attachments + ' 份未脱敏附件。共 ' + plan.total * 2 + ' 次判断，确认发送？')) return;
    const controller = new AbortController();
    setSession(controller); setBusy(true); setError(''); setProgress('正在重新验收…');
    try {
      await api.supplement(id, plan, controller.signal, event => {
        if ('completed' in event) setProgress('独立验证 · V' + event.version + ' · ' + event.completed + '/' + plan.total * 2);
      });
      setPlan(undefined);
      setProgress('已新增 ' + plan.materials.length + ' 条材料，完成 ' + plan.total + ' 道题的新旧版验收。正式版未切换。');
      await refresh();
    } catch (e) {
      setProgress(''); setPlan(undefined);
      setError(controller.signal.aborted ? '已停止，请刷新审核状态。' : e instanceof Error ? e.message : String(e));
    } finally { setSession(undefined); setBusy(false); }
  }
  return <div className="supplement">
    {missing && <button className="btn" disabled={busy || loading}
      onClick={() => setLoading(true)}>{plan ? '重新推荐' : '一键补充验证材料'}</button>}
    {plan && <div>
      {plan.gaps.map(g => <p key={g.key}>{g.name} · 缺 {g.missing} 条，推荐 {g.added} 条，补充后还缺 {g.missing - g.added} 条</p>)}
      {plan.size ? <>
        <details open>
          <summary>推荐 {plan.materials.length} 条材料，共 {plan.size} 道验证题</summary>
          <ol>{plan.materials.map((m, i) => <li key={i}>
            <strong>{m.source === 'batch' ? '批量处理' : '快速判断'} · {m.questions.join('、')}</strong>
            <div>{m.preview || '无文字预览'}</div>
          </li>)}</ol>
        </details>
        <p>确认后用{plan.mode === 'mock' ? '本地模拟' : plan.model}重测 V{plan.base} 和 V{target}，每版共 {plan.total} 道独立验证题。
          全部完成后保存为新验证集并更新审核成绩。上线仍需确认。</p>
        <button className="btn btn-primary" disabled={busy} onClick={confirmPlan}>确认补充并重新验收</button>
      </> : <p>暂无可补充材料。请用正式版判断新材料并完成人工复核，再重新推荐。</p>}
    </div>}
    {progress && <p role="status">{progress}</p>}
    {session && <button className="btn" onClick={() => session.abort()}>停止验收</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
