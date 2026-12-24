import type { TestCase, TestPlan } from '../../shared/backtest.js';
import type { ContentBlock, ProcessingScheme, RuleExample } from '../../shared/types.js';
import type { Rule } from '../../shared/quick.js';
import { answers, reviewedAnswer } from '../../shared/learning.js';
import { sha256, type WorkbenchDB } from '../db.js';
import { historyRows, type HistoryRow } from '../templateStats.js';
import { adapterIdForMode, resolveDecisionModel } from '../adapters/registry.js';
import { applyLocalPiiRedaction, buildCloudPayload, canonical } from './payloadBuilder.js';

type Input = string | ContentBlock[];
export interface Pair {
  sample: TestCase;
  input: Input;
  rule: Rule;
  guards: string[];
}

export const personal = (example: RuleExample) => example.expected !== undefined;
export const redact = (text: string) =>
  applyLocalPiiRedaction(text, { maskPhone: true, maskEmail: true, maskIdCard: true }).text;
export { canonical };

export function criteria(rule: Rule) {
  const scale = rule.questionType === 'noul' ? [rule.noulThreshold ?? 0.5, rule.noulCriteria] :
    rule.questionType === 'score' ? rule.scoreCriteria : rule.choiceCriteria;
  return JSON.stringify([rule.questionType, rule.instructions.trim(), scale]);
}

export function restoreInput(db: WorkbenchDB, row: HistoryRow): { input: Input; original: string } | undefined {
  const { quick, result, mode } = row;
  if (quick) {
    const text = redact(quick.text);
    if (!quick.hasImage) return { input: text, original: quick.text };
    const image = db.getQuick(quick.id)?.image;
    if (!image) return;
    const [header, data] = image.split(',');
    const input: ContentBlock[] = [];
    if (text.trim()) input.push({ type: 'text', text });
    input.push({ type: 'image', mime_type: header.slice(5, -7), data });
    return { input, original: quick.text };
  }
  const item = db.getMaterialItem(result.itemId);
  const config = db.getWorkspace(result.workspaceId)?.cloudConfig;
  if (!item || !config) return;
  const { input } = buildCloudPayload(item, config);
  const adapter = adapterIdForMode(mode);
  const model = result.model.replace(/ \((local-mock|local)\)$/, '');
  const savedLocalModel = (db.getSettings().localDecisionModel || '').trim();
  const candidateModels =
    mode === 'local'
      ? Array.from(new Set([model, savedLocalModel, 'local-decision'].filter(Boolean)))
      : [model];
  const matched = candidateModels.some((m) => {
    const signature = sha256(JSON.stringify([adapter, m, config, input]));
    return db.getEvaluatedRuleVersions(item.id, signature).get(result.ruleId) === result.ruleVersion;
  });
  if (!matched) return;
  if (typeof input === 'string') return { input: redact(input), original: item.primaryText };
  for (const block of input) if (block.type === 'text') block.text = redact(block.text);
  return { input, original: item.primaryText };
}

export function inputFingerprints(original: string, input: Input) {
  const text = typeof input === 'string' ? input : input.map(b => b.type === 'text' ? b.text : '').join('');
  const files = typeof input === 'string' ? [] : input.flatMap(b => b.type === 'text' ? [] : [sha256(b.data)]);
  return { text, files, fingerprints: [canonical(original), canonical(text), ...files].filter(Boolean) };
}

// Inputs sharing a source, normalized text or attachment must stay on the same side.
export function groupMaterials(pairs: Array<{ sample: Pick<TestCase, 'id' | 'materialGroup'>; guards: string[] }>) {
  const owner = new Map<string, number>();
  const parent = pairs.map((_, i) => i);
  function root(i: number) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  pairs.forEach(({ guards }, i) => {
    for (const key of guards) {
      const other = owner.get(key);
      if (other === undefined) owner.set(key, i);
      else parent[root(i)] = root(other);
    }
  });
  pairs.forEach(({ sample }, i) => { sample.materialGroup = pairs[root(i)].sample.id; });
}

export interface PendingReview {
  row: HistoryRow;
  input: Input;
  guards: string[];
  sample: Pick<TestCase, 'id' | 'materialGroup'>;
}

export function prepareBacktest(db: WorkbenchDB, template: ProcessingScheme, pool = false,
  pending?: { keys: Set<string>; rows: PendingReview[] }) {
  const settings = db.getSettings();
  const rules = template.rules.filter(rule => rule.enabled && (pool || rule.examples.some(personal)));
  const examples = rules.flatMap(rule => rule.examples);
  const excluded = pool ? [...examples,
    ...db.listWorkspaces().flatMap(w => db.listRules(w.id).flatMap(r => r.examples)),
    ...db.listSchemes().flatMap(t => t.rules.flatMap(r => r.examples))] : examples;
  const sources = new Set(excluded.map(e => e.sourceId).filter(Boolean));
  const used = new Set(excluded.map(e => canonical(e.text)).filter(Boolean));
  const reserved = db.holdoutGuards();
  const skipped = { reserved: 0, incompatible: 0, used: 0, duplicate: 0, unavailable: 0 };
  const candidates: Array<Pair & { fingerprints: string[] }> = [];
  const rows = rules.length ? [...historyRows(db)] : [];
  const siblings = new Map<string, string[]>();
  for (const { result } of rows) {
    const ids = siblings.get(result.itemId) ?? [];
    ids.push(result.id);
    siblings.set(result.itemId, ids);
  }
  const sourceItems = new Set(rows.filter(row => sources.has(row.result.id)).map(row => row.result.itemId));
  for (const example of excluded) if (example.sourceItemId) sourceItems.add(example.sourceItemId);
  for (const row of rows) {
    const { result, raw, templateId, quick } = row;
    const isExample = sourceItems.has(result.itemId);
    const target = rules.find(rule => rule.key === row.key && (templateId === template.id ||
      (templateId && (rule.templateSource?.id === templateId || rule.examples.some(e => e.sourceTemplateId === templateId)))));
    const unreviewed = pending?.keys.has(row.key) && !row.flagged && !result.isTrial && raw === undefined;
    if (!isExample && (!target || (!raw && !unreviewed))) continue;
    const restored = restoreInput(db, row);
    if (!restored) {
      if (target && raw) skipped.unavailable++;
      continue;
    }
    const { original, input } = restored;
    const { text, files, fingerprints } = inputFingerprints(original, input);
    if (isExample) {
      fingerprints.forEach(f => used.add(f));
      if (target && raw) skipped.used++;
      continue;
    }
    if (!target) continue;
    const guards = [result.itemId, ...siblings.get(result.itemId)!, ...fingerprints.map(sha256)];
    if (unreviewed && criteria(row.rule) === criteria(target) && !guards.some(key => reserved.has(key))) {
      pending!.rows.push({ row, input, guards, sample: { id: result.id } });
    }
    if (!raw) continue;
    const expected = reviewedAnswer(row.rule, result, raw);
    if (!expected || criteria(row.rule) !== criteria(target) || !answers(target).includes(expected)) {
      skipped.incompatible++;
      continue;
    }
    candidates.push({ rule: target, input, fingerprints, guards, sample: {
      id: result.id, createdAt: result.createdAt, expected, question: target.name,
      source: quick ? 'quick' : 'batch', originalMode: row.mode,
      preview: text.length > 180 ? text.slice(0, 180) + '…' : text, attachments: files.length,
    } });
  }
  const seen = new Set<string>();
  const pairs: Pair[] = [];
  for (const pair of candidates.sort((a, b) => b.sample.createdAt.localeCompare(a.sample.createdAt))) {
    if (pair.fingerprints.some(f => used.has(f))) {
      skipped.used++;
      continue;
    }
    if (pair.guards.some(key => reserved.has(key))) {
      skipped.reserved++;
      continue;
    }
    const key = JSON.stringify([pair.rule.key, typeof pair.input === 'string' ? canonical(pair.input) :
      pair.input.map(block => block.type === 'text' ? canonical(block.text) : sha256(block.data))]);
    if (seen.has(key)) {
      skipped.duplicate++;
      continue;
    }
    seen.add(key);
    pairs.push(pair);
  }
  if (pending) {
    const excluded = new Set([...used].map(sha256));
    pending.rows = pending.rows.filter(p => !p.guards.some(key => excluded.has(key)));
  }
  if (pool) groupMaterials(pairs);
  const mode = settings.adapterMode;
  const model = resolveDecisionModel(settings);
  const plan: TestPlan = {
    mode, model, skipped, examples: examples.filter(personal).length, last: db.lastBacktest(template.id),
    revision: sha256(JSON.stringify([template, mode, model, pairs.map(p => [p.sample, sha256(JSON.stringify(p.input))])])),
    samples: pairs.map(p => p.sample),
  };
  return { plan, pairs };
}
