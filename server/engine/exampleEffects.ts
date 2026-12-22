import type { ExampleEffect, HoldoutRun, TestResult } from '../../shared/backtest.js';
import type { ProcessingScheme } from '../../shared/types.js';
import type { Pair } from './backtestPlan.js';

// Each question is sent separately. Removing an example changes only that rule's requests.
export async function analyzeExamples(template: ProcessingScheme, pairs: Pair[], baseline: HoldoutRun,
  full: HoldoutRun, evaluate: (inputs: Pair[]) => Promise<TestResult[]>, progress: (index: number) => void) {
  const effects: ExampleEffect[] = [];
  const prefix = full.batch!.id + ':';
  for (const rule of template.rules) {
    const added = rule.examples.filter(e => e.id?.startsWith(prefix));
    if (!added.length) continue;
    const affected = pairs.filter(p => p.rule === rule);
    for (const example of added) {
      const effect: ExampleEffect = {
        id: example.id, text: example.text, expected: example.expected!, question: rule.name,
        covered: affected.length, changes: [],
      };
      effects.push(effect);
      if (!affected.length) continue;
      // With only one addition to this rule, the baseline already tested this exact prompt.
      let predictions = baseline.predictions;
      if (added.length > 1) {
        progress(effects.length);
        const without = { ...rule, examples: rule.examples.filter(e => e.id !== example.id) };
        const results = await evaluate(affected.map(p => ({ ...p, rule: without })));
        if (results.length !== affected.length || results.some(r => !r.after || r.error)) continue;
        predictions = Object.fromEntries(results.map(r => [r.id, r.after!]));
      }
      effect.correct = full.correct;
      for (const { sample: { id, expected } } of affected) {
        const prediction = predictions[id];
        if (prediction === full.predictions[id]) continue;
        effect.changes.push({ id, prediction });
        effect.correct += Number(prediction === expected) - Number(full.predictions[id] === expected);
      }
    }
  }
  return effects;
}
