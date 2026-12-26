import { reviewedAnswer } from '../shared/learning.js';
import { Router } from 'express';
import type { ContentBlock, DecisionRule } from '../shared/types.js';
import type { QuickInput, QuickRecord } from '../shared/quick.js';
import { uid, type WorkbenchDB } from './db.js';
import { createAdapter, resolveDecisionModel } from './engine/batchRunner.js';
import { applyLocalPiiRedaction } from './engine/payloadBuilder.js';
import { compileQuestions, normalizeAnswer } from './engine/questionBuilder.js';
import { DailyQuotaReachedError, isNetworkError, MAX_QUESTIONS_PER_BATCH, parseRetryDelaySeconds } from './adapters/geminiDecision.js';
import { QUICK_MAX_IMAGE_BYTES, QUICK_MAX_TEXT_BYTES } from '../shared/inputLimits.js';

const redact = (text: string) =>
  applyLocalPiiRedaction(text, { maskEmail: true, maskPhone: true, maskIdCard: true }).text;

export function quickRouter(db: WorkbenchDB) {
  const router = Router();
  router.get('/', (_req, res) => res.json(db.listQuick()));
  router.get('/:id', (req, res) => {
    const record = db.getQuick(req.params.id);
    if (!record) return res.status(404).json({ error: '记录已删除' });
    res.json(record);
  });
  router.delete('/:id', (req, res) => {
    db.deleteQuick(req.params.id);
    res.json({ ok: true });
  });
  router.patch('/:id', (req, res) => {
    const record = db.getQuick(req.params.id);
    if (!record) return res.status(404).json({ error: '记录已删除' });
    const { ruleId, verdict } = req.body;
    const index = record.results.findIndex(r => r.ruleId === ruleId);
    if (index < 0 || typeof verdict !== 'string' ||
        !reviewedAnswer(record.template.rules[index], record.results[index], verdict)) {
      return res.status(400).json({ error: '请选择有效结论' });
    }
    record.reviews[ruleId] = verdict.trim();
    (record.reviewedAt ??= {})[ruleId] = new Date().toISOString();
    db.saveQuick(record);
    res.json(record);
  });

  router.post('/', async (req, res) => {
    try {
      const { text, image, template, mode } = req.body as QuickInput;
      if (db.isCandidateInput(template.id, template.rules)) return res.status(409).json({ error: '候选版本尚未上线。' });
      const settings = db.getSettings();
      if (mode !== settings.adapterMode) throw new Error('引擎已切换，请刷新后重新确认。');
      if (mode === 'gemini' && !settings.geminiApiKey.trim()) throw new Error('请先在设置中填写 Gemini API Key。');
      if (mode === 'local' && !(settings.localDecisionUrl || '').trim()) {
        throw new Error('请先在设置中填写本地判断模型接口地址。');
      }
      if (typeof text !== 'string' || (!text.trim() && !image)) throw new Error('请输入文字或添加图片。');
      if (Buffer.byteLength(text, 'utf8') > QUICK_MAX_TEXT_BYTES) {
        throw new Error('文本内容不能超过 1 MB，大段材料请使用批量处理。');
      }
      const input: ContentBlock[] = [];
      if (text.trim()) input.push({ type: 'text', text: redact(text) });
      if (image !== undefined) {
        if (typeof image !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/.test(image)) {
          throw new Error('仅支持 PNG、JPEG、WebP 图片。');
        }
        const [header, data] = image.split(',');
        if (Buffer.byteLength(data, 'base64') > QUICK_MAX_IMAGE_BYTES) throw new Error('图片不能超过 5 MB。');
        input.push({ type: 'image', mime_type: header.slice(5, -7), data });
      }
      const templateVersion = db.sourceVersion(template.id, template.rules, template.updatedAt);
      const enabled = template.rules.filter(rule => rule.enabled);
      if (!enabled.length || enabled.length > MAX_QUESTIONS_PER_BATCH) throw new Error('请检查模板中的问题数量。');
      const id = uid('quick');
      const createdAt = new Date().toISOString();
      const rules: DecisionRule[] = enabled.map((rule, i) => {
        if (!rule.instructions.trim() || !['noul', 'choice', 'score'].includes(rule.questionType)) {
          throw new Error('请填写判断问题并选择题型。');
        }
        return { ...rule, id: uid('q'), key: 'q_' + i, workspaceId: '', version: 1, createdAt, updatedAt: createdAt };
      });
      const { questions, keyToRule } = compileQuestions(rules, mode);
      for (const q of Object.values(questions)) q.instructions = redact(q.instructions);
      const response = await createAdapter(settings).evaluate({
        model: resolveDecisionModel(settings), input: image ? input : redact(text), questions,
      });
      db.addUsage(response.inputTokens);
      const results = Object.entries(keyToRule).map(([key, rule]) => {
        const answer = response.answers[key];
        if (!answer || answer.type !== rule.questionType) throw new Error('模型返回的结果不完整，请重试。');
        return {
          ...normalizeAnswer({ workspaceId: '', itemId: id, rule, answer, model: response.model,
            inputTokens: response.inputTokens, isTrial: false }),
          id: uid('result'), createdAt,
        };
      });
      const record: QuickRecord = {
        id, createdAt, mode, templateVersion, text, image, hasImage: Boolean(image), results, reviews: {},
        template: { ...template, rules: enabled },
      };
      db.saveQuick(record);
      res.status(201).json(record);
    } catch (error) {
      if (isNetworkError(error)) {
        return res.status(503).json({ error: '模型连接中断或超时，请检查网络后重新判断。' });
      }
      if (error instanceof DailyQuotaReachedError) {
        return res.status(429).json({ error: '模型今日配额已用完，请在配额重置后重试。' });
      }
      if (error instanceof Error && 'status' in error && error.status === 429) {
        const delay = 'retryAfter' in error && typeof error.retryAfter === 'number'
          ? error.retryAfter : parseRetryDelaySeconds(error.message);
        const retry = delay === null ? '稍后' : ` ${Math.ceil(delay)} 秒后`;
        return res.status(429).json({ error: `模型服务已限流（HTTP 429），请${retry}重试。` });
      }
      res.status(400).json({ error: error instanceof Error ? error.message : '判断失败，请重试。' });
    }
  });
  return router;
}
