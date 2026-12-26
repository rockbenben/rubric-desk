import { confirmAction } from '../confirmAction';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { TestPlan, TestResult, TestSummary } from '../../shared/backtest';
import type { ProcessingScheme } from '../../shared/types';
import { api } from '../api';

function Comparison({ summary: s }: { summary: TestSummary }) {
  if (!s.paired) return <p role="alert">没有成功配对的结果，无法比较。请检查模型设置后重试。</p>;
  const pct = (n: number) => Number((100 * n / s.paired).toFixed(1));
  const delta = pct(s.after - s.before);
  return <section className="comparison">
    <div className="desk-line">
      <div>不带个人示例<b>{pct(s.before)}%</b>{s.before} / {s.paired} 正确</div>
      <div>带个人示例<b>{pct(s.after)}%</b>{s.after} / {s.paired} 正确</div>
      <div>准确率变化<b className={delta < 0 ? 'loss' : delta > 0 ? 'gain' : ''}>
        {delta > 0 ? '+' : ''}{delta}</b>个百分点</div>
    </div>
    <p>改对 {s.improved} 题，改错 {s.regressed} 题，正确性不变 {s.paired - s.improved - s.regressed} 题。
      {s.failed > 0 && '另有 ' + s.failed + ' 题配对失败，未计入分母。'}</p>
    <small>{s.mode === 'mock' ? '本地模拟仅用于检查流程，不能证明真实模型有提升。' :
      '本次样本' + (delta > 0 ? '准确率提高' : delta < 0 ? '准确率下降' : '准确率持平') +
      '。复核样本可能有偏差，不能据此推断所有材料的表现。'}</small>
  </section>;
}

export function Backtest({ template, close }: { template: ProcessingScheme; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [plan, setPlan] = useState<TestPlan>();
  const [selected, setSelected] = useState(new Set<string>());
  const [results, setResults] = useState<Map<string, TestResult>>(new Map());
  const [summary, setSummary] = useState<TestSummary>();
  const [error, setError] = useState('');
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
    }).catch(e => setError(String(e)));
    return () => { current = false; controller.current?.abort(); };
  }, [template.id]);

  const cloud = plan?.mode === 'gemini';
  const localModel = plan?.mode === 'local';
  const chosen = plan?.samples.filter(s => selected.has(s.id)) ?? [];
  const files = chosen.reduce((n, s) => n + s.attachments, 0);
  const run = async () => {
    if (!plan || !selected.size || running) return;
    if (cloud && !await confirmAction('将向 ' + plan.model + ' 发送 ' + selected.size + ' 道题的脱敏材料、当前判断规则与示例，' +
      '最多调用 ' + selected.size * 2 + ' 次。含原本地模拟题 ' + chosen.filter(s => s.originalMode === 'mock').length +
      ' 道，原样发送的图片或 PDF 共 ' + files + ' 份。确认发送？')) return;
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
      setError(session.signal.aborted ? '已停止，未保存本次统计。' : (e as Error).message);
    } finally {
      setRunning(false);
      setChangesOnly(false);
    }
  };
  return <dialog ref={dialog} className="desk-editor backtest" onCancel={e => {
    if (running) { e.preventDefault(); controller.current?.abort(); } else close();
  }}>
    <div className="desk-line"><h2>模板回测 · {template.name}</h2>
      <button className="plain" aria-label="关闭回测" disabled={running} onClick={close}><X size={20}/></button></div>
    {error && <p role="alert">{error}</p>}
    {!plan && !error && <p>正在匹配已复核的历史记录…</p>}
    {plan && <>
      <p>{cloud ? plan.model : localModel ? `本地模型 · ${plan.model}` : '本地模拟'} · {plan.examples} 条个人示例 · {plan.samples.length} 道可用题</p>
      <small>同一模型对同一材料分别判断两次，仅移除或保留当前问题的个人示例。只回测含个人示例的问题。人工答案仅供本机比对。</small>
      <p className="skip-info">已排除独立测试集材料 {plan.skipped.reserved ?? 0} 题、示例材料 {plan.skipped.used} 题、重复输入 {plan.skipped.duplicate} 题、
        标准或答案不匹配 {plan.skipped.incompatible} 题、无法还原 {plan.skipped.unavailable} 题。</p>
      {!plan.examples ? <section>这个模板还没有启用含个人示例的问题。请在逐题复核后点「加入模板示例」，再打开保存后的个人模板。</section> :
        !plan.samples.length ? <section>暂无独立测试题。请用该模板判断其他材料并逐题复核，保留一些未加入示例的记录。</section> : null}
      {plan.last && !summary && !running && <details>
        <summary>上次完成 · {new Date(plan.last.at).toLocaleString('zh-CN')} · {plan.last.mode === 'mock' ? '本地模拟' : plan.last.model}</summary>
        <Comparison summary={plan.last}/>
      </details>}
      {summary && <Comparison summary={summary}/>}
      {plan.samples.length > 0 && <>
        {cloud && !running && !summary && <p className="skip-info">仅预览前 180 字，回测按原发送范围使用完整材料。附件和原本地模拟题默认未选中。</p>}
        <div className="desk-line test-actions">
          {!summary && !running ? <label><input type="checkbox" checked={selected.size === plan.samples.length}
            onChange={e => setSelected(new Set(e.target.checked ? plan.samples.map(s => s.id) : []))}/>全选</label> :
            <label><input type="checkbox" checked={changesOnly} onChange={e => setChangesOnly(e.target.checked)}/>只看答案变化</label>}
          <span>{running ? '已完成 ' + results.size + ' / ' + selected.size :
            summary ? '已选 ' + selected.size + ' 题' : '已选 ' + selected.size + ' 题 · 最多 ' + selected.size * 2 + ' 次调用'}</span>
        </div>
        <div className="test-list">
          {changesOnly && ![...results.values()].some(row => !row.error && row.before !== row.after) &&
            <p>已完成的配对中暂无答案变化。</p>}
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
                <b>{sample.question}</b> · {sample.source === 'quick' ? '快速' : '批量'} · {new Date(sample.createdAt).toLocaleDateString('zh-CN')}
                {sample.originalMode === 'mock' && ' · 原为模拟'}{sample.attachments > 0 && ' · 附件 ' + sample.attachments}
              </label>
              <p>{sample.preview || '仅附件'}</p>
              <span>人工 {sample.expected}</span>
              {row && (row.error ? <span className="loss">{row.error}</span> :
                <><span>加入前 {row.before}</span><span>加入后 {row.after}</span>
                  {row.before !== row.after && (row.after === sample.expected ? <b className="gain">改对</b> :
                    row.before === sample.expected ? <b className="loss">改错</b> : <b>仍错误</b>)}</>)}
            </div>;
          })}
        </div>
        <div className="desk-line test-actions">
          <small>{cloud ? '云端会收到选中材料和原始附件。' : localModel ? '将发送至已配置的本地判断模型接口。' : '仅本机运行，不调用云端。'}</small>
          {running ? <button className="btn" onClick={() => controller.current?.abort()}>停止回测</button> :
            summary ? <button className="btn" onClick={() => {
              setPlan({ ...plan, last: summary.paired ? summary : plan.last });
              setSummary(undefined); setResults(new Map()); setChangesOnly(false);
            }}>重新选题</button> :
              <button className="btn btn-primary" disabled={!selected.size} onClick={run}>{cloud ? '确认并回测' : localModel ? '开始本地模型回测' : '开始模拟回测'}</button>}
        </div>
      </>}
    </>}
  </dialog>;
}
