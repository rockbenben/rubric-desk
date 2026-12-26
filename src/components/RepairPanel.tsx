import { confirmAction } from '../confirmAction';
import { useState } from 'react';
import type { CriteriaChange, RankingPlan, VersionRanking } from '../../shared/backtest';
import { api } from '../api';
import type { QuestionMinimum, ReleaseReview } from '../../shared/types';
import { SupplementPanel } from './SupplementPanel';
import { CriteriaReview, OptimizationResult, ReleaseScores } from './CriteriaReview';

export function RepairPanel({ id, available, busy, setBusy, reload }: {
  id: string; available: boolean; busy: boolean; setBusy: (value: boolean) => void; reload: () => Promise<void>;
}) {
  const [plan, setPlan] = useState<RankingPlan>();
  const [result, setResult] = useState<VersionRanking>();
  const [scores, setScores] = useState<ReleaseReview>();
  const [automatic, setAutomatic] = useState(false);
  const [session, setSession] = useState<AbortController>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  if (!available && !result && !busy && !error) return null;
  const size = plan?.sets.reduce((n, set) => n + set.size, 0) ?? 0;
  async function generate() {
    setBusy(true); setError(''); setMessage('正在分析复核记录…'); setPlan(undefined); setResult(undefined); setScores(undefined);
    try {
      const next = await api.repairPlan(id);
      setPlan(next);
      setAutomatic(next.mode === 'gemini');
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); setMessage(''); }
  }
  async function run(changes: CriteriaChange[], minimum: number, critical: QuestionMinimum[]) {
    if (!plan || busy) return;
    const total = 2 * (size + plan.validation.size);
    if (plan.mode === 'gemini' && !await confirmAction('将使用 ' + plan.model + ' 共判断 ' + total +
      ' 次。每版发送脱敏输入、规则及示例，含 ' + (plan.local + plan.validation.local) + ' 道原模拟题和 ' +
      (plan.attachments + plan.validation.attachments) + ' 份原样附件。' +
      (automatic ? '独立验证达到 ' + minimum + '% 且通过综合和关键问题防退步审核后自动上线。' : '达标后仍须手动上线。') + '确认发送？')) return;
    const controller = new AbortController();
    setSession(controller); setBusy(true); setError(''); setMessage('正在创建候选版…');
    let saved: number | undefined;
    try {
      await api.rankVersions(id, plan, [], controller.signal, event => {
        if ('savedVersion' in event) saved = event.savedVersion;
        if ('completed' in event) setMessage('V' + event.version + ' · ' + event.setName + ' · ' + event.completed + '/' + total);
        if ('ranking' in event) setResult(event.ranking);
      }, { changes, minimum, critical, confirmed: true });
      setSession(undefined);
      controller.signal.throwIfAborted();
      const target = plan.head + 1;
      const review = (await api.versions(id)).find(v => v.number === target)?.review;
      if (!review) throw new Error('请在版本历史检查审核状态。');
      setScores(review);
      const label = '候选版 V' + target + ' · 上线门槛 ' + minimum + '%';
      if (review.blocked) setMessage(label + ' · ' + review.blocked + '，未上线。');
      else if (!automatic) setMessage(label + ' · 已达标，请在版本历史确认上线。');
      else {
        await api.publishVersion(id, target);
        setMessage('V' + target + ' 已通过 ' + minimum + '% 门槛并正式上线。');
      }
    } catch (e) {
      if (saved) setPlan(undefined);
      setMessage(saved ? 'V' + saved + ' 已保存，请在版本历史查看状态。' : '');
      setError(controller.signal.aborted ? '已停止回测。' : e instanceof Error ? e.message : String(e));
    } finally {
      setSession(undefined);
      // A saved candidate changes the version head even if validation failed or was stopped.
      if (saved) await reload().catch(() => setError('无法刷新版本状态，请重新打开上线监控。'));
      setBusy(false);
    }
  }
  return <div className="repair-panel">
    {available && <button className="btn btn-primary" disabled={busy} onClick={generate}>
      {plan ? '重新生成修复草稿' : '一键生成修复候选版'}
    </button>}
    {plan && !result && !scores && available && <>
      <p>{plan.mode === 'mock' ? '本地模拟，仅用于验证流程' : (plan.mode === 'local' ? '本地模型 · ' : '云端 · ') + plan.model} ·
        测试集「{plan.sets.map(s => s.name).join('」「')}」共 {size} 题</p>
      {plan.head > plan.active && <p>确认创建后，上一个未上线候选版 V{plan.head} 将不能再上线。</p>}
      <label><input type="checkbox" checked={automatic} disabled={busy}
        onChange={e => setAutomatic(e.target.checked)}/> 独立验证达标后自动上线</label>
      <CriteriaReview plan={plan} pending={busy} size={size} onApprove={run}/>
    </>}
    {message && <p role="status">{message}</p>}
    {session && <button className="btn" onClick={() => session.abort()}>停止回测</button>}
    {error && <p className="below-limit" role="alert">{error}</p>}
    {scores && <ReleaseScores review={scores}/>}
    {scores && plan && <SupplementPanel key={plan.head} id={id} target={plan.head + 1} review={scores} busy={busy}
      setBusy={setBusy} refresh={async () => {
        const review = (await api.versions(id)).find(v => v.number === plan.head + 1)?.review;
        if (!review) throw new Error('请刷新版本历史。');
        setScores(review);
        setResult(undefined);
        setMessage(review.blocked ?? '重新验收通过，请在版本历史确认上线。');
        await reload();
      }}/>}
    {result && size > 0 && <OptimizationResult ranking={result} size={size}/>}
  </div>;
}
