import * as i18n from '../i18n';
import { confirmAction } from '../confirmAction';
import { useEffect, useRef, useState } from 'react';
import { CriteriaReview, OptimizationResult } from './CriteriaReview';
import type { QuestionMinimum } from '../../shared/types';
import type { CriteriaChange, HoldoutInfo, RankingPlan } from '../../shared/backtest';
import type { ProcessingScheme, SchemeVersion } from '../../shared/types';
import { api } from '../api';
import { RankingMistakes } from './RankingMistakes';

const percent = (rate: number) => Number((rate * 100).toFixed(1));
const date = (at: string) => new Date(at).toLocaleString(i18n.getLocale(), { hour12: false });

export function VersionRankingPanel({ template, versions, pending, setPending, restore, refresh }: {
  template: ProcessingScheme;
  versions: SchemeVersion[];
  pending: boolean;
  setPending: (value: boolean) => void;
  refresh: () => Promise<void>;
  restore: (number: number) => Promise<void>;
}) {
  const [sets, setSets] = useState<HoldoutInfo[]>();
  const [ids, setIds] = useState<string[]>([]);
  const [plan, setPlan] = useState<RankingPlan>();
  const [selected, setSelected] = useState(new Set<number>());
  const [progress, setProgress] = useState<{ version: number; completed: number; setName?: string }>();
  const [error, setError] = useState<i18n.UiMessage>('');
  const [saved, setSaved] = useState<number>();
  const [fresh, setFresh] = useState(false);
  const session = useRef<AbortController | null>(null);
  const head = versions[0].number;
  const active = versions.find(v => !v.review || v.review.published)!.number;
  const candidate = (n: number) => versions.some(v => v.number === n && v.review && !v.review.published);

  useEffect(() => {
    let live = true;
    api.holdouts(template.id).then(list => {
      if (!live) return;
      const origin = template.rules.find(r => r.templateSource)?.templateSource?.id;
      list = list.filter(s => s.purpose !== 'validation');
      setSets(list);
      const initial = list.find(s => s.templateId === template.id) ?? list.find(s => s.templateId === origin) ?? list[0];
      setIds(initial ? [initial.id] : []);
    }).catch(e => { if (live) setError(i18n.errorMessage(e)); });
    return () => { live = false; session.current?.abort(); };
  }, [template]);

  useEffect(() => {
    if (!ids.length) return;
    let live = true;
    api.rankingPlan(template.id, ids).then(next => {
      if (!live) return;
      setSelected(prev => new Set([...prev].filter(n => !next.blocked[n])));
      setPlan(next);
    }).catch(e => { if (live) setError(i18n.errorMessage(e)); });
    return () => { live = false; };
  }, [template.id, ids]);

  const chooseSets = (next: string[]) => {
    setPlan(undefined); setSaved(undefined); setFresh(false); setError(''); setIds(next);
  };
  const size = plan?.sets.reduce((sum, set) => sum + set.size, 0) ?? 0;
  const multi = ids.length > 1;
  const bestSpread = Math.min(...(plan?.last?.rows.map(row => row.spread ?? Infinity) ?? []));
  const total = progress && saved ? 2 * (size + (plan?.validation.size ?? 0)) : selected.size * size;
  const start = async (changes?: CriteriaChange[], minimum?: number, critical?: QuestionMinimum[]) => {
    if (!plan || pending || (!changes && selected.size < 2)) return;
    const numbers = changes ? [active, head + 1] : [...selected].sort((a, b) => a - b);
    const validation = changes ? plan.validation : { size: 0, attachments: 0, local: 0 };
    if (plan.mode === 'gemini' && !await confirmAction(i18n.t("将使用 ") + plan.model + i18n.t(" 对 ") + numbers.length + i18n.t(" 个版本分别判断 ") +
      size + i18n.t(" 道测试题和 ") + validation.size + i18n.t(" 道验证题，共 ") + numbers.length * (size + validation.size) +
      i18n.t(" 次判断。每版发送完整脱敏输入、规则及示例，含 ") + (plan.local + validation.local) + i18n.t(" 道原模拟题和 ") +
      (plan.attachments + validation.attachments) + i18n.t(" 份原样附件。确认发送？"))) return;
    const controller = new AbortController();
    session.current = controller;
    setSaved(undefined);
    let finished = false;
    setPending(true); setProgress({ version: numbers[0], completed: 0 }); setError(''); setFresh(false);
    try {
      await api.rankVersions(template.id, plan, numbers, controller.signal, event => {
        if ('completed' in event) setProgress(event);
        if ('savedVersion' in event) {
          setSaved(event.savedVersion);
          setSelected(new Set(numbers));
        }
        if ('ranking' in event) finished = true;
      }, changes ? { confirmed: true, minimum, critical, rankingAt: plan.last!.at, changes } : undefined);
    } catch (e) {
      setError(controller.signal.aborted ? i18n.message("已停止，本次成绩未保存。") : i18n.errorMessage(e));
    } finally {
      session.current = null;
      setProgress(undefined);
      if (finished || changes) {
        try {
          const next = await api.rankingPlan(template.id, ids);
          setPlan(next);
          setFresh(finished);
          if (changes) await refresh();
        } catch {
          setPlan(undefined);
          setError(i18n.message("无法刷新版本和排名，请重新打开版本历史查看保存结果。"));
        }
      }
      setPending(false);
    }
  };

  const eligible = versions.filter(v => !plan?.blocked[v.number]);
  return <div className="ranking">
    {saved && <p role="status">{i18n.inline("已创建候选版 V", 0, 2)}{saved}{i18n.inline("。上线审核见窗口顶部。", 2, 0)}</p>}
    {error && <p role="alert">{i18n.known(error)}</p>}
    {sets?.length === 0 && <p>{i18n.t("暂无独立测试集。请先在模板库中打开「独立测试集」，保存已复核的题目。")}</p>}
    {plan && plan.validation.size > 0 && <small>{i18n.inline("另有", 0, 1)}{plan.validation.sets.length}{i18n.inline("套独立验证集，共", 1, 1)}{plan.validation.size}{i18n.inline("题，仅在确认优化后自动验收。", 1, 0)}</small>}
    {!!sets?.length && <>
      <div className="desk-line test-actions">
        <strong>{i18n.inline("独立测试集 · 已选", 0, 1)}{ids.length}{i18n.inline("套", 1, 2)}{plan && i18n.t("，共 ") + size + i18n.t(" 题")}</strong>
        <label><input type="checkbox" disabled={pending} checked={ids.length === sets.length}
          onChange={e => chooseSets(e.target.checked ? sets.map(s => s.id) : [])}/>{i18n.inline("全选测试集", 2, 0)}</label>
      </div>
      <div className="test-list rank-sets">
        {sets.map(s => <label className="rank-option" key={s.id}>
          <input type="checkbox" aria-label={i18n.t("选择测试集 ") + s.name} disabled={pending} checked={ids.includes(s.id)}
            onChange={e => chooseSets(e.target.checked ? [...ids, s.id] : ids.filter(id => id !== s.id))}/>
          <b>{s.name}</b><span>{s.templateName} · {s.size}{i18n.inline("题", 1, 0)}</span><small>{date(s.createdAt)}</small>
        </label>)}
      </div>
      {!ids.length && <p>{i18n.t("请至少选择一套独立测试集。")}</p>}
    </>}
    {!plan && !!ids.length && !error && <p>{i18n.t("正在检查版本和题目…")}</p>}
    {plan && <>
      <div className="desk-line test-actions">
        <strong>{plan.mode === 'mock' ? i18n.t("本地模拟") : plan.mode === 'local' ? i18n.t("本地模型") : i18n.t("云端")} · {plan.model}</strong>
        <label><input type="checkbox" disabled={pending || !eligible.length}
          checked={!!eligible.length && selected.size === eligible.length}
          onChange={e => { setFresh(false); setSelected(new Set(e.target.checked ? eligible.map(v => v.number) : [])); }}/>
          {i18n.inline("全选可用版本（", 2, 2)}{eligible.length}{i18n.t("）")}</label>
      </div>
      <div className="test-list">
        {versions.map(v => <label className="rank-option" key={v.number}>
          <input type="checkbox" aria-label={i18n.t("选择 V") + v.number} disabled={pending || !!plan.blocked[v.number]}
            checked={selected.has(v.number)} onChange={e => {
              const next = new Set(selected);
              if (e.target.checked) next.add(v.number); else next.delete(v.number);
              setSelected(next); setFresh(false);
            }}/>
          <b>V{v.number}{v.number === active ? i18n.t("（正式）") : candidate(v.number) ? i18n.t("（候选）") : ''}</b>
          <span>{v.reason} · {v.examples}{i18n.inline("条示例", 1, 0)}</span><small>{date(v.at)}</small>
          {plan.blocked[v.number] && <small className="loss">{plan.blocked[v.number]}</small>}
        </label>)}
      </div>
      <div className="desk-line test-actions">
        {progress ? <>
          <span role="status">{i18n.inline("正在回测 V", 0, 2)}{progress.version} {progress.setName}{i18n.inline("· 已完成", 1, 1)}{progress.completed} / {total}</span>
          <button className="btn" onClick={() => session.current?.abort()}>{i18n.t("停止回测")}</button>
        </> : <>
          <span>{eligible.length < 2 ? i18n.t("能完成全部题目的版本不足两个，请更换测试集或保存新版本。") :
            selected.size < 2 ? i18n.t("请至少选择两个版本") : selected.size + i18n.t(" 个版本 × ") + size + i18n.t(" 题，共 ") + total + i18n.t(" 次判断")}</span>
          <button className="btn btn-primary" disabled={pending || selected.size < 2} onClick={() => start()}>{i18n.t("开始批量回测")}</button>
        </>}
      </div>
      {plan.last && <section>
        <div className="desk-line"><strong>{multi ? (fresh ? i18n.t("本次综合排名") : i18n.t("上次综合排名")) : (fresh ? i18n.t("本次排名") : i18n.t("上次完整排名"))}
          {' · '}{multi ? ids.length + i18n.t(" 套共 ") + size + i18n.t(" 题") : plan.set.name}</strong>
          <small>{date(plan.last.at)}</small></div>
        <OptimizationResult ranking={plan.last} size={size}/>
        {multi && <small>{i18n.t("综合准确率按总答对题数除以总题数计算。各套准确率相差越小，表现越稳定。")}</small>}
        {plan.last.rows.map(row => <div className="rank-row" key={row.number}>
          <b>{i18n.t("第{0}名", row.rank)}</b><span>V{row.number} · {versions.find(v => v.number === row.number)?.reason}</span>
          <span>{row.correct}/{size}{i18n.inline("正确", 1, 0)}</span>
          <strong>{percent(row.correct / size)}%</strong>
          {row.number === active ? <small>{i18n.t("当前正式版")}</small> : candidate(row.number) ? <small>{i18n.t("候选版 · 未上线")}</small> : row.rank === 1 &&
            <button className="btn btn-primary" disabled={pending || !!plan.blocked[row.number]}
              onClick={() => restore(row.number)}>{multi ? i18n.t("恢复综合最佳") : i18n.t("恢复最佳")} V{row.number}</button>}
          {multi && row.bySet && row.minimum !== undefined && row.spread !== undefined && <div className="rank-detail">
            {row.spread === bestSpread && <b>{i18n.t("最稳定")}</b>}
            <span>{i18n.inline("最低", 0, 1)}{percent(row.minimum)}{i18n.inline("% · 波动", 2, 1)}{percent(row.spread)}{i18n.inline("个百分点", 1, 0)}</span>
            {plan.sets.map(set => <span key={set.id} title={date(set.createdAt)}>
              {set.name} {percent(row.bySet![set.id] / set.size)}%（{row.bySet![set.id]}/{set.size}{i18n.t("）")}</span>)}
          </div>}
        </div>)}
        <small>{i18n.t("同分并列。恢复会将该版本的模板信息、字段、规则和示例保存为新版本，保留原历史。")}</small>
        {head === plan.head && active === plan.active && <CriteriaReview key={plan.last.at + '-' + head} plan={plan} pending={pending}
          size={size} onApprove={start}/>}
        <RankingMistakes key={plan.last.at} ranking={plan.last} sets={plan.sets}/>
      </section>}
      <p><small>{i18n.inline("每个版本都会重新判断整套题。全部完成后保存成绩，中途停止不更新排名。", 0, 2)}
        {plan.mode === 'mock' && i18n.t("本地模拟仅用于验证流程。")}</small></p>
    </>}
  </div>;
}
