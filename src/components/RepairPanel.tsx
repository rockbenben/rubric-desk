import * as i18n from '../i18n';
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
  const [message, setMessage] = useState<i18n.UiMessage>('');
  const [error, setError] = useState<i18n.UiMessage>('');
  if (!available && !result && !busy && !error) return null;
  const size = plan?.sets.reduce((n, set) => n + set.size, 0) ?? 0;
  async function generate() {
    setBusy(true); setError(''); setMessage(i18n.message("正在分析复核记录…")); setPlan(undefined); setResult(undefined); setScores(undefined);
    try {
      const next = await api.repairPlan(id);
      setPlan(next);
      setAutomatic(next.mode === 'gemini');
    } catch (e) { setError(i18n.errorMessage(e)); }
    finally { setBusy(false); setMessage(''); }
  }
  async function run(changes: CriteriaChange[], minimum: number, critical: QuestionMinimum[]) {
    if (!plan || busy) return;
    const total = 2 * (size + plan.validation.size);
    if (plan.mode === 'gemini' && !await confirmAction(i18n.t("将使用 ") + plan.model + i18n.t(" 共判断 ") + total +
      i18n.t(" 次。每版发送脱敏输入、规则及示例，含 ") + (plan.local + plan.validation.local) + i18n.t(" 道原模拟题和 ") +
      (plan.attachments + plan.validation.attachments) + i18n.t(" 份原样附件。") +
      (automatic ? i18n.t("独立验证达到 ") + minimum + i18n.t("% 且通过综合和关键问题防退步审核后自动上线。") : i18n.t("达标后仍须手动上线。")) + i18n.t("确认发送？"))) return;
    const controller = new AbortController();
    setSession(controller); setBusy(true); setError(''); setMessage(i18n.message("正在创建候选版…"));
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
      if (!review) throw i18n.error(i18n.message("请在版本历史检查审核状态。"));
      setScores(review);
      const label = i18n.parts(i18n.message("候选版 V"), target, i18n.message(" · 上线门槛 "), minimum, '%');
      if (review.blocked) setMessage(i18n.parts(label, ' · ', i18n.knownMessage(review.blocked), i18n.message("，未上线。")));
      else if (!automatic) setMessage(i18n.parts(label, i18n.message(" · 已达标，请在版本历史确认上线。")));
      else {
        await api.publishVersion(id, target);
        setMessage(i18n.parts('V', target, i18n.message(" 已通过 "), minimum, i18n.message("% 门槛并正式上线。")));
      }
    } catch (e) {
      if (saved) setPlan(undefined);
      setMessage(saved ? i18n.parts('V', saved, i18n.message(" 已保存，请在版本历史查看状态。")) : '');
      setError(controller.signal.aborted ? i18n.message("已停止回测。") : i18n.errorMessage(e));
    } finally {
      setSession(undefined);
      // A saved candidate changes the version head even if validation failed or was stopped.
      if (saved) await reload().catch(() => setError(i18n.message("无法刷新版本状态，请重新打开上线监控。")));
      setBusy(false);
    }
  }
  return <div className="repair-panel">
    {available && <button className="btn btn-primary" disabled={busy} onClick={generate}>
      {plan ? i18n.t("重新生成修复草稿") : i18n.t("一键生成修复候选版")}
    </button>}
    {plan && !result && !scores && available && <>
      <p>{plan.mode === 'mock' ? i18n.t("本地模拟，仅用于验证流程") : (plan.mode === 'local' ? i18n.t("本地模型 · ") : i18n.t("云端 · ")) + plan.model}{i18n.inline("· 测试集「", 1, 2)}{plan.sets.map(s => s.name).join('」「')}{i18n.inline("」共", 2, 1)}{size}{i18n.inline("题", 1, 0)}</p>
      {plan.head > plan.active && <p>{i18n.inline("确认创建后，上一个未上线候选版 V", 0, 2)}{plan.head}{i18n.inline("将不能再上线。", 1, 0)}</p>}
      <label><input type="checkbox" checked={automatic} disabled={busy}
        onChange={e => setAutomatic(e.target.checked)}/>{i18n.inline("独立验证达标后自动上线", 1, 0)}</label>
      <CriteriaReview plan={plan} pending={busy} size={size} onApprove={run}/>
    </>}
    {message && <p role="status">{i18n.known(message)}</p>}
    {session && <button className="btn" onClick={() => session.abort()}>{i18n.t("停止回测")}</button>}
    {error && <p className="below-limit" role="alert">{i18n.known(error)}</p>}
    {scores && <ReleaseScores review={scores}/>}
    {scores && plan && <SupplementPanel key={plan.head} id={id} target={plan.head + 1} review={scores} busy={busy}
      setBusy={setBusy} refresh={async () => {
        const review = (await api.versions(id)).find(v => v.number === plan.head + 1)?.review;
        if (!review) throw i18n.error(i18n.message("请刷新版本历史。"));
        setScores(review);
        setResult(undefined);
        setMessage(review.blocked ?? i18n.message("重新验收通过，请在版本历史确认上线。"));
        await reload();
      }}/>}
    {result && size > 0 && <OptimizationResult ranking={result} size={size}/>}
  </div>;
}
