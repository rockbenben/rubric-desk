import * as i18n from '../i18n';
import { confirmAction } from '../confirmAction';
import { useEffect, useRef, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { answers } from '../../shared/learning';
import { question, type Rule, type Template } from '../../shared/quick';

function randomKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'q_' + crypto.randomUUID().slice(0, 8);
  }
  return 'q_' + Math.random().toString(36).slice(2, 10);
}

function optionsText(rule: Rule) {
  if (rule.questionType === 'score') return rule.scoreCriteria?.join('\n') ?? '';
  return Object.entries(rule.choiceCriteria ?? {}).map(([key, desc]) =>
    desc && desc !== key ? key + '：' + desc : key).join('\n');
}

export function TemplateEditor({ initial, onSave, close }: {
  initial: Template;
  onSave: (value: Template) => Promise<void>;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [rows, setRows] = useState(
    initial.rules.map(rule => ({
      rule,
      options: optionsText(rule),
      threshold: String(rule.noulThreshold ?? 0.5),
    })),
  );
  const [error, setError] = useState<i18n.UiMessage>('');
  const [saving, setSaving] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const save = async () => {
    try {
      setSaving(true);
      if (!name.trim() || !rows.some(row => row.rule.enabled)) throw i18n.error(i18n.message("请填写模板名称并启用至少一个问题。"));
      const keys = new Set<string>();
      const rules = rows.map(({ rule, options, threshold }, index) => {
        const lines = options.split('\n').map(line => line.trim()).filter(Boolean);
        const categories = Object.fromEntries(lines.map(line => {
          const separator = line.search(/[：:]/);
          if (separator < 0) return [line, line];
          const label = line.slice(0, separator).trim();
          return [label, line.slice(separator + 1).trim() || label];
        }));
        if (!rule.instructions.trim()) throw i18n.error(i18n.parts(i18n.message("请填写问题 "), (index + 1), i18n.message(" 的判断标准。")));
        if (rule.questionType === 'choice' && (Object.keys(categories).length < 2 ||
          Object.keys(categories).length !== lines.length || '' in categories)) throw i18n.error(i18n.message("请填写至少两个不同的分类。"));
        if (rule.questionType === 'score' && lines.length < 2) throw i18n.error(i18n.message("请填写至少两个评分等级。"));
        let parsedThreshold = rule.noulThreshold;
        if (rule.questionType === 'noul') {
          const trimmed = threshold.trim();
          if (trimmed === '') {
            parsedThreshold = 0.5;
          } else {
            const num = Number(trimmed);
            if (!Number.isFinite(num) || num < 0 || num > 1) {
              throw i18n.error(i18n.parts(i18n.message("问题 "), (index + 1), i18n.message(" 的概率阈值须在 0 到 1 之间。")));
            }
            parsedThreshold = num;
          }
        }
        let key = rule.key;
        while (!key || keys.has(key)) key = randomKey();
        keys.add(key);
        const updated = {
          ...rule, name: rule.name.trim() || rule.instructions.trim().slice(0, 32),
          key,
          noulThreshold: rule.questionType === 'noul' ? parsedThreshold : undefined,
          choiceCriteria: rule.questionType === 'choice' ? categories : undefined,
          scoreCriteria: rule.questionType === 'score' ? lines : undefined,
        };
        if (updated.examples.some(ex => ex.expected !== undefined && !answers(updated).includes(ex.expected))) {
          throw i18n.error(i18n.parts(i18n.message("问题 "), (index + 1), i18n.message(" 有示例不符合新的选项，请移除或调整示例。")));
        }
        return updated;
      });
      await onSave({ ...initial, name: name.trim(), description: description.trim(), rules });
      close();
    } catch (e) {
      setError(i18n.errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  return <dialog className="desk-editor" ref={dialog} onCancel={close}>
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <div className="desk-line"><h2>{initial.name ? i18n.t("编辑模板") : i18n.t("新建模板")}</h2>
        <button type="button" className="plain" aria-label={i18n.t("关闭")} onClick={close}><X size={20}/></button></div>
      <label>{i18n.inline("模板名称", 0, 2)}<input dir="auto" className="input" required value={name} onChange={e => setName(e.target.value)} placeholder={i18n.t("例如，周报检查")}/></label>
      <label>{i18n.inline("用途说明", 0, 2)}<input dir="auto" className="input" value={description} onChange={e => setDescription(e.target.value)} placeholder={i18n.t("可选")}/></label>
      {rows.map(({ rule, options, threshold }, i) => {
        const update = (patch: Partial<Rule>, value = options, nextThreshold = threshold) =>
          setRows(rows.map((row, j) => j === i ? { rule: { ...rule, ...patch }, options: value, threshold: nextThreshold } : row));
        return <section key={i}>
          <div className="desk-line">
            <label><input type="checkbox" checked={rule.enabled} onChange={e => update({ enabled: e.target.checked })}/>{i18n.inline("问题", 2, 1)}{i + 1}</label>
            <select className="select" aria-label={i18n.t("题型")} value={rule.questionType} onChange={async e => {
              const type = e.target.value as Rule['questionType'];
              if (rule.examples.length && !await confirmAction(i18n.t("切换题型会清除本问题的旧示例，继续吗？"))) return;
              update({ questionType: type, examples: [] }, type === 'score' ? i18n.t("0 不符合\n1 部分符合\n2 完全符合") : '');
            }}><option value="noul">{i18n.t("是非判断")}</option><option value="choice">{i18n.t("分类判断")}</option><option value="score">{i18n.t("评分判断")}</option></select>
            <button type="button" className="plain" aria-label={i18n.t("删除问题")} disabled={rows.length === 1}
              onClick={() => setRows(rows.filter((_, j) => j !== i))}><Trash2 size={16}/></button>
          </div>
          <input dir="auto" className="input" value={rule.name} onChange={e => update({ name: e.target.value })} placeholder={i18n.t("问题简称（可选）")}/>
          <textarea dir="auto" required className="textarea" value={rule.instructions} onChange={e => update({ instructions: e.target.value })}
            placeholder={i18n.t("写下要判断的问题和标准，例如周报是否包含本周进展、风险和下周计划？")}/>
          {rule.questionType !== 'noul' && <label>{rule.questionType === 'choice' ? i18n.t("每行一个分类，可写成「标签：说明」") : i18n.t("从低到高，每行一个等级，从 0 分开始")}
            <textarea dir="auto" className="textarea" required value={options} onChange={e => update({}, e.target.value)}/></label>}
          {rule.questionType === 'noul' && <label>{i18n.inline("判为“是”的概率阈值", 0, 2)}
            <input className="input" type="number" min="0" max="1" step="any" value={threshold}
              onChange={e => update({}, options, e.target.value)}/></label>}
          {rule.noulCriteria && rule.questionType === 'noul' && (['true_description', 'false_description'] as const).map(key =>
            <label key={key}>{key === 'true_description' ? i18n.t("判为“是”的条件") : i18n.t("判为“否”的条件")}
              <textarea dir="auto" className="textarea" value={rule.noulCriteria![key] ?? ''}
                onChange={e => update({ noulCriteria: { ...rule.noulCriteria!, [key]: e.target.value } })}/>
            </label>)}
          {rule.examples.length > 0 && <details><summary>{i18n.inline("随问题发送的示例（", 0, 2)}{rule.examples.length}{i18n.t("）")}</summary>
            {rule.examples.map(ex => <div className="learn-form" key={ex.id}>
              <div className="desk-line"><b>{i18n.exampleLabel(ex)}</b>
                <button type="button" className="plain" onClick={() =>
                  update({ examples: rule.examples.filter(e => e !== ex) })}>{i18n.t("移除示例")}</button></div>
              <textarea dir="auto" className="textarea" required aria-label={i18n.t("示例材料")} value={ex.text} onChange={e =>
                update({ examples: rule.examples.map(x => x === ex ? { ...x, text: e.target.value } : x) })}/>
              <input className="input" aria-label={i18n.t("判断依据")} value={ex.note ?? ''} placeholder={i18n.t("判断依据")} onChange={e =>
                update({ examples: rule.examples.map(x => x === ex ? { ...x, note: e.target.value } : x) })}/>
            </div>)}</details>}
        </section>;
      })}
      {error && <p role="alert">{i18n.known(error)}</p>}
      <div className="desk-line">
        <button type="button" className="btn" onClick={() => setRows([...rows, { rule: { ...question(''), key: randomKey() }, options: '', threshold: '0.5' }])}><Plus size={16}/>{i18n.inline("添加问题", 2, 0)}</button>
        <button className="btn btn-primary" disabled={saving}>{i18n.t("保存模板")}</button>
      </div>
    </form>
  </dialog>;
}
