import * as i18n from '../i18n';
import { confirmAction } from '../confirmAction';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { TestPlan, TestResult, TestSummary } from '../../shared/backtest';
import type { ProcessingScheme } from '../../shared/types';
import { api } from '../api';

function Comparison({ summary: s }: { summary: TestSummary }) {
  if (!s.paired) return <p role="alert">{i18n.t("没有成功配对的结果，无法比较。请检查模型设置后重试。")}</p>;
  const pct = (n: number) => Number((100 * n / s.paired).toFixed(1));
  const delta = pct(s.after - s.before);
  return <section className="comparison">
    <div className="desk-line">
      <div>{i18n.inline("不带个人示例", 0, 2)}<b>{pct(s.before)}%</b>{s.before} / {s.paired}{i18n.inline("正确", 1, 0)}</div>
      <div>{i18n.inline("带个人示例", 0, 2)}<b>{pct(s.after)}%</b>{s.after} / {s.paired}{i18n.inline("正确", 1, 0)}</div>
      <div>{i18n.inline("准确率变化", 0, 2)}<b className={delta < 0 ? 'loss' : delta > 0 ? 'gain' : ''}>
        {delta > 0 ? '+' : ''}{delta}</b>{i18n.inline("个百分点", 2, 0)}</div>
    </div>
    <p>{i18n.inline("改对", 0, 1)}{s.improved}{i18n.inline("题，改错", 1, 1)}{s.regressed}{i18n.inline("题，正确性不变", 1, 1)}{s.paired - s.improved - s.regressed}{i18n.inline("题。", 1, 2)}
      {s.failed > 0 && i18n.t("另有 ") + s.failed + i18n.t(" 题配对失败，未计入分母。")}</p>
    <small>{s.mode === 'mock' ? i18n.t("本地模拟仅用于检查流程，不能证明真实模型有提升。") :
      i18n.t("本次样本") + (delta > 0 ? i18n.t("准确率提高") : delta < 0 ? i18n.t("准确率下降") : i18n.t("准确率持平")) +
      i18n.t("。复核样本可能有偏差，不能据此推断所有材料的表现。")}</small>
  </section>;
}

export function Backtest({ template, close }: { template: ProcessingScheme; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [plan, setPlan] = useState<TestPlan>();
  const [selected, setSelected] = useState(new Set<string>());
  const [results, setResults] = useState<Map<string, TestResult>>(new Map());
  const [summary, setSummary] = useState<TestSummary>();
  const [error, setError] = useState<i18n.UiMessage>('');
  const [running, setRunning] = useState(false);
  const [changesOnly, setChangesOnly] = useState(false);

  useEffect(() => {
    let current = true;
    dialog.current?.showModal();
    api.backtestPlan(template.id).then(next => {
      if (!current) return;
      setPlan(next);
      setSelected(new Set(next.samples.filter(s => next.mode === 'mock' ||
        (!s.attachments && s.originalMode === next.mode)).map(s => s.id)));
    }).catch(e => setError(i18n.errorMessage(e)));
    return () => { current = false; controller.current?.abort(); };
  }, [template.id]);

  const cloud = plan?.mode === 'gemini';
  const localModel = plan?.mode === 'local';
  const chosen = plan?.samples.filter(s => selected.has(s.id)) ?? [];
  const files = chosen.reduce((n, s) => n + s.attachments, 0);
  const run = async () => {
    if (!plan || !selected.size || running) return;
    if (cloud && !await confirmAction(i18n.t("将向 ") + plan.model + i18n.t(" 发送 ") + selected.size + i18n.t(" 道题的脱敏材料、当前判断规则与示例，") +
      i18n.t("最多调用 ") + selected.size * 2 + i18n.t(" 次。含原本地模拟题 ") + chosen.filter(s => s.originalMode === 'mock').length +
      i18n.t(" 道，原样发送的图片或 PDF 共 ") + files + i18n.t(" 份。确认发送？"))) return;
    const session = new AbortController();
    controller.current = session;
    setError('');
    setSummary(undefined);
    setResults(new Map());
    setChangesOnly(false);
    setRunning(true);
    try {
      await api.runBacktest(template.id, plan, [...selected], session.signal, event => {
        if ('result' in event) setResults(old => new Map(old).set(event.result.id, event.result));
        if ('summary' in event) setSummary(event.summary);
      });
    } catch (e) {
      setError(session.signal.aborted ? i18n.message("已停止，未保存本次统计。") : i18n.errorMessage(e));
    } finally {
      setRunning(false);
      setChangesOnly(false);
    }
  };
  return <dialog ref={dialog} className="desk-editor backtest" onCancel={e => {
    if (running) { e.preventDefault(); controller.current?.abort(); } else close();
  }}>
    <div className="desk-line"><h2>{i18n.inline("模板回测 ·", 0, 1)}{template.name}</h2>
      <button className="plain" aria-label={i18n.t("关闭回测")} disabled={running} onClick={close}><X size={20}/></button></div>
    {error && <p role="alert">{i18n.known(error)}</p>}
    {!plan && !error && <p>{i18n.t("正在匹配已复核的历史记录…")}</p>}
    {plan && <>
      <p>{cloud ? plan.model : localModel ? i18n.t("本地模型 · {0}", plan.model) : i18n.t("本地模拟")} · {plan.examples}{i18n.inline("条个人示例 ·", 1, 1)}{plan.samples.length}{i18n.inline("道可用题", 1, 0)}</p>
      <small>{i18n.t("同一模型对同一材料分别判断两次，仅移除或保留当前问题的个人示例。只回测含个人示例的问题。人工答案仅供本机比对。")}</small>
      <p className="skip-info">{i18n.inline("已排除独立测试集材料", 0, 1)}{plan.skipped.reserved ?? 0}{i18n.inline("题、示例材料", 1, 1)}{plan.skipped.used}{i18n.inline("题、重复输入", 1, 1)}{plan.skipped.duplicate}{i18n.inline("题、 标准或答案不匹配", 1, 1)}{plan.skipped.incompatible}{i18n.inline("题、无法还原", 1, 1)}{plan.skipped.unavailable}{i18n.inline("题。", 1, 0)}</p>
      {!plan.examples ? <section>{i18n.t("这个模板还没有启用含个人示例的问题。请在逐题复核后点「加入模板示例」，再打开保存后的个人模板。")}</section> :
        !plan.samples.length ? <section>{i18n.t("暂无独立测试题。请用该模板判断其他材料并逐题复核，保留一些未加入示例的记录。")}</section> : null}
      {plan.last && !summary && !running && <details>
        <summary>{i18n.inline("上次完成 ·", 0, 1)}{new Date(plan.last.at).toLocaleString(i18n.getLocale())} · {plan.last.mode === 'mock' ? i18n.t("本地模拟") : plan.last.model}</summary>
        <Comparison summary={plan.last}/>
      </details>}
      {summary && <Comparison summary={summary}/>}
      {plan.samples.length > 0 && <>
        {cloud && !running && !summary && <p className="skip-info">{i18n.t("仅预览前 180 字，回测按原发送范围使用完整材料。附件和原本地模拟题默认未选中。")}</p>}
        <div className="desk-line test-actions">
          {!summary && !running ? <label><input type="checkbox" checked={selected.size === plan.samples.length}
            onChange={e => setSelected(new Set(e.target.checked ? plan.samples.map(s => s.id) : []))}/>{i18n.inline("全选", 2, 0)}</label> :
            <label><input type="checkbox" checked={changesOnly} onChange={e => setChangesOnly(e.target.checked)}/>{i18n.inline("只看答案变化", 2, 0)}</label>}
          <span>{running ? i18n.t("已完成 ") + results.size + ' / ' + selected.size :
            summary ? i18n.t("已选 ") + selected.size + i18n.t(" 题") : i18n.t("已选 ") + selected.size + i18n.t(" 题 · 最多 ") + selected.size * 2 + i18n.t(" 次调用")}</span>
        </div>
        <div className="test-list">
          {changesOnly && ![...results.values()].some(row => !row.error && row.before !== row.after) &&
            <p>{i18n.t("已完成的配对中暂无答案变化。")}</p>}
          {plan.samples.map(sample => {
            const row = results.get(sample.id);
            if ((running || summary) && !selected.has(sample.id)) return null;
            if (changesOnly && (!row || row.error || row.before === row.after)) return null;
            return <div key={sample.id} className="test-row">
              <label>
                {!running && !summary && <input type="checkbox" checked={selected.has(sample.id)} onChange={e => {
                  const next = new Set(selected);
                  if (e.target.checked) next.add(sample.id); else next.delete(sample.id);
                  setSelected(next);
                  setResults(new Map());
                }}/>}
                <b>{sample.question}</b> · {sample.source === 'quick' ? i18n.t("快速") : i18n.t("批量")} · {new Date(sample.createdAt).toLocaleDateString(i18n.getLocale())}
                {sample.originalMode === 'mock' && i18n.t(" · 原为模拟")}{sample.attachments > 0 && i18n.t(" · 附件 ") + sample.attachments}
              </label>
              <p>{sample.preview || i18n.t("仅附件")}</p>
              <span>{i18n.inline("人工", 0, 1)}{sample.expected}</span>
              {row && (row.error ? <span className="loss">{i18n.known(row.error)}</span> :
                <><span>{i18n.inline("加入前", 0, 1)}{row.before}</span><span>{i18n.inline("加入后", 0, 1)}{row.after}</span>
                  {row.before !== row.after && (row.after === sample.expected ? <b className="gain">{i18n.t("改对")}</b> :
                    row.before === sample.expected ? <b className="loss">{i18n.t("改错")}</b> : <b>{i18n.t("仍错误")}</b>)}</>)}
            </div>;
          })}
        </div>
        <div className="desk-line test-actions">
          <small>{cloud ? i18n.t("云端会收到选中材料和原始附件。") : localModel ? i18n.t("将发送至已配置的本地判断模型接口。") : i18n.t("仅本机运行，不调用云端。")}</small>
          {running ? <button className="btn" onClick={() => controller.current?.abort()}>{i18n.t("停止回测")}</button> :
            summary ? <button className="btn" onClick={() => {
              setPlan({ ...plan, last: summary.paired ? summary : plan.last });
              setSummary(undefined); setResults(new Map()); setChangesOnly(false);
            }}>{i18n.t("重新选题")}</button> :
              <button className="btn btn-primary" disabled={!selected.size} onClick={run}>{cloud ? i18n.t("确认并回测") : localModel ? i18n.t("开始本地模型回测") : i18n.t("开始模拟回测")}</button>}
        </div>
      </>}
    </>}
  </dialog>;
}
