import * as i18n from '../i18n';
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
  const [error, setError] = useState<i18n.UiMessage>('');
  useEffect(() => {
    let live = true;
    api.examplePool(templateId).then(p => {
      if (live) setPool(p);
    }).catch(e => { if (live) setError(i18n.errorMessage(e)); });
    return () => { live = false; };
  }, [templateId]);

  const save = async () => {
    if (!pool || pending || !selected.size) return;
    if (compare && plan.mode === 'gemini') {
      const files = plan.samples.reduce((n, s) => n + s.attachments, 0);
      const local = plan.samples.filter(s => s.originalMode === 'mock').length;
      if (!await confirmAction(i18n.t("将用 ") + plan.model + i18n.t(" 对「") + pool.destination + i18n.t("」回测两轮，共 ") + size * 2 +
        i18n.t(" 次判断。每轮发送 ") + size + i18n.t(" 题完整脱敏输入（含 ") + local + i18n.t(" 道原模拟题）、") + files +
        i18n.t(" 份原样附件、规则和已有示例。第二轮还会发送所选示例及其答案。") +
        (extra ? i18n.t("若准确率下降，逐条分析将重复发送相关题目、附件和其余示例，最多额外判断 ") + extra + i18n.t(" 次。") : '') +
        i18n.t("确认发送？"))) return;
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
      setError(session.current?.signal.aborted ? i18n.message("已停止回测。") : i18n.errorMessage(e));
    } finally { session.current = null; setPending(false); }
  };

  const chosen = pool?.samples.filter(s => selected.has(s.id)) ?? [];
  return <>
    <div className="desk-line test-actions">
      <h2>{i18n.t("批量加入个人示例")}</h2>
      <button className="plain" disabled={pending} onClick={back}>{i18n.t("返回测试集")}</button>
    </div>
    {error && <p role="alert">{i18n.known(error)}</p>}
    {!pool && !error && <p>{i18n.t("正在检查已复核材料…")}</p>}
    {pool && <>
      <section>
        <strong>{pool.create ? i18n.t("新建个人模板") : i18n.t("更新模板")}{i18n.t("「")}{pool.destination}{i18n.t("」")}</strong>
        <small>{i18n.t("仅在本机保存勾选的脱敏文字及人工答案。使用云端模型时，示例会随问题发送。请检查敏感内容，示例越多，调用消耗越大。")}</small>
      </section>
      <p className="skip-info">{i18n.inline("已排除测试集", 0, 1)}{pool.skipped.reserved}{i18n.inline("题 · 已有或重复", 1, 1)}{pool.skipped.duplicate}{i18n.inline("题 · 答案冲突", 1, 1)}{pool.skipped.conflict}{i18n.inline("题 · 含附件或无法匹配", 1, 1)}{pool.skipped.unavailable}{i18n.inline("题", 1, 0)}</p>
      {pool.samples.length ? <>
        <label><input type="checkbox" disabled={pending} checked={chosen.length === pool.samples.length}
          onChange={e => setSelected(new Set(e.target.checked ? pool.samples.map(s => s.id) : []))}/>
          {i18n.inline("全选", 2, 1)}{pool.samples.length}{i18n.inline("条", 1, 0)}</label>
        <div className="test-list">
          {pool.samples.map(s => <div className="test-row" key={s.id}>
            <label><input type="checkbox" disabled={pending} checked={selected.has(s.id)}
              onChange={e => {
                const next = new Set(selected);
                if (e.target.checked) next.add(s.id); else next.delete(s.id);
                setSelected(next);
              }}/>
              <b>{s.question}</b> · {s.source === 'quick' ? i18n.t("快速判断") : i18n.t("批量复核")}{i18n.inline("· 人工答案「", 1, 2)}{s.expected}{i18n.t("」")}<span className="example-text">{s.text}</span>
            </label>
          </div>)}
        </div>
        <p><label><input type="checkbox" checked={compare} disabled={pending} onChange={e => setCompare(e.target.checked)}/>
          {i18n.inline("自动对比加入前后准确率", 2, 0)}</label> <small>{compare ? i18n.t("同一套 ") + size + i18n.t(" 题 · ") +
            (plan.mode === 'mock' ? i18n.t("本地模拟") : plan.model) + i18n.t(" · 共 ") + size * 2 + i18n.t(" 次判断") : i18n.t("仅保存示例")}</small></p>
        {compare && <p><label><input type="checkbox" checked={analyze} disabled={pending}
          onChange={e => setAnalyze(e.target.checked)}/>{i18n.inline("准确率下降时逐条分析", 2, 0)}</label>
          {analyze && <small> · {extra ? i18n.t("最多额外判断 ") + extra + i18n.t(" 次") : i18n.t("复用加入前成绩")}{i18n.inline("，分析完成后保存", 2, 0)}</small>}</p>}
        {pending && compare ? <div className="desk-line test-actions">
          <span role="status">{analyzing ? i18n.t("逐条分析 · 第 ") + analyzing + ' / ' + selected.size + i18n.t(" 条") :
            (completed < size ? i18n.t("加入前") : i18n.t("加入后")) + i18n.t(" · 已完成 ") + completed + ' / ' + size * 2}</span>
          <button className="btn" onClick={() => session.current?.abort()}>{i18n.t("停止回测")}</button>
        </div> : <div className="desk-line test-actions">
          <span>{i18n.inline("已选", 0, 1)}{chosen.length}{i18n.inline("条 · 材料共", 1, 1)}{chosen.reduce((n, s) => n + s.text.length, 0)}{i18n.inline("字", 1, 0)}</span>
          <button className="btn btn-primary" disabled={pending || !selected.size} onClick={save}>
            {pending ? i18n.t("正在加入…") : compare ? i18n.t("加入并对比回测") : i18n.t("加入所选示例")}</button>
        </div>}
      </> : <p>{i18n.t("暂无可加入的示例。请用当前模板判断其他文字材料并完成人工复核。")}</p>}
    </>}
  </>;
}
