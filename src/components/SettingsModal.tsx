import * as i18n from '../i18n';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppSettings,
  AppSettingsView,
  RefinerProviderConfig,
  RefinerProviderConfigView,
  RuleRefinerMode,
} from '../../shared/types';
import {
  ALL_PROVIDER_PRESETS,
  PROVIDER_PRESETS,
  findProviderPreset,
  inferProviderPresetKey,
  type ProviderPreset,
} from '../../shared/providerPresets';
import { api } from '../api';

interface Props {
  settings: AppSettingsView;
  onClose: () => void;
  onSaved: (next: AppSettingsView) => void;
}

const DECISION_MODELS = ['gemini-decision-2'] as const;

function normalizeUrlForCompare(raw?: string): string {
  return (raw || '').trim().replace(/\/+$/, '').toLowerCase();
}

function hasConfiguredKey(cfg?: RefinerProviderConfigView): boolean {
  if (!cfg) return false;
  if (typeof cfg.apiKey === 'string') {
    return Boolean(cfg.apiKey.trim());
  }
  return Boolean(cfg.hasApiKey);
}

function pickInitialProviderKey(settings: AppSettingsView): string {
  if (settings.refinerMode && settings.refinerMode !== 'd2_only') {
    return inferProviderPresetKey(settings);
  }
  if (settings.refinerProviderKey && findProviderPreset(settings.refinerProviderKey)) {
    return settings.refinerProviderKey;
  }
  return PROVIDER_PRESETS[0]?.key || 'deepseek';
}

function buildInitialProviderConfigs(
  settings: AppSettingsView,
  initialProviderKey: string,
): Record<string, RefinerProviderConfigView> {
  const configs: Record<string, RefinerProviderConfigView> = {};
  if (settings.refinerProviderConfigs) {
    for (const [key, cfg] of Object.entries(settings.refinerProviderConfigs)) {
      configs[key] = { ...cfg };
    }
  }
  if (
    settings.refinerMode &&
    settings.refinerMode !== 'd2_only' &&
    initialProviderKey &&
    !configs[initialProviderKey]
  ) {
    configs[initialProviderKey] = {
      url: settings.refinerUrl || '',
      apiKey: settings.refinerApiKey || '',
      model: settings.refinerModel || '',
      label: settings.refinerProviderLabel || '',
      hasApiKey: Boolean(settings.hasRefinerApiKey || (settings.refinerApiKey || '').trim()),
    };
  }
  return configs;
}

export const SettingsModal: React.FC<Props> = ({ settings, onClose, onSaved }) => {
  const initialProviderKey = useMemo(() => pickInitialProviderKey(settings), [settings]);
  const [providerConfigs, setProviderConfigs] = useState<Record<string, RefinerProviderConfigView>>(() =>
    buildInitialProviderConfigs(settings, initialProviderKey),
  );
  const [lastOpenAiProviderKey, setLastOpenAiProviderKey] = useState<string>(() => {
    const preset = findProviderPreset(initialProviderKey);
    if (preset && preset.protocol === 'openai_compat') return preset.key;
    const savedOpenAi = Object.keys(settings.refinerProviderConfigs || {}).find(
      (k) => findProviderPreset(k)?.protocol === 'openai_compat',
    );
    return savedOpenAi || PROVIDER_PRESETS.find((p) => p.protocol === 'openai_compat')?.key || 'deepseek';
  });

  const [form, setForm] = useState({
    localDecisionUrl: '',
    localDecisionModel: '',
    localDecisionApiKey: '',
    refinerMode: 'd2_only' as RuleRefinerMode,
    refinerUrl: '',
    refinerApiKey: '',
    refinerModel: 'gemini-2.5-flash',
    refinerProviderLabel: '',
    ...settings,
    model: settings.model === 'gemini-decision-1' ? 'gemini-decision-2' : (settings.model || 'gemini-decision-2'),
    refinerProviderKey: settings.refinerProviderKey || initialProviderKey,
  });

  const [testing, setTesting] = useState(false);
  const [testingRefiner, setTestingRefiner] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testMsg, setTestMsg] = useState<i18n.UiMessage>('');
  const [testOk, setTestOk] = useState<boolean | null>(null);
  const [customDecisionModel, setCustomDecisionModel] = useState<boolean>(() => {
    const initialModel =
      settings.model === 'gemini-decision-1' ? 'gemini-decision-2' : (settings.model || 'gemini-decision-2');
    return !DECISION_MODELS.includes(initialModel as (typeof DECISION_MODELS)[number]);
  });
  const [customRefinerModel, setCustomRefinerModel] = useState<boolean>(() => {
    const preset = findProviderPreset(settings.refinerProviderKey || initialProviderKey);
    const currentModel = (settings.refinerModel || '').trim();
    return Boolean(
      preset &&
        preset.models.length > 0 &&
        currentModel &&
        !preset.models.some((m) => m.id === currentModel),
    );
  });
  const configFileInputRef = useRef<HTMLInputElement>(null);

  const geminiPreset = useMemo(() => findProviderPreset('gemini'), []);
  const activeProviderKey = form.refinerProviderKey || initialProviderKey;
  const activePreset = useMemo(() => findProviderPreset(activeProviderKey), [activeProviderKey]);

  const selectablePresets = useMemo<ProviderPreset[]>(() => {
    if (activePreset && !PROVIDER_PRESETS.some((p) => p.key === activePreset.key)) {
      return [activePreset, ...PROVIDER_PRESETS];
    }
    return PROVIDER_PRESETS;
  }, [activePreset]);

  const matchedEndpoint = useMemo(() => {
    if (!activePreset || !form.refinerUrl) return undefined;
    const target = normalizeUrlForCompare(form.refinerUrl);
    return activePreset.endpoints.find(
      (ep) =>
        normalizeUrlForCompare(ep.url) === target ||
        normalizeUrlForCompare(ep.baseUrl) === target,
    );
  }, [activePreset, form.refinerUrl]);

  const activeDocsUrl = matchedEndpoint?.docs || activePreset?.docs;
  const activeApiKeyUrl = matchedEndpoint?.apiKeyUrl ?? activePreset?.apiKeyUrl;

  const toPayload = (): Partial<AppSettings> => {
    const nextConfigs: Record<string, RefinerProviderConfig> = {};
    for (const [k, cfg] of Object.entries(providerConfigs)) {
      nextConfigs[k] = {
        url: cfg.url,
        apiKey: cfg.apiKey,
        model: cfg.model,
        label: cfg.label,
      };
    }
    if (form.refinerMode !== 'd2_only' && activeProviderKey) {
      nextConfigs[activeProviderKey] = {
        url: form.refinerUrl || '',
        apiKey: form.refinerApiKey || '',
        model: form.refinerModel || '',
        label: form.refinerProviderLabel || '',
      };
    }
    return {
      geminiApiKey: form.geminiApiKey,
      model: form.model,
      adapterMode: form.adapterMode,
      localDecisionUrl: form.localDecisionUrl,
      localDecisionModel: form.localDecisionModel,
      localDecisionApiKey: form.localDecisionApiKey,
      rpm: form.rpm,
      tpm: form.tpm,
      rpd: form.rpd,
      concurrency: form.concurrency,
      lowConfidenceThreshold: form.lowConfidenceThreshold,
      refinerMode: form.refinerMode,
      refinerProviderKey: activeProviderKey,
      refinerUrl: form.refinerUrl,
      refinerApiKey: form.refinerApiKey,
      refinerModel: form.refinerModel,
      refinerProviderLabel: form.refinerProviderLabel,
      refinerProviderConfigs: nextConfigs,
    };
  };

  const updateActiveProviderField = (patch: Partial<RefinerProviderConfigView>) => {
    setForm((prev) => ({
      ...prev,
      ...(patch.url !== undefined ? { refinerUrl: patch.url } : {}),
      ...(patch.apiKey !== undefined ? { refinerApiKey: patch.apiKey } : {}),
      ...(patch.model !== undefined ? { refinerModel: patch.model } : {}),
      ...(patch.label !== undefined ? { refinerProviderLabel: patch.label } : {}),
    }));
    if (activeProviderKey) {
      setProviderConfigs((prev) => {
        const current = prev[activeProviderKey] || {};
        const nextApiKey = patch.apiKey !== undefined ? patch.apiKey : current.apiKey;
        return {
          ...prev,
          [activeProviderKey]: {
            ...current,
            ...patch,
            hasApiKey: typeof nextApiKey === 'string' ? Boolean(nextApiKey.trim()) : current.hasApiKey,
          },
        };
      });
    }
  };

  const switchToProvider = (
    providerKey: string,
    overrideConfig?: Partial<RefinerProviderConfigView>,
  ) => {
    const spec =
      ALL_PROVIDER_PRESETS.find((p) => p.key === providerKey) || findProviderPreset(providerKey);
    const nextKey = spec?.key || providerKey;
    const currentSnapshot: RefinerProviderConfigView | null =
      form.refinerMode !== 'd2_only' && activeProviderKey
        ? {
            url: form.refinerUrl || '',
            apiKey: form.refinerApiKey || '',
            model: form.refinerModel || '',
            label: form.refinerProviderLabel || '',
            hasApiKey: Boolean((form.refinerApiKey || '').trim()),
          }
        : null;

    const mergedConfigs: Record<string, RefinerProviderConfigView> = {
      ...providerConfigs,
      ...(currentSnapshot ? { [activeProviderKey]: currentSnapshot } : {}),
    };

    const existing = mergedConfigs[nextKey];
    const nextProtocol: RuleRefinerMode =
      spec?.protocol || (nextKey === 'gemini' ? 'gemini_generate' : 'openai_compat');
    const nextUrl =
      nextProtocol === 'gemini_generate'
        ? ''
        : (overrideConfig?.url ?? existing?.url ?? spec?.defaultUrl ?? '');
    const nextModel = overrideConfig?.model ?? existing?.model ?? spec?.defaultModel ?? '';
    const nextApiKey = overrideConfig?.apiKey ?? existing?.apiKey ?? '';
    const nextLabel = overrideConfig?.label ?? existing?.label ?? spec?.label ?? nextKey;

    mergedConfigs[nextKey] = {
      url: nextUrl,
      apiKey: nextApiKey,
      model: nextModel,
      label: nextLabel,
      hasApiKey: Boolean(nextApiKey.trim()),
    };

    setProviderConfigs(mergedConfigs);
    if (nextProtocol === 'openai_compat') {
      setLastOpenAiProviderKey(nextKey);
    }
    setForm((prev) => ({
      ...prev,
      refinerMode: nextProtocol,
      refinerProviderKey: nextKey,
      refinerUrl: nextUrl,
      refinerModel: nextModel,
      refinerApiKey: nextApiKey,
      refinerProviderLabel: nextLabel,
    }));
    setCustomRefinerModel(
      Boolean(
        spec &&
          spec.models.length > 0 &&
          nextModel.trim() &&
          !spec.models.some((m) => m.id === nextModel.trim()),
      ),
    );
    setTestMsg('');
    setTestOk(null);
  };

  const handleModeChange = (nextMode: RuleRefinerMode) => {
    if (nextMode === 'd2_only') {
      if (form.refinerMode !== 'd2_only' && activeProviderKey) {
        setProviderConfigs((prev) => ({
          ...prev,
          [activeProviderKey]: {
            url: form.refinerUrl || '',
            apiKey: form.refinerApiKey || '',
            model: form.refinerModel || '',
            label: form.refinerProviderLabel || '',
            hasApiKey: Boolean((form.refinerApiKey || '').trim()),
          },
        }));
      }
      setForm((prev) => ({ ...prev, refinerMode: 'd2_only' }));
      setTestMsg('');
      setTestOk(null);
      return;
    }

    if (nextMode === 'gemini_generate') {
      switchToProvider('gemini');
      return;
    }

    const targetOpenAiKey =
      activePreset?.protocol === 'openai_compat' ? activePreset.key : lastOpenAiProviderKey;
    switchToProvider(targetOpenAiKey);
  };

  const validateForm = (): i18n.UiMessage | null => {
    if (!Number.isFinite(form.concurrency) || form.concurrency < 1 || form.concurrency > 6) {
      return i18n.message("并发数须在 1 至 6 之间。");
    }
    if (
      !Number.isFinite(form.lowConfidenceThreshold) ||
      form.lowConfidenceThreshold < 0.5 ||
      form.lowConfidenceThreshold > 0.99
    ) {
      return i18n.message("低置信度复核阈值须在 0.5 至 0.99 之间。");
    }
    if (!Number.isFinite(form.rpm) || form.rpm < 1) return i18n.message("RPM 上限须为不小于 1 的数字。");
    if (!Number.isFinite(form.tpm) || form.tpm < 1000) return i18n.message("TPM 上限须为不小于 1000 的数字。");
    if (!Number.isFinite(form.rpd) || form.rpd < 1) return i18n.message("每日 RPD 上限须为不小于 1 的数字。");
    const checkHttpUrl = (raw: string | undefined, label: i18n.UiMessage) => {
      const trimmed = (raw || '').trim();
      if (!trimmed) return null;
      try {
        const u = new URL(trimmed);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
        return null;
      } catch {
        return i18n.message("{0}格式无效，请填写以 http:// 或 https:// 开头的完整地址。", label);
      }
    };
    if (form.adapterMode === 'local') {
      const urlErr = checkHttpUrl(form.localDecisionUrl, i18n.message("本地判断接口地址"));
      if (urlErr) return urlErr;
    }
    if (form.refinerMode === 'openai_compat') {
      const urlErr = checkHttpUrl(form.refinerUrl, i18n.message("规则细化接口地址"));
      if (urlErr) return urlErr;
    }
    return null;
  };

  const handleSave = async () => {
    const issue = validateForm();
    if (issue) {
      setTestOk(false);
      setTestMsg(issue);
      return;
    }
    setSaving(true);
    setTestMsg('');
    try {
      const saved = await api.saveSettings(toPayload());
      onSaved(saved);
      onClose();
    } catch (err) {
      setTestOk(false);
      setTestMsg(i18n.errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestMsg('');
    try {
      const res = await api.testSettings(toPayload());
      setTestOk(res.ok);
      setTestMsg(
        i18n.message("{0}（模型：{1}，耗时 {2}ms，示例是非概率 {3}%）", i18n.knownMessage(res.note), res.model, res.latencyMs, Math.round(res.sampleNoul * 100)),
      );
    } catch (err) {
      setTestOk(false);
      setTestMsg(i18n.errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  const handleTestRefiner = async () => {
    setTestingRefiner(true);
    setTestMsg('');
    try {
      const res = await api.testRefiner(toPayload());
      setTestOk(res.ok);
      setTestMsg(i18n.message("{0}（耗时 {1}ms）", i18n.knownMessage(res.note), res.latencyMs));
    } catch (err) {
      setTestOk(false);
      setTestMsg(i18n.errorMessage(err));
    } finally {
      setTestingRefiner(false);
    }
  };

  const handleImportConfigJson = async (file: File | null) => {
    if (!file) return;
    setTestMsg('');
    try {
      if (file.size > 2 * 1024 * 1024) {
        throw i18n.error(i18n.message("配置文件不能超过 2 MB"));
      }
      const parsedJson = JSON.parse(await file.text());
      const imported = await api.importRefinerSettings(parsedJson);
      const targetKey =
        imported.refinerProviderKey ||
        inferProviderPresetKey({
          refinerMode: imported.refinerMode,
          refinerUrl: imported.refinerUrl,
          refinerProviderLabel: imported.refinerProviderLabel,
        });
      switchToProvider(targetKey, {
        url: imported.refinerUrl || '',
        apiKey: imported.refinerApiKey || providerConfigs[targetKey]?.apiKey || '',
        model: imported.refinerModel || '',
        label: imported.refinerProviderLabel || i18n.t("自定义配置"),
      });
      setTestOk(true);
      setTestMsg(
        i18n.message("已成功导入配置：{0}（模型：{1}），点击「保存设置」即可生效。", imported.refinerProviderLabel, imported.refinerModel || i18n.message("默认")),
      );
    } catch (err) {
      setTestOk(false);
      setTestMsg(i18n.errorMessage(err));
    }
  };

  const activeProviderHasSavedKey = hasConfiguredKey(providerConfigs[activeProviderKey]);
  const apiKeyPlaceholder = activeProviderHasSavedKey
    ? i18n.t("已保存当前 Provider 的 Key（保持掩码不修改，清空可移除）")
    : activePreset?.apiKeyOptional
      ? i18n.t("本地或自建服务可留空")
      : form.refinerMode === 'gemini_generate'
        ? i18n.t("留空则复用上方 Gemini API Key")
        : i18n.t("输入当前 Provider 的 API Key");

  const dialogRef = useRef<HTMLDialogElement>(null);
  const busy = saving || testing || testingRefiner;
  useEffect(() => {
    const dialog = dialogRef.current!;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      // React may detach the dialog before the passive cleanup. Explicitly
      // restore the original control after the DOM has settled.
      if (opener instanceof HTMLElement) queueMicrotask(() => {
        if (opener.isConnected && !document.querySelector('dialog[open]')) opener.focus();
      });
    };
  }, []);

  return (
    <dialog ref={dialogRef} className="modal settings-dialog"
      aria-labelledby="settings-modal-title"
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
      onClick={event => {
        if (busy || event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) onClose();
      }}
    >
        <div className="space-between" style={{ marginBottom: 14 }}>
          <h2 id="settings-modal-title" style={{ margin: 0, fontSize: 17 }}>{i18n.t("模型与配额设置")}</h2>
          <button className="btn btn-sm" onClick={onClose} disabled={busy}>
            {i18n.t("关闭")}
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="space-between">
            <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--text-muted)' }}>
              {i18n.t("一、核心判断引擎")}
            </div>
            {form.adapterMode === 'gemini' && (
              <div className="settings-links">
                {geminiPreset?.docs && (
                  <a className="settings-link" href={geminiPreset.docs} target="_blank" rel="noopener noreferrer">
                    {i18n.t("API 文档 ↗")}
                  </a>
                )}
                {geminiPreset?.apiKeyUrl && (
                  <a className="settings-link" href={geminiPreset.apiKeyUrl} target="_blank" rel="noopener noreferrer">
                    {i18n.t("获取 API Key ↗")}
                  </a>
                )}
              </div>
            )}
          </div>

          <div>
            <label className="field-label" htmlFor="settings-field-1">{i18n.t("运行引擎模式")}</label>
            <select id="settings-field-1"
              className="select"
              value={form.adapterMode}
              onChange={(e) => setForm({ ...form, adapterMode: e.target.value as AppSettings['adapterMode'] })}
            >
              <option value="gemini">{i18n.t("云端判断引擎（Gemini Decision API）")}</option>
              <option value="local">{i18n.t("本地判断模型接口（自建 / 局域网 HTTP 服务）")}</option>
              <option value="mock">{i18n.t("本地模拟模式（关键词启发式，无需 API Key 体验流程）")}</option>
            </select>
          </div>

          {form.adapterMode === 'gemini' && (
            <>
              <div>
                <label className="field-label" htmlFor="settings-field-2">{i18n.t("判断模型 ID")}</label>
                <select id="settings-field-2"
                  className="select"
                  value={
                    customDecisionModel || !DECISION_MODELS.includes(form.model as (typeof DECISION_MODELS)[number])
                      ? '__custom__'
                      : form.model
                  }
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomDecisionModel(true);
                    } else {
                      setCustomDecisionModel(false);
                      setForm({ ...form, model: e.target.value });
                    }
                  }}
                >
                  {DECISION_MODELS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  <option value="__custom__">{i18n.t("自定义模型 ID…")}</option>
                </select>
                {(customDecisionModel ||
                  !DECISION_MODELS.includes(form.model as (typeof DECISION_MODELS)[number])) && (
                  <input dir="ltr"
                    className="input"
                    style={{ marginTop: 6 }}
                    placeholder={i18n.t("输入自定义判断模型 ID（如后续新版本模型）")}
                    value={form.model}
                    onChange={(e) => setForm({ ...form, model: e.target.value })}
                  />
                )}
              </div>

              <div>
                <label className="field-label" htmlFor="settings-field-3">{i18n.t("Gemini API Key（仅保存在本机 SQLite）")}</label>
                <input id="settings-field-3"
                  className="input"
                  type="password"
                  placeholder={settings.hasApiKey ? i18n.t("已保存（保持掩码不修改，清空可移除）") : i18n.t("输入 AI Studio API Key")}
                  value={form.geminiApiKey}
                  onChange={(e) => setForm({ ...form, geminiApiKey: e.target.value })}
                />
              </div>
            </>
          )}

          {form.adapterMode === 'local' && (
            <>
              <div>
                <label className="field-label" htmlFor="settings-field-4">{i18n.t("本地判断接口地址（POST Decisions JSON 协议）")}</label>
                <input dir="ltr" id="settings-field-4"
                  className="input"
                  placeholder="http://127.0.0.1:8080/v1/decisions"
                  value={form.localDecisionUrl || ''}
                  onChange={(e) => setForm({ ...form, localDecisionUrl: e.target.value })}
                />
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  {i18n.inline("请求体：", 0, 2)}<code>{'{ model, input, questions }'}</code>{i18n.inline("，响应：", 2, 2)}<code>{'{ answers, usage?, model? }'}</code>
                </div>
              </div>

              <div className="grid-2">
                <div>
                  <label className="field-label" htmlFor="settings-field-5">{i18n.t("本地判断模型 ID")}</label>
                  <input dir="ltr" id="settings-field-5"
                    className="input"
                    placeholder="local-decision"
                    value={form.localDecisionModel || ''}
                    onChange={(e) => setForm({ ...form, localDecisionModel: e.target.value })}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="settings-field-6">{i18n.t("接口认证 Token / API Key（可选）")}</label>
                  <input id="settings-field-6"
                    className="input"
                    type="password"
                    placeholder={settings.hasLocalDecisionApiKey ? i18n.t("已保存（保持掩码不修改）") : i18n.t("本地服务无鉴权可留空")}
                    value={form.localDecisionApiKey || ''}
                    onChange={(e) => setForm({ ...form, localDecisionApiKey: e.target.value })}
                  />
                </div>
              </div>
            </>
          )}

          {form.adapterMode === 'mock' && (
            <div className="muted" style={{ fontSize: 12 }}>
              {i18n.t("本地模拟只匹配文本关键词，无法识别图片或核对译文语义。结果仅供体验流程。")}
            </div>
          )}

          <div className="grid-2">
            <div>
              <label className="field-label" htmlFor="settings-field-7">{i18n.t("并发数（1-6）")}</label>
              <input id="settings-field-7"
                className="input"
                type="number"
                min={1}
                max={6}
                value={form.concurrency}
                onChange={(e) => setForm({ ...form, concurrency: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="settings-field-8">{i18n.t("低置信度复核阈值")}</label>
              <input id="settings-field-8"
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
              <label className="field-label" htmlFor="settings-field-9">{i18n.t("RPM 上限")}</label>
              <input id="settings-field-9"
                className="input"
                type="number"
                value={form.rpm}
                onChange={(e) => setForm({ ...form, rpm: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="settings-field-10">{i18n.t("TPM 上限")}</label>
              <input id="settings-field-10"
                className="input"
                type="number"
                value={form.tpm}
                onChange={(e) => setForm({ ...form, tpm: Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="settings-field-11">{i18n.t("每日 RPD 上限")}</label>
              <input id="settings-field-11"
                className="input"
                type="number"
                value={form.rpd}
                onChange={(e) => setForm({ ...form, rpd: Number(e.target.value) })}
              />
            </div>
          </div>

          <div
            style={{
              marginTop: 8,
              paddingTop: 12,
              borderTop: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div className="space-between">
              <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--text-muted)' }}>
                {i18n.t("二、规则细化引擎（一句话生成规则）")}
              </div>
              <button className="btn btn-soft btn-sm" onClick={() => configFileInputRef.current?.click()}>
                {i18n.t("导入配置 JSON")}
              </button>
              <input
                ref={configFileInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleImportConfigJson(e.target.files?.[0] || null);
                  e.target.value = '';
                }}
              />
            </div>

            <div>
              <label className="field-label" htmlFor="settings-field-12">{i18n.t("规则细化方式")}</label>
              <select id="settings-field-12"
                className="select"
                value={form.refinerMode || 'd2_only'}
                onChange={(e) => handleModeChange(e.target.value as RuleRefinerMode)}
              >
                <option value="d2_only">{i18n.t("使用当前判断引擎元意图路由（默认，无需额外模型）")}</option>
                <option value="openai_compat">{i18n.t("多厂商 OpenAI 兼容模型（DeepSeek / Ollama / OpenRouter 等）")}</option>
                <option value="gemini_generate">{i18n.t("Gemini 生成模型（如 gemini-2.5-flash，可复用上方 Key）")}</option>
              </select>
            </div>

            {form.refinerMode !== 'd2_only' && (
              <>
                <div>
                  <div className="space-between" style={{ marginBottom: 4 }}>
                    <label className="field-label" style={{ marginBottom: 0 }}>
                      {i18n.t("预设 Provider（各 Provider 独立保存 Key 与配置）")}
                    </label>
                    <div className="settings-links">
                      {activeDocsUrl && (
                        <a className="settings-link" href={activeDocsUrl} target="_blank" rel="noopener noreferrer">
                          {i18n.t("API 文档 ↗")}
                        </a>
                      )}
                      {activeApiKeyUrl && (
                        <a className="settings-link" href={activeApiKeyUrl} target="_blank" rel="noopener noreferrer">
                          {i18n.t("获取 API Key ↗")}
                        </a>
                      )}
                    </div>
                  </div>
                  <select
                    className="select"
                    value={activeProviderKey}
                    onChange={(e) => {
                      if (e.target.value) switchToProvider(e.target.value);
                    }}
                  >
                    {selectablePresets.map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.label}
                        {p.defaultModel ? ` (${p.defaultModel})` : ''}
                        {hasConfiguredKey(providerConfigs[p.key]) ? i18n.t(" · 已配 Key") : ''}
                      </option>
                    ))}
                  </select>
                </div>

                {form.refinerMode === 'openai_compat' && activePreset && activePreset.endpoints.length > 1 && (
                  <div>
                    <label className="field-label" htmlFor="settings-field-13">{i18n.t("预设端点")}</label>
                    <select id="settings-field-13"
                      className="select"
                      value={matchedEndpoint?.url || ''}
                      onChange={(e) => {
                        if (e.target.value) updateActiveProviderField({ url: e.target.value });
                      }}
                    >
                      {!matchedEndpoint && <option value="">{i18n.t("自定义端点（可在下方修改）")}</option>}
                      {activePreset.endpoints.map((ep) => (
                        <option key={ep.url} value={ep.url}>
                          {ep.label} ({ep.baseUrl})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {form.refinerMode === 'openai_compat' && (
                  <div>
                    <label className="field-label" htmlFor="settings-field-14">{i18n.t("OpenAI 兼容接口地址（自动补全 /v1/chat/completions）")}</label>
                    <input dir="ltr" id="settings-field-14"
                      className="input"
                      placeholder={i18n.t("从上方下拉选择，或手动填写 OpenAI 兼容接口地址")}
                      value={form.refinerUrl || ''}
                      onChange={(e) => updateActiveProviderField({ url: e.target.value })}
                    />
                  </div>
                )}

                <div className="grid-2">
                  <div>
                    <label className="field-label">{i18n.t("细化模型名称")}</label>
                    {activePreset && activePreset.models.length > 0 ? (
                      <>
                        <select
                          className="select"
                          value={
                            customRefinerModel ||
                            !activePreset.models.some((m) => m.id === (form.refinerModel || '').trim())
                              ? '__custom__'
                              : (form.refinerModel || '').trim()
                          }
                          onChange={(e) => {
                            if (e.target.value === '__custom__') {
                              setCustomRefinerModel(true);
                            } else {
                              setCustomRefinerModel(false);
                              updateActiveProviderField({ model: e.target.value });
                            }
                          }}
                        >
                          {activePreset.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name} ({m.id})
                            </option>
                          ))}
                          <option value="__custom__">{i18n.t("自定义模型 ID…")}</option>
                        </select>
                        {(customRefinerModel ||
                          !activePreset.models.some((m) => m.id === (form.refinerModel || '').trim())) && (
                          <input dir="ltr"
                            className="input"
                            style={{ marginTop: 6 }}
                            placeholder={
                              form.refinerMode === 'gemini_generate'
                                ? 'gemini-2.5-flash'
                                : activePreset.defaultModel || i18n.t("输入自定义模型名称")
                            }
                            value={form.refinerModel || ''}
                            onChange={(e) => updateActiveProviderField({ model: e.target.value })}
                          />
                        )}
                      </>
                    ) : (
                      <input dir="ltr"
                        className="input"
                        placeholder={
                          form.refinerMode === 'gemini_generate'
                            ? 'gemini-2.5-flash'
                            : activePreset?.defaultModel || i18n.t("如 deepseek-chat / qwen2.5:7b")
                        }
                        value={form.refinerModel || ''}
                        onChange={(e) => updateActiveProviderField({ model: e.target.value })}
                      />
                    )}
                  </div>
                  <div>
                    <label className="field-label" htmlFor="settings-field-15">{i18n.t("细化模型 API Key")}</label>
                    <input id="settings-field-15"
                      className="input"
                      type="password"
                      placeholder={apiKeyPlaceholder}
                      value={form.refinerApiKey || ''}
                      onChange={(e) => updateActiveProviderField({ apiKey: e.target.value })}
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
              {i18n.known(testMsg)}
            </div>
          )}

          <div className="space-between" style={{ marginTop: 6, flexWrap: 'wrap', gap: 8 }}>
            <div className="row">
              <button className="btn" onClick={handleTest} disabled={testing}>
                {testing ? i18n.t("测试中...") : i18n.t("测试判断引擎")}
              </button>
              <button className="btn btn-soft" onClick={handleTestRefiner} disabled={testingRefiner}>
                {testingRefiner ? i18n.t("测试中...") : i18n.t("测试细化引擎")}
              </button>
            </div>
            <div className="row">
              <button className="btn" onClick={onClose} disabled={busy}>
                {i18n.t("取消")}
              </button>
              <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
                {saving ? i18n.t("保存中...") : i18n.t("保存设置")}
              </button>
            </div>
          </div>
        </div>
    </dialog>
  );
};
