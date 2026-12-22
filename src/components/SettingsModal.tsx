import React, { useRef, useState } from 'react';
import type { AppSettings, RuleRefinerMode } from '../../shared/types';
import { WEB_TOOLS_PROVIDERS } from '../../shared/webToolsProviders';
import { api } from '../api';

interface Props {
  settings: AppSettings & { hasApiKey: boolean; hasRefinerApiKey?: boolean };
  onClose: () => void;
  onSaved: (next: AppSettings & { hasApiKey: boolean; hasRefinerApiKey?: boolean }) => void;
}

export const SettingsModal: React.FC<Props> = ({ settings, onClose, onSaved }) => {
  const [form, setForm] = useState({
    refinerMode: 'd2_only' as RuleRefinerMode,
    refinerUrl: '',
    refinerApiKey: '',
    refinerModel: 'gemini-2.5-flash',
    refinerProviderLabel: '',
    ...settings,
  });
  const [testing, setTesting] = useState(false);
  const [testingRefiner, setTestingRefiner] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testMsg, setTestMsg] = useState<string>('');
  const [testOk, setTestOk] = useState<boolean | null>(null);
  const webToolsInputRef = useRef<HTMLInputElement>(null);

  const handleSave = async () => {
    setSaving(true);
    try {
      const saved = await api.saveSettings(form);
      onSaved(saved);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestMsg('');
    try {
      const res = await api.testSettings(form);
      setTestOk(res.ok);
      setTestMsg(
        `${res.note}（模型：${res.model}，耗时 ${res.latencyMs}ms，示例是非概率 ${Math.round(res.sampleNoul * 100)}%）`,
      );
    } catch (err) {
      setTestOk(false);
      setTestMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleTestRefiner = async () => {
    setTestingRefiner(true);
    setTestMsg('');
    try {
      const res = await api.testRefiner(form);
      setTestOk(res.ok);
      setTestMsg(`${res.note}（耗时 ${res.latencyMs}ms）`);
    } catch (err) {
      setTestOk(false);
      setTestMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingRefiner(false);
    }
  };

  const handleSelectProvider = (providerKey: string) => {
    const spec = WEB_TOOLS_PROVIDERS.find((p) => p.key === providerKey);
    if (!spec) return;
    setForm((prev) => ({
      ...prev,
      refinerMode: spec.protocol,
      refinerUrl: spec.defaultUrl,
      refinerModel: spec.defaultModel,
      refinerProviderLabel: spec.label,
    }));
  };

  const handleImportWebToolsJson = async (file: File | null) => {
    if (!file) return;
    setTestMsg('');
    try {
      const parsedJson = JSON.parse(await file.text());
      const imported = await api.importWebToolsSettings(parsedJson);
      setForm((prev) => ({
        ...prev,
        refinerMode: imported.refinerMode || 'openai_compat',
        refinerUrl: imported.refinerUrl || '',
        refinerApiKey: imported.refinerApiKey || prev.refinerApiKey,
        refinerModel: imported.refinerModel || '',
        refinerProviderLabel: imported.refinerProviderLabel || 'web-tools',
      }));
      setTestOk(true);
      setTestMsg(
        `已成功导入 web-tools 配置：${imported.refinerProviderLabel}（模型：${imported.refinerModel || '默认'}），点击「保存设置」即可生效。`,
      );
    } catch (err) {
      setTestOk(false);
      setTestMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ maxHeight: '90vh', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
        <div className="space-between" style={{ marginBottom: 14 }}>
          <h2 style={{ margin: 0, fontSize: 17 }}>模型与配额设置</h2>
          <button className="btn btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--text-muted)' }}>一、核心判断引擎（Gemini Decision 2）</div>

          <div>
            <label className="field-label">运行引擎模式</label>
            <select
              className="select"
              value={form.adapterMode}
              onChange={(e) => setForm({ ...form, adapterMode: e.target.value as AppSettings['adapterMode'] })}
            >
              <option value="gemini">真实云端引擎（Gemini Decision API）</option>
              <option value="mock">本地模拟模式（无需 API Key，快速体验流程）</option>
            </select>
          </div>

          <div>
            <label className="field-label">判断模型 ID</label>
            <select
              className="select"
              value={form.model}
              onChange={(e) => setForm({ ...form, model: e.target.value as AppSettings['model'] })}
            >
              <option value="gemini-decision-2">gemini-decision-2（推荐，最新校准概率）</option>
              <option value="gemini-decision-1">gemini-decision-1</option>
            </select>
          </div>

          <div>
            <label className="field-label">Gemini API Key（仅保存在本机 SQLite）</label>
            <input
              className="input"
              type="password"
              placeholder={settings.hasApiKey ? '已保存（留空或保持现状则不修改）' : '输入 AI Studio API Key'}
              value={form.geminiApiKey}
              onChange={(e) => setForm({ ...form, geminiApiKey: e.target.value })}
            />
          </div>

          <div className="grid-2">
            <div>
              <label className="field-label">并发数（1-6）</label>
              <input
                className="input"
                type="number"
                min={1}
                max={6}
                value={form.concurrency}
                onChange={(e) => setForm({ ...form, concurrency: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="field-label">低置信度复核阈值</label>
              <input
                className="input"
                type="number"
                step={0.05}
                min={0.5}
                max={0.99}
                value={form.lowConfidenceThreshold}
                onChange={(e) => setForm({ ...form, lowConfidenceThreshold: Number(e.target.value) })}
              />
            </div>
          </div>

          <div className="grid-3">
            <div>
              <label className="field-label">RPM 上限</label>
              <input
                className="input"
                type="number"
                value={form.rpm}
                onChange={(e) => setForm({ ...form, rpm: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="field-label">TPM 上限</label>
              <input
                className="input"
                type="number"
                value={form.tpm}
                onChange={(e) => setForm({ ...form, tpm: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="field-label">每日 RPD 上限</label>
              <input
                className="input"
                type="number"
                value={form.rpd}
                onChange={(e) => setForm({ ...form, rpd: Number(e.target.value) })}
              />
            </div>
          </div>

          <div style={{ marginTop: 8, paddingTop: 12, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="space-between">
              <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--text-muted)' }}>
                二、规则细化引擎（一句话生成规则 · 兼容 web-tools Provider）
              </div>
              <button className="btn btn-soft btn-sm" onClick={() => webToolsInputRef.current?.click()}>
                导入 web-tools 设置 JSON
              </button>
              <input
                ref={webToolsInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleImportWebToolsJson(e.target.files?.[0] || null);
                  e.target.value = '';
                }}
              />
            </div>

            <div>
              <label className="field-label">规则细化方式</label>
              <select
                className="select"
                value={form.refinerMode || 'd2_only'}
                onChange={(e) => setForm({ ...form, refinerMode: e.target.value as RuleRefinerMode })}
              >
                <option value="d2_only">纯 D2 元意图路由（默认，仅需 Decision 2 授权）</option>
                <option value="openai_compat">web-tools 多厂商 OpenAI 兼容模型（DeepSeek / Ollama / OpenRouter 等）</option>
                <option value="gemini_generate">Gemini 生成模型（如 gemini-2.5-flash，可复用上方 Key）</option>
              </select>
            </div>

            {form.refinerMode !== 'd2_only' && (
              <>
                <div>
                  <label className="field-label">从 web-tools 上游 Provider 快速选择（由上游 yarn sync:providers 自动同步）</label>
                  <select
                    className="select"
                    defaultValue=""
                    onChange={(e) => {
                      if (e.target.value) handleSelectProvider(e.target.value);
                    }}
                  >
                    <option value="">-- 选择预设 Provider 自动填充地址与默认模型 --</option>
                    {WEB_TOOLS_PROVIDERS.map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.label} {p.defaultModel ? `(${p.defaultModel})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                {form.refinerMode === 'openai_compat' && (
                  <div>
                    <label className="field-label">OpenAI 兼容接口地址（自动补全 /v1/chat/completions）</label>
                    <input
                      className="input"
                      placeholder="从上方下拉选择，或手动填写 OpenAI 兼容接口地址"
                      value={form.refinerUrl || ''}
                      onChange={(e) => setForm({ ...form, refinerUrl: e.target.value })}
                    />
                  </div>
                )}

                <div className="grid-2">
                  <div>
                    <label className="field-label">细化模型名称</label>
                    <input
                      className="input"
                      placeholder={form.refinerMode === 'gemini_generate' ? 'gemini-2.5-flash' : '如 deepseek-chat / qwen2.5:7b'}
                      value={form.refinerModel || ''}
                      onChange={(e) => setForm({ ...form, refinerModel: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="field-label">
                      细化模型 API Key（本地 Ollama/LM Studio 或复用 Gemini Key 可留空）
                    </label>
                    <input
                      className="input"
                      type="password"
                      placeholder={settings.hasRefinerApiKey ? '已保存（留空不修改）' : '可选，按需填写'}
                      value={form.refinerApiKey || ''}
                      onChange={(e) => setForm({ ...form, refinerApiKey: e.target.value })}
                    />
                  </div>
                </div>
              </>
            )}
          </div>

          {testMsg && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                fontSize: 13,
                background: testOk ? 'var(--success-soft)' : 'var(--danger-soft)',
                color: testOk ? 'var(--success)' : 'var(--danger)',
              }}
            >
              {testMsg}
            </div>
          )}

          <div className="space-between" style={{ marginTop: 6, flexWrap: 'wrap', gap: 8 }}>
            <div className="row">
              <button className="btn" onClick={handleTest} disabled={testing}>
                {testing ? '测试中...' : '测试 D2 连接'}
              </button>
              <button className="btn btn-soft" onClick={handleTestRefiner} disabled={testingRefiner}>
                {testingRefiner ? '测试中...' : '测试细化引擎'}
              </button>
            </div>
            <div className="row">
              <button className="btn" onClick={onClose}>
                取消
              </button>
              <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
                {saving ? '保存中...' : '保存设置'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
