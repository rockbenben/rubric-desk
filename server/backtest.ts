import { priorityPlan, rankPending, savePriority } from './engine/priorityReview.js';
import { prepareSupplement, supplementPool } from './engine/supplement.js';
import type { SupplementEvent } from '../shared/backtest.js';
import { sampleIssue, validSampleMinimum } from '../shared/release.js';
import type { QuestionReview } from '../shared/types.js';
import { applyCriteria } from './engine/criteriaSuggestions.js';
import { prepareRepair, rankingMistakes, rankingPlan } from './engine/versionRanking.js';
import { resolveModelId } from './adapters/geminiDecision.js';
import { analyzeExamples } from './engine/exampleEffects.js';
import { batchDigest, examplePool, stageUndo } from './engine/bulkExamples.js';
import { Router } from 'express';
import { conflicts, matchCases, fixedPlan, freeze, holdoutRevision, report } from './engine/holdout.js';
import { uid, type WorkbenchDB } from './db.js';
import { presets } from '../shared/quick.js';
import { answers, prediction } from '../shared/learning.js';
import { summarize, type RankingEvent, type TestEvent, type TestPlan, type TestResult } from '../shared/backtest.js';
import { createAdapter, resolveDecisionModel } from './engine/batchRunner.js';
import { personal, prepareBacktest, redact, type Pair } from './engine/backtestPlan.js';
import { compileQuestions, normalizeAnswer } from './engine/questionBuilder.js';
import type { DecisionModelAdapter } from './adapters/base.js';
import { DailyQuotaReachedError, QuotaRateLimiter } from './adapters/geminiDecision.js';

function quotaLimiter(db: WorkbenchDB, plan: Pick<TestPlan, 'mode'>) {
  const settings = db.getSettings();
  const usage = db.getUsageTotals();
  return plan.mode === 'gemini' ? new QuotaRateLimiter({
    rpm: settings.rpm, tpm: settings.tpm, rpd: settings.rpd,
    initialDailyRequests: usage.todayRequests, initialQuotaDay: usage.quotaDay,
  }) : undefined;
}

export async function runPairs(db: WorkbenchDB, plan: Pick<TestPlan, 'mode' | 'model' | 'holdout'>, pairs: Pair[], adapter: DecisionModelAdapter,
  signal: AbortSignal, emit: (event: TestEvent) => void, limiter = quotaLimiter(db, plan)) {
  const results: TestResult[] = [];
  for (const { rule, input, sample } of pairs) {
    signal.throwIfAborted();
    const result: TestResult = { id: sample.id };
    try {
      // Separate requests prevent the baseline from seeing the other prompt's examples.
      const sides = plan.holdout ? ['after'] as const : ['before', 'after'] as const;
      for (const side of sides) {
        const current = {
          ...rule, key: 'q_0', id: sample.id, workspaceId: '', version: 1, createdAt: '', updatedAt: '',
          examples: side === 'before' ? rule.examples.filter(e => !personal(e)) : rule.examples,
        };
        const { questions } = compileQuestions([current]);
        questions.q_0.instructions = redact(questions.q_0.instructions);
        const estimate = limiter?.estimateTokens(input, questions);
        const reservation = estimate && limiter
          ? await limiter.acquire(estimate.tokens, { shouldStop: () => signal.aborted }) : null;
        signal.throwIfAborted();
        const response = await adapter.evaluate({ model: plan.model, input, questions,
          signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]) });
        db.addUsage(response.inputTokens);
        limiter?.reconcile(reservation ?? null, response.inputTokens, estimate?.chars);
        signal.throwIfAborted();
        const answer = response.answers.q_0;
        if (!answer || answer.type !== rule.questionType ||
          (answer.type === 'noul' && !(Number.isFinite(answer.noul) && answer.noul! >= 0 && answer.noul! <= 1)) ||
          (answer.type === 'score' && !(Number.isFinite(answer.score) && answer.score! >= 0 &&
            answer.score! <= answers(rule).length - 1))) throw new Error('无效结果');
        const normalized = normalizeAnswer({ rule: current, answer, workspaceId: '', itemId: sample.id,
          model: response.model, inputTokens: response.inputTokens, isTrial: false });
        const value = prediction(rule, normalized);
        if (!answers(rule).includes(value)) throw new Error('答案不在量表中');
        result[side] = value;
      }
    } catch (e) {
      signal.throwIfAborted();
      if (e instanceof DailyQuotaReachedError) throw new Error('已达今日配额上限，回测已停止。');
      const status = (e as { status?: number }).status;
      if (status === 401 || status === 403 || status === 429) throw new Error('云端鉴权或配额受限，请检查设置。');
      result.error = plan.holdout ? '未取得有效答案' : '未取得有效配对';
    }
    results.push(result);
    emit({ result });
  }
  return results;
}

export function backtestRouter(db: WorkbenchDB) {
  const router = Router();
  let running = false;
  const find = (id: string) => [...db.listSchemes(), ...presets].find(t => t.id === id);
  router.all('/:id/examples', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') return res.sendStatus(405);
    const template = find(req.params.id);
    if (!template) return res.status(404).json({ error: '模板已删除。' });
    const pool = examplePool(db, template);
    if (!pool) return res.status(409).json({ error: '有多个关联的个人模板，请从要更新的个人模板打开这套测试集。' });
    if (req.method === 'GET') return res.set('Cache-Control', 'no-store').json(pool.plan);
    if (req.body?.revision !== pool.plan.revision) {
      return res.status(409).json({ error: '复核、模板或可用材料已变化，请返回重新选择。' });
    }
    const result = pool.stage(new Set(Array.isArray(req.body.ids) ? req.body.ids : []));
    if (!result) return res.status(400).json({ error: '请选择有效的非测试集材料。' });
    return res.json({ template: db.saveScheme(result.after, result.previous, '批量加入示例'), added: result.added });
  });
  router.post('/:id/sets/:setId/undo', (req, res) => {
    if (running) return res.status(409).json({ error: '请等待回测结束。' });
    const { id, setId } = req.params;
    const template = db.listSchemes().find(t => t.id === id);
    const staged = template && stageUndo(template, db.holdoutRuns(setId), req.body?.batchId, { exampleId: req.body?.exampleId });
    if (!staged) return res.status(409).json({ error: '本批示例已修改、删除或撤销。为保留你的编辑，未改动模板。' });
    return res.json(db.saveComparedScheme(staged.updated, template, setId, staged));
  });
  router.post('/:id/sets/:setId/restore', (req, res) => {
    if (running) return res.status(409).json({ error: '请等待回测结束。' });
    const template = db.listSchemes().find(t => t.id === req.params.id);
    const info = db.listHoldouts().find(s => s.id === req.params.setId && s.purpose !== 'validation');
    if (!template || !info) return res.status(404).json({ error: '找不到个人模板或测试集。' });
    const { plan } = fixedPlan(db, template, info);
    const best = db.bestVersion(info.id, template, plan);
    const undo = req.body?.undo === true;
    const rules = undo ? best?.backup : best?.info.current ? undefined : best?.rules;
    if (plan.revision !== req.body?.revision || !rules) {
      return res.status(409).json({ error: '模板或回测记录已变化，请重新打开测试集。' });
    }
    if (conflicts(db.holdoutGuards(), rules.flatMap(r => r.examples))) {
      return res.status(409).json({ error: '该版本含有后来留作独立测试的材料，已保留当前模板。' });
    }
    return res.json(db.restoreRules(info.id, template, plan, rules, undo));
  });
  router.all('/:id/priority', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') return res.sendStatus(405);
    const item = req.method === 'POST' ? req.body?.item : req.query.item;
    let pool;
    try {
      pool = supplementPool(db, req.params.id, true);
    } catch (err) {
      return res.status(409).json({ error: err instanceof Error ? err.message : '请刷新复核列表。' });
    }
    const { plan, rows } = priorityPlan(pool.latest.number, pool, rankPending(pool), item);
    if (req.method === 'GET') return res.set('Cache-Control', 'no-store').json(plan);
    if (!rows || item !== plan.selected?.id || req.body?.revision !== plan.selected?.revision) {
      return res.status(409).json({ error: '材料、复核状态或样本缺口已变化，请刷新推荐。' });
    }
    if (!savePriority(db, rows, req.body.choices)) return res.status(400).json({ error: '请选择有效的人工答案。' });
    return res.json({ saved: req.body.choices.length });
  });
  router.all('/:id/supplement', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') return res.sendStatus(405);
    if (running) return res.status(409).json({ error: '已有回测在运行。' });
    const { id } = req.params;
    let prepared;
    try {
      prepared = prepareSupplement(db, id);
    } catch (err) {
      return res.status(409).json({ error: err instanceof Error ? err.message : '无法推荐验证材料。' });
    }
    const { plan, settings, set, cases, groups, live, candidate, guards, review } = prepared;
    if (req.method === 'GET') return res.set('Cache-Control', 'no-store').json(plan);
    if (req.body?.confirmed !== true || !cases.length) return res.status(400).json({ error: '请先确认推荐材料。' });
    if (req.body.revision !== plan.revision) return res.status(409).json({ error: '推荐或候选版已变化，请重新查看。' });
    if (plan.mode === 'gemini' && (!settings.geminiApiKey.trim() || req.body.confirmCloud !== true)) {
      return res.status(400).json({ error: '请配置密钥并确认云端发送范围。' });
    }
    if (plan.mode === 'local' && !(settings.localDecisionUrl || '').trim()) {
      return res.status(400).json({ error: '请先在设置中填写本地判断模型接口地址。' });
    }
    running = true;
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store, no-transform' });
    res.flushHeaders();
    const emit = (event: SupplementEvent) => res.write(JSON.stringify(event) + '\n');
    try {
      const adapter = createAdapter(settings);
      const limiter = quotaLimiter(db, plan);
      const questionScores = new Map(review.critical!.map(q => [q.key, { before: 0, after: 0 }]));
      let completed = 0;
      const scores = [];
      for (const group of groups) {
        const score = { at: new Date().toISOString(), base: plan.base, target: plan.target,
          setId: group.set.id, name: group.set.name, mode: plan.mode, model: plan.model, size: group.set.size,
          before: 0, after: 0 };
        for (const side of ['before', 'after'] as const) {
          const version = side === 'before' ? plan.base : plan.target;
          const template = side === 'before' ? live : candidate;
          const { pairs } = matchCases(template, group.set, group.cases, guards);
          const results = await runPairs(db, { ...plan, holdout: group.set }, pairs, adapter, controller.signal,
            () => emit({ completed: ++completed, version }), limiter);
          controller.signal.throwIfAborted();
          const run = report({ ...plan, samples: group.cases.map(c => c.sample), examples: 0 }, template, results);
          score[side] = run.correct;
          for (const { key, sample } of group.cases) {
            const q = questionScores.get(key);
            if (q && run.predictions[sample.id] === sample.expected) q[side]++;
          }
        }
        scores.push(score);
      }
      if (prepareSupplement(db, id).plan.revision !== plan.revision) throw new Error('推荐或候选版已变化，请重新查看。');
      for (const q of review.critical!) {
        const rows = groups.flatMap(g => g.cases.filter(c => c.key === q.key));
        q.size = rows.length;
        q.samples = new Set(rows.map(c => c.sample.materialGroup ?? c.sample.id)).size;
      }
      review.sets.push(set.id);
      db.saveSupplement(set, cases, plan.target, review, scores, questionScores);
      emit({ validated: true });
    } catch (err) {
      if (!controller.signal.aborted) emit({ error: err instanceof Error ? err.message : '补充验收失败。' });
    } finally {
      running = false;
      res.end();
    }
  });
  router.all(['/:id/sets/:setId/versions', '/:id/repair'], async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') return res.sendStatus(405);
    if (running && req.method === 'POST') return res.status(409).json({ error: '已有回测在运行。' });
    const id = String(req.params.id);
    const repair = req.params.setId === undefined;
    const holdouts = db.listHoldouts();
    const ids = repair ? holdouts.filter(s => s.templateId === id && s.purpose !== 'validation').map(s => s.id)
      : String(req.params.setId).split(',');
    if (!ids.length) return res.status(400).json({ error: '请先在「独立测试集」中新建测试集。' });
    const chosen = new Set(ids);
    if (chosen.size !== ids.length || chosen.has('')) return res.status(400).json({ error: '请选择不同的测试集。' });
    const sets = holdouts.filter(s => chosen.has(s.id) && s.purpose !== 'validation');
    const prepared = sets.length === ids.length && rankingPlan(db, id, sets);
    if (!prepared) return res.status(404).json({ error: '模板或测试集不可用。' });
    const { plan, key, groups, settings, guards, validationGroups } = prepared;
    const evidence: string[] = [];
    if (repair) {
      const error = prepareRepair(db, plan, guards, evidence);
      if (error) return res.status(409).json({ error });
      if (req.method === 'POST' && !req.body?.approval) return res.status(400).json({ error: '需要确认修复标准。' });
    }
    if (req.method === 'GET') return res.set('Cache-Control', 'no-store').json(plan);
    if (req.body?.revision !== plan.revision) return res.status(409).json({ error: repair ? '复核、题集、模板或模型已变化，请重新生成修复草稿。' : '模板、验证集或引擎已变化，请重新打开批量回测。' });
    const { approval } = req.body;
    const head = plan.head;
    const numbers: number[] = approval !== undefined ? [plan.active, head + 1] :
      Array.isArray(req.body.numbers) ? req.body.numbers : [];
    if (approval === undefined && (numbers.length < 2 || numbers.length > head || new Set(numbers).size !== numbers.length ||
        numbers.some(n => !Number.isInteger(n) || n < 1 || n > head || plan.blocked[n]))) {
      return res.status(400).json({ error: '请至少选择两个不同且可完整回测的版本。' });
    }
    if (plan.mode === 'gemini' && (!settings.geminiApiKey.trim() || req.body.confirmCloud !== true)) {
      return res.status(400).json({ error: '请配置密钥并确认云端发送范围。' });
    }
    if (plan.mode === 'local' && !(settings.localDecisionUrl || '').trim()) {
      return res.status(400).json({ error: '请先在设置中填写本地判断模型接口地址。' });
    }
    const critical: QuestionReview[] = [];
    if (approval !== undefined) {
      if (approval?.confirmed !== true) return res.status(400).json({ error: '需要确认修改内容。' });
      if (!repair && (!plan.last || approval.rankingAt !== plan.last.at)) return res.status(409).json({ error: '排名已更新，请重新查看建议。' });
      const minimum = approval.minimum === undefined ? plan.minimum : approval.minimum;
      if (!Number.isFinite(minimum) || minimum < 0 || minimum > 100) {
        return res.status(400).json({ error: '上线门槛须为 0 到 100 之间的百分数。' });
      }
      const requested = approval.critical === undefined
        ? plan.questions.filter(q => q.minimum !== undefined) : approval.critical;
      if (!Array.isArray(requested) || requested.length > plan.questions.length) {
        return res.status(400).json({ error: '关键问题设置无效。' });
      }
      for (const item of requested) {
        const question = plan.questions.find(q => q.key === item?.key);
        if (!question || critical.some(q => q.key === question.key) || !Number.isFinite(item.minimum) ||
            item.minimum < 0 || item.minimum > 100) {
          return res.status(400).json({ error: '请选择不同的有效问题并填写 0 到 100 之间的门槛。' });
        }
        const minSamples = item.minSamples === undefined ? question.minSamples ?? 1 : item.minSamples;
        if (!question.samples || !validSampleMinimum(minSamples)) {
          return res.status(400).json({ error: '「' + question.name + '」' + sampleIssue(question.samples, minSamples) + '。' });
        }
        critical.push({ ...question, minimum: item.minimum, minSamples });
      }
      const previous = db.versionSnapshot(id, plan.active)!;
      const rules = applyCriteria(previous, plan.suggestions, approval.changes);
      if (!rules) return res.status(400).json({ error: '请选择有效且有变化的判断标准。' });
      db.trackExposure(evidence);
      db.stageCandidate({ ...previous, rules }, {
        critical, repair: repair || undefined, base: plan.active, minimum, mode: plan.mode, model: plan.model, sets: validationGroups.map(g => g.set.id),
      });
    }
    running = true;
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store, no-transform' });
    res.flushHeaders();
    const emit = (event: RankingEvent) => res.write(JSON.stringify(event) + '\n');
    try {
      if (approval) emit({ savedVersion: head + 1 });
      const adapter = createAdapter(settings);
      const limiter = quotaLimiter(db, plan);
      const entries = [];
      const questionScores = new Map(critical.map(q => [q.key, { before: 0, after: 0 }]));
      const evaluations = approval ? [...groups, ...validationGroups] : groups;
      let completed = 0;
      for (const number of numbers) {
        const template = db.versionSnapshot(id, number);
        if (!template) throw new Error('模板已删除，本次排名未保存。');
        const runs = [];
        const validation = new Map<string, number>();
        for (const { set, cases } of evaluations) {
          const { pairs, blocked } = matchCases(template, set, cases, guards);
          if (blocked || pairs.length !== set.size) throw new Error('版本无法完整回测。');
          const results = await runPairs(db, { ...plan, holdout: set }, pairs, adapter, controller.signal,
            () => emit({ version: number, setName: (set.purpose === 'validation' ? '独立验证 · ' : '') + set.name, completed: ++completed }), limiter);
          controller.signal.throwIfAborted();
          const examples = [...new Set(pairs.map(p => p.rule))].flatMap(r => r.examples).filter(personal).length;
          const run = report({ ...plan, samples: cases.map(c => c.sample), examples }, template, results);
          if (set.purpose === 'validation') {
            validation.set(set.id, run.correct);
            for (const { key, sample } of cases) {
              const score = questionScores.get(key);
              if (score && run.predictions[sample.id] === sample.expected) {
                score[number === plan.active ? 'before' : 'after']++;
              }
            }
          } else runs.push({ set, run });
        }
        entries.push({ template, number, runs, validation });
      }
      const current = db.getSettings();
      if (db.versionHead(id) !== (approval ? head + 1 : head) || current.adapterMode !== plan.mode || resolveDecisionModel(current) !== plan.model) {
        throw new Error('模板或模型发生变化，未保存本次排名。');
      }
      const [before, after] = entries;
      const scores = approval ? validationGroups.map(({ set }) => ({
        setId: set.id, name: set.name, size: set.size, base: plan.active, target: head + 1, mode: plan.mode, model: plan.model,
        before: before.validation.get(set.id)!, after: after.validation.get(set.id)!,
      })) : [];
      emit({ ranking: db.saveRanking(key, entries, rankingMistakes(groups, entries), approval ? plan.active : undefined, scores, questionScores) });
    } catch (err) {
      if (!controller.signal.aborted) emit({ error: err instanceof Error ? err.message : '批量回测失败。' });
    } finally {
      running = false;
      res.end();
    }
  });

  router.get('/:id/sets', (_req, res) => res.json(db.listHoldouts()));
  router.get('/:id/sets/:setId/validation', (req, res) => {
    const set = db.listHoldouts().find(s => s.id === req.params.setId && s.purpose === 'validation' && s.templateId === req.params.id);
    if (!set) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json(db.validationScores(set.templateId, set.id));
  });
  router.post('/:id/sets', (req, res) => {
    if (running) return res.status(409).json({ error: '回测期间无法新建题集。' });
    const template = find(req.params.id);
    if (!template) return res.status(404).json({ error: '模板已删除。' });
    const name = String(req.body?.name ?? '').trim();
    const ids = new Set(Array.isArray(req.body?.ids) ? req.body.ids : []);
    const { plan, pairs } = prepareBacktest(db, template, true);
    if (plan.revision !== req.body?.revision) return res.status(409).json({ error: '复核或模板有变化，请重新选题。' });
    const cases = pairs.filter(p => ids.has(p.sample.id)).map(freeze);
    if (!name || !cases.length || cases.length !== ids.size) return res.status(400).json({ error: '请填写名称并选择有效题目。' });
    const materials = new Set(cases.map(c => c.sample.materialGroup)).size;
    const poolSize = new Set(plan.samples.map(s => s.materialGroup)).size;
    const purpose = req.body?.purpose ?? 'test';
    if (purpose !== 'test' && purpose !== 'validation') return res.status(400).json({ error: '题集用途无效。' });
    if (purpose === 'validation' && !db.versionHead(template.id)) {
      return res.status(400).json({ error: '请在个人模板中创建独立验证集。' });
    }
    const info = { purpose, materials, poolSize, id: uid('set'), name, createdAt: new Date().toISOString(), size: cases.length,
      templateId: template.id, templateName: template.name };
    db.addHoldout(info, cases);
    return res.status(201).json(info);
  });
  router.delete('/:id/sets/:setId', (req, res) => {
    if (running) return res.status(409).json({ error: '回测期间无法删除测试集。' });
    db.deleteHoldout(req.params.setId);
    res.json({ ok: true });
  });
  router.get('/:id', (req, res) => {
    const template = find(req.params.id);
    if (!template) return res.status(404).json({ error: '模板已删除。' });
    const info = db.listHoldouts().find(s => s.id === req.query.set);
    if (info?.purpose === 'validation') return res.status(403).json({ error: '验证集只用于优化后的独立验收。' });
    if (req.query.set && !info) return res.status(404).json({ error: '测试集已删除。' });
    res.set('Cache-Control', 'no-store').json(info ? fixedPlan(db, template, info).plan :
      prepareBacktest(db, template, req.query.pool === '1').plan);
  });
  router.post('/:id', async (req, res) => {
    if (running) return res.status(409).json({ error: '已有回测在运行。' });
    const template = find(req.params.id);
    if (!template) return res.status(404).json({ error: '模板已删除。' });
    let prepared;
    try {
      const info = db.listHoldouts().find(s => s.id === req.body?.setId);
      if (info?.purpose === 'validation') return res.status(403).json({ error: '验证集只用于优化后的独立验收。' });
      if (req.body?.setId && !info) return res.status(404).json({ error: '测试集已删除。' });
      prepared = info ? fixedPlan(db, template, info) : prepareBacktest(db, template);
    } catch {
      return res.status(400).json({ error: '无法还原回测材料，请检查模板及历史记录。' });
    }
    const { plan, pairs } = prepared;
    if (req.body?.revision !== plan.revision) return res.status(409).json({ error: '材料、模板、验证集或引擎已变化，请重新打开回测。' });
    const ids = new Set(Array.isArray(req.body.ids) ? req.body.ids : []);
    const chosen = pairs.filter(p => ids.has(p.sample.id));
    if (!chosen.length || chosen.length !== ids.size) return res.status(400).json({ error: '请选择有效的回测题目。' });
    if (plan.blocked || (plan.holdout && chosen.length !== plan.holdout.size)) {
      return res.status(400).json({ error: plan.blocked || '独立测试集必须完整运行。' });
    }
    const batch = req.body.batch;
    const removal = req.body.removeNegative;
    const undo = removal && plan.holdout && !batch ? stageUndo(template, plan.runs ?? [], removal.batchId,
      { plan, digest: removal.digest }) : undefined;
    const retest = undo && plan.holdout ? fixedPlan(db, undo.updated, plan.holdout) : undefined;
    if (removal !== undefined && (!undo || !retest || retest.plan.blocked)) {
      return res.status(409).json({ error: '没有可撤销的负面示例，或模板、模型已变化。请重新打开原批次检查。' });
    }
    const pool = batch && plan.holdout ? examplePool(db, template) : undefined;
    const staged = pool?.stage(new Set<string>(Array.isArray(batch?.ids) ? batch.ids : []));
    if (batch && (!pool || !staged || pool.plan.revision !== batch.revision)) {
      return res.status(409).json({ error: '可用示例已变化，请返回重新选择。' });
    }
    const comparison = staged && plan.holdout ? {
      staged, before: fixedPlan(db, staged.before, plan.holdout), after: fixedPlan(db, staged.after, plan.holdout),
    } : undefined;
    if (comparison && (comparison.before.plan.blocked || comparison.after.plan.blocked)) {
      return res.status(409).json({ error: '目标个人模板与测试集不匹配，未加入示例。' });
    }
    const settings = db.getSettings();
    if (plan.mode === 'gemini' && (!settings.geminiApiKey.trim() || req.body.confirmCloud !== true)) {
      return res.status(400).json({ error: '请配置密钥并确认云端发送范围。' });
    }
    if (plan.mode === 'local' && !(settings.localDecisionUrl || '').trim()) {
      return res.status(400).json({ error: '请先在设置中填写本地判断模型接口地址。' });
    }
    running = true;
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store, no-transform' });
    res.flushHeaders();
    const emit = (event: TestEvent) => res.write(JSON.stringify(event) + '\n');
    try {
      // Both passes share the adapter and rate limiter. Nothing is persisted until both reports validate.
      if (!plan.holdout) {
        db.trackExposure(chosen.flatMap(p => p.guards));
        db.saveSync();
      }
      const inputs = comparison ? [...comparison.before.pairs, ...comparison.after.pairs] : retest?.pairs ?? chosen;
      const adapter = createAdapter(settings);
      const limiter = quotaLimiter(db, plan);
      const results = await runPairs(db, plan, inputs, adapter, controller.signal, emit, limiter);
      controller.signal.throwIfAborted();
      if (undo && retest && plan.holdout) {
        const current = find(template.id);
        if (!current || fixedPlan(db, current, plan.holdout).plan.revision !== plan.revision) {
          throw new Error('回测期间模板或模型已变化，未撤销示例。');
        }
        const run = report(retest.plan, undo.updated, results);
        run.rollback = { batchId: undo.undo.batch!.id, removed: undo.removed, previouslyRemoved: undo.previouslyRemoved };
        const saved = db.saveComparedScheme(undo.updated, template, plan.holdout.id, { ...undo, rollback: run });
        emit({ saved, report: run, revision: holdoutRevision(plan.holdout.id, saved, plan, (plan.runs?.length ?? 0) + 1) });
      } else if (comparison && plan.holdout) {
        const { staged, before, after } = comparison;
        const baseline = report(before.plan, staged.before, results.slice(0, chosen.length));
        const run = report(after.plan, staged.after, results.slice(chosen.length));
        baseline.baselineFor = staged.id;
        run.batch = { id: staged.id, templateId: staged.after.id, added: staged.added,
          digest: batchDigest(staged.after, staged.id) };
        if (run.correct < baseline.correct && (batch.analyze === true || (plan.mode === 'mock' && batch.analyze !== false))) {
          run.batch.effects = await analyzeExamples(staged.after, after.pairs, baseline, run,
            inputs => runPairs(db, plan, inputs, adapter, controller.signal, () => {}, limiter),
            analyzing => emit({ analyzing }));
          controller.signal.throwIfAborted();
        }
        const current = find(template.id);
        if (!current || examplePool(db, current)?.plan.revision !== batch.revision ||
            fixedPlan(db, current, plan.holdout).plan.revision !== plan.revision) {
          throw new Error('回测期间模板、引擎或候选材料已变化，未保存本次结果。');
        }
        const saved = db.saveComparedScheme(staged.after, staged.previous, plan.holdout.id, { before: baseline, after: run, baselineRules: staged.before.rules });
        emit({ saved, report: run, revision: holdoutRevision(plan.holdout.id, saved, plan, (plan.runs?.length ?? 0) + 2) });
      } else if (plan.holdout) {
        const run = report(plan, template, results);
        if (!find(template.id)) throw new Error('模板已删除，未保存成绩。');
        db.recordHoldout(plan.holdout.id, run, template);
        emit({ report: run, best: db.bestVersion(plan.holdout.id, template, plan)?.info,
          revision: holdoutRevision(plan.holdout.id, template, plan, (plan.runs?.length ?? 0) + 1) });
      } else {
        const summary = summarize(plan, results);
        if (summary.paired && find(template.id)?.updatedAt === template.updatedAt) db.saveBacktest(template.id, summary);
        emit({ summary });
      }
    } catch (err) {
      if (!controller.signal.aborted) emit({ error: err instanceof Error ? err.message : '回测失败。' });
    } finally {
      running = false;
      res.end();
    }
  });
  return router;
}
