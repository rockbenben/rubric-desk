import crypto from 'node:crypto';
import type { AppSettings, CloudFieldConfig, MaterialItem } from '../../shared/types.js';
import type { CompiledQuestion, DecisionModelAdapter } from '../adapters/base.js';
import { DECISIONS_API_ENDPOINT, resolveModelId } from '../adapters/geminiDecision.js';
import { buildCloudPayload } from '../engine/payloadBuilder.js';
import { findProviderPreset, inferProviderPresetKey } from '../../shared/providerPresets.js';
import {
  PROVIDER_CATALOG,
  findCatalogProviderByEndpoint,
  findCatalogThinkingPolicy,
  findProvider,
} from '../../shared/providerCatalog.generated.js';
import { synthesizeRulesFromGoal, type DraftRule } from './goalParser.js';
import type { LocalRuleSummary } from '../../shared/i18n-core.js';

export interface SynthesizeResult {
  summary: string;
  localSummary?: LocalRuleSummary;
  externalFailure?: string;
  engineUsed: 'd2_meta' | 'local_heuristic' | 'openai_compat' | 'gemini_generate';
  domainScene?: string;
  needsCustomCategories: boolean;
  rules: DraftRule[];
}

const DOMAIN_CATEGORY_PRESETS: Record<string, Record<string, string>> = {
  feedback_ticket: {
    bug_or_defect: '产品故障、报错、质量缺陷或无法正常使用',
    refund_or_billing: '退款、赔付、重复扣款或账单争议',
    feature_or_advice: '功能建议、体验改进或新需求',
    inquiry_or_other: '常规使用咨询、表扬或其他留言',
  },
  chat_summary: {
    action_item: '包含明确待办、指派任务或截止时间',
    decision_or_conclusion: '明确的结论、拍板或同步结果',
    risk_or_blocker: '阻塞项、风险预警或需要协调的问题',
    chitchat_or_other: '日常闲聊、寒暄或无实质动作的发言',
  },
  doc_review: {
    core_formal: '核心正式文档、合同、规范或最终方案',
    draft_or_note: '草稿、零散笔记或过程记录',
    reference_material: '参考资料、附件或背景说明',
    archive_or_other: '过期文档、冗余副本或其他材料',
  },
  content_moderation: {
    high_risk: '明显违规、敏感、侵权或高风险内容',
    needs_review: '边界模糊、存疑或需人工复核的内容',
    normal_safe: '正常合规内容',
  },
};

const D2_META_QUESTIONS: Record<string, CompiledQuestion> = {
  wants_filter: {
    type: 'noul',
    instructions: '判断用户的处理目标是否包含「筛选/挑出/识别是否符合某条件」（是非判断）。',
    criteria: {
      true_description: '用户希望找出、筛出、识别、过滤或判断材料是否满足某种条件或风险。',
      false_description: '用户只要求分类或打分，没有明确的是非筛选需求。',
    },
  },
  wants_classify: {
    type: 'noul',
    instructions: '判断用户的处理目标是否包含「把材料分成多个类别/归类/打标签/分组」。',
    criteria: {
      true_description: '用户希望把材料归入不同类别、标签、主题或路由到不同处理方向。',
      false_description: '用户没有要求分类。',
    },
  },
  wants_score: {
    type: 'noul',
    instructions: '判断用户的处理目标是否包含「打分/评分/排优先级/评估紧急度或质量程度」。',
    criteria: {
      true_description: '用户希望量化评估材料的重要度、紧急度、满意度、严重程度或质量分数。',
      false_description: '用户没有要求评分或分级排序。',
    },
  },
  domain_scene: {
    type: 'choice',
    instructions: '判断用户的处理目标最贴合以下哪类常见业务场景。',
    criteria: {
      feedback_ticket: '用户反馈、客诉、工单、评价或售后问题处理',
      chat_summary: '群聊记录、会议纪要、沟通记录提炼待办与风险',
      doc_review: '文档整理、资料归档、合同/方案/笔记审阅',
      content_moderation: '内容安全、合规审核、风险/垃圾信息识别',
      general: '其他通用或自定义场景',
    },
  },
};

function extractExplicitCategories(goal: string): Record<string, string> | null {
  const m = goal.match(
    /(?:分为|分成|按|归类为|类别(?:包括|有|为)?)([\u4e00-\u9fa5A-Za-z0-9]{1,12}(?:[、,，/或]|还是)[\u4e00-\u9fa5A-Za-z0-9]{1,12}(?:(?:[、,，/或]|还是)[\u4e00-\u9fa5A-Za-z0-9]{1,12}){0,5})/,
  );
  if (!m) return null;
  const parts = m[1]
    .split(/[、,，/]|还是|或/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 1 && s.length <= 16);
  const uniq = Array.from(new Set(parts));
  if (uniq.length < 2) return null;
  const out: Record<string, string> = {};
  uniq.forEach((label) => {
    out[label] = `${label}相关内容`;
  });
  if (!uniq.some((u) => /其他|其它|other/i.test(u))) {
    out['其他'] = '不属于以上类别的其他内容';
  }
  return out;
}

export async function synthesizeRulesWithD2(params: {
  goal: string;
  adapter: DecisionModelAdapter;
  model: AppSettings['model'];
  isRealD2: boolean;
}): Promise<SynthesizeResult> {
  const goal = params.goal.trim();
  const explicitCats = extractExplicitCategories(goal);

  if (!params.isRealD2) {
    const local = synthesizeRulesFromGoal(goal);
    const hasGenericChoice = local.rules.some(
      (r) => r.questionType === 'choice' && r.choiceCriteria && 'primary_target' in r.choiceCriteria,
    );
    return {
      summary: local.summary,
      localSummary: { d2Unavailable: false },
      engineUsed: 'local_heuristic',
      needsCustomCategories: hasGenericChoice,
      rules: local.rules,
    };
  }

  try {
    const res = await params.adapter.evaluate({
      model: resolveModelId(params.model),
      input: `用户处理目标：${goal}`,
      questions: D2_META_QUESTIONS,
    });

    const wantsFilter = (res.answers.wants_filter?.noul ?? 0) >= 0.5;
    const wantsClassify = (res.answers.wants_classify?.noul ?? 0) >= 0.5;
    const wantsScore = (res.answers.wants_score?.noul ?? 0) >= 0.5;
    const domainScene = String(res.answers.domain_scene?.choice || 'general');

    const rules: DraftRule[] = [];
    const slug = Date.now().toString(36).slice(-4);
    let needsCustomCategories = false;

    if (wantsFilter || (!wantsClassify && !wantsScore)) {
      rules.push({
        key: `d2_filter_${slug}`,
        name: '是否符合目标条件',
        questionType: 'noul',
        instructions: `根据用户要求判断这条材料是否符合目标：「${goal}」`,
        noulCriteria: {
          true_description: `明确符合用户的筛选或识别要求（${goal.slice(0, 80)}）。`,
          false_description: '与目标无关，或仅边缘提及、不满足核心条件。',
        },
        noulThreshold: 0.55,
        examples: [],
        enabled: true,
      });
    }

    if (wantsClassify) {
      let choiceCriteria: Record<string, string>;
      if (explicitCats) {
        choiceCriteria = explicitCats;
      } else if (DOMAIN_CATEGORY_PRESETS[domainScene]) {
        choiceCriteria = { ...DOMAIN_CATEGORY_PRESETS[domainScene] };
        needsCustomCategories = true;
      } else {
        choiceCriteria = {
          核心目标: '直接命中用户最关注的核心内容',
          需跟进处理: '需要后续回复、核实或采取行动的内容',
          参考信息: '有参考价值但无需立即处理的辅助信息',
          其他: '其他常规或无关内容',
        };
        needsCustomCategories = true;
      }

      rules.push({
        key: `d2_cat_${slug}`,
        name: '智能归类',
        questionType: 'choice',
        instructions: `结合用户需求「${goal}」，为这条材料选择最合适的分类。`,
        choiceCriteria,
        examples: [],
        enabled: true,
      });
    }

    if (wantsScore) {
      rules.push({
        key: `d2_score_${slug}`,
        name: '综合程度评分',
        questionType: 'score',
        instructions: `按照用户要求「${goal}」，评估这条材料的重要度/紧急度/符合程度（0 到 3 分）。`,
        scoreCriteria: [
          '0 - 最低：基本无关或无需处理',
          '1 - 较低：轻度相关，可延后查看',
          '2 - 较高：明确符合关注点，建议优先处理',
          '3 - 最高：高度符合或非常紧急，应立即处理',
        ],
        examples: [],
        enabled: true,
      });
    }

    const typesDesc = rules
      .map((r) => (r.questionType === 'noul' ? '是非判断' : r.questionType === 'choice' ? '单选分类' : '量表评分'))
      .join(' + ');

    return {
      summary: `已通过 Gemini Decision 2 元意图路由拆解为 ${rules.length} 条规则（${typesDesc}，识别场景：${domainScene}）。`,
      engineUsed: 'd2_meta',
      domainScene,
      needsCustomCategories,
      rules,
    };
  } catch {
    const local = synthesizeRulesFromGoal(goal);
    const hasGenericChoice = local.rules.some(
      (r) => r.questionType === 'choice' && r.choiceCriteria && 'primary_target' in r.choiceCriteria,
    );
    return {
      summary: `${local.summary}（D2 元路由暂不可用，已回退本地拆解）`,
      localSummary: { d2Unavailable: true },
      engineUsed: 'local_heuristic',
      needsCustomCategories: hasGenericChoice,
      rules: local.rules,
    };
  }
}

export function buildRedactedSampleSnippets(
  items: MaterialItem[],
  cloudConfig: CloudFieldConfig,
  limit = 3,
): string[] {
  return items.slice(0, limit).map((item, idx) => {
    const built = buildCloudPayload(item, {
      ...cloudConfig,
      includeAttachments: false,
      maxTextChars: Math.min(cloudConfig.maxTextChars || 600, 500),
    });
    return `【样本 ${idx + 1}】${built.payloadText.slice(0, 400)}`;
  });
}

function buildRefinerPrompt(goal: string, samples: string[]): { system: string; user: string } {
  const system = `你是 RubricDesk 的规则设计师。你的唯一任务是把用户的自然语言目标，结合最多 3 条脱敏材料样本，转换为严格符合 Gemini Decision 2 规范的 JSON 规则数组。
只输出纯 JSON（不要 markdown 代码块或额外解释），格式如下：
{
  "summary": "一句中文说明拆解思路",
  "rules": [
    {
      "key": "ascii_snake_key",
      "name": "中文规则名称",
      "questionType": "noul | choice | score",
      "instructions": "给 Gemini Decision 2 的清晰中文判断指令",
      "noulCriteria": { "true_description": "...", "false_description": "..." },
      "noulThreshold": 0.55,
      "choiceCriteria": { "类别名1": "定义1", "类别名2": "定义2" },
      "scoreCriteria": ["0 - ...", "1 - ...", "2 - ...", "3 - ..."]
    }
  ]
}
约束：
1. 规则数量控制在 1~4 条，每条只填对应 questionType 的 criteria 字段。
2. choiceCriteria 至少 2 个选项，键名用简洁中文或英文，尽量贴合样本实际业务。
3. key 仅包含字母、数字、下划线或短横线。`;

  const user = `用户处理目标：\n${goal}\n\n${
    samples.length > 0 ? `材料样本（已本地脱敏）：\n${samples.join('\n\n')}` : '（当前尚无导入样本）'
  }`;
  return { system, user };
}

function sanitizeDraftRules(rawRules: unknown): DraftRule[] {
  if (!Array.isArray(rawRules)) return [];
  const slug = Date.now().toString(36).slice(-4);
  const out: DraftRule[] = [];

  rawRules.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const r = entry as Record<string, unknown>;
    const qt = r.questionType === 'choice' || r.questionType === 'score' ? r.questionType : 'noul';
    const rawKey = String(r.key || `rule_${idx + 1}_${slug}`)
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .slice(0, 48);
    const name = String(r.name || `规则 ${idx + 1}`).trim();
    const instructions = String(r.instructions || `判断材料是否符合「${name}」`).trim();

    if (qt === 'noul') {
      const nc = (r.noulCriteria || {}) as Record<string, unknown>;
      const rawThreshold = typeof r.noulThreshold === 'number' && Number.isFinite(r.noulThreshold) ? r.noulThreshold : 0.55;
      const noulThreshold = rawThreshold >= 0 && rawThreshold <= 1 ? rawThreshold : 0.55;
      out.push({
        key: rawKey || `noul_${idx + 1}_${slug}`,
        name,
        questionType: 'noul',
        instructions,
        noulCriteria: {
          true_description: String(nc.true_description || '明确符合该条件。'),
          false_description: String(nc.false_description || '不符合或未提及该条件。'),
        },
        noulThreshold,
        examples: [],
        enabled: true,
      });
    } else if (qt === 'choice') {
      const cc = (r.choiceCriteria || {}) as Record<string, unknown>;
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(cc)) {
        if (k.trim()) cleaned[k.trim()] = String(v ?? '').trim() || k.trim();
      }
      if (Object.keys(cleaned).length >= 2) {
        out.push({
          key: rawKey || `choice_${idx + 1}_${slug}`,
          name,
          questionType: 'choice',
          instructions,
          choiceCriteria: cleaned,
          examples: [],
          enabled: true,
        });
      }
    } else {
      const sc = Array.isArray(r.scoreCriteria)
        ? r.scoreCriteria.map((x) => String(x).trim()).filter(Boolean)
        : [];
      out.push({
        key: rawKey || `score_${idx + 1}_${slug}`,
        name,
        questionType: 'score',
        instructions,
        scoreCriteria:
          sc.length >= 2 ? sc : ['0 - 最低', '1 - 较低', '2 - 较高', '3 - 最高'],
        examples: [],
        enabled: true,
      });
    }
  });

  return out;
}

function parseJsonFromLlmText(text: string): { summary?: string; rules?: unknown[] } {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('模型未返回有效 JSON 规则结构');
  }
  return JSON.parse(candidate.slice(start, end + 1)) as { summary?: string; rules?: unknown[] };
}

export function completeOpenAICompatEndpoint(rawUrl: string): string {
  const cleaned = rawUrl.trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  if (/\/chat\/completions$/i.test(cleaned)) return cleaned;
  for (const provider of PROVIDER_CATALOG) {
    if (provider.protocol !== 'openai') continue;
    const allEndpoints = [...provider.endpoints, ...(provider.compatibilityEndpoints ?? [])];
    const endpoint = allEndpoints.find((e) => e.baseUrl === cleaned && e.url.endsWith('/chat/completions'));
    if (endpoint) return endpoint.url;
  }
  if (/\/v1$/i.test(cleaned) || /\/compatible-mode\/v1$/i.test(cleaned)) {
    return `${cleaned}/chat/completions`;
  }
  return `${cleaned}/v1/chat/completions`;
}

export function shouldOmitTemperature(
  protocol: 'openai' | 'gemini',
  endpoint: string,
  model: string,
): boolean {
  const trimmedModel = model.trim();
  if (!trimmedModel) return false;
  if (protocol === 'gemini') {
    const provider = findProvider('gemini');
    return findCatalogThinkingPolicy(provider, trimmedModel)?.fixedTemperature === true;
  }
  const provider = findCatalogProviderByEndpoint(endpoint, 'openai');
  return findCatalogThinkingPolicy(provider, trimmedModel, endpoint)?.fixedTemperature === true;
}

export function isUnsupportedTemperatureError(errorPayload: unknown, errorMessage: string): boolean {
  if (errorPayload && typeof errorPayload === 'object') {
    const err = errorPayload as { param?: unknown };
    if (typeof err.param === 'string' && err.param.toLowerCase() === 'temperature') {
      return true;
    }
  }
  const msg = errorMessage || '';
  return (
    /\btemperature\b/i.test(msg) &&
    /(unsupported|not\s+support|only\s+(?:the\s+)?default|fixed|cannot|can't|must\s+be|invalid|disallowed|not\s+allowed|does\s+not\s+accept|unrecognized|unknown\s+parameter|不支持|不能|固定|无效)/i.test(
      msg,
    )
  );
}

export async function refineRulesWithExternalLlm(params: {
  goal: string;
  items: MaterialItem[];
  cloudConfig: CloudFieldConfig;
  settings: AppSettings;
}): Promise<SynthesizeResult> {
  const { goal, items, cloudConfig, settings } = params;
  const samples = buildRedactedSampleSnippets(items, cloudConfig, 3);
  const { system, user } = buildRefinerPrompt(goal, samples);

  if (settings.refinerMode === 'gemini_generate') {
    const apiKey = (settings.refinerApiKey || settings.geminiApiKey || '').trim();
    if (!apiKey) {
      throw new Error('未配置 Gemini API Key，无法调用 Gemini 生成模型细化规则。');
    }
    const model = (settings.refinerModel || 'gemini-2.5-flash').trim();
    const endpoint = DECISIONS_API_ENDPOINT.replace(
      /\/decisions$/,
      `/models/${encodeURIComponent(model)}:generateContent`,
    );

    const sendGeminiRequest = async (includeTemperature: boolean) => {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: {
            ...(includeTemperature ? { temperature: 0.2 } : {}),
            responseMimeType: 'application/json',
          },
        }),
        signal: AbortSignal.timeout(60_000),
      });
      const rawText = await resp.text();
      let data: {
        error?: { message?: string; param?: string };
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      } = {};
      try {
        data = JSON.parse(rawText) as typeof data;
      } catch {
        // Non-JSON error body; keep rawText for diagnostics.
      }
      return { resp, data, rawText };
    };

    const initialIncludeTemp = !shouldOmitTemperature('gemini', endpoint, model);
    let { resp, data, rawText } = await sendGeminiRequest(initialIncludeTemp);
    if (!resp.ok && initialIncludeTemp) {
      const errText = data.error?.message || rawText.trim() || `Gemini 生成接口错误 (${resp.status})`;
      if (isUnsupportedTemperatureError(data.error, errText)) {
        ({ resp, data, rawText } = await sendGeminiRequest(false));
      }
    }
    if (!resp.ok) {
      throw new Error(data.error?.message || rawText.trim() || `Gemini 生成接口错误 (${resp.status})`);
    }
    const content = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    const parsed = parseJsonFromLlmText(content);
    const rules = sanitizeDraftRules(parsed.rules || []);
    if (rules.length === 0) throw new Error('Gemini 生成模型未返回有效规则');
    return {
      summary: parsed.summary || `已通过 ${model} 结合脱敏样本细化生成 ${rules.length} 条规则。`,
      engineUsed: 'gemini_generate',
      needsCustomCategories: false,
      rules,
    };
  }

  const endpoint = completeOpenAICompatEndpoint(settings.refinerUrl || '');
  if (!endpoint) {
    throw new Error('请先在「设置」中填写 OpenAI 兼容接口地址，或从预设 Provider 中选择。');
  }
  try {
    const parsedUrl = new URL(endpoint);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('invalid protocol');
    }
  } catch {
    throw new Error('规则细化接口地址格式无效，请填写以 http:// 或 https:// 开头的完整地址。');
  }
  const apiKey = (settings.refinerApiKey || '').trim();
  const model = (settings.refinerModel || '').trim();
  const catalogProvider = findCatalogProviderByEndpoint(endpoint, 'openai');
  const sessionHeaderName = catalogProvider?.sessionHeader;
  const sessionHeaderValue = sessionHeaderName ? crypto.randomUUID() : '';

  const sendOpenAiRequest = async (includeTemperature: boolean) => {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(sessionHeaderName ? { [sessionHeaderName]: sessionHeaderValue } : {}),
      },
      body: JSON.stringify({
        ...(model ? { model } : {}),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        ...(includeTemperature ? { temperature: 0.2 } : {}),
        stream: false,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const rawText = await resp.text();
    let data: {
      error?: { message?: string; param?: string } | string;
      choices?: Array<{ message?: { content?: string } }>;
    } = {};
    try {
      data = JSON.parse(rawText) as typeof data;
    } catch {
      // Non-JSON error body; keep rawText for diagnostics.
    }
    return { resp, data, rawText };
  };

  const initialIncludeTemp = !shouldOmitTemperature('openai', endpoint, model);
  let { resp, data, rawText } = await sendOpenAiRequest(initialIncludeTemp);
  if (!resp.ok && initialIncludeTemp) {
    const errText =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || rawText.trim() || `规则细化接口错误 (${resp.status})`;
    if (isUnsupportedTemperatureError(data.error, errText)) {
      ({ resp, data, rawText } = await sendOpenAiRequest(false));
    }
  }
  if (!resp.ok) {
    const errText =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || rawText.trim() || `规则细化接口错误 (${resp.status})`;
    throw new Error(errText);
  }
  const content = data.choices?.[0]?.message?.content || '';
  const parsed = parseJsonFromLlmText(content);
  const rules = sanitizeDraftRules(parsed.rules || []);
  if (rules.length === 0) throw new Error('外部 LLM 未返回有效规则');
  const label = settings.refinerProviderLabel || model || 'OpenAI 兼容模型';
  return {
    summary: parsed.summary || `已通过 ${label} 结合脱敏样本细化生成 ${rules.length} 条规则。`,
    engineUsed: 'openai_compat',
    needsCustomCategories: false,
    rules,
  };
}

export function parseProviderSettingsJson(raw: unknown): {
  refinerMode: AppSettings['refinerMode'];
  refinerProviderKey: string;
  refinerUrl: string;
  refinerApiKey: string;
  refinerModel: string;
  refinerProviderLabel: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('无效的配置文件（需为 JSON 对象）');
  }
  const obj = raw as Record<string, unknown>;

  const directUrl = String(obj.refinerUrl || obj.url || obj.baseUrl || '').trim();
  const directApiKey = String(obj.refinerApiKey || obj.apiKey || '').trim();
  const directModel = String(obj.refinerModel || obj.model || '').trim();
  const directProvider = String(obj.refinerProviderKey || obj.provider || '').trim().toLowerCase();
  const directMode = String(obj.refinerMode || obj.mode || '').trim().toLowerCase();

  if (directUrl || directApiKey || directModel || directProvider) {
    if (directMode === 'gemini_generate' || directProvider === 'gemini') {
      return {
        refinerMode: 'gemini_generate',
        refinerProviderKey: 'gemini',
        refinerUrl: '',
        refinerApiKey: directApiKey,
        refinerModel: directModel || 'gemini-2.5-flash',
        refinerProviderLabel: String(obj.refinerProviderLabel || obj.label || 'Gemini').trim(),
      };
    }
    const preset = directProvider ? findProviderPreset(directProvider) : undefined;
    const rawUrl = directUrl || preset?.defaultUrl || '';
    const refinerUrl = rawUrl ? completeOpenAICompatEndpoint(rawUrl) : '';
    const refinerProviderLabel = String(
      obj.refinerProviderLabel || obj.label || preset?.label || directProvider || 'Custom',
    ).trim();
    const refinerProviderKey =
      preset?.key ||
      inferProviderPresetKey({
        refinerMode: 'openai_compat',
        refinerUrl,
        refinerProviderLabel,
      });
    return {
      refinerMode: 'openai_compat',
      refinerProviderKey,
      refinerUrl,
      refinerApiKey: directApiKey,
      refinerModel: directModel || preset?.defaultModel || '',
      refinerProviderLabel,
    };
  }

  const configs = (obj.translationConfigs || obj.configs || {}) as Record<string, Record<string, unknown>>;
  const method = String(obj.translationMethod || obj.method || '').trim().toLowerCase();

  let chosenMethod = method;
  let cfg: Record<string, unknown> | undefined = chosenMethod ? configs[chosenMethod] : undefined;

  if (!cfg || (!cfg.apiKey && !cfg.url && chosenMethod !== 'llm')) {
    const presetList = Array.isArray(obj.llmPresets)
      ? (obj.llmPresets as Array<{ name?: string; config?: Record<string, unknown> }>)
      : [];
    if (presetList.length > 0 && presetList[0] && typeof presetList[0] === 'object' && presetList[0].config) {
      chosenMethod = 'llm';
      cfg = presetList[0].config;
    } else {
      for (const candidate of [
        'deepseek',
        'openai',
        'gemini',
        'openrouter',
        'siliconflow',
        'bailian',
        'qwenPlatform',
        'dashscope',
        'llm',
      ]) {
        const c = configs[candidate];
        if (c && (c.apiKey || c.url)) {
          chosenMethod = candidate;
          cfg = c;
          break;
        }
      }
    }
  }

  if (!cfg) {
    throw new Error('未在 JSON 中找到可用的模型配置（需包含 url / model / apiKey 或 configs）');
  }

  if (chosenMethod === 'gemini') {
    return {
      refinerMode: 'gemini_generate',
      refinerProviderKey: 'gemini',
      refinerUrl: '',
      refinerApiKey: String(cfg.apiKey || '').trim(),
      refinerModel: String(cfg.model || 'gemini-2.5-flash').trim(),
      refinerProviderLabel: 'Gemini',
    };
  }

  const preset = findProviderPreset(chosenMethod);
  const rawUrl = String(cfg.url || preset?.defaultUrl || '').trim();
  const refinerUrl = rawUrl ? completeOpenAICompatEndpoint(rawUrl) : '';
  const refinerProviderLabel = preset ? preset.label : (chosenMethod || 'Custom');
  const refinerProviderKey =
    preset?.key ||
    inferProviderPresetKey({
      refinerMode: 'openai_compat',
      refinerUrl,
      refinerProviderLabel,
    });
  return {
    refinerMode: 'openai_compat',
    refinerProviderKey,
    refinerUrl,
    refinerApiKey: String(cfg.apiKey || '').trim(),
    refinerModel: String(cfg.model || preset?.defaultModel || '').trim(),
    refinerProviderLabel,
  };
}
