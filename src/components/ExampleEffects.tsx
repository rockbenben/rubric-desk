import * as i18n from '../i18n';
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
      <strong>{i18n.inline("个人示例效果 ·", 0, 1)}{batch.added}{i18n.inline("条", 1, 0)}</strong>
      {suspects > 0 && !batch.undone && <button className="btn btn-primary" disabled={pending}
        onClick={() => removeNegative(batch)}>{i18n.inline("撤销", 0, 1)}{suspects}{i18n.inline("条负面示例并回测", 1, 0)}</button>}
    </div>
    <p>{batch.undone ? i18n.t("已撤销整批示例。") : suspects ? i18n.t("单独移除后准确率回升的示例还有 ") + suspects + i18n.t(" 条。") :
      i18n.t("其余示例中未发现单独移除后准确率回升的情况。")}
      <small>{i18n.inline("每次仅移除一条，与整批加入时的", 0, 1)}{percent(run.correct)}{i18n.inline("% 比较。示例间可能相互影响，变化不能相加。批量撤销会自动重测整套题。", 2, 0)}</small></p>
    <div className="test-list">
      {sorted.map(effect => {
        const delta = effect.correct === undefined ? undefined : percent(effect.correct - run.correct);
        return <div className="test-row" key={effect.id}>
          <div className="desk-line">
            <b className={delta && delta > 0 ? 'gain' : delta ? 'loss' : ''}>
              {delta === undefined ? effect.covered ? i18n.t("结果不完整，无法判断") : i18n.t("测试集未覆盖此问题") :
                i18n.t("移除后 ") + percent(effect.correct!) + '% · ' + (delta > 0 ? '+' : '') + delta + i18n.t(" 个百分点")}
            </b>
            {effect.removed ? <small>{i18n.t("已撤销")}</small> :
              <button className="btn" disabled={pending} onClick={() => undo(batch, effect.id)}>{i18n.t("撤销此条")}</button>}
          </div>
          <small>{effect.question}{i18n.inline("· 人工答案「", 1, 2)}{effect.expected}{i18n.inline("」 · 覆盖", 2, 1)}{effect.covered}{i18n.inline("题", 1, 0)}</small>
          <p>{effect.text}</p>
          {!!effect.changes.length && <details><summary>{i18n.inline("查看答案变化（", 0, 2)}{effect.changes.length}{i18n.inline("题）", 1, 0)}</summary>
            {effect.changes.map(({ id, prediction }) => {
              const s = samples.get(id)!;
              return <p key={id}>{s.preview || s.question}{i18n.inline("· 人工", 1, 1)}{s.expected}{i18n.inline("· 整批", 1, 1)}{run.predictions[id]}{i18n.inline("→ 移除后", 1, 1)}{prediction}</p>;
            })}
          </details>}
        </div>;
      })}
    </div>
  </div>;
}
