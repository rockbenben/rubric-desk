import * as i18n from '../i18n';
import { useState } from 'react';
import { BookPlus } from 'lucide-react';
import { addExample, exampleDestination } from '../../shared/learning';
import type { Rule, Template } from '../../shared/quick';
import type { ProcessingScheme } from '../../shared/types';
import { api } from '../api';

export function LearnExample({ source, rule, sourceId, sourceItemId, material, expected, schemes, onSaved, reason }: {
  source: Template & { id?: string };
  rule: Rule;
  sourceId: string;
  sourceItemId: string;
  material: string;
  expected: string;
  schemes: ProcessingScheme[];
  onSaved: (id: string) => Promise<void>;
  reason?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<i18n.UiMessage>('');
  const { target, compatible } = exampleDestination(schemes, sourceId, source.id, rule, expected);
  const base = target ?? source;
  const index = base.rules.findIndex(compatible);
  const conflict = !target && Boolean(source.id) && index < 0;
  const existing = base.rules[index]?.examples.find(ex => ex.sourceId === sourceId);
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [name, setName] = useState(source.name + i18n.t("（个人）"));
  const save = async () => {
    setSaving(true);
    try {
      const rules = [...base.rules];
      if (index < 0) throw i18n.error(i18n.message("模板中的问题已改变，请检查后再保存。"));
      rules[index] = addExample(rules[index], {
        id: existing?.id ?? 'ex_' + sourceId, sourceId, sourceItemId, sourceTemplateId: source.id,
        text: text.trim(), note: note.trim(), expected,
        polarity: rule.questionType === 'noul' && expected === '否' ? 'negative' : 'positive',
      });
      const saved = await api.saveScheme({ ...base, name: target?.name ?? name.trim(), rules }, target?.id);
      await onSaved(saved.id);
      setEditing(false);
      setMessage(i18n.parts(i18n.message("已保存到「"), saved.name, '」'));
    } catch (e) {
      setMessage(i18n.errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  return <div className="learn">
    {conflict ? <span>{i18n.t("模板问题已更改，请重新套用后复核。")}</span> : !editing ? <button className="plain" onClick={() => {
      setText(existing?.text ?? material);
      setNote(existing?.note ?? reason ?? '');
      setEditing(true);
      setMessage('');
    }}><BookPlus size={15}/>{existing ? i18n.t("更新模板示例") : i18n.t("加入模板示例")}</button> :
      <div className="learn-form">
        <strong>{target ? i18n.t("更新「") + target.name + '」' : i18n.t("另存为个人模板")} · {i18n.ruleField(rule, "name", source.id)}{i18n.inline("· 期望答案「", 1, 2)}{i18n.answerLabel(rule, expected, source.id)}{i18n.t("」")}</strong>
        {!target && <label>{i18n.inline("新模板名称", 0, 2)}<input dir="auto" className="input" value={name} onChange={e => setName(e.target.value)}/></label>}
        <label>{i18n.inline("示例材料", 0, 2)}<textarea dir="auto" className="textarea" value={text} placeholder={i18n.t("仅保存文字，图片请概述关键内容")}
          onChange={e => setText(e.target.value)}/></label>
        <label>{i18n.inline("判断依据（可选）", 0, 2)}<input dir="auto" className="input" value={note} onChange={e => setNote(e.target.value)}
          placeholder={i18n.t("例如，涉及付款失败时要立即跟进")}/></label>
        <small>{i18n.t("仅保存以上文字。下次使用模板时会随问题发送，请移除敏感信息。删除历史不会删除示例。")}</small>
        <div className="desk-line">
          <button className="btn" disabled={saving} onClick={() => { setEditing(false); setMessage(''); }}>{i18n.t("取消")}</button>
          <button className="btn btn-primary" disabled={saving || !text.trim() || (!target && !name.trim())}
            onClick={save}>{i18n.t("保存示例")}</button>
        </div>
      </div>}
    {!editing && existing && existing.expected !== expected && <span>{i18n.t("复核结论已变更，请更新原示例。")}</span>}
    {message && <span role={editing ? 'alert' : 'status'}>{i18n.known(message)}</span>}
  </div>;
}
