import { confirmAction } from '../confirmAction';
import { useEffect, useRef, useState } from 'react';
import type { TestPlan } from '../../shared/backtest';
import type { ExamplePool } from '../../shared/learning';
import type { ProcessingScheme } from '../../shared/types';
import { api } from '../api';

export function BulkExamples({ templateId, plan, pending, setPending, saved, back }: {
  templateId: string;
  plan: TestPlan;
  pending: boolean;
  setPending: (value: boolean) => void;
  saved: (updated: ProcessingScheme, added: number, compared: boolean) => void;
  back: () => void;
}) {
  const [compare, setCompare] = useState(true);
  const [analyze, setAnalyze] = useState(true);
  const [analyzing, setAnalyzing] = useState(0);
  const [completed, setCompleted] = useState(0);
  const session = useRef<AbortController | null>(null);
  const size = plan.samples.length;
  useEffect(() => () => session.current?.abort(), []);
  const [pool, setPool] = useState<ExamplePool>();
  const [selected, setSelected] = useState(new Set<string>());
  const extra = analyze && selected.size > 1 ? size * selected.size : 0;
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api.examplePool(templateId).then(p => {
      if (live) setPool(p);
    }).catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [templateId]);

  const save = async () => {
    if (!pool || pending || !selected.size) return;
    if (compare && plan.mode === 'gemini') {
      const files = plan.samples.reduce((n, s) => n + s.attachments, 0);
      const local = plan.samples.filter(s => s.originalMode === 'mock').length;
      if (!await confirmAction('将用 ' + plan.model + ' 对「' + pool.destination + '」回测两轮，共 ' + size * 2 +
        ' 次判断。每轮发送 ' + size + ' 题完整脱敏输入（含 ' + local + ' 道原模拟题）、' + files +
        ' 份原样附件、规则和已有示例。第二轮还会发送所选示例及其答案。' +
        (extra ? '若准确率下降，逐条分析将重复发送相关题目、附件和其余示例，最多额外判断 ' + extra + ' 次。' : '') +
        '确认发送？')) return;
    }
    setPending(true); setError(''); setCompleted(0); setAnalyzing(0);
    try {
      if (!compare) {
        const result = await api.addExamples(templateId, pool.revision, [...selected]);
        saved(result.template, result.added, false);
        return;
      }
      const controller = new AbortController();
      session.current = controller;
      await api.runBacktest(templateId, plan, plan.samples.map(s => s.id), controller.signal, event => {
        if ('analyzing' in event) setAnalyzing(event.analyzing);
        if ('result' in event) setCompleted(n => n + 1);
        if ('report' in event && event.saved) saved(event.saved, selected.size, true);
      }, { ids: [...selected], revision: pool.revision, analyze });
    } catch (e) {
      setError(session.current?.signal.aborted ? '已停止回测。' : e instanceof Error ? e.message : String(e));
    } finally { session.current = null; setPending(false); }
  };

  const chosen = pool?.samples.filter(s => selected.has(s.id)) ?? [];
  return <>
    <div className="desk-line test-actions">
      <h2>批量加入个人示例</h2>
      <button className="plain" disabled={pending} onClick={back}>返回测试集</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!pool && !error && <p>正在检查已复核材料…</p>}
    {pool && <>
      <section>
        <strong>{pool.create ? '新建个人模板' : '更新模板'}「{pool.destination}」</strong>
        <small>仅在本机保存勾选的脱敏文字及人工答案。使用云端模型时，示例会随问题发送。请检查敏感内容，示例越多，调用消耗越大。</small>
      </section>
      <p className="skip-info">已排除测试集 {pool.skipped.reserved} 题 · 已有或重复 {pool.skipped.duplicate} 题 ·
        答案冲突 {pool.skipped.conflict} 题 · 含附件或无法匹配 {pool.skipped.unavailable} 题</p>
      {pool.samples.length ? <>
        <label><input type="checkbox" disabled={pending} checked={chosen.length === pool.samples.length}
          onChange={e => setSelected(new Set(e.target.checked ? pool.samples.map(s => s.id) : []))}/>
          全选 {pool.samples.length} 条</label>
        <div className="test-list">
          {pool.samples.map(s => <div className="test-row" key={s.id}>
            <label><input type="checkbox" disabled={pending} checked={selected.has(s.id)}
              onChange={e => {
                const next = new Set(selected);
                if (e.target.checked) next.add(s.id); else next.delete(s.id);
                setSelected(next);
              }}/>
              <b>{s.question}</b> · {s.source === 'quick' ? '快速判断' : '批量复核'} · 人工答案「{s.expected}」
              <span className="example-text">{s.text}</span>
            </label>
          </div>)}
        </div>
        <p><label><input type="checkbox" checked={compare} disabled={pending} onChange={e => setCompare(e.target.checked)}/>
          自动对比加入前后准确率</label> <small>{compare ? '同一套 ' + size + ' 题 · ' +
            (plan.mode === 'mock' ? '本地模拟' : plan.model) + ' · 共 ' + size * 2 + ' 次判断' : '仅保存示例'}</small></p>
        {compare && <p><label><input type="checkbox" checked={analyze} disabled={pending}
          onChange={e => setAnalyze(e.target.checked)}/>准确率下降时逐条分析</label>
          {analyze && <small> · {extra ? '最多额外判断 ' + extra + ' 次' : '复用加入前成绩'}，分析完成后保存</small>}</p>}
        {pending && compare ? <div className="desk-line test-actions">
          <span role="status">{analyzing ? '逐条分析 · 第 ' + analyzing + ' / ' + selected.size + ' 条' :
            (completed < size ? '加入前' : '加入后') + ' · 已完成 ' + completed + ' / ' + size * 2}</span>
          <button className="btn" onClick={() => session.current?.abort()}>停止回测</button>
        </div> : <div className="desk-line test-actions">
          <span>已选 {chosen.length} 条 · 材料共 {chosen.reduce((n, s) => n + s.text.length, 0)} 字</span>
          <button className="btn btn-primary" disabled={pending || !selected.size} onClick={save}>
            {pending ? '正在加入…' : compare ? '加入并对比回测' : '加入所选示例'}</button>
        </div>}
      </> : <p>暂无可加入的示例。请用当前模板判断其他文字材料并完成人工复核。</p>}
    </>}
  </>;
}
