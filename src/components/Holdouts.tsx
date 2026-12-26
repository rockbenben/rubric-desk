import { confirmAction } from '../confirmAction';
import { useEffect, useRef, useState } from 'react';
import { ExampleEffects, type RemoveNegative, type UndoExamples } from './ExampleEffects';
import { BulkExamples } from './BulkExamples';
import { Plus, Trash2, Trophy, X } from 'lucide-react';
import { shuffleMaterials, splitCount } from '../../shared/backtest';
import { presets } from '../../shared/quick';
import type { ValidationScore, HoldoutInfo, HoldoutRun, TestPlan, TestResult } from '../../shared/backtest';
import type { ProcessingScheme } from '../../shared/types';
import { api } from '../api';

const date = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });
const percent = (value: number, size: number) => Number((value * 100 / size).toFixed(1));

function stages(runs: HoldoutRun[], run?: HoldoutRun) {
  if (!run?.rollback) return;
  const id = run.rollback.batchId;
  const before = runs.find(r => r.baselineFor === id);
  const after = runs.find(r => r.batch?.id === id);
  if (before && after) return { before, after, final: run, rollback: run.rollback };
}

function RollbackScores({ runs, run, size }: { runs: HoldoutRun[]; run: HoldoutRun; size: number }) {
  const scores = stages(runs, run);
  if (!scores) return null;
  const { before, after, rollback } = scores;
  const change = (ref: HoldoutRun) => {
    const diff = percent(run.correct - ref.correct, size);
    return <strong className={diff > 0 ? 'gain' : diff < 0 ? 'loss' : ''}>
      {diff === 0 ? '持平' : (diff > 0 ? '提高 ' : '下降 ') + Math.abs(diff) + ' 个百分点'}
    </strong>;
  };
  return <section className="comparison">
    <div className="desk-line">
      {[before, after, run].map((r, i) => <div key={r.version + i}>
        {['加入前', '加入后', '撤销后'][i]}<b>{percent(r.correct, size)}%</b>{r.correct} / {size} 正确
      </div>)}
    </div>
    <p>撤销后较加入后{change(after)}，较加入前{change(before)}。</p>
    <small>本次撤销 {rollback.removed} 条负面示例
      {rollback.previouslyRemoved > 0 && '，此前已撤销 ' + rollback.previouslyRemoved + ' 条，成绩反映累计变化'}。
      {run.mode === 'mock' ? '本地模拟仅用于检查流程。' : '三轮均使用同一模型和测试集，结论仅适用于这套题。'}</small>
  </section>;
}

function Trend({ runs, plan, undo, removeNegative, pending }: {
  runs: HoldoutRun[]; plan: TestPlan; undo: UndoExamples; removeNegative: RemoveNegative; pending: boolean;
}) {
  const [latest, previous] = runs;
  if (!latest) return <p>当前引擎还没有完整成绩。首次运行将建立基准。</p>;
  const batch = latest.batch && previous?.baselineFor === latest.batch.id ? latest.batch : undefined;
  const removed = batch?.effects?.filter(e => e.removed).length ?? 0;
  const size = plan.samples.length;
  const delta = previous ? percent(latest.correct - previous.correct, size) : 0;
  const baseline = runs[runs.length - 1];
  const change = percent(latest.correct - baseline.correct, size);
  const improved = previous ? plan.samples.filter(s => previous.predictions[s.id] !== s.expected &&
    latest.predictions[s.id] === s.expected).length : 0;
  const regressed = previous ? improved + previous.correct - latest.correct : 0;
  return <>
    {latest.rollback ? <RollbackScores runs={runs} run={latest} size={size}/> : <section className="comparison">
      <div className="desk-line">
        <div>{batch ? '加入前准确率' : '上次准确率'}<b>{previous ? percent(previous.correct, size) + '%' : '—'}</b>
          {previous ? previous.correct + ' / ' + size + ' 正确' : '尚无对照'}</div>
        <div>{batch ? '加入后准确率' : '最近准确率'}<b>{percent(latest.correct, size)}%</b>{latest.correct} / {size} 正确</div>
        <div>{batch ? '准确率变化' : '较上次'}<b className={delta < 0 ? 'loss' : delta > 0 ? 'gain' : ''}>
          {previous ? (delta > 0 ? '+' : '') + delta : '基准'}</b>{previous ? '个百分点' : '首轮成绩'}</div>
      </div>
      {batch && <div className="desk-line test-actions">
        <strong>「{latest.templateName}」新增 {batch.added} 条示例，准确率{delta < 0 ? '下降' : delta > 0 ? '提升' : '持平'}{batch.undone ? '（已撤销，成绩保留）' : removed ? '（已撤销 ' + removed + ' 条）' : ''}</strong>
        {!batch.undone && <button className="btn" disabled={pending} onClick={() => undo(batch)}>{removed ? '撤销剩余示例' : '撤销本次加入'}</button>}
      </div>}
      {runs.length > 2 && <p>首轮基准 {percent(baseline.correct, size)}%，本轮较首轮{change === 0 ? '持平' :
        (change > 0 ? '提高 ' : '下降 ') + Math.abs(change) + ' 个百分点'}。</p>}
      <small>{previous && '改对 ' + improved + ' 题，改错 ' + regressed + ' 题。'}
        {latest.mode === 'mock' ? '本地模拟只验证流程，不能证明真实模型有提升。' : '反复用同一套题调参可能高估实际效果。'}</small>
    </section>}
    <ExampleEffects run={latest} plan={plan} undo={undo} removeNegative={removeNegative} pending={pending}/>
    <details><summary>历次成绩（{runs.length}）</summary>
      {runs.map((run, i) => <div key={run.at + i} className="desk-line run-log">
        <span>{date(run.at)} · {run.templateName} · 版本 {run.version} · {run.examples} 条示例
          {run.rollback ? ' · 撤销后' : run.baselineFor ? ' · 加入前' : run.batch ? run.batch.undone ? ' · 加入后（已撤销）' : ' · 加入后' : ''}</span>
        {i > 0 && run.batch && !run.batch.undone &&
          <button className="plain" disabled={pending} onClick={() => undo(run.batch!)}>撤销这批示例</button>}
        <b>{run.correct}/{size} · {percent(run.correct, size)}%</b>
        {i > 0 && run.rollback && <details className="past-effects">
          <summary>查看三轮对比</summary>
          <RollbackScores runs={runs} run={run} size={size}/>
        </details>}
        {i > 0 && run.batch?.effects && <details className="past-effects">
          <summary>查看逐条分析</summary>
          <ExampleEffects run={run} plan={plan} undo={undo} removeNegative={removeNegative} pending={pending}/>
        </details>}
      </div>)}
    </details>
  </>;
}

export function Holdouts({ template: initial, reload, close }: {
  template: ProcessingScheme; reload: () => Promise<void>; close: () => void;
}) {
  const [template, setTemplate] = useState(initial);
  const [learning, setLearning] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [sets, setSets] = useState<HoldoutInfo[]>([]);
  const [id, setId] = useState<string>();
  const [validation, setValidation] = useState(false);
  const [scores, setScores] = useState<ValidationScore[]>();
  const active = sets.find(s => s.id === id && s.purpose === 'validation');
  const [plan, setPlan] = useState<TestPlan>();
  const [name, setName] = useState(template.name + ' · 测试集');
  const [order, setOrder] = useState<string[]>([]);
  const [ratio, setRatio] = useState('20');
  const [manual, setManual] = useState<Set<string>>();
  const count = splitCount(order.length, Number(ratio));
  const selected = new Set(order.slice(0, count));
  const chosen = manual ?? new Set(plan?.samples.filter(s => selected.has(s.materialGroup ?? s.id)).map(s => s.id));
  const held = manual ? new Set(plan?.samples.filter(s => manual.has(s.id)).map(s => s.materialGroup ?? s.id)).size : count;
  const remaining = order.length - held;
  const [pending, setPending] = useState(false);
  const [results, setResults] = useState<TestResult[]>([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const problem = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  useEffect(() => {
    let live = true;
    dialog.current?.showModal();
    api.holdouts(initial.id).then(list => {
      if (!live) return;
      setSets(list);
      const origin = initial.rules.find(r => r.templateSource)?.templateSource?.id;
      setId(list.find(s => s.templateId === initial.id)?.id ?? list.find(s => s.templateId === origin)?.id ?? '');
    }).catch(problem);
    return () => { live = false; controller.current?.abort(); };
  }, [initial]);

  useEffect(() => {
    if (id === undefined) return;
    let live = true;
    setPlan(undefined); setManual(undefined); setRatio('20'); setOrder([]); setResults([]); setError('');
    setScores(undefined);
    if (active) {
      api.validationScores(active.templateId, active.id).then(next => {
        if (live) setScores(next);
      }).catch(e => { if (live) problem(e); });
      return () => { live = false; };
    }
    api.backtestPlan(template.id, id ? '?set=' + id : '?pool=1').then(next => {
      if (!live) return;
      if (!next.holdout) {
        const groups = shuffleMaterials(next.samples);
        setOrder(groups);
        if (groups.length < 2) setManual(new Set());
      }
      setPlan(next);
    }).catch(e => { if (live) problem(e); });
    return () => { live = false; };
  }, [template, id, active]);

  const save = async () => {
    if (!plan || !name.trim() || !chosen.size) return;
    if (!await confirmAction((validation ? '独立验证集仅用于优化后验收。' : '') + '留出 ' + held + ' 份材料（' + chosen.size + ' 题），其余 ' + remaining + ' 份可用于积累示例。将选中的题目、脱敏输入、原始附件和人工答案独立保存在本机。删除原历史不会删除测试集。确认留出？')) return;
    setPending(true); setError('');
    try {
      const next = await api.createHoldout(template.id, plan.revision, [...chosen], name.trim(), validation ? 'validation' : 'test');
      setSets([next, ...sets]); setId(next.id);
      setMessage(validation ? '独立验证集已保存，确认优化判断标准后自动验收。' : '已固定题目和答案，可以运行首轮基准。');
      setValidation(false); setName(template.name + ' · 测试集');
    } catch (e) { problem(e); } finally { setPending(false); }
  };

  const remove = async () => {
    if (!id || !await confirmAction('删除这套题、独立保存的材料、历次成绩和相关最佳版本？原判断记录不受影响。')) return;
    setPending(true);
    try {
      await api.deleteHoldout(template.id, id);
      setSets(sets.filter(s => s.id !== id)); setId(''); setMessage(active ? '已删除验证集。' : '已删除测试集。');
    } catch (e) { problem(e); } finally { setPending(false); }
  };

  const restore = async (revert: boolean) => {
    if (pending || !id || !plan?.best) return;
    setPending(true); setMessage(''); setError('');
    try {
      const updated = await api.restoreBest(template.id, id, plan.revision, revert);
      setPlan(undefined); setTemplate(updated);
      setMessage((revert ? '已撤销恢复。' : '已恢复最佳版本。') + '历史成绩保留，可再次回测当前模板。');
      await reload();
    } catch (e) { problem(e); } finally { setPending(false); }
  };

  const undo: UndoExamples = async (batch, exampleId) => {
    if (!id || pending) return;
    setPending(true); setMessage(''); setError('');
    try {
      const count = exampleId ? 1 : batch.added - (batch.effects?.filter(e => e.removed).length ?? 0);
      const updated = await api.undoExamples(batch.templateId, id, batch.id, exampleId);
      setPlan(undefined); setTemplate(updated);
      setMessage('已从「' + updated.name + '」撤销 ' + count + ' 条示例，原回测成绩保留。');
      await reload();
    } catch (e) { problem(e); } finally { setPending(false); }
  };

  const run = async (batch?: NonNullable<HoldoutRun['batch']>) => {
    if (!plan?.holdout || (plan.blocked && !batch) || pending) return;
    const files = plan.samples.reduce((n, s) => n + s.attachments, 0);
    const local = plan.samples.filter(s => s.originalMode === 'mock').length;
    const action = batch ? '将批量撤销负面示例并重新回测，整套成功后保存。' : '';
    if (plan.mode === 'gemini' && !await confirmAction(action + '将整套 ' + plan.samples.length + ' 题的完整脱敏输入、规则和示例发送到 ' +
      plan.model + '。含 ' + local + ' 道原本地模拟题，原样发送 ' + files + ' 份附件。确认发送？')) return;
    const session = new AbortController();
    controller.current = session;
    setPending(true); setResults([]); setError(''); setMessage('');
    try {
      const targetId = batch?.templateId ?? template.id;
      const target = targetId === template.id ? plan : await api.backtestPlan(targetId, '?set=' + plan.holdout.id);
      if (target.mode !== plan.mode || target.model !== plan.model) throw new Error('模型已切换，请重新打开测试集。');
      await api.runBacktest(targetId, target, plan.samples.map(s => s.id), session.signal, event => {
        if ('result' in event) setResults(old => [...old, event.result]);
        if ('report' in event && event.saved && event.report.rollback) {
          setPlan(undefined); setTemplate(event.saved);
          setMessage('已撤销 ' + event.report.rollback.removed + ' 条负面示例，完成整套回测。');
          void reload().catch(problem);
        } else if ('report' in event) {
          setPlan({ ...plan, best: event.best, revision: event.revision, runs: [event.report, ...(plan.runs ?? [])] });
          setMessage('整套回测完成，已保存成绩。');
        }
      }, undefined, batch ? { batchId: batch.id, digest: batch.digest } : undefined);
    } catch (e) { problem(session.signal.aborted ? '已停止，未计入成绩。' : e); }
    finally { controller.current = null; setPending(false); }
  };

  const runs = plan?.runs?.filter(r => r.mode === plan.mode && r.model === plan.model) ?? [];
  const [latest, previous] = runs;
  const triple = stages(runs, latest);
  const paired = latest?.batch && latest.batch.id === previous?.baselineFor;
  const current = new Map(results.map(r => [r.id, r]));
  return <dialog ref={dialog} className="desk-editor backtest holdouts" onCancel={e => {
    if (pending) { e.preventDefault(); controller.current?.abort(); } else close();
  }}>
    <div className="desk-line"><h2>独立测试集 · {template.name}</h2>
      <button className="plain" aria-label="关闭测试集" disabled={pending} onClick={close}><X size={18}/></button></div>
    {learning && plan ? <BulkExamples plan={plan} templateId={template.id} pending={pending} setPending={setPending}
      back={() => setLearning(false)} saved={(updated, added, compared) => {
        setLearning(false); setPlan(undefined); setTemplate(updated);
        setMessage('已向「' + updated.name + '」加入 ' + added + ' 条个人示例。' + (compared ? '已完成前后对比。' : '可用原题回测。'));
        void reload().catch(problem);
      }}/> : <>
    <div className="desk-line test-actions">
      <select className="select" aria-label="选择测试集" disabled={pending} value={id ?? ''}
        onChange={e => { setMessage(''); setId(e.target.value); }}>
        <option value="">从已复核记录新建</option>
        {sets.map(s => <option key={s.id} value={s.id}>{s.purpose === 'validation' ? '【验证】' : ''}{s.name} · {s.size} 题 · {date(s.createdAt)}</option>)}
      </select>
      {id && <><button className="plain" disabled={pending} onClick={() => { setMessage(''); setId(''); }}><Plus size={15}/>新建</button>
        <button className="plain" disabled={pending} aria-label="删除测试集" onClick={remove}><Trash2 size={16}/></button></>}
    </div>
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {active && <section>
      <h3>独立验证集 · {active.name}</h3>
      <p>{active.templateName} · {active.size} 题。仅在该模板确认优化后自动验收，不展示逐题答案，不参与生成建议或积累示例。</p>
      {scores?.length === 0 && <p>暂无验收成绩。请在「版本历史 → 批量回测」中查看并确认修改建议。</p>}
      {scores?.map(s => <div className="run-log" key={s.target ?? s.base + 1}>
        <small>{date(s.at)} · {s.mode === 'mock' ? '本地模拟' : s.mode === 'local' ? '本地模型' : '云端'} · {s.model}</small>
        <div>V{s.base} {percent(s.before, s.size)}%（{s.before}/{s.size}） → V{s.target ?? s.base + 1} {percent(s.after, s.size)}%（{s.after}/{s.size}）
          <b className={s.after < s.before ? 'loss' : 'gain'}>{s.after === s.before ? '持平' :
            (s.after > s.before ? '提升 ' : '下降 ') + percent(Math.abs(s.after - s.before), s.size) + ' 个百分点'}</b>
        </div>
      </div>)}
    </section>}
    {!plan && !error && (!active || !scores) && <p>正在读取本机记录…</p>}
    {plan && !active && <>
      {!plan.holdout ? <>
        {!presets.some(p => p.id === template.id) && <>
          <label>题集用途 <select className="select" value={validation ? 'validation' : 'test'} disabled={pending}
            onChange={e => {
              const next = e.target.value === 'validation';
              setValidation(next);
              if (name === template.name + (validation ? ' · 验证集' : ' · 测试集')) {
                setName(template.name + (next ? ' · 验证集' : ' · 测试集'));
              }
            }}>
            <option value="test">测试集 · 发现问题与优化标准</option>
            <option value="validation">独立验证集 · 最终验收</option>
          </select></label>
          <p>用途保存后固定。验证集请留出未参与调优的新材料，确认优化时会自动比较两版成绩。</p>
        </>}
        {order.length >= 2 && <section className="split-panel">
          <div className="desk-line">
            <label>随机留出 <input className="input" type="number" min={1} max={99} step={1}
              aria-label="留出比例" disabled={pending} value={ratio}
              onChange={e => { setRatio(e.target.value); setManual(undefined); }}/> %</label>
            <button className="btn" disabled={pending || !count} onClick={() => {
              setOrder(shuffleMaterials(plan.samples)); setManual(undefined);
            }}>重新随机划分</button>
            <button className="plain" disabled={pending} onClick={() => setManual(new Set())}>清空重选</button>
          </div>
          {!manual && !count ? <p role="alert">请输入 1 到 99 之间的整数。</p> :
            <p aria-live="polite">{manual ? '手动选择' : '自动划分'} · 共 {order.length} 份材料，留出 <b>{held} 份</b>
              （{percent(held, order.length)}%），其余 <b>{remaining} 份</b> 可积累示例。</p>}
          <small>同一材料的多道题一起抽取，四舍五入后两边至少各留 1 份。可手动调整勾选。留出材料的其他题目也不能加入示例。</small>
        </section>}
        {order.length === 1 && <p>仅有 1 份可用材料。可手动勾选，或再复核一些材料后自动划分。</p>}
        <label>{validation ? '验证集名称' : '测试集名称'}<input className="input" value={name} onChange={e => setName(e.target.value)}/></label>
        <p className="skip-info">可选 {plan.samples.length} 题 · 已留出 {plan.skipped.reserved ?? 0} · 示例材料 {plan.skipped.used} ·
          重复 {plan.skipped.duplicate} · 无法匹配 {plan.skipped.incompatible + plan.skipped.unavailable}</p>
        {!plan.samples.length && <section>没有可用题目。请用当前模板判断新材料并逐项复核，不要把它们加入示例。</section>}
      </> : <>
        <p>来源模板「{plan.holdout.templateName}」 · 固定 {plan.samples.length} 题 · {plan.mode === 'mock' ? '本地模拟' : plan.model}</p>
        {plan.holdout.materials && plan.holdout.poolSize && <small>创建时从 {plan.holdout.poolSize} 份材料中留出 {plan.holdout.materials} 份
          （{percent(plan.holdout.materials, plan.holdout.poolSize)}%），其余 {plan.holdout.poolSize - plan.holdout.materials} 份可用于积累示例。</small>}
        {!plan.blocked && <div className="desk-line test-actions">
          <button className="btn" disabled={pending} onClick={() => {
            setError(''); setMessage(''); setLearning(true);
          }}>批量加入个人示例</button>
          <small>自动排除所有测试集材料和已有示例</small>
        </div>}
        {plan.best ? <section className="best-version">
          <div className="desk-line">
            <strong><Trophy size={16}/> 最佳版本 · {percent(plan.best.correct, plan.samples.length)}%
              （{plan.best.correct}/{plan.samples.length}）</strong>
            {!plan.best.current ? <button className="btn btn-primary" disabled={pending}
              onClick={() => restore(false)}>恢复最佳版本</button> :
              plan.best.canUndo ? <button className="btn" disabled={pending}
                onClick={() => restore(true)}>撤销恢复</button> : <small>当前已是最佳版本</small>}
          </div>
          <small>{plan.best.stage} · {date(plan.best.at)} · 版本 {plan.best.version} · {plan.best.examples} 条个人示例</small>
          {!plan.best.current && <small>恢复会替换当前问题、判断标准和示例，保留模板名称及字段设置。可撤销恢复。</small>}
        </section> : runs.length > 0 && <p className="skip-info">当前模板还没有可恢复的快照，下次完整回测后将自动保存。</p>}
        {plan.blocked && <p role="alert">{plan.blocked}</p>}
        <Trend plan={plan} runs={runs} pending={pending} undo={undo} removeNegative={run}/>
        <small>只对比这套题在相同引擎、模型下的完整成绩。每轮每题判断一次，测试题的人工答案不发送。</small>
      </>}
      {plan.samples.length > 0 && <div className="test-list">
        {plan.samples.map(s => {
          const row = current.get(s.id);
          const now = latest?.predictions[s.id];
          const old = previous?.predictions[s.id];
          return <div className="test-row" key={s.id}>
            <label>{!plan.holdout && <input type="checkbox" checked={chosen.has(s.id)} disabled={pending}
              onChange={e => {
                const next = new Set(chosen);
                if (e.target.checked) next.add(s.id); else next.delete(s.id);
                setManual(next);
              }}/>}
              <b>{s.question}</b> · {s.source === 'quick' ? '快速' : '批量'} · {date(s.createdAt)}
              {s.originalMode === 'mock' && ' · 原为模拟'}{s.attachments > 0 && ' · 附件 ' + s.attachments}
            </label>
            <p>{s.preview || '仅附件'}</p>
            <span>人工 {s.expected}</span>
            {triple ? <>
              <span>加入前 {triple.before.predictions[s.id]}</span>
              <span>加入后 {triple.after.predictions[s.id]}</span>
            </> : old && <span>{paired ? '加入前' : '上次'} {old}</span>}
            {now && <span className={now === s.expected ? 'gain' : 'loss'}>{triple ? '撤销后' : paired ? '加入后' : '最近'} {now}</span>}
            {pending && row && <span>运行中 · {row.after ?? row.error}</span>}
            {!pending && row?.error && <span className="loss">{row.error}</span>}
          </div>;
        })}
      </div>}
      <div className="desk-line test-actions">
        {!plan.holdout ? <>
          <span>已选 {held} 份材料 · {chosen.size} 题 · 仅保存在本机</span>
          <button className="btn btn-primary" disabled={!chosen.size || !name.trim() || pending} onClick={save}>{validation ? '保存验证集' : '保存测试集'}</button>
        </> : controller.current ? <>
          <span>已完成 {results.length} / {plan.samples.length}</span>
          <button className="btn" onClick={() => controller.current?.abort()}>停止回测</button>
        </> : <>
          <small>{plan.mode === 'mock' ? '仅本机运行' : '整套发送，最多 ' + plan.samples.length + ' 次调用'} · 预览前 180 字</small>
          <button className="btn btn-primary" disabled={pending || Boolean(plan.blocked)} onClick={() => run()}>
            {runs.length ? '再次回测' : '运行基准'}</button>
        </>}
      </div>
    </>}
    </>}
  </dialog>;
}
