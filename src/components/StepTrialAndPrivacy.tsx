import * as i18n from '../i18n';
import React, { useEffect, useState } from 'react';
import { inputCoverage, MAX_BODY_CHARS } from '../../shared/inputCoverage';
import type {
  CloudFieldConfig,
  CloudPayloadPreview,
  DecisionResult,
  DecisionRule,
  MaterialItem,
} from '../../shared/types';
import { api } from '../api';
import { confirmAction } from '../confirmAction';

interface Props {
  workspaceId: string;
  cloudConfig: CloudFieldConfig;
  items: MaterialItem[];
  rules: DecisionRule[];
  results: DecisionResult[];
  lowConfidenceThreshold: number;
  onUpdated: () => Promise<void>;
  onNext: () => void;
}

export const StepTrialAndPrivacy: React.FC<Props> = ({
  workspaceId,
  cloudConfig: config,
  items,
  rules,
  results,
  lowConfidenceThreshold,
  onUpdated,
  onNext,
}) => {
  const [saving, setSaving] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string>(items[0]?.id || '');
  const [preview, setPreview] = useState<CloudPayloadPreview | null>(null);
  const [sampleSize, setSampleSize] = useState(Math.min(4, Math.max(1, items.length)));
  const [running, setRunning] = useState(false);
  const [trialInfo, setTrialInfo] = useState<i18n.UiMessage>('');
  const [feedbackMsg, setFeedbackMsg] = useState<i18n.UiMessage>('');
  const [error, setError] = useState<i18n.UiMessage>('');

  const allFieldKeys = Array.from(new Set(items.flatMap((i) => Object.keys(i.fields || {}))));
  const hasAnyAttachments = items.some((i) => i.attachments && i.attachments.length > 0);
  const pii = config.piiRedaction || { maskPhone: false, maskEmail: false, maskIdCard: false };

  const coverage = inputCoverage(items, config);
  const limits = Array.from(new Set([3000, 6000, 10000, 20000, MAX_BODY_CHARS, config.maxTextChars])).sort((a, b) => a - b);
  const fitLimit = Math.min(MAX_BODY_CHARS, coverage.longest);
  const clampedSize = Math.max(1, Math.min(10, items.length, Math.floor(sampleSize) || 1));
  const trialItems = items.slice(0, clampedSize);
  const trial = inputCoverage(trialItems, config);

  useEffect(() => {
    if (!selectedItemId && items[0]) setSelectedItemId(items[0].id);
  }, [items, selectedItemId]);

  const loadPreview = async (itemId?: string) => {
    try {
      const res = await api.getPayloadPreview(workspaceId, itemId || selectedItemId);
      setPreview(res.preview);
    } catch (err) {
      setError(i18n.errorMessage(err));
    }
  };

  useEffect(() => {
    if (items.length > 0) {
      void loadPreview(selectedItemId);
    }
  }, [workspaceId, selectedItemId, items.length, rules.length]);

  const persistConfig = async (next: CloudFieldConfig) => {
    setSaving(true);
    setError('');
    try {
      await api.updateCloudConfig(workspaceId, next);
      await onUpdated();
      await loadPreview(selectedItemId);
    } catch (err) {
      setError(i18n.errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleField = (field: string) => {
    const set = new Set(config.selectedFields);
    if (set.has(field)) set.delete(field);
    else set.add(field);
    persistConfig({ ...config, selectedFields: Array.from(set) });
  };

  const togglePii = (key: 'maskPhone' | 'maskEmail' | 'maskIdCard', checked: boolean) => {
    persistConfig({
      ...config,
      piiRedaction: {
        maskPhone: pii.maskPhone,
        maskEmail: pii.maskEmail,
        maskIdCard: pii.maskIdCard,
        [key]: checked,
      },
    });
  };

  const handleRunTrial = async () => {
    if (!preview || saving || trial.missing) return;
    const warnings = [];
    if (trial.truncated) warnings.push(i18n.t("{0} 条样本的正文只取前 {1} 字，可能漏掉关键信息。", trial.truncated, config.maxTextChars));
    if (preview.adapterMode === 'gemini') warnings.push(i18n.t("将向 Gemini 发送所选字段、规则与示例，已勾选的附件会原样发送。"));
    if (warnings.length && !await confirmAction(i18n.t("{0}\n确认试运行前 {1} 条材料？", warnings.join('\n'), clampedSize))) return;
    setSampleSize(clampedSize);
    setRunning(true);
    setError('');
    setTrialInfo('');
    setFeedbackMsg('');
    try {
      const out = await api.runTrial(workspaceId, preview.adapterMode, clampedSize);
      setTrialInfo(i18n.message("试运行完成：共评估 {0} 条样本，输入消耗约 {1} tokens（输出 0 tokens）。", out.evaluatedItems, out.inputTokens));
      await onUpdated();
    } catch (err) {
      setError(i18n.errorMessage(err));
    } finally {
      setRunning(false);
    }
  };

  const handleAddTrialExample = async (ruleId: string, item: MaterialItem, polarity: 'positive' | 'negative') => {
    setError('');
    setFeedbackMsg('');
    try {
      const snippet = `${item.title ? `${item.title}：` : ''}${item.primaryText}`.slice(0, 140);
      const updated = await api.addRuleExample(ruleId, {
        sourceItemId: item.id,
        polarity,
        text: snippet,
        note: i18n.t("来自试运行样本一键反馈"),
      });
      await onUpdated();
      setFeedbackMsg(
        i18n.message("已将该样本加入规则「{0}」的{1}（规则已升至 v{2}，可点击「立即试运行」验证改进效果）。", updated.name, polarity === 'positive' ? i18n.message("正例") : i18n.message("反例"), updated.version),
      );
    } catch (err) {
      setError(i18n.errorMessage(err));
    }
  };

  const ruleMap = new Map(rules.map((r) => [r.id, r]));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">{i18n.t("3. 明确确认将发送到云端的字段与脱敏策略")}</h2>
            <p className="card-sub">
              {i18n.t("只有下方勾选的字段会被发送给判断模型。本地脱敏仅作用于发往云端的副本，本机原始材料始终完好无损。")}
            </p>
          </div>
          {preview && (
            <span className={`badge ${preview.adapterMode === 'mock' ? 'badge-warn' : 'badge-blue'}`}>
              {i18n.inline("当前引擎：", 0, 2)}
              {preview.adapterMode === 'mock'
                ? i18n.t("本地模拟（不发往云端）")
                : preview.adapterMode === 'local'
                  ? i18n.t("本地模型：{0}（不发往云端）", preview.model)
                  : preview.model}
            </span>
          )}
        </div>

        <div className="grid-2">
          <fieldset disabled={saving || running} style={{ display: 'flex', flexDirection: 'column', gap: 12, margin: 0, padding: 0, border: 0, minWidth: 0 }}>
            <div>
              <label className="field-label">{i18n.t("基础字段")}</label>
              <div className="row">
                <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={config.includeTitle}
                    onChange={(e) => persistConfig({ ...config, includeTitle: e.target.checked })}
                  />
                  {i18n.inline("发送标题 (title)", 2, 0)}
                </label>
                <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={config.includePrimaryText}
                    onChange={(e) => persistConfig({ ...config, includePrimaryText: e.target.checked })}
                  />
                  {i18n.inline("发送正文内容 (primaryText)", 2, 0)}
                </label>
                {hasAnyAttachments && (
                  <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={Boolean(config.includeAttachments)}
                      onChange={(e) => persistConfig({ ...config, includeAttachments: e.target.checked })}
                    />
                    {i18n.inline("发送图片 / PDF 附件给多模态模型", 2, 0)}
                  </label>
                )}
              </div>
            </div>

            {config.includePrimaryText && (
              <div className="row" style={{ fontSize: 13 }}>
                <label className="row">
                  {i18n.inline("每条正文上限", 0, 2)}
                  <select className="select" style={{ width: 'auto' }} value={config.maxTextChars}
                    onChange={(e) => persistConfig({ ...config, maxTextChars: Number(e.target.value) })}>
                    {limits.map((limit) => <option key={limit} value={limit}>{limit}{i18n.inline("字", 1, 0)}</option>)}
                  </select>
                </label>
                {coverage.truncated > 0 && (
                  <span role="status" style={{ color: 'var(--warn)' }}>
                    {i18n.inline("共", 0, 1)}{coverage.truncated}{i18n.inline("条正文将截断，最长", 1, 1)}{coverage.longest}{i18n.inline("字。", 1, 2)}
                    {coverage.longest > MAX_BODY_CHARS && i18n.t("超过 60000 字的部分不会发送。可按章节重新导入，结合原文复核跨段结论。")}
                  </span>
                )}
                {coverage.truncated > 0 && fitLimit > config.maxTextChars && (
                  <button className="btn btn-sm" onClick={() => persistConfig({ ...config, maxTextChars: fitLimit })}>
                    {fitLimit === coverage.longest ? i18n.t("按最长正文设置") : i18n.t("提高上限")}{i18n.t("（")}{fitLimit}{i18n.inline("字）", 1, 0)}
                  </button>
                )}
                {coverage.longest > 20000 && (
                  <span className="muted">{i18n.t("上限对本工作区所有材料生效。长文会增加用量，发送前请检查预览和模型容量。")}</span>
                )}
              </div>
            )}
            {coverage.missing > 0 && (
              <div role="status" style={{ color: 'var(--warn)', fontSize: 13 }}>
                {i18n.inline("共", 0, 1)}{coverage.missing}{i18n.inline("条材料缺少可判断的内容。请检查正文设置，图片或扫描件需勾选发送附件或先提取文字。附件原样发送，不脱敏。", 1, 0)}
              </div>
            )}

            <div>
              <label className="field-label">{i18n.t("发送前本地隐私脱敏（仅脱敏发往云端的内容）")}</label>
              <div className="row">
                <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={pii.maskPhone}
                    onChange={(e) => togglePii('maskPhone', e.target.checked)}
                  />
                  {i18n.inline("手机号脱敏", 2, 0)}
                </label>
                <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={pii.maskEmail}
                    onChange={(e) => togglePii('maskEmail', e.target.checked)}
                  />
                  {i18n.inline("邮箱脱敏", 2, 0)}
                </label>
                <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={pii.maskIdCard}
                    onChange={(e) => togglePii('maskIdCard', e.target.checked)}
                  />
                  {i18n.inline("身份证号脱敏", 2, 0)}
                </label>
              </div>
            </div>

            {allFieldKeys.length > 0 && (
              <div>
                <label className="field-label">{i18n.t("可选附加字段（勾选才会发送）")}</label>
                <div className="pill-list">
                  {allFieldKeys.map((fk) => {
                    const checked = config.selectedFields.includes(fk);
                    return (
                      <button
                        key={fk}
                        className={`btn btn-sm ${checked ? 'btn-soft' : ''}`}
                        onClick={() => toggleField(fk)}
                      >
                        {checked ? '✓ ' : '+ '}
                        {fk}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {preview && (
              <div style={{ padding: 12, borderRadius: 10, background: 'var(--surface-subtle)', fontSize: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div>
                  <strong>{i18n.t("将发送字段：")}</strong>
                  {preview.sentFieldNames.join('、') || i18n.t("无")}
                </div>
                {preview.sentAttachments.length > 0 && (
                  <div style={{ color: 'var(--primary)' }}>
                    <strong>{i18n.t("将发送多模态附件：")}</strong>
                    {preview.sentAttachments.map((a) => `${a.name} (${a.mimeType})`).join('、')}
                  </div>
                )}
                {preview.redactionSummary.totalMasked > 0 && (
                  <div style={{ color: 'var(--warn)' }}>
                    <strong>{i18n.inline("当前样本已本地脱敏", 0, 1)}{preview.redactionSummary.totalMasked}{i18n.inline("处：", 1, 0)}</strong>
                    {i18n.inline("手机", 2, 1)}{preview.redactionSummary.phoneCount}{i18n.inline("/ 邮箱", 1, 1)}{preview.redactionSummary.emailCount}{i18n.inline("/ 身份证", 1, 2)}{' '}
                    {preview.redactionSummary.idCardCount}
                  </div>
                )}
                <div style={{ color: 'var(--success)' }}>
                  <strong>{i18n.t("仅保留本地（不发送）：")}</strong>
                  {preview.localOnlyFieldNames.join('、')}
                </div>
              </div>
            )}
          </fieldset>

          <div>
            <div className="space-between" style={{ marginBottom: 6 }}>
              <label className="field-label" style={{ margin: 0 }}>
                {i18n.t("实际发送内容精确预览")}
              </label>
              <select
                className="select"
                style={{ width: 'auto', maxWidth: 240 }}
                value={selectedItemId}
                disabled={saving}
                onChange={(e) => setSelectedItemId(e.target.value)}
              >
                {items.map((it, index) => (
                  <option key={it.id} value={it.id}>
                    {index + 1}. {it.title}
                  </option>
                ))}
              </select>
            </div>
            <div className="code-box">
              {preview
                ? i18n.t("{0}\n\n--- 预计输入约 {1} tokens，同时评估 {2} 条规则（输出 0 tokens）---", preview.payloadText, preview.estimatedInputTokens, preview.questionCount)
                : i18n.t("请先导入材料。")}
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">{i18n.t("先试运行几条样本，满意后再批量执行")}</h3>
            <p className="card-sub">
              {i18n.inline("试运行列表前", 0, 1)}{trialItems.length}{i18n.inline("条材料，切换预览不改变试运行范围。", 1, 2)}
              {trial.missing > 0 && <span style={{ color: 'var(--warn)' }}>{i18n.inline("其中", 0, 1)}{trial.missing}{i18n.inline("条缺少内容，请先调整上方设置。", 1, 0)}</span>}
            </p>
          </div>
          <div className="row">
            <label className="muted">{i18n.t("样本数：")}</label>
            <input
              className="input"
              type="number"
              min={1}
              max={Math.min(10, Math.max(1, items.length))}
              style={{ width: 70 }}
              value={sampleSize}
              onChange={(e) => setSampleSize(Number(e.target.value))}
            />
            <button
              className="btn btn-primary"
              disabled={saving || running || trial.missing > 0 || !preview || items.length === 0 || rules.length === 0}
              onClick={handleRunTrial}
            >
              {running ? i18n.t("试运行中...") : i18n.t("立即试运行")}
            </button>
            <button className="btn btn-soft" disabled={saving} onClick={onNext}>
              {i18n.t("进入批量执行 →")}
            </button>
          </div>
        </div>

        {trialInfo && (
          <div style={{ marginBottom: 12, padding: 10, borderRadius: 8, background: 'var(--success-soft)', color: 'var(--success)', fontSize: 13 }}>
            {i18n.known(trialInfo)}
          </div>
        )}
        {feedbackMsg && (
          <div style={{ marginBottom: 12, padding: 10, borderRadius: 8, background: 'var(--primary-soft)', color: 'var(--primary)', fontSize: 13 }}>
            {i18n.known(feedbackMsg)}
          </div>
        )}
        {error && (
          <div style={{ marginBottom: 12, padding: 10, borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 13 }}>
            {i18n.known(error)}
          </div>
        )}

        <div className="grid-2">
          {trialItems.map((item) => {
            const itemRes = results.filter((r) => r.itemId === item.id);
            return (
              <div key={item.id} className="item-card">
                <strong style={{ fontSize: 14 }}>{item.title}</strong>
                <p className="muted" style={{ margin: 0 }}>
                  {item.primaryText.slice(0, 140)}
                  {item.primaryText.length > 140 ? '...' : ''}
                </p>
                {itemRes.length === 0 ? (
                  <span className="muted" style={{ fontSize: 12 }}>
                    {i18n.t("尚未试运行")}
                  </span>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                    {itemRes.map((r) => (
                      <div key={r.id} className="space-between" style={{ fontSize: 12, background: 'var(--surface-subtle)', padding: '6px 8px', borderRadius: 6 }}>
                        <span>
                          <strong>{ruleMap.get(r.ruleId)?.name || r.ruleId}</strong>{i18n.t("：")}{ruleMap.get(r.ruleId) ? i18n.verdictLabel(ruleMap.get(r.ruleId)!, r.verdictLabel) : r.verdictLabel}
                        </span>
                        <div className="row" style={{ gap: 4 }}>
                          <span className={`badge ${r.confidence < lowConfidenceThreshold ? 'badge-warn' : 'badge-green'}`}>
                            {Math.round(r.confidence * 100)}%
                          </span>
                          <button
                            className="btn btn-sm"
                            style={{ padding: '2px 6px', fontSize: 11 }}
                            title={i18n.t("将该样本加入此规则的正例示范")}
                            onClick={() => handleAddTrialExample(r.ruleId, item, 'positive')}
                          >
                            {i18n.t("+正例")}
                          </button>
                          <button
                            className="btn btn-sm"
                            style={{ padding: '2px 6px', fontSize: 11 }}
                            title={i18n.t("将该样本加入此规则的反例示范")}
                            onClick={() => handleAddTrialExample(r.ruleId, item, 'negative')}
                          >
                            {i18n.t("+反例")}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
