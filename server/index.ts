import { matchLocale, type Locale } from '../shared/i18n-core.js';
import { conflicts, reservedMessage } from './engine/holdout.js';
import { releaseIssue } from '../shared/release.js';
import { textLimit } from '../shared/inputCoverage.js';
import { hasRealDecisionEngine, resolveDecisionModel } from './adapters/registry.js';
import { resolveModelId } from './adapters/geminiDecision.js';
import { backtestRouter } from './backtest.js';
import { dailyReviews, type DailyCandidate } from './engine/dailyReviews.js';
import { validationProgress } from './engine/supplement.js';
import { templateStats } from './templateStats.js';
import { desktopSession } from './desktop.js';
import { quickRouter } from './quick.js';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type {
  AppSettings,
  AppSettingsView,
  CloudFieldConfig,
  DecisionRule,
  ProcessingScheme,
  RawInputFile,
  RefinerProviderConfig,
  RefinerProviderConfigView,
  SplitMode,
} from '../shared/types.js';
import { inferProviderPresetKey } from '../shared/providerPresets.js';
import { API_BODY_LIMIT_MB } from '../shared/inputLimits.js';
import { WorkbenchDB } from './db.js';
import { previewParse } from './parsers/index.js';
import { preprocessRawFiles } from './parsers/documentExtractor.js';
import { scanLocalPath } from './parsers/localScanner.js';
import { recommendActions } from './recommender/index.js';
import {
  parseProviderSettingsJson,
  refineRulesWithExternalLlm,
  synthesizeRulesWithD2,
} from './recommender/ruleRefiner.js';
import { previewCloudPayload } from './engine/payloadBuilder.js';
import { BatchRunner, createAdapter } from './engine/batchRunner.js';
import { exportAsCsv, exportAsJson, exportAsMarkdown, exportAsXlsx } from './exporters/index.js';

export async function createApp(dbPath?: string) {
  const db = new WorkbenchDB(dbPath);
  await db.init();
  const runner = new BatchRunner(db);

  const app = express();
  // The desktop and Vite proxy are both same-origin. A different loopback port
  // is a different origin and must not read or modify the private workspace.
  app.use('/api', (req, res, next) => {
    const host = req.get('host') ?? '';
    const site = req.get('sec-fetch-site');
    const origin = req.get('origin');
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) ||
        (site && site !== 'same-origin' && site !== 'none') ||
        (origin && origin !== `${req.protocol}://${host}`)) {
      return res.sendStatus(403);
    }
    return next();
  });
  app.post('/api/desktop/shortcuts', desktopSession);
  app.use(express.json({ limit: `${API_BODY_LIMIT_MB}mb` }));
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && typeof err === 'object' && ('type' in err || 'status' in err)) {
      const e = err as { type?: string; status?: number };
      if (e.type === 'entity.too.large' || e.status === 413) {
        return res.status(413).json({
          error: `请求内容超过 ${API_BODY_LIMIT_MB} MB 上限，请减少单次上传的文件数量或大小。`,
        });
      }
      if (e.type === 'entity.parse.failed' || e.status === 400) {
        return res.status(400).json({ error: '请求 JSON 格式无效。' });
      }
    }
    return next(err);
  });

  app.use('/api/backtests', backtestRouter(db));
  app.use('/api/quick', quickRouter(db));

  // Ensure at least one starter workspace exists
  if (db.listWorkspaces().length === 0) {
    db.createWorkspace('默认材料工作区', '拖入文件、文件夹或粘贴任意不标准文本即可开始');
  }

  // --- Health & Settings ---
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, engine: 'rubric-desk', defaultModel: 'gemini-decision-2' });
  });
  // Only the backend launched by the desktop shell may satisfy its readiness/reuse probe.
  // A source-mode server on port 3052 must never substitute for the installed app's database.
  app.get('/api/desktop/health', (_req, res) => {
    if (process.env.RUBRIC_DESK_PARENT_STDIN !== '1') return res.sendStatus(404);
    return res.json({ ok: true, engine: 'rubric-desk', desktopManaged: true });
  });

  const maskKey = (k?: string) => (k && k.trim() ? `${k.slice(0, 6)}...${k.slice(-4)}` : '');
  const isMaskedKey = (v: unknown): v is string => typeof v === 'string' && v.includes('...');

  const buildProviderConfigMap = (s: AppSettings): Record<string, RefinerProviderConfig> => {
    const map: Record<string, RefinerProviderConfig> = {};
    if (s.refinerProviderConfigs && typeof s.refinerProviderConfigs === 'object') {
      for (const [k, cfg] of Object.entries(s.refinerProviderConfigs)) {
        if (k && cfg && typeof cfg === 'object') {
          map[k] = {
            url: typeof cfg.url === 'string' ? cfg.url : undefined,
            apiKey: typeof cfg.apiKey === 'string' ? cfg.apiKey : undefined,
            model: typeof cfg.model === 'string' ? cfg.model : undefined,
            label: typeof cfg.label === 'string' ? cfg.label : undefined,
          };
        }
      }
    }
    if (s.refinerMode && s.refinerMode !== 'd2_only') {
      const inferredKey = inferProviderPresetKey(s);
      if (inferredKey && !map[inferredKey] && (s.refinerApiKey || s.refinerUrl || s.refinerModel)) {
        map[inferredKey] = {
          url: s.refinerUrl || '',
          apiKey: s.refinerApiKey || '',
          model: s.refinerModel || '',
          label: s.refinerProviderLabel || '',
        };
      }
    }
    return map;
  };

  const toSettingsView = (s: AppSettings): AppSettingsView => {
    const providerMap = buildProviderConfigMap(s);
    const activeProviderKey =
      s.refinerMode && s.refinerMode !== 'd2_only'
        ? inferProviderPresetKey(s)
        : (s.refinerProviderKey || '');
    const maskedConfigs: Record<string, RefinerProviderConfigView> = {};
    for (const [k, cfg] of Object.entries(providerMap)) {
      maskedConfigs[k] = {
        url: cfg.url,
        model: cfg.model,
        label: cfg.label,
        hasApiKey: Boolean((cfg.apiKey || '').trim()),
        apiKey: maskKey(cfg.apiKey),
      };
    }
    return {
      ...s,
      model: resolveModelId(s.model),
      refinerProviderKey: activeProviderKey,
      hasApiKey: Boolean(s.geminiApiKey.trim()),
      geminiApiKey: maskKey(s.geminiApiKey),
      hasLocalDecisionApiKey: Boolean((s.localDecisionApiKey || '').trim()),
      localDecisionApiKey: maskKey(s.localDecisionApiKey),
      hasRefinerApiKey: Boolean((s.refinerApiKey || '').trim()),
      refinerApiKey: maskKey(s.refinerApiKey),
      refinerProviderConfigs: maskedConfigs,
    };
  };

  const mergeProviderSettings = (current: AppSettings, incoming: Partial<AppSettings>): AppSettings => {
    const mergedConfigs = buildProviderConfigMap(current);
    const incomingConfigs = incoming.refinerProviderConfigs;
    if (incomingConfigs && typeof incomingConfigs === 'object') {
      for (const [k, cfg] of Object.entries(incomingConfigs)) {
        if (!k || !cfg || typeof cfg !== 'object') continue;
        const prev = mergedConfigs[k] || {};
        const nextApiKey =
          typeof cfg.apiKey === 'string'
            ? isMaskedKey(cfg.apiKey)
              ? prev.apiKey || ''
              : cfg.apiKey
            : prev.apiKey || '';
        mergedConfigs[k] = {
          url: typeof cfg.url === 'string' ? cfg.url : prev.url,
          model: typeof cfg.model === 'string' ? cfg.model : prev.model,
          label: typeof cfg.label === 'string' ? cfg.label : prev.label,
          apiKey: nextApiKey,
        };
      }
    }

    const nextMode = incoming.refinerMode ?? current.refinerMode;
    const nextUrl = incoming.refinerUrl !== undefined ? incoming.refinerUrl : current.refinerUrl;
    const nextModel = incoming.refinerModel !== undefined ? incoming.refinerModel : current.refinerModel;
    const nextLabel =
      incoming.refinerProviderLabel !== undefined ? incoming.refinerProviderLabel : current.refinerProviderLabel;

    const preservedProviderKey =
      incoming.refinerProviderKey !== undefined
        ? incoming.refinerProviderKey
        : incoming.refinerUrl === undefined && incoming.refinerMode === undefined
          ? current.refinerProviderKey
          : undefined;

    const activeProviderKey =
      nextMode && nextMode !== 'd2_only'
        ? inferProviderPresetKey({
            refinerMode: nextMode,
            refinerProviderKey: preservedProviderKey,
            refinerUrl: nextUrl,
            refinerProviderLabel: nextLabel,
          })
        : (incoming.refinerProviderKey ?? current.refinerProviderKey ?? '');

    const storedForActive = activeProviderKey ? mergedConfigs[activeProviderKey]?.apiKey : undefined;
    const fallbackActiveKey =
      storedForActive !== undefined
        ? storedForActive
        : activeProviderKey && activeProviderKey === inferProviderPresetKey(current)
          ? current.refinerApiKey || ''
          : '';

    const resolvedRefinerApiKey =
      typeof incoming.refinerApiKey === 'string'
        ? isMaskedKey(incoming.refinerApiKey)
          ? fallbackActiveKey
          : incoming.refinerApiKey
        : fallbackActiveKey;

    if (nextMode && nextMode !== 'd2_only' && activeProviderKey) {
      mergedConfigs[activeProviderKey] = {
        ...mergedConfigs[activeProviderKey],
        url: nextUrl || '',
        model: nextModel || '',
        label: nextLabel || '',
        apiKey: resolvedRefinerApiKey,
      };
    }

    const resolvedGeminiApiKey =
      typeof incoming.geminiApiKey === 'string' && !isMaskedKey(incoming.geminiApiKey)
        ? incoming.geminiApiKey
        : current.geminiApiKey;

    const resolvedLocalDecisionApiKey =
      typeof incoming.localDecisionApiKey === 'string' && !isMaskedKey(incoming.localDecisionApiKey)
        ? incoming.localDecisionApiKey
        : current.localDecisionApiKey || '';

    const clampInt = (val: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) => {
      const n = Number(val);
      return Number.isFinite(n) && n >= min ? Math.min(max, Math.floor(n)) : fallback;
    };
    const clampFloat = (val: unknown, fallback: number, min: number, max: number) => {
      const n = Number(val);
      return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
    };

    return {
      ...current,
      ...incoming,
      rpm: incoming.rpm !== undefined ? clampInt(incoming.rpm, current.rpm, 1) : current.rpm,
      tpm: incoming.tpm !== undefined ? clampInt(incoming.tpm, current.tpm, 1000) : current.tpm,
      rpd: incoming.rpd !== undefined ? clampInt(incoming.rpd, current.rpd, 1) : current.rpd,
      concurrency:
        incoming.concurrency !== undefined ? clampInt(incoming.concurrency, current.concurrency, 1, 6) : current.concurrency,
      lowConfidenceThreshold:
        incoming.lowConfidenceThreshold !== undefined
          ? clampFloat(incoming.lowConfidenceThreshold, current.lowConfidenceThreshold, 0.5, 0.99)
          : current.lowConfidenceThreshold,
      geminiApiKey: resolvedGeminiApiKey,
      localDecisionApiKey: resolvedLocalDecisionApiKey,
      refinerMode: nextMode,
      refinerProviderKey: activeProviderKey,
      refinerUrl: nextUrl,
      refinerModel: nextModel,
      refinerProviderLabel: nextLabel,
      refinerApiKey: resolvedRefinerApiKey,
      refinerProviderConfigs: mergedConfigs,
    };
  };

  app.get('/api/settings', (_req, res) => {
    res.json(toSettingsView(db.getSettings()));
  });

  // Desktop windows may receive a new loopback port when the preferred port
  // is occupied. Persist only this UI preference independently of web storage.
  app.get('/api/preferences/locale', (_req, res) => {
    const saved = db.getLocalePreference();
    res.json({ locale: saved === 'system' ? saved : matchLocale(saved) ?? null });
  });
  app.put('/api/preferences/locale', (req, res) => {
    const raw = req.body?.locale;
    const locale = raw === 'system' ? raw : matchLocale(raw);
    if (!locale) return res.sendStatus(400);
    db.saveLocalePreference(locale);
    return res.json({ locale });
  });

  app.put('/api/settings', (req, res) => {
    const body = (req.body || {}) as Partial<AppSettings>;
    const current = db.getSettings();
    const merged = mergeProviderSettings(current, body);
    const saved = db.saveSettings(merged);
    res.json(toSettingsView(saved));
  });

  app.post('/api/settings/import-refiner-config', (req, res) => {
    try {
      const parsed = parseProviderSettingsJson(req.body);
      return res.json(parsed);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/settings/test-refiner', async (req, res) => {
    const start = Date.now();
    try {
      const current = db.getSettings();
      const merged = mergeProviderSettings(current, (req.body || {}) as Partial<AppSettings>);
      if (!merged.refinerMode || merged.refinerMode === 'd2_only') {
        const adapter = createAdapter(merged);
        const out = await synthesizeRulesWithD2({
          goal: '挑出紧急投诉并按问题类型分类',
          adapter,
          model: resolveDecisionModel(merged),
          isRealD2: hasRealDecisionEngine(merged),
        });
        return res.json({
          ok: true,
          engineUsed: out.engineUsed,
          latencyMs: Date.now() - start,
          note: `规则拆解测试通过（生成 ${out.rules.length} 条规则，引擎：${out.engineUsed}）`,
        });
      }
      const out = await refineRulesWithExternalLlm({
        goal: '挑出需要紧急处理的客户投诉并分类',
        items: [],
        cloudConfig: {
          includeTitle: true,
          includePrimaryText: true,
          selectedFields: [],
          maxTextChars: 400,
        },
        settings: merged,
      });
      return res.json({
        ok: true,
        engineUsed: out.engineUsed,
        latencyMs: Date.now() - start,
        note: `外部规则细化测试通过（生成 ${out.rules.length} 条规则，引擎：${merged.refinerProviderLabel || merged.refinerModel || out.engineUsed}）`,
      });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/settings/test', async (req, res) => {
    try {
      const current = db.getSettings();
      const merged = mergeProviderSettings(current, (req.body || {}) as Partial<AppSettings>);
      const adapter = createAdapter(merged);
      const result = await adapter.testConnection(resolveDecisionModel(merged));
      res.json(result);
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Workspaces ---
  app.get('/api/workspaces', (_req, res) => {
    res.json({ workspaces: db.listWorkspaces() });
  });

  app.post('/api/workspaces', (req, res) => {
    const ws = db.createWorkspace(String(req.body?.name || '新材料工作区'), String(req.body?.description || ''));
    res.status(201).json(ws);
  });

  app.get('/api/workspaces/:id', (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    return res.json({
      workspace: ws,
      rawSources: db.listRawSources(ws.id),
      items: db.listMaterialItems(ws.id),
      rules: db.listRules(ws.id),
      results: db.listDecisionResults(ws.id),
      reviews: db.listHumanReviews(ws.id),
    });
  });

  app.patch('/api/workspaces/:id', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : undefined;
    const description = typeof req.body?.description === 'string' ? req.body.description : undefined;
    const updated = db.updateWorkspace(req.params.id, {
      ...(name ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    if (!updated) return res.status(404).json({ error: '工作区不存在' });
    return res.json(updated);
  });

  app.delete('/api/workspaces/:id', (req, res) => {
    const snap = runner.getSnapshot();
    if (snap.status !== 'idle' && snap.workspaceId === req.params.id) {
      return res.status(409).json({ error: '该工作区正在执行批量任务，请先停止后再删除。' });
    }
    const ok = db.deleteWorkspace(req.params.id);
    if (!ok) return res.status(404).json({ error: '工作区不存在' });
    if (db.listWorkspaces().length === 0) {
      db.createWorkspace('默认材料工作区', '拖入文件、文件夹或粘贴任意不标准文本即可开始');
    }
    return res.json({ ok: true, workspaces: db.listWorkspaces() });
  });

  app.get('/api/workspaces/:id/raw-sources/:rawId', (req, res) => {
    const raw = db.getRawSource(req.params.id, req.params.rawId);
    if (!raw) return res.status(404).json({ error: '原始快照不存在' });
    return res.json(raw);
  });

  app.patch('/api/workspaces/:id/cloud-config', (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as Partial<CloudFieldConfig>;
    const rawMax = Number(raw.maxTextChars);
    const nextConfig: CloudFieldConfig = {
      includeTitle: typeof raw.includeTitle === 'boolean' ? raw.includeTitle : ws.cloudConfig.includeTitle,
      includePrimaryText:
        typeof raw.includePrimaryText === 'boolean' ? raw.includePrimaryText : ws.cloudConfig.includePrimaryText,
      includeAttachments:
        typeof raw.includeAttachments === 'boolean' ? raw.includeAttachments : ws.cloudConfig.includeAttachments,
      selectedFields: Array.isArray(raw.selectedFields)
        ? raw.selectedFields.filter((f): f is string => typeof f === 'string')
        : ws.cloudConfig.selectedFields,
      maxTextChars: Number.isFinite(rawMax)
        ? textLimit(Math.max(200, rawMax))
        : ws.cloudConfig.maxTextChars,
      piiRedaction:
        raw.piiRedaction && typeof raw.piiRedaction === 'object'
          ? {
              maskPhone: Boolean(raw.piiRedaction.maskPhone),
              maskEmail: Boolean(raw.piiRedaction.maskEmail),
              maskIdCard: Boolean(raw.piiRedaction.maskIdCard),
            }
          : ws.cloudConfig.piiRedaction,
    };
    const updated = db.updateWorkspace(req.params.id, {
      cloudConfig: nextConfig,
    });
    if (!updated) return res.status(404).json({ error: '工作区不存在' });
    return res.json(updated);
  });

  // --- Parse Preview & Immutable Ingest ---
  const stripPreviewBinaries = (preview: ReturnType<typeof previewParse>) => ({
    ...preview,
    items: preview.items.map((item) => ({
      ...item,
      attachments: item.attachments.map(({ base64Data: _b64, ...rest }) => rest),
    })),
  });

  app.post('/api/parse/preview', async (req, res) => {
    try {
      const files = (req.body?.files || []) as RawInputFile[];
      const splitMode = (req.body?.splitMode as SplitMode) || 'auto';
      const processed = await preprocessRawFiles(files);
      res.json(stripPreviewBinaries(previewParse(processed, splitMode)));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/local/scan-path', async (req, res) => {
    try {
      const localPath = String(req.body?.path || '').trim();
      const splitMode = (req.body?.splitMode as SplitMode) || 'auto';
      if (!localPath) return res.status(400).json({ error: '请输入本地文件或文件夹路径。' });
      const scanned = scanLocalPath(localPath);
      if (scanned.files.length === 0) {
        return res.status(400).json({ error: '该路径下未找到可支持的文本、Office、PDF 或图片文件。' });
      }
      const processed = await preprocessRawFiles(scanned.files);
      const preview = stripPreviewBinaries(previewParse(processed, splitMode));
      return res.json({
        rootPath: scanned.rootPath,
        files: processed.map(({ base64Data: _b64, ...rest }) => rest),
        skippedCount: scanned.skippedCount,
        truncated: scanned.truncated,
        preview,
      });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/workspaces/:id/ingest', async (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });

    try {
      const localPath = typeof req.body?.localPath === 'string' ? req.body.localPath.trim() : '';
      const rawFiles = localPath ? scanLocalPath(localPath).files : ((req.body?.files || []) as RawInputFile[]);
      const splitMode = (req.body?.splitMode as SplitMode) || 'auto';
      const files = await preprocessRawFiles(rawFiles);
      const preview = previewParse(files, splitMode);
      if (preview.items.length === 0) {
        return res.status(400).json({ error: '未能从输入中解析出有效材料条目。' });
      }

      // Store raw original sources immutably first!
      const rawRecords = files.map((f) =>
        db.saveRawSource({
          workspaceId: ws.id,
          kind: f.kind ?? 'file',
          name: f.name || '未命名输入',
          relativePath: f.relativePath || f.name || 'pasted-content',
          mimeType: f.mimeType || 'text/plain',
          byteSize: f.size ?? Buffer.byteLength(f.content || '', 'utf8'),
          rawContent: f.content || '',
        }),
      );

      const createdItems = db.insertMaterialItems(ws.id, rawRecords.map(record => record.id), preview.items);

      const nextSelectedFields =
        ws.cloudConfig.selectedFields.length > 0
          ? ws.cloudConfig.selectedFields
          : preview.detectedFields.slice(0, 6);

      db.updateWorkspace(ws.id, {
        detectedStructure: preview.detectedStructure,
        cloudConfig: { ...ws.cloudConfig, selectedFields: nextSelectedFields },
      });

      return res.status(201).json({
        detectedStructure: preview.detectedStructure,
        structureLabel: preview.structureLabel,
        rawSourceCount: rawRecords.length,
        insertedCount: createdItems.length,
        items: createdItems,
      });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Proactive Recommendations ---
  app.get('/api/workspaces/:id/recommendations', (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    const items = db.listMaterialItems(ws.id);
    return res.json({ recommendations: recommendActions(items, ws.detectedStructure) });
  });

  // Reject holdout material even if another tab added it after the editor opened.
  app.use(['/api/rules', '/api/workspaces/:id/rules', '/api/workspaces/:id/apply-scheme', '/api/schemes'], (req, res, next) => {
    if (req.method !== 'POST' && req.method !== 'PUT') return next();
    const guards = db.holdoutGuards();
    if (!guards.size) return next();
    const rules: DecisionRule[] = Array.isArray(req.body?.rules) ? req.body.rules : [req.body];
    if (guards.has(req.body?.sourceItemId) || rules.some(r => Array.isArray(r?.examples) && conflicts(guards, r.examples))) {
      return res.status(409).json({ error: reservedMessage });
    }
    next();
  });

  const validateRuleFields = (
    rule: Partial<DecisionRule>,
    requireComplete: boolean,
  ): string | null => {
    if (requireComplete || rule.questionType !== undefined) {
      if (rule.questionType !== 'noul' && rule.questionType !== 'choice' && rule.questionType !== 'score') {
        return '请选择有效的判断类型（是非 / 分类 / 评分）。';
      }
    }
    if (requireComplete || rule.instructions !== undefined) {
      if (typeof rule.instructions !== 'string' || !rule.instructions.trim()) {
        return '判断说明（instructions）不能为空。';
      }
    }
    if (rule.noulThreshold !== undefined) {
      if (typeof rule.noulThreshold !== 'number' || !Number.isFinite(rule.noulThreshold) || rule.noulThreshold < 0 || rule.noulThreshold > 1) {
        return '是非判断阈值须为 0 至 1 之间的数字。';
      }
    }
    if (rule.questionType === 'choice' || (rule.choiceCriteria !== undefined && rule.questionType !== 'noul' && rule.questionType !== 'score')) {
      const cc = rule.choiceCriteria;
      const isPlainObj = Boolean(cc && typeof cc === 'object' && !Array.isArray(cc));
      const entries = isPlainObj ? Object.entries(cc as Record<string, unknown>).filter(([k]) => k.trim().length > 0) : [];
      if (entries.length < 2) {
        return `分类规则「${rule.name || '未命名'}」至少需要 2 个有效选项。`;
      }
    }
    if (rule.questionType === 'score' || (rule.scoreCriteria !== undefined && rule.questionType !== 'noul' && rule.questionType !== 'choice')) {
      if (rule.scoreCriteria !== undefined) {
        const levels = Array.isArray(rule.scoreCriteria) ? rule.scoreCriteria.map((s) => String(s).trim()).filter(Boolean) : [];
        if (levels.length < 2) {
          return `评分规则「${rule.name || '未命名'}」至少需要 2 个评分等级。`;
        }
      }
    }
    return null;
  };

  // --- Rules ---
  app.post('/api/workspaces/:id/rules', (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    const body = (req.body || {}) as Omit<DecisionRule, 'id' | 'workspaceId' | 'version' | 'createdAt' | 'updatedAt'>;
    const issue = validateRuleFields(body, true);
    if (issue) return res.status(400).json({ error: issue });
    const rule = db.createRule(ws.id, body);
    return res.status(201).json(rule);
  });

  app.put('/api/rules/:ruleId', (req, res) => {
    const issue = validateRuleFields((req.body || {}) as Partial<DecisionRule>, false);
    if (issue) return res.status(400).json({ error: issue });
    const updated = db.updateRule(req.params.ruleId, req.body);
    if (!updated) return res.status(404).json({ error: '规则不存在' });
    return res.json(updated);
  });

  app.post('/api/workspaces/:id/synthesize-rules', async (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    const goal = String(req.body?.goal || '').trim();
    if (!goal) return res.status(400).json({ error: '请先输入你的处理目标描述。' });

    const settings = db.getSettings();
    const items = db.listMaterialItems(ws.id);
    let out;

    if (settings.refinerMode === 'openai_compat' || settings.refinerMode === 'gemini_generate') {
      try {
        out = await refineRulesWithExternalLlm({
          goal,
          items,
          cloudConfig: ws.cloudConfig,
          settings,
        });
      } catch (err) {
        const adapter = createAdapter(settings);
        const fallback = await synthesizeRulesWithD2({
          goal,
          adapter,
          model: resolveDecisionModel(settings),
          isRealD2: hasRealDecisionEngine(settings),
        });
        const externalFailure = err instanceof Error ? err.message : String(err);
        out = {
          ...fallback,
          localSummary: fallback.localSummary ? { ...fallback.localSummary, externalFailure } : undefined,
          externalFailure,
          summary: `${fallback.summary}（外部细化失败：${externalFailure}，已自动回退）`,
        };
      }
    } else {
      const adapter = createAdapter(settings);
      out = await synthesizeRulesWithD2({
        goal,
        adapter,
        model: resolveDecisionModel(settings),
        isRealD2: hasRealDecisionEngine(settings),
      });
    }

    const applyNow = Boolean(req.body?.applyNow);
    if (applyNow && out.rules.length > 0) {
      const created = out.rules.map((r) => db.createRule(ws.id, r));
      return res.status(201).json({
        summary: out.summary,
        localSummary: out.localSummary,
        externalFailure: out.externalFailure,
        engineUsed: out.engineUsed,
        domainScene: out.domainScene,
        needsCustomCategories: out.needsCustomCategories,
        rules: created,
      });
    }
    return res.json(out);
  });

  app.post('/api/rules/:ruleId/examples', (req, res) => {
    const allWorkspaces = db.listWorkspaces();
    let targetRule = null;
    for (const w of allWorkspaces) {
      const found = db.listRules(w.id).find((r) => r.id === req.params.ruleId);
      if (found) {
        targetRule = found;
        break;
      }
    }
    if (!targetRule) return res.status(404).json({ error: '规则不存在' });
    const polarity: 'positive' | 'negative' = req.body?.polarity === 'negative' ? 'negative' : 'positive';
    const text = String(req.body?.text || '').trim().slice(0, 400);
    const note = String(req.body?.note || '').trim();
    if (!text) return res.status(400).json({ error: '示范文本不能为空' });
    if (conflicts(db.holdoutGuards(), [{ id: '', polarity, text }])) return res.status(409).json({ error: reservedMessage });
    const nextExamples = [
      ...targetRule.examples,
      { id: `ex_${Date.now().toString(36)}`, polarity, text, sourceItemId: req.body?.sourceItemId, ...(note ? { note } : {}) },
    ];
    const updated = db.updateRule(targetRule.id, { examples: nextExamples });
    return res.json(updated);
  });

  app.post('/api/workspaces/:id/reviews/bulk-approve', (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    const minConfidence = Number(req.body?.minConfidence ?? db.getSettings().lowConfidenceThreshold ?? 0.75);
    const results = db.listDecisionResults(ws.id);
    const existingReviews = new Set(db.listHumanReviews(ws.id).map((r) => `${r.itemId}:${r.ruleId}`));
    const scope = Array.isArray(req.body.itemIds) ? new Set(req.body.itemIds) : null;
    const versions = new Map(db.listRules(ws.id).map(rule => [rule.id, rule.version]));
    let approvedCount = 0;
    for (const r of results) {
      const key = `${r.itemId}:${r.ruleId}`;
      if ((scope && !scope.has(r.itemId)) || versions.get(r.ruleId) !== r.ruleVersion) continue;
      if (!existingReviews.has(key) && r.confidence >= minConfidence) {
        db.saveHumanReview({
          workspaceId: ws.id,
          itemId: r.itemId,
          ruleId: r.ruleId,
          overrideVerdict: r.verdictLabel,
          status: 'approved',
          automatic: true,
          note: `高置信度批量确认 (≥${Math.round(minConfidence * 100)}%)`,
        });
        approvedCount += 1;
      }
    }
    return res.json({ approvedCount });
  });

  app.delete('/api/rules/:ruleId', (req, res) => {
    db.deleteRule(req.params.ruleId);
    return res.json({ ok: true });
  });

  app.post('/api/workspaces/:id/apply-scheme', (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    if (db.isCandidateInput(req.body?.id, req.body?.rules)) return res.status(409).json({ error: '候选版本尚未上线。' });
    const scheme = req.body as Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>;
    if (!Array.isArray(scheme.rules) || scheme.rules.length === 0) {
      return res.status(400).json({ error: '方案中未包含有效规则。' });
    }
    for (const rule of scheme.rules) {
      const issue = validateRuleFields(rule, true);
      if (issue) return res.status(400).json({ error: issue });
    }
    const replaceExisting = Boolean(req.body?.replaceExisting);
    if (replaceExisting) {
      for (const existing of db.listRules(ws.id)) {
        db.deleteRule(existing.id);
      }
    }
    const templateId = req.body.id;
    const version = db.sourceVersion(templateId, scheme.rules, req.body.updatedAt);
    const createdRules = (scheme.rules || []).map(r => db.createRule(ws.id, r,
      typeof templateId === 'string' ? { id: templateId, key: r.key, version } : undefined));
    if (Array.isArray(scheme.selectedFields) && scheme.selectedFields.length > 0) {
      db.updateWorkspace(ws.id, {
        cloudConfig: { ...ws.cloudConfig, selectedFields: scheme.selectedFields },
      });
    }
    return res.status(201).json({ rules: createdRules });
  });

  // --- Cloud Payload Transparency Preview ---
  app.get('/api/workspaces/:id/payload-preview', (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    const items = db.listMaterialItems(ws.id);
    if (items.length === 0) return res.json({ preview: null });
    const itemId = String(req.query.itemId || '');
    const target = items.find((i) => i.id === itemId) || items[0];
    const rules = db.listRules(ws.id, true);
    const settings = db.getSettings();
    const preview = previewCloudPayload({
      item: target,
      config: ws.cloudConfig,
      model: resolveDecisionModel(settings),
      adapterMode: settings.adapterMode,
      questionCount: rules.length,
    });
    return res.json({ preview });
  });

  // --- Trial Run & Batch Execution ---
  app.post(['/api/workspaces/:id/trial', '/api/workspaces/:id/batch/start'], (req, res, next) => {
    if (req.body?.adapterMode !== undefined && req.body.adapterMode !== db.getSettings().adapterMode) {
      return res.status(409).json({ error: '判断引擎已切换，请刷新后重新确认。' });
    }
    next();
  });

  app.post('/api/workspaces/:id/trial', async (req, res) => {
    try {
      const itemIds = Array.isArray(req.body?.itemIds) ? (req.body.itemIds as string[]) : undefined;
      const sampleSize = Number(req.body?.sampleSize || 4);
      const out = await runner.runTrial(req.params.id, itemIds, sampleSize);
      return res.json(out);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/workspaces/:id/batch/start', (req, res) => {
    const mode = (req.body?.mode || 'incremental') as 'incremental' | 'force' | 'retry_failed';
    const started = runner.startBatch(req.params.id, mode);
    if (!started) return res.status(409).json({ error: '当前已有运行中的批量任务' });
    return res.json({ ok: true, state: runner.getSnapshot() });
  });

  app.post('/api/batch/pause', (_req, res) => {
    res.json({ ok: runner.pause(), state: runner.getSnapshot() });
  });

  app.post('/api/batch/resume', (_req, res) => {
    res.json({ ok: runner.resume(), state: runner.getSnapshot() });
  });

  app.post('/api/batch/stop', (_req, res) => {
    res.json({ ok: runner.stop(), state: runner.getSnapshot() });
  });

  app.get('/api/batch/status', (_req, res) => {
    res.json(runner.getSnapshot());
  });

  app.get('/api/batch/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('state', runner.getSnapshot());
    const unsub = runner.subscribe(send);
    req.on('close', () => unsub());
  });

  // --- Human Review ---
  app.post('/api/workspaces/:id/reviews', (req, res) => {
    const ws = db.getWorkspace(req.params.id);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    const rev = db.saveHumanReview({
      workspaceId: ws.id,
      itemId: String(req.body.itemId),
      ruleId: String(req.body.ruleId),
      overrideVerdict: String(req.body.overrideVerdict || ''),
      status: req.body.status || 'approved',
      note: String(req.body.note || ''),
    });
    return res.json(rev);
  });

  // --- Export ---
  const sendWorkspaceExport = (
    workspaceId: string,
    formatRaw: string,
    filterIds: Set<string> | null,
    res: express.Response,
    locale: Locale = "zh-CN",
  ) => {
    const ws = db.getWorkspace(workspaceId);
    if (!ws) return res.status(404).json({ error: '工作区不存在' });
    const format = formatRaw.toLowerCase();

    const allItems = db.listMaterialItems(ws.id);
    const items = filterIds ? allItems.filter((it) => filterIds.has(it.id)) : allItems;
    const allowedIds = new Set(items.map((it) => it.id));
    const bundle = {
      items,
      rules: db.listRules(ws.id),
      results: db.listDecisionResults(ws.id).filter((r) => allowedIds.has(r.itemId)),
      reviews: db.listHumanReviews(ws.id).filter((r) => allowedIds.has(r.itemId)),
    };
    // Keep readable Unicode filenames; remove control/Windows-unsafe characters, not whole scripts.
    const safeName = ws.name.replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/gu, '_')
      .trim().replace(/[. ]+$/u, '') || 'rubric-desk';
    const encodedName = encodeURIComponent(safeName).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    const setAttachment = (ext: string) => {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="rubric-desk.${ext}"; filename*=UTF-8''${encodedName}.${ext}`,
      );
    };

    if (format === 'xlsx' || format === 'excel') {
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      setAttachment('xlsx');
      return res.send(exportAsXlsx(bundle, locale));
    }
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      setAttachment('json');
      return res.send(exportAsJson(bundle));
    }
    if (format === 'md' || format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      setAttachment('md');
      return res.send(exportAsMarkdown(bundle, ws.name, locale));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    setAttachment('csv');
    return res.send(exportAsCsv(bundle, locale));
  };

  app.get('/api/workspaces/:id/export', (req, res) => {
    const format = String(req.query.format || 'csv');
    const itemIdsParam = String(req.query.itemIds || '').trim();
    const filterIds = req.query.itemIds !== undefined
      ? new Set(itemIdsParam.split(',').map((s) => s.trim()).filter(Boolean))
      : null;
    return sendWorkspaceExport(req.params.id, format, filterIds, res, matchLocale(req.query.locale) ?? "zh-CN");
  });

  app.post('/api/workspaces/:id/export', (req, res) => {
    const format = String(req.body?.format || 'csv');
    const filterIds = Array.isArray(req.body?.itemIds)
      ? new Set((req.body.itemIds as unknown[]).map((s) => String(s).trim()).filter(Boolean))
      : null;
    return sendWorkspaceExport(req.params.id, format, filterIds, res, matchLocale(req.body?.locale) ?? "zh-CN");
  });

  // --- Reusable Schemes ---
  app.put('/api/daily-reviews', (req, res) => {
    const limit = req.body?.limit;
    if (!Number.isSafeInteger(limit) || limit < 1) return res.status(400).json({ error: '每日复核数量须为正整数。' });
    db.saveDailyReviews({ ...db.dailyReviews(), limit });
    res.json({ limit });
  });

  app.get('/api/template-stats', (req, res) => {
    const id = typeof req.query.analysis === 'string' ? req.query.analysis : undefined;
    const stats = templateStats(db, id);
    const candidates: DailyCandidate[] = [];
    const daily = req.query.daily === '1';
    for (const [templateId, { monitor }] of Object.entries(stats)) {
      if (monitor && monitor.head > monitor.versions[0].number) {
        monitor.validationProgress = validationProgress(db, templateId, monitor.head, daily ? ranked => {
          for (const { id: item, rows, createdAt } of ranked) {
            candidates.push({ templateId, target: monitor.head, item, createdAt,
              questions: rows.map(({ row }) => ({ key: row.key, id: row.result.id })) });
          }
        } : undefined);
      }
    }
    res.set('Cache-Control', 'no-store').json(daily ? { stats, daily: dailyReviews(db, stats, candidates) } : stats);
  });

  app.put('/api/schemes/:id/warning', (req, res) => {
    const minimum = req.body?.minimum;
    if (!Number.isFinite(minimum) || minimum < 0 || minimum > 100) {
      return res.status(400).json({ error: '预警门槛须为 0 至 100 之间的百分数。' });
    }
    if (!db.versionHead(req.params.id)) return res.status(404).json({ error: '模板不存在。' });
    const { minSamples = db.warningSamples(req.params.id) } = req.body;
    if (!Number.isSafeInteger(minSamples) || minSamples < 1) {
      return res.status(400).json({ error: '最低复核样本量须为正整数。' });
    }
    const { decline = db.declineSettings(req.params.id) } = req.body;
    if (!Number.isFinite(decline?.points) || decline.points <= 0 || decline.points > 100 ||
        !Number.isInteger(decline.minSamples) || decline.minSamples < 1 || decline.minSamples > 100) {
      return res.status(400).json({ error: '下滑幅度须大于 0 且不超过 100 个百分点，每组最低样本量须为 1 至 100 的整数。' });
    }
    db.setWarningThreshold(req.params.id, minimum, minSamples, decline);
    return res.json({ minimum, minSamples, decline: db.declineSettings(req.params.id) });
  });

  app.get('/api/schemes', (_req, res) => {
    res.json({ schemes: db.listSchemes() });
  });

  function reviewedVersions(id: string) {
    const versions = db.listVersions(id);
    const settings = db.getSettings();
    const sets = db.listHoldouts().filter(s => s.templateId === id && s.purpose === 'validation');
    for (const version of versions) {
      const review = version.review;
      if (!review || review.published) continue;
      if (version === versions[0] && review.size && review.before === undefined) {
        review.before = db.versionReview(id, version.number)?.before;
      }
      if (version !== versions[0]) review.blocked = '已有更新版本';
      else if (!review.sets.length) review.blocked = '无独立验证集';
      else if (!review.size || review.correct === undefined) review.blocked = '验证未完成';
      else if (sets.length !== review.sets.length || sets.some(s => !review.sets.includes(s.id))) {
        review.blocked = '验证集已变化或不兼容，请重新优化';
      } else if (review.mode !== settings.adapterMode || review.model !== resolveDecisionModel(settings)) {
        review.blocked = '当前引擎或模型与验收时不一致';
      } else if (conflicts(db.holdoutGuards(), db.versionSnapshot(id, version.number)!.rules.flatMap(r => r.examples))) {
        review.blocked = '示例与留出材料重合';
      } else review.blocked = releaseIssue(review) || undefined;
    }
    return versions;
  }

  app.post('/api/schemes/:id/versions/:number/publish', (req, res) => {
    const { id } = req.params;
    const number = Number(req.params.number);
    const review = reviewedVersions(id).find(v => v.number === number)?.review;
    if (req.body?.confirmed !== true || !review || review.published || review.blocked || !db.publishCandidate(id, number)) {
      return res.status(409).json({ error: review?.blocked ?? '无法上线，请刷新后检查审核状态。' });
    }
    return res.json({ number });
  });

  app.get('/api/schemes/:id/versions', (req, res) => {
    const versions = reviewedVersions(req.params.id);
    if (!versions.length) return res.status(404).json({ error: '模板不存在或已删除。' });
    return res.set('Cache-Control', 'no-store').json(versions);
  });

  app.get('/api/schemes/:id/versions/:number', (req, res) => {
    const detail = db.versionDetail(req.params.id, Number(req.params.number));
    if (!detail) return res.status(404).json({ error: '找不到该版本。' });
    return res.set('Cache-Control', 'no-store').json(detail);
  });

  app.post('/api/schemes/:id/versions/:number/restore', (req, res) => {
    const { id } = req.params;
    const number = Number(req.params.number);
    const current = db.listSchemes().find(t => t.id === id);
    const detail = db.versionDetail(id, number);
    if (!current || !detail) return res.status(404).json({ error: '找不到该模板版本。' });
    const head = db.versionHead(id);
    if (req.body?.rollbackFrom !== undefined) {
      const [active, previous] = db.listVersions(id).filter(v => !v.review || v.review.published);
      if (active?.number !== req.body.rollbackFrom || previous?.number !== number) {
        return res.status(409).json({ error: '正式版本已变化，请刷新后再回退。' });
      }
    }
    const review = db.versionReview(id, number);
    if (review && !review.published) return res.status(409).json({ error: '候选版本须通过上线审核。' });
    if (head !== req.body?.head || head === number) {
      return res.status(409).json({ error: '当前版本已变化，请重新打开版本历史。' });
    }
    if (conflicts(db.holdoutGuards(), detail.template.rules.flatMap(r => r.examples))) {
      return res.status(409).json({ error: '历史示例与现有独立测试集重合，已保留当前模板。' });
    }
    return res.json(db.saveScheme(detail.template, current, (req.body?.rollbackFrom ? '监控回退至 V' : '恢复自 V') + number));
  });

  app.post('/api/schemes', (req, res) => {
    if (db.isCandidateInput(req.body?.editId, req.body?.rules)) return res.status(409).json({ error: '候选版本须通过上线审核。' });
    const previous = req.body?.editId ? db.listSchemes().find(s => s.id === req.body.editId) : undefined;
    if (req.body?.editId && !previous) return res.status(404).json({ error: '模板已删除' });
    if (previous && req.body.updatedAt && previous.updatedAt !== req.body.updatedAt) {
      return res.status(409).json({ error: '模板已更新，请刷新后重试。' });
    }
    const rules = Array.isArray(req.body?.rules) ? req.body.rules : [];
    if (rules.length === 0) {
      return res.status(400).json({ error: '模板至少需要包含 1 条有效规则。' });
    }
    for (const rule of rules) {
      const issue = validateRuleFields((rule || {}) as Partial<DecisionRule>, true);
      if (issue) return res.status(400).json({ error: issue });
    }
    const scheme = db.saveScheme({
      name: String(req.body?.name || '未命名方案'),
      description: String(req.body?.description || ''),
      category: String(req.body?.category || '通用'),
      selectedFields: Array.isArray(req.body?.selectedFields) ? req.body.selectedFields : [],
      rules,
    }, previous);
    res.status(201).json(scheme);
  });

  app.delete('/api/schemes/:id', (req, res) => {
    db.deleteScheme(req.params.id);
    res.json({ ok: true });
  });

  // Ensure API routes always return structured JSON errors instead of Express HTML stack traces.
  app.use('/api', (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status =
      err && typeof err === 'object' && 'status' in err && typeof (err as { status: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message = err instanceof Error ? err.message : '服务端处理失败，请重试。';
    if (!res.headersSent) {
      res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
    }
  });

  // Serve built frontend if dist/ exists
  const distDir = process.env.RUBRIC_DESK_DIST_DIR || process.env.DECISION_DESK_DIST_DIR || path.resolve(process.cwd(), 'dist');
  if (fs.existsSync(distDir)) {
    // The packaged Tauri window navigates to this loopback HTTP origin, so
    // the shell's bundled-asset CSP alone cannot protect its real page.
    app.use((_req, res, next) => {
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      next();
    });
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return { app, db, runner };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('server', 'index.ts')) ||
  process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('server', 'index.js'));

if (isDirectRun) {
  const PORT = Number(process.env.PORT || 3052);
  createApp().then(({ app, db }) => {
    const server = app.listen(PORT, '127.0.0.1', () => {
      const address = server.address();
      console.log(`RubricDesk server listening on 127.0.0.1:${typeof address === 'object' && address ? address.port : PORT}`);
    });
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        db.flush();
      } catch {
        // ignore flush error during exit
      }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    if (process.env.RUBRIC_DESK_PARENT_STDIN === '1' || process.env.DECISION_DESK_PARENT_STDIN === '1') {
      process.stdin.resume();
      process.stdin.once('end', shutdown);
      process.stdin.once('close', shutdown);
    }
  });
}
