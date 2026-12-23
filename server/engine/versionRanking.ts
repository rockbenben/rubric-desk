import type { HoldoutInfo, HoldoutRun, RankingMistake, RankingPlan, TestCase } from '../../shared/backtest.js';
import { suggestCriteria } from './criteriaSuggestions.js';
import { resolveModelId } from '../adapters/geminiDecision.js';
import { sha256, type WorkbenchDB } from '../db.js';
import { conflicts, matchCases, reservedMessage } from './holdout.js';

export function rankingMistakes(groups: Array<{ set: HoldoutInfo; cases: Array<{ sample: TestCase }> }>,
  entries: Array<{ number: number; runs: Array<{ run: HoldoutRun }> }>) {
  const mistakes: RankingMistake[] = [];
  // Runs follow the frozen group order. A completed report has one valid answer per question.
  groups.forEach(({ set, cases }, index) => {
    for (const { sample } of cases) {
      const { id, materialGroup, question, expected, preview } = sample;
      const wrong: Record<number, string> = {};
      for (const entry of entries) {
        const answer = entry.runs[index].run.predictions[id];
        if (answer !== expected) wrong[entry.number] = answer;
      }
      if (Object.keys(wrong).length) mistakes.push({ setId: set.id, id, materialGroup, question, expected, preview, wrong });
    }
  });
  return mistakes;
}

export function rankingPlan(db: WorkbenchDB, id: string, sets: HoldoutInfo[]) {
  const versions = db.listVersions(id);
  const groups = sets.map(set => ({ set, cases: db.holdoutCases(set.id) }));
  if (!versions.length || !groups.length || groups.some(g => !g.cases.length || g.cases.length !== g.set.size)) return;
  const key = sets.map(s => s.id).sort().join(',');
  const settings = db.getSettings();
  const mode = settings.adapterMode;
  const model = resolveModelId(settings.model);
  const guards = db.holdoutGuards();
  const blocked: Record<number, string> = {};
  const samples = groups.flatMap(g => g.cases.map(c => c.sample));
  for (const { number } of versions) {
    const template = db.versionSnapshot(id, number)!;
    if (conflicts(guards, template.rules.flatMap(r => r.examples))) {
      blocked[number] = reservedMessage;
      continue;
    }
    for (const { set, cases } of groups) {
      const reason = matchCases(template, set, cases, guards).blocked;
      if (reason) {
        blocked[number] = sets.length > 1 ? '「' + set.name + '」' + reason : reason;
        break;
      }
    }
  }
  const head = versions[0].number;
  const last = db.lastRanking(id, key, mode, model);
  const plan: RankingPlan = {
    head, last,
    suggestions: last?.mistakes?.length && !blocked[head]
      ? suggestCriteria(db.versionSnapshot(id, head)!, head, last.mistakes, groups) : [],
    set: sets[0], sets, mode, model, blocked,
    attachments: samples.reduce((n, s) => n + s.attachments, 0),
    local: samples.filter(s => s.originalMode === 'mock').length,
    revision: sha256(JSON.stringify([id, versions[0].number, key, mode, model, blocked])),
  };
  return { plan, key, settings, groups, guards };
}
