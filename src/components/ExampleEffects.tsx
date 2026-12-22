import { negativeEffects, type HoldoutRun, type TestPlan } from '../../shared/backtest';

type Batch = NonNullable<HoldoutRun['batch']>;
export type RemoveNegative = (batch: Batch) => void;
export type UndoExamples = (batch: Batch, exampleId?: string) => void;

export function ExampleEffects({ run, plan, undo, removeNegative, pending }: {
  run: HoldoutRun; plan: TestPlan; undo: UndoExamples; removeNegative: RemoveNegative; pending: boolean;
}) {
  const batch = run.batch;
  if (!batch?.effects?.length) return null;
  const samples = new Map(plan.samples.map(s => [s.id, s]));
  const percent = (count: number) => Number((count * 100 / samples.size).toFixed(1));
  const sorted = [...batch.effects].sort((a, b) => (b.correct ?? -1) - (a.correct ?? -1));
  const suspects = negativeEffects(run).length;
  return <div className="effects">
    <div className="desk-line test-actions">
      <strong>个人示例效果 · {batch.added} 条</strong>
      {suspects > 0 && !batch.undone && <button className="btn btn-primary" disabled={pending}
        onClick={() => removeNegative(batch)}>撤销 {suspects} 条负面示例并回测</button>}
    </div>
    <p>{batch.undone ? '已撤销整批示例。' : suspects ? '单独移除后准确率回升的示例还有 ' + suspects + ' 条。' :
      '其余示例中未发现单独移除后准确率回升的情况。'}
      <small>每次仅移除一条，与整批加入时的 {percent(run.correct)}% 比较。示例间可能相互影响，变化不能相加。批量撤销会自动重测整套题。</small></p>
    <div className="test-list">
      {sorted.map(effect => {
        const delta = effect.correct === undefined ? undefined : percent(effect.correct - run.correct);
        return <div className="test-row" key={effect.id}>
          <div className="desk-line">
            <b className={delta && delta > 0 ? 'gain' : delta ? 'loss' : ''}>
              {delta === undefined ? effect.covered ? '结果不完整，无法判断' : '测试集未覆盖此问题' :
                '移除后 ' + percent(effect.correct!) + '% · ' + (delta > 0 ? '+' : '') + delta + ' 个百分点'}
            </b>
            {effect.removed ? <small>已撤销</small> :
              <button className="btn" disabled={pending} onClick={() => undo(batch, effect.id)}>撤销此条</button>}
          </div>
          <small>{effect.question} · 人工答案「{effect.expected}」 · 覆盖 {effect.covered} 题</small>
          <p>{effect.text}</p>
          {!!effect.changes.length && <details><summary>查看答案变化（{effect.changes.length} 题）</summary>
            {effect.changes.map(({ id, prediction }) => {
              const s = samples.get(id)!;
              return <p key={id}>{s.preview || s.question} · 人工 {s.expected} · 整批 {run.predictions[id]} → 移除后 {prediction}</p>;
            })}
          </details>}
        </div>;
      })}
    </div>
  </div>;
}
