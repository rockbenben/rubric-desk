import * as i18n from '../i18n';
import { useState } from 'react';
import type { CriteriaChange, RankingPlan, VersionRanking } from '../../shared/backtest';

import type { QuestionMinimum, ReleaseReview } from '../../shared/types';
import { questionIssue, sampleIssue, validSampleMinimum } from '../../shared/release';

export function ReleaseScores({ review }: { review: ReleaseReview }) {
  const rate = (correct?: number, size?: number) => correct === undefined || !size ? i18n.t("暂无成绩") :
    Number((100 * correct / size).toFixed(3)) + '%（' + correct + '/' + size + '）';
  return <div className="release-scores">
    <strong>{i18n.inline("独立验证 · 正式版 V", 0, 2)}{review.base}{i18n.inline("→ 候选版", 1, 0)}</strong>
    <div>{i18n.inline("综合准确率", 0, 1)}{rate(review.before, review.size)} → {rate(review.correct, review.size)}{i18n.inline("· 门槛", 1, 1)}{review.minimum}%</div>
    {review.critical?.map(q => <div key={q.key}>
      <strong>{q.name}</strong> · {rate(q.before, q.size)} → {rate(q.after, q.size)}{i18n.inline("· 门槛", 1, 1)}{q.minimum}%
      <div>{i18n.inline("独立验证材料", 0, 1)}{q.samples ?? q.size}{i18n.inline("条 · 最低要求", 1, 1)}{q.minSamples ?? 1}{i18n.inline("条", 1, 0)}</div>
      <span className={questionIssue(q) ? 'loss' : 'gain'}> {questionIssue(q) || i18n.t("通过")}</span>
    </div>)}
  </div>;
}

export function OptimizationResult({ ranking, size }: { ranking: VersionRanking; size: number }) {
  const base = ranking.optimizedFrom;
  if (!base) return null;
  const before = ranking.rows.find(row => row.number === base)!;
  const target = ranking.optimizedTo ?? base + 1;
  const after = ranking.rows.find(row => row.number === target)!;
  const delta = after.correct - before.correct;
  const percent = (n: number) => Number((100 * n / size).toFixed(2));
  const outcome = delta ? (delta > 0 ? i18n.t("提升") : i18n.t("下降")) + percent(Math.abs(delta)) + i18n.t(" 个百分点") : i18n.t("准确率持平");
  const scores = ranking.validation ?? [];
  const count = scores.reduce((sum, s) => sum + s.size, 0);
  const oldCorrect = scores.reduce((sum, s) => sum + s.before, 0);
  const newCorrect = scores.reduce((sum, s) => sum + s.after, 0);
  const difference = newCorrect - oldCorrect;
  const rate = (n: number) => Number((100 * n / count).toFixed(2));
  return <div className="optimization-result">
    {count > 0 ? <section className="validation-result">
      <b>{i18n.inline("独立验证 ·", 0, 1)}{scores.length}{i18n.inline("套共", 1, 1)}{count}{i18n.inline("题", 1, 0)}</b>
      <div>V{base} {rate(oldCorrect)}%（{oldCorrect}/{count}） → V{target} {rate(newCorrect)}%（{newCorrect}/{count}{i18n.t("）")}<b className={difference < 0 ? 'loss' : 'gain'}>{difference === 0 ? i18n.t("持平") :
          (difference > 0 ? i18n.t("提升 ") : i18n.t("下降 ")) + rate(Math.abs(difference)) + i18n.t(" 个百分点")}</b>
      </div>
      {scores.map(s => <div key={s.setId}>{s.name} · {s.before}/{s.size} → {s.after}/{s.size}{i18n.inline("正确", 1, 0)}</div>)}
      {delta > 0 && difference <= 0 && <p className="loss">{i18n.t("测试集得分提高，独立验证未见提升。建议先检查判断标准。")}</p>}
      <small>{i18n.t("验证题未参与生成建议。反复依据同一验证集选版本会高估效果。")}</small>
    </section> : <p>{i18n.t("没有可用的独立验证成绩，以下仅为原题回测。")}</p>}
    {i18n.inline("测试集 ·", 2, 2)}
    <strong>{i18n.inline("优化前 V", 0, 2)}{base} {percent(before.correct)}{i18n.inline("% → 优化后 V", 2, 2)}{target} {percent(after.correct)}% · {outcome}</strong>
    <p>{i18n.inline("两版均重新判断了", 0, 1)}{size}{i18n.inline("道测试题。", 1, 2)}{ranking.repair ? i18n.t("修复标准来自上线复核。") : i18n.t("建议参考了这批错题，")}{i18n.inline("排名仅按测试集计算。", 2, 0)}</p>
  </div>;
}

export function CriteriaReview({ plan, pending, size, onApprove }: {
  plan: RankingPlan; pending: boolean; size: number; onApprove: (changes: CriteriaChange[], minimum: number, critical: QuestionMinimum[]) => void;
}) {
  const [drafts, setDrafts] = useState(() => plan.suggestions.map(s => ({
    ...s, selected: true, value: s.threshold?.toString() ?? '',
  })));
  const [minimum, setMinimum] = useState(String(plan.minimum));
  const [questions, setQuestions] = useState(() => plan.questions.map(q => ({
    ...q, required: String(q.minSamples ?? 30), selected: q.minimum !== undefined, value: String(q.minimum ?? plan.minimum),
  })));
  const critical = questions.filter(q => q.selected);
  const validRates = critical.every(q => q.value !== '' && Number(q.value) >= 0 && Number(q.value) <= 100);
  const validQuestions = validRates && critical.every(q => q.samples && validSampleMinimum(Number(q.required)));
  const short = critical.some(q => q.samples < Number(q.required));
  const updateQuestion = (key: string, patch: { selected?: boolean; value?: string; required?: string }) =>
    setQuestions(prev => prev.map(q => q.key === key ? { ...q, ...patch } : q));
  const thresholdValid = minimum !== '' && Number(minimum) >= 0 && Number(minimum) <= 100;
  const [open, setOpen] = useState(!!plan.repair);
  if ((!plan.repair && !plan.last?.mistakes?.length) || plan.blocked[plan.active]) return null;
  if (!plan.repair && !plan.last?.rows.some(row => row.number === plan.active)) {
    return <p>{i18n.inline("勾选当前版本 V", 0, 2)}{plan.active}{i18n.inline("和历史版本一起回测后，可分析当前判断标准。", 1, 0)}</p>;
  }
  if (!drafts.length) return <p>{i18n.t("当前版本没有仍在反复出错的题目，暂无优化建议。")}</p>;
  const update = (key: string, patch: Partial<typeof drafts[number]>) =>
    setDrafts(prev => prev.map(d => d.key === key ? { ...d, ...patch } : d));
  const selected = drafts.filter(d => d.selected);
  const valid = selected.length > 0 && selected.every(d => d.instructions.trim() &&
    (d.threshold === undefined || (d.value !== '' && Number(d.value) >= 0 && Number(d.value) <= 1)) &&
    (d.instructions.trim() !== d.original.trim() || (d.threshold !== undefined && Number(d.value) !== d.originalThreshold)));
  return <div className="criteria-review">
    <div className="desk-line">
      <b>{plan.repair ? i18n.t("修复候选版草稿") : i18n.t("判断标准优化建议")} · {drafts.length}{i18n.inline("个问题", 1, 0)}</b>
      <button className="btn" disabled={pending} onClick={() => setOpen(!open)}>{open ? i18n.t("收起建议") : i18n.t("查看修改建议")}</button>
    </div>
    {plan.repair ? <small>{i18n.inline("基于正式版 V", 0, 2)}{plan.active}{i18n.inline("的人工复核，已排除", 1, 1)}{plan.repair.excluded}{i18n.inline("条留出或无法还原的记录。请核对修改，错题不会加入示例。", 1, 0)}</small> :
      <small>{i18n.inline("根据 V", 0, 2)}{plan.active}{i18n.inline("仍答错的重复错题在本地归纳。请核对推测的原因，测试材料不会加入示例。", 1, 0)}</small>}
    {open && <>
      {drafts.map(d => <article key={d.key}>
        <label><input type="checkbox" checked={d.selected} disabled={pending}
          onChange={e => update(d.key, { selected: e.target.checked })}/> {d.name} · {d.count}{i18n.inline("道", 1, 2)}{plan.repair ? i18n.t("近期") : i18n.t("反复")}{i18n.inline("错题", 2, 0)}</label>
        <ul>{d.findings.map(line => <li key={line}>{line}</li>)}</ul>
        <small>{i18n.t("当前标准")}</small><p className="snapshot">{d.original || i18n.t("未填写")}</p>
        <label>{i18n.inline("建议标准（可编辑）", 0, 2)}
          <textarea dir="auto" className="input" rows={5} value={d.instructions} maxLength={20000} disabled={pending || !d.selected}
            onChange={e => update(d.key, { instructions: e.target.value })}/>
        </label>
        {d.threshold !== undefined && <label>{i18n.inline("是非题阈值 · 原值", 0, 1)}{d.originalThreshold} →
          <input className="input" type="number" min="0" max="1" step="any" value={d.value}
            disabled={pending || !d.selected} onChange={e => update(d.key, { value: e.target.value })}/>
        </label>}
      </article>)}
      {plan.validation.size ? <p>{i18n.inline("自动验收「", 0, 2)}{plan.validation.sets.map(s => s.name).join('」「')}{i18n.inline("」，共", 2, 1)}{plan.validation.size}{i18n.inline("道独立验证题。", 1, 0)}</p> :
        <p>{i18n.t("没有可用的验证集，仅回测原题。可先从「独立测试集 → 新建 → 题集用途」留出独立验证集。")}</p>}
      {!!plan.validation.skipped.length && <p className="loss">{i18n.inline("以下验证集与当前问题或选项不兼容，将跳过「", 0, 2)}{plan.validation.skipped.join('」「')}」。</p>}
      <label>{i18n.inline("上线准确率门槛（%）", 0, 2)}
        <input className="input" type="number" min="0" max="100" step="any" value={minimum}
          disabled={pending} onChange={e => setMinimum(e.target.value)}/>
      </label>
      {!thresholdValid && <p role="alert">{i18n.t("请填写 0 至 100 之间的百分数。")}</p>}
      <fieldset className="release-questions" disabled={pending}>
        <legend>{i18n.t("关键判断问题（可选）")}</legend>
        <small>{i18n.inline("综合准确率和每个勾选问题的准确率都须达到各自门槛，且不能低于正式版 V", 0, 2)}{plan.active}{i18n.t("。")}</small>
        {questions.map(q => <div key={q.key}>
          <label><input type="checkbox" checked={q.selected}
            onChange={e => updateQuestion(q.key, { selected: e.target.checked, value: q.minimum === undefined ? minimum : q.value })}/>
            {q.name} · {q.samples}{i18n.inline("条独立验证材料", 1, 0)}</label>
          {q.selected && <>
            <div className="question-limits">
              <label>{i18n.inline("最低准确率（%）", 0, 2)}
                <input className="input" type="number" min="0" max="100" step="any" value={q.value}
                  aria-label={q.name + i18n.t("最低准确率（%）")} onChange={e => updateQuestion(q.key, { value: e.target.value })}/>
              </label>
              <label>{i18n.inline("最低验证样本量（条）", 0, 2)}
                <input className="input" type="number" min="1" step="1" value={q.required}
                  aria-label={q.name + i18n.t("最低验证样本量（条）")} onChange={e => updateQuestion(q.key, { required: e.target.value })}/>
              </label>
            </div>
            {sampleIssue(q.samples, Number(q.required)) && <small role="alert">
              {sampleIssue(q.samples, Number(q.required))}{i18n.t("。")}</small>}
          </>}
        </div>)}
        {!validRates && <small role="alert">{i18n.t("单项门槛须为 0 至 100 之间的百分数。")}</small>}
        {short && <p>{i18n.t("样本不足，准确率达标也不能上线。有验证题时可先回测，再在上线审核中一键补充材料。没有验证题时请先新建独立验证集。")}</p>}
      </fieldset>
      <p>{i18n.inline("确认后创建候选版 V", 0, 2)}{plan.head + 1}{i18n.inline("，用相同模型重测修改前后两版，每版", 2, 1)}{size}{i18n.inline("道测试题和", 1, 1)}{plan.validation.size}{i18n.inline("道验证题，共", 1, 1)}{2 * (size + plan.validation.size)}{i18n.inline("次判断。 停止回测也会保留新版本。", 1, 2)}{!valid && i18n.t("请勾选有修改的问题，填写标准并检查阈值。")}</p>
      <button className="btn btn-primary" disabled={!valid || !thresholdValid || !validQuestions || pending} onClick={() => onApprove(selected.map(d => ({
        key: d.key, instructions: d.instructions, threshold: d.threshold === undefined ? undefined : Number(d.value),
      })), Number(minimum), critical.map(q => ({
        key: q.key, minimum: Number(q.value), minSamples: Number(q.required),
      })))}>{short ? i18n.t("创建候选版并回测（不可上线）") : i18n.t("确认创建候选版并回测")}</button>
    </>}
  </div>;
}
