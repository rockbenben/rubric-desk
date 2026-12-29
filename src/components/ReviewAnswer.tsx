import * as i18n from '../i18n';
import { useState } from 'react';
import { Check, Pencil } from 'lucide-react';
import { answers, prediction, reviewedAnswer } from '../../shared/learning';
import type { QuickRecord } from '../../shared/quick';
import type { ProcessingScheme } from '../../shared/types';
import { LearnExample } from './LearnExample';

export function ReviewAnswer({ record, index, threshold, schemes, busy, review, onSaved }: {
  record: QuickRecord;
  index: number;
  threshold: number;
  schemes: ProcessingScheme[];
  busy: boolean;
  review: (id: string, value: string) => Promise<boolean>;
  onSaved: (id: string) => Promise<void>;
}) {
  const result = record.results[index];
  const rule = record.template.rules[index];
  const raw = record.reviews[result.ruleId];
  const expected = reviewedAnswer(rule, result, raw);
  const predicted = prediction(rule, result);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const score = rule.questionType === 'score';
  const level = (answer: string) => {
    const description = i18n.scoreLevel(rule, rule.scoreCriteria?.[Number(answer)]?.split('：')[0] ?? '', record.template.id);
    return description.startsWith(answer + ' ') ? description : [answer + i18n.t(" 分"), description].filter(Boolean).join(' · ');
  };
  const original = score ? result.verdictLabel.split(' (')[0] : i18n.verdictLabel(rule, result.verdictLabel, record.template.id);
  const low = result.confidence < threshold;
  const save = async (answer: string) => {
    if (await review(result.ruleId, answer)) setEditing(false);
  };
  return <article>
    <h3>{i18n.ruleField(rule, "name", record.template.id)}</h3>
    <div className="desk-line">
      <strong>{original}{score && i18n.t(" · 原判等级 ") + level(predicted)}</strong>
      <span className={low ? 'warn' : ''}>{low && !expected && i18n.t("建议复核 · ")}{i18n.inline("置信度", 2, 1)}{Math.round(result.confidence * 100)}%</span>
    </div>
    <div className="desk-line">
      <span>{expected ? (expected === predicted ? i18n.t("人工确认正确") : i18n.t("已纠正")) + ' · ' +
        (score && expected !== predicted ? level(expected) : i18n.answerLabel(rule, expected, record.template.id))
        : raw ? i18n.t("旧结论未计入统计，请重新复核 · ") + raw : i18n.t("待复核")}</span>
      <div>
        <button className="plain" disabled={busy} onClick={() => save(predicted)}><Check size={16}/>{i18n.inline("确认", 2, 0)}</button>
        <button className="plain" disabled={busy} onClick={() => {
          setEditing(!editing);
          setValue(expected && expected !== predicted ? expected : '');
        }}><Pencil size={15}/>{editing ? i18n.t("取消") : i18n.t("纠正")}</button>
      </div>
    </div>
    {editing ? <div className="desk-line">
      <select aria-label={i18n.t("正确答案")} className="select" value={value} onChange={e => setValue(e.target.value)}>
        <option value="">{i18n.t("选择正确答案")}</option>
        {answers(rule).map(answer => <option key={answer} value={answer}>
          {score ? level(answer) : i18n.answerLabel(rule, answer, record.template.id)}
        </option>)}
      </select>
      <button className="btn btn-primary" disabled={!value || busy} onClick={() => save(value)}>{i18n.t("保存复核")}</button>
    </div> : expected && <LearnExample source={record.template} sourceId={result.id} sourceItemId={record.id} expected={expected}
      rule={rule} material={record.text} schemes={schemes} onSaved={onSaved}/>}
  </article>;
}
