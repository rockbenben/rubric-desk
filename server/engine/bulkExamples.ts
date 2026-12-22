import { negativeEffects, type HoldoutRun, type TestPlan } from '../../shared/backtest.js';
import { ruleVersion } from './holdout.js';
import { answers, reviewedAnswer, type ExamplePool } from '../../shared/learning.js';
import { presets } from '../../shared/quick.js';
import type { ProcessingScheme, RuleExample } from '../../shared/types.js';
import { sha256, uid, type WorkbenchDB } from '../db.js';
import { historyRows } from '../templateStats.js';
import { canonical, criteria, restoreInput } from './backtestPlan.js';
import { conflicts } from './holdout.js';

export function examplePool(db: WorkbenchDB, source: ProcessingScheme) {
  const builtin = presets.some(t => t.id === source.id);
  const copies = builtin ? db.listSchemes().filter(t => t.rules.some(r =>
    r.templateSource?.id === source.id || r.examples.some(e => e.sourceTemplateId === source.id))) : [];
  if (copies.length > 1) return;
  const previous = builtin ? copies[0] : source;
  // Keep the preset association even when undo removes the last learned example.
  const target = previous ?? { ...source, name: source.name + '（个人）',
    rules: source.rules.map(rule => ({ ...rule, templateSource: { id: source.id, key: rule.key } })),
  };
  const origins = new Set([target.id, source.id]);
  for (const rule of target.rules) {
    if (rule.templateSource) origins.add(rule.templateSource.id);
    for (const e of rule.examples) if (e.sourceTemplateId) origins.add(e.sourceTemplateId);
  }
  const guards = db.holdoutGuards();
  const skipped = { reserved: 0, duplicate: 0, conflict: 0, unavailable: 0 };
  const entries = new Map<string, { sample: ExamplePool['samples'][number]; ruleIndex: number; example: RuleExample }>();
  const ambiguous = new Set<string>();
  const existing = target.rules.map(r => new Set(r.examples.map(e => canonical(e.text))));
  for (const row of historyRows(db)) {
    const { result, raw, templateId } = row;
    if (!raw || !templateId || !origins.has(templateId)) continue;
    const ruleIndex = target.rules.findIndex(r => r.enabled && r.key === row.key);
    const rule = target.rules[ruleIndex];
    const expected = reviewedAnswer(row.rule, result, raw);
    if (!rule || !expected || criteria(rule) !== criteria(row.rule) || !answers(rule).includes(expected)) {
      skipped.unavailable++;
      continue;
    }
    const restored = restoreInput(db, row);
    if (!restored || typeof restored.input !== 'string' || !restored.input.trim()) {
      skipped.unavailable++;
      continue;
    }
    const text = restored.input.trim();
    const example: RuleExample = {
      id: 'ex_' + result.id, sourceItemId: result.itemId, sourceId: result.id, sourceTemplateId: templateId,
      text, expected, polarity: rule.questionType === 'noul' && expected === '否' ? 'negative' : 'positive',
    };
    const original = canonical(restored.original);
    if (conflicts(guards, [example]) || (original && guards.has(sha256(original)))) {
      skipped.reserved++;
      continue;
    }
    const normalized = canonical(text);
    if (existing[ruleIndex].has(normalized) || existing[ruleIndex].has(original) ||
        rule.examples.some(e => e.sourceId === result.id || e.sourceItemId === result.itemId)) {
      skipped.duplicate++;
      continue;
    }
    const key = JSON.stringify([ruleIndex, normalized]);
    const prior = entries.get(key);
    if (ambiguous.has(key)) { skipped.conflict++; continue; }
    if (prior && prior.example.expected !== expected) {
      entries.delete(key);
      ambiguous.add(key);
      skipped.conflict += 2;
      continue;
    }
    if (prior) { skipped.duplicate++; continue; }
    entries.set(key, { ruleIndex, example, sample: {
      id: result.id, question: rule.name, text, expected, source: row.quick ? 'quick' : 'batch',
    } });
  }
  const candidates = [...entries.values()];
  const plan: ExamplePool = {
    destination: target.name, create: !previous, skipped, samples: candidates.map(c => c.sample),
    revision: sha256(JSON.stringify([source.id, target, candidates])),
  };
  function stage(ids: Set<string>) {
    const chosen = candidates.filter(c => ids.has(c.sample.id));
    if (!chosen.length || chosen.length !== ids.size) return;
    const rules = target.rules.map(r => ({ ...r, examples: [...r.examples] }));
    const id = uid('batch');
    for (const { ruleIndex, example } of chosen) {
      rules[ruleIndex].examples.push({ ...example, id: id + ':' + example.id });
    }
    return { id, before: target, after: { ...target, rules }, previous, added: chosen.length };
  }
  return { plan, stage };
}

export function batchDigest(template: ProcessingScheme, id: string) {
  const entries = template.rules.flatMap(r => r.examples
    .filter(e => e.id?.startsWith(id + ':')).map(e => [r.key, e]));
  return sha256(JSON.stringify(entries));
}

export function stageUndo(template: ProcessingScheme, runs: HoldoutRun[], batchId: string,
  action: { exampleId?: string } | { plan: TestPlan; digest: string }) {
  const index = runs.findIndex(r => r.batch && r.batch.id === batchId);
  const after = runs[index];
  const batch = after?.batch;
  const before = runs[index + 1];
  if (!batch || batch.templateId !== template.id || batch.undone || before?.baselineFor !== batch.id ||
      batchDigest(template, batch.id) !== batch.digest) return;

  const belongs = (id: string) => id?.startsWith(batch.id + ':');
  let ids: Set<string> | undefined;
  if ('plan' in action) {
    const { plan } = action;
    if (action.digest !== batch.digest || after.correct >= before.correct ||
        [before, after].some(r => r.mode !== plan.mode || r.model !== plan.model ||
          Object.keys(r.predictions).length !== plan.samples.length || plan.samples.some(s => !r.predictions[s.id]))) return;
    // Removing this batch must reproduce the original rule set, including pre-existing examples.
    const original = template.rules.map(r => ({ ...r, examples: r.examples.filter(e => !belongs(e.id)) }));
    if (ruleVersion(original) !== before.version) return;
    ids = new Set(negativeEffects(after).map(e => e.id));
    if (!ids.size) return;
  } else if (action.exampleId !== undefined) {
    if (!batch.effects?.some(e => !e.removed && e.id === action.exampleId)) return;
    ids = new Set([action.exampleId]);
  }

  const remove = (id: string) => belongs(id) && (!ids || ids.has(id));
  const rules = template.rules.map(r => ({ ...r, examples: r.examples.filter(e => !remove(e.id)) }));
  const updated = { ...template, rules };
  const effects = batch.effects?.map(e => remove(e.id) ? { ...e, removed: true } : e);
  const undone = !ids || effects?.every(e => e.removed);
  const replacement = { ...after, batch: { ...batch, digest: batchDigest(updated, batch.id), effects, undone } };
  return { updated, undo: after, replacement, removed: ids?.size ?? batch.added,
    previouslyRemoved: batch.effects?.filter(e => e.removed).length ?? 0 };
}
