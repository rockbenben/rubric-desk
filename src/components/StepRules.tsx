import * as i18n from '../i18n';
import { d2RuleSummaryMessage, localRuleSummaryMessage } from '../../shared/i18n-core';
import { GOAL_EXAMPLES, parseCategoryLabels } from '../../shared/goalExamples';
import React, { useRef, useState } from 'react';
import type {
  DecisionRule,
  ProcessingScheme,
  QuestionType,
  RecommendedAction,
  RuleExample,
} from '../../shared/types';
import { api } from '../api';

interface Props {
  workspaceId: string;
  rules: DecisionRule[];
  recommendations: RecommendedAction[];
  schemes: ProcessingScheme[];
  selectedFields: string[];
  onChanged: () => Promise<void>;
  onNext: () => void;
}

export const StepRules: React.FC<Props> = ({
  workspaceId,
  rules,
  recommendations,
  schemes,
  selectedFields,
  onChanged,
  onNext,
}) => {
  const [goalText, setGoalText] = useState('');
  const [name, setName] = useState('');
  const [questionType, setQuestionType] = useState<QuestionType>('noul');
  const [instructions, setInstructions] = useState('');
  const [trueDesc, setTrueDesc] = useState('');
  const [falseDesc, setFalseDesc] = useState('');
  const [noulThreshold, setNoulThreshold] = useState(0.55);
  // Keep untouched defaults in the current locale, but never overwrite a draft.
  const [choiceDraft, setChoiceLines] = useState<string | null>(null);
  const [scoreDraft, setScoreLines] = useState<string | null>(null);
  const choiceLines = choiceDraft ?? i18n.t("urgent: 紧急投诉或故障\nnormal: 常规咨询\nsuggestion: 体验建议");
  const scoreLines = scoreDraft ?? i18n.t("0 - 无关\n1 - 轻度相关\n2 - 较相关\n3 - 高度相关");
  const [examples, setExamples] = useState<RuleExample[]>([]);
  const [exPolarity, setExPolarity] = useState<'positive' | 'negative'>('positive');
  const [exText, setExText] = useState('');

  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editInstructions, setEditInstructions] = useState('');
  const [editThreshold, setEditThreshold] = useState(0.55);
  const [editExamples, setEditExamples] = useState<RuleExample[]>([]);

  const [schemeName, setSchemeName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<i18n.UiMessage>('');
  const [errMsg, setErrMsg] = useState<i18n.UiMessage>('');
  const [pendingCategoryRuleId, setPendingCategoryRuleId] = useState<string | null>(null);
  const [customCategoryInput, setCustomCategoryInput] = useState('');
  const importInputRef = useRef<HTMLInputElement>(null);

  const handleSynthesizeGoal = async () => {
    if (busy || !goalText.trim()) return;
    setBusy(true);
    setMsg('');
    setErrMsg('');
    setPendingCategoryRuleId(null);
    try {
      const res = await api.synthesizeRules(workspaceId, goalText.trim(), true);
      await onChanged();
      setGoalText('');
      const types = res.rules.map(rule => rule.questionType);
      setMsg(res.localSummary ? localRuleSummaryMessage(types, res.localSummary)
        : res.engineUsed === 'd2_meta' ? d2RuleSummaryMessage(types, res.domainScene ?? 'general', res.externalFailure)
          : i18n.parts(res.summary));
      if (res.needsCustomCategories) {
        const choiceRule = res.rules.find((r) => r.questionType === 'choice');
        if (choiceRule) {
          setPendingCategoryRuleId(choiceRule.id);
          setCustomCategoryInput(Object.keys(choiceRule.choiceCriteria || {}).join('、'));
        }
      }
    } catch (err) {
      setErrMsg(i18n.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyCustomCategories = async () => {
    if (!pendingCategoryRuleId || !customCategoryInput.trim()) return;
    const labels = parseCategoryLabels(customCategoryInput);
    if (labels.length < 2) {
      setErrMsg(i18n.message("请至少输入 2 个分类名称（用顿号或逗号分隔）。"));
      return;
    }
    setBusy(true);
    setErrMsg('');
    try {
      const choiceCriteria: Record<string, string> = {};
      labels.forEach((l) => {
        choiceCriteria[l] = i18n.t("{0}相关内容", l);
      });
      await api.updateRule(pendingCategoryRuleId, { choiceCriteria });
      await onChanged();
      setPendingCategoryRuleId(null);
      setCustomCategoryInput('');
      setMsg(i18n.message("已更新分类选项为：{0}", labels.join(' / ')));
    } catch (err) {
      setErrMsg(i18n.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyRecommendation = async (rec: RecommendedAction) => {
    setBusy(true);
    setMsg('');
    setErrMsg('');
    try {
      await api.applyScheme(workspaceId, { ...rec.scheme, replaceExisting: rules.length === 0 });
      await onChanged();
      setMsg(i18n.message("已应用推荐方案「{0}」", rec.scheme.name));
    } catch (err) {
      setErrMsg(i18n.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddExample = () => {
    if (!exText.trim()) return;
    setExamples([...examples, { id: `ex_${Date.now()}`, polarity: exPolarity, text: exText.trim() }]);
    setExText('');
  };

  const handleCreateRule = async () => {
    if (!name.trim() || !instructions.trim()) return;
    setBusy(true);
    setMsg('');
    setErrMsg('');
    try {
      const payload: Omit<DecisionRule, 'id' | 'workspaceId' | 'version' | 'createdAt' | 'updatedAt'> = {
        key: `rule_${Date.now().toString(36)}`,
        name: name.trim(),
        questionType,
        instructions: instructions.trim(),
        examples,
        enabled: true,
      };
      if (questionType === 'noul') {
        if (!Number.isFinite(noulThreshold) || noulThreshold < 0 || noulThreshold > 1) {
          throw i18n.error(i18n.message("是非判断阈值须为 0 至 1 之间的数字。"));
        }
        payload.noulThreshold = noulThreshold;
        if (trueDesc.trim() || falseDesc.trim()) {
          payload.noulCriteria = { true_description: trueDesc.trim(), false_description: falseDesc.trim() };
        }
      } else if (questionType === 'choice') {
        const map: Record<string, string> = {};
        choiceLines
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .forEach((line, idx) => {
            const [k, ...rest] = line.split(/[:：]/);
            const cleanKey = (k || `opt_${idx + 1}`).trim();
            if (cleanKey) map[cleanKey] = rest.join(':').trim() || cleanKey;
          });
        if (Object.keys(map).length < 2) {
          throw i18n.error(i18n.message("分类规则至少需要 2 个不同的有效选项（每行一个）。"));
        }
        payload.choiceCriteria = map;
      } else {
        const levels = scoreLines
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        if (levels.length < 2) {
          throw i18n.error(i18n.message("评分规则至少需要 2 个评分等级（每行一个）。"));
        }
        payload.scoreCriteria = levels;
      }

      await api.createRule(workspaceId, payload);
      setName('');
      setInstructions('');
      setTrueDesc('');
      setFalseDesc('');
      setExamples([]);
      await onChanged();
      setMsg(i18n.message("已添加新判断规则"));
    } catch (err) {
      setErrMsg(i18n.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const startEditRule = (rule: DecisionRule) => {
    setEditingRuleId(rule.id);
    setEditName(rule.name);
    setEditInstructions(rule.instructions);
    setEditThreshold(rule.noulThreshold ?? 0.55);
    setEditExamples(rule.examples || []);
  };

  const handleSaveEditRule = async (rule: DecisionRule) => {
    setBusy(true);
    setMsg('');
    setErrMsg('');
    try {
      if (rule.questionType === 'noul' && (!Number.isFinite(editThreshold) || editThreshold < 0 || editThreshold > 1)) {
        throw i18n.error(i18n.message("是非判断阈值须为 0 至 1 之间的数字。"));
      }
      await api.updateRule(rule.id, {
        name: editName.trim() || rule.name,
        instructions: editInstructions.trim() || rule.instructions,
        noulThreshold: rule.questionType === 'noul' ? editThreshold : undefined,
        examples: editExamples,
      });
      setEditingRuleId(null);
      await onChanged();
      setMsg(i18n.message("已更新规则「{0}」（版本号已自动递增，下次增量运行将自动重评此规则）", editName.trim() || rule.name));
    } catch (err) {
      setErrMsg(i18n.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveScheme = async () => {
    if (!schemeName.trim() || rules.length === 0) return;
    setBusy(true);
    setMsg('');
    setErrMsg('');
    try {
      await api.saveScheme({
        name: schemeName.trim(),
        description: i18n.t("包含 {0} 条判断规则", rules.length),
        category: i18n.t("我的方案"),
        selectedFields,
        rules: rules.map(({ id: _id, workspaceId: _ws, version: _v, createdAt: _c, updatedAt: _u, ...rest }) => rest),
      });
      setSchemeName('');
      await onChanged();
      setMsg(i18n.message("当前处理方案已保存，后续可一键复用。"));
    } catch (err) {
      setErrMsg(i18n.errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExportSchemeJson = () => {
    if (rules.length === 0) return;
    const payload = {
      name: schemeName.trim() || i18n.t("导出的处理方案"),
      description: i18n.t("包含 {0} 条判断规则", rules.length),
      category: i18n.t("导出方案"),
      selectedFields,
      rules: rules.map(({ id: _id, workspaceId: _ws, version: _v, createdAt: _c, updatedAt: _u, ...rest }) => rest),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rubric-desk-scheme-${Date.now()}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setMsg(i18n.message("已导出方案 JSON 文件，可在其他工作区导入复用。"));
  };

  const handleImportSchemeJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setMsg('');
    setErrMsg('');
    try {
      if (file.size > 5 * 1024 * 1024) {
        throw i18n.error(i18n.message("方案 JSON 文件不能超过 5 MB"));
      }
      const text = await file.text();
      const parsed = JSON.parse(text) as Partial<Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>> | null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.rules) || parsed.rules.length === 0) {
        throw i18n.error(i18n.message("JSON 文件中未找到有效的 rules 数组"));
      }
      await api.applyScheme(workspaceId, {
        name: parsed.name || file.name,
        description: parsed.description || '',
        category: parsed.category || i18n.t("导入方案"),
        selectedFields: parsed.selectedFields || [],
        rules: parsed.rules,
        replaceExisting: false,
      });
      await onChanged();
      setMsg(i18n.message("已从 {0} 导入 {1} 条规则", file.name, parsed.rules.length));
    } catch (err) {
      setErrMsg(i18n.message("导入方案失败：{0}", i18n.errorMessage(err)));
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">{i18n.t("一句话告诉我你想怎么处理这批材料")}</h2>
            <p className="card-sub">
              {i18n.t("不知道怎么拆分「是非 / 分类 / 评分」也没关系，直接说大白话，系统会自动拆解成 Gemini Decision 2 可执行的规则。")}
            </p>
          </div>
        </div>
        <div className="row" style={{ marginBottom: 8 }}>
          <input
            className="input"
            style={{ flex: 1 }}
            disabled={busy}
            placeholder={i18n.t("例如：帮我筛出需要紧急处理的投诉，按问题类型分类，再给紧急程度打分")}
            value={goalText}
            onChange={(e) => setGoalText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy && goalText.trim()) void handleSynthesizeGoal();
            }}
          />
          <button
            className="btn btn-primary"
            disabled={busy || !goalText.trim()}
            onClick={handleSynthesizeGoal}
          >
            {busy ? i18n.t("生成中...") : i18n.t("自动生成规则")}
          </button>
        </div>
        <div className="pill-list">
          {GOAL_EXAMPLES.map(({ key: ex }) => (
            <button key={ex} className="btn btn-sm" title={i18n.known(ex)} onClick={() => setGoalText(i18n.known(ex))}>
              {i18n.inline("试试：", 0, 2)}{i18n.known(ex).slice(0, i18n.getLocale() === "en" ? 52 : 22)}…
            </button>
          ))}
        </div>
        {pendingCategoryRuleId && (
          <div style={{ marginTop: 12, padding: 12, borderRadius: 8, background: 'var(--warn-soft)', border: '1px solid var(--border)' }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>
              {i18n.t("检测到分类任务使用了默认类别，你可以直接改成自己的业务标签（用顿号或逗号分隔）：")}
            </div>
            <div className="row">
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder={i18n.t("例如：售后退款、物流异常、功能建议、表扬好评、其他")}
                value={customCategoryInput}
                onChange={(e) => setCustomCategoryInput(e.target.value)}
              />
              <button className="btn btn-primary btn-sm" disabled={busy} onClick={handleApplyCustomCategories}>
                {i18n.t("一键替换分类选项")}
              </button>
              <button className="btn btn-sm" onClick={() => setPendingCategoryRuleId(null)}>
                {i18n.t("先用默认")}
              </button>
            </div>
          </div>
        )}
      </div>

      {recommendations.length > 0 && (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">{i18n.t("或者直接选用推荐操作")}</h3>
              <p className="card-sub">{i18n.t("根据你导入的材料特征自动推荐，点击即可一键生成可编辑的判断规则。")}</p>
            </div>
          </div>
          <div className="grid-2">
            {recommendations.map((rec) => (
              <div key={rec.id} className="item-card">
                <div className="space-between">
                  <strong style={{ fontSize: 14 }}>{i18n.known(rec.title)}</strong>
                  <span className="badge badge-blue">{i18n.known(rec.badge)}</span>
                </div>
                <p className="muted" style={{ margin: 0 }}>
                  {i18n.known(rec.reason)}
                </p>
                <div className="space-between" style={{ marginTop: 4 }}>
                  <span className="muted">{i18n.inline("包含", 0, 1)}{rec.scheme.rules.length}{i18n.inline("条规则", 1, 0)}</span>
                  <button className="btn btn-soft btn-sm" disabled={busy} onClick={() => handleApplyRecommendation(rec)}>
                    {i18n.t("一键套用此方案")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <h3 className="card-title" style={{ marginBottom: 12 }}>
            {i18n.t("自定义自然语言 + 正反例规则")}
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="grid-2">
              <div>
                <label className="field-label">{i18n.t("规则名称")}</label>
                <input
                  className="input"
                  placeholder={i18n.t("例如：是否需要紧急介入")}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">{i18n.t("判断类型（Gemini Decision 2）")}</label>
                <select
                  className="select"
                  value={questionType}
                  onChange={(e) => setQuestionType(e.target.value as QuestionType)}
                >
                  <option value="noul">{i18n.t("是非判断 (noul)")}</option>
                  <option value="choice">{i18n.t("单选分类 (choice)")}</option>
                  <option value="score">{i18n.t("量表评分 (score)")}</option>
                </select>
              </div>
            </div>

            <div>
              <label className="field-label">{i18n.t("自然语言要求")}</label>
              <textarea dir="auto"
                className="textarea"
                style={{ minHeight: 72 }}
                placeholder={i18n.t("直接用平时说话的方式描述你的判断标准...")}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
              />
            </div>

            {questionType === 'noul' && (
              <div className="grid-2">
                <div>
                  <label className="field-label">{i18n.t("「是」的界定（可选）")}</label>
                  <input
                    className="input"
                    placeholder={i18n.t("什么情况算符合？")}
                    value={trueDesc}
                    onChange={(e) => setTrueDesc(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">{i18n.t("「否」的界定（可选）")}</label>
                  <input
                    className="input"
                    placeholder={i18n.t("什么情况不算？")}
                    value={falseDesc}
                    onChange={(e) => setFalseDesc(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">{i18n.t("判定阈值（0.1 - 0.95）")}</label>
                  <input
                    className="input"
                    type="number"
                    step={0.05}
                    min={0.1}
                    max={0.95}
                    value={noulThreshold}
                    onChange={(e) => setNoulThreshold(Number(e.target.value))}
                  />
                </div>
              </div>
            )}

            {questionType === 'choice' && (
              <div>
                <label className="field-label">{i18n.t("分类选项（每行一个，格式：选项ID: 说明）")}</label>
                <textarea dir="auto"
                  className="textarea"
                  style={{ minHeight: 84 }}
                  value={choiceLines}
                  onChange={(e) => setChoiceLines(e.target.value)}
                />
              </div>
            )}

            {questionType === 'score' && (
              <div>
                <label className="field-label">{i18n.t("评分档位（从低到高，每行一档，自动从 0 开始计分）")}</label>
                <textarea dir="auto"
                  className="textarea"
                  style={{ minHeight: 84 }}
                  value={scoreLines}
                  onChange={(e) => setScoreLines(e.target.value)}
                />
              </div>
            )}

            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
              <label className="field-label">{i18n.t("正反例示范（可选，显著提高准确度）")}</label>
              <div className="row" style={{ marginBottom: 8 }}>
                <select
                  className="select"
                  style={{ width: 110 }}
                  value={exPolarity}
                  onChange={(e) => setExPolarity(e.target.value as 'positive' | 'negative')}
                >
                  <option value="positive">{i18n.t("正例（算）")}</option>
                  <option value="negative">{i18n.t("反例（不算）")}</option>
                </select>
                <input
                  className="input"
                  style={{ flex: 1 }}
                  placeholder={i18n.t("输入一条具体例子...")}
                  value={exText}
                  onChange={(e) => setExText(e.target.value)}
                />
                <button className="btn btn-sm" onClick={handleAddExample}>
                  {i18n.t("添加例子")}
                </button>
              </div>
              {examples.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {examples.map((ex) => (
                    <div
                      key={ex.id}
                      className="space-between"
                      style={{ fontSize: 12, background: 'var(--surface-subtle)', padding: '6px 10px', borderRadius: 8 }}
                    >
                      <span>
                        <strong style={{ color: ex.polarity === 'positive' ? 'var(--success)' : 'var(--danger)' }}>
                          [{ex.polarity === 'positive' ? i18n.t("正例") : i18n.t("反例")}]
                        </strong>{' '}
                        {ex.text}
                      </span>
                      <button
                        className="btn btn-sm"
                        onClick={() => setExamples(examples.filter((x) => x.id !== ex.id))}
                      >
                        {i18n.t("移除")}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <button
              className="btn btn-primary"
              disabled={busy || !name.trim() || !instructions.trim()}
              onClick={handleCreateRule}
            >
              {i18n.t("添加规则到当前工作区")}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="card">
            <div className="space-between" style={{ marginBottom: 10 }}>
              <h3 className="card-title">{i18n.inline("已配置的规则（", 0, 2)}{rules.length}{i18n.t("）")}</h3>
              <button className="btn btn-primary btn-sm" disabled={rules.length === 0} onClick={onNext}>
                {i18n.t("下一步：隐私确认与试运行 →")}
              </button>
            </div>
            {rules.length === 0 ? (
              <p className="muted">{i18n.t("还没有规则。可以用上方一句话自动生成、一键套用推荐方案，或在左侧新建规则。")}</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {rules.map((r) => {
                  const isEditing = editingRuleId === r.id;
                  return (
                    <div key={r.id} className="item-card">
                      <div className="space-between">
                        <div className="row">
                          <strong style={{ fontSize: 14 }}>{i18n.ruleField(r, "name")}</strong>
                          <span className="badge badge-blue">
                            {r.questionType === 'noul' ? i18n.t("是非") : r.questionType === 'choice' ? i18n.t("分类") : i18n.t("评分")}
                          </span>
                          <span className="badge">v{r.version}</span>
                        </div>
                        <div className="row">
                          <button
                            className="btn btn-sm"
                            onClick={() => (isEditing ? setEditingRuleId(null) : startEditRule(r))}
                          >
                            {isEditing ? i18n.t("取消") : i18n.t("编辑")}
                          </button>
                          <button
                            className="btn btn-danger btn-sm"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              setMsg('');
                              setErrMsg('');
                              try {
                                await api.deleteRule(r.id);
                                await onChanged();
                              } catch (err) {
                                setErrMsg(i18n.errorMessage(err));
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            {i18n.t("删除")}
                          </button>
                        </div>
                      </div>

                      {!isEditing ? (
                        <>
                          <p className="muted" style={{ margin: 0 }}>
                            {i18n.ruleField(r, "instructions")}
                          </p>
                          {r.examples.length > 0 && (
                            <span className="muted" style={{ fontSize: 12 }}>
                              {i18n.inline("已附带", 0, 1)}{r.examples.length}{i18n.inline("条正反例示范（可在试运行阶段一键补充）", 1, 0)}
                            </span>
                          )}
                        </>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
                          <input
                            className="input"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            placeholder={i18n.t("规则名称")}
                          />
                          <textarea dir="auto"
                            className="textarea"
                            style={{ minHeight: 64 }}
                            value={editInstructions}
                            onChange={(e) => setEditInstructions(e.target.value)}
                          />
                          {r.questionType === 'noul' && (
                            <div className="row">
                              <span className="muted">{i18n.t("判定阈值：")}</span>
                              <input
                                className="input"
                                type="number"
                                step={0.05}
                                min={0.1}
                                max={0.95}
                                style={{ width: 90 }}
                                value={editThreshold}
                                onChange={(e) => setEditThreshold(Number(e.target.value))}
                              />
                            </div>
                          )}
                          {editExamples.length > 0 && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              {editExamples.map((ex) => (
                                <div
                                  key={ex.id}
                                  className="space-between"
                                  style={{ fontSize: 12, background: 'var(--surface-subtle)', padding: '4px 8px', borderRadius: 6 }}
                                >
                                  <span>
                                    [{i18n.exampleLabel(ex)}] {ex.text} {ex.note}
                                  </span>
                                  <button
                                    className="btn btn-sm"
                                    onClick={() => setEditExamples(editExamples.filter((x) => x.id !== ex.id))}
                                  >
                                    {i18n.t("删")}
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                          <button
                            className="btn btn-primary btn-sm"
                            disabled={busy}
                            onClick={() => handleSaveEditRule(r)}
                          >
                            {i18n.t("保存修改（自动递增版本）")}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="card">
            <div className="space-between" style={{ marginBottom: 8 }}>
              <h3 className="card-title">{i18n.t("判断模板库")}</h3>
              <div className="row">
                <button className="btn btn-sm" disabled={rules.length === 0} onClick={handleExportSchemeJson}>
                  {i18n.t("导出 JSON")}
                </button>
                <button className="btn btn-sm" onClick={() => importInputRef.current?.click()}>
                  {i18n.t("导入 JSON")}
                </button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={handleImportSchemeJson}
                />
              </div>
            </div>
            <div className="row" style={{ marginBottom: 10 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder={i18n.t("给当前规则组合起个方案名，方便下次复用")}
                value={schemeName}
                onChange={(e) => setSchemeName(e.target.value)}
              />
              <button className="btn btn-sm" disabled={!schemeName.trim() || rules.length === 0} onClick={handleSaveScheme}>
                {i18n.t("保存为判断模板")}
              </button>
            </div>
            {schemes.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {schemes.map((s) => (
                  <div
                    key={s.id}
                    className="space-between"
                    style={{ padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 8 }}
                  >
                    <div>
                      <strong style={{ fontSize: 13 }}>{i18n.templateName(s)}</strong>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {s.rules.length}{i18n.inline("条规则", 1, 0)}
                      </div>
                    </div>
                    <button
                      className="btn btn-soft btn-sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setMsg('');
                        setErrMsg('');
                        try {
                          await api.applyScheme(workspaceId, { ...s, replaceExisting: false });
                          await onChanged();
                          setMsg(i18n.message("已加载方案「{0}」", s.name));
                        } catch (err) {
                          setErrMsg(i18n.errorMessage(err));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      {i18n.t("套用")}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {msg && (
        <div style={{ padding: '10px 14px', borderRadius: 8, background: 'var(--success-soft)', color: 'var(--success)', fontSize: 13 }}>
          {i18n.known(msg)}
        </div>
      )}
      {errMsg && (
        <div style={{ padding: '10px 14px', borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 13 }}>
          {i18n.known(errMsg)}
        </div>
      )}
    </div>
  );
};
