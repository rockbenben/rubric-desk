import * as i18n from '../i18n';
import { useEffect, useRef, useState } from 'react';
import { SupplementPanel } from './SupplementPanel';
import { ReleaseScores } from './CriteriaReview';
import { VersionRankingPanel } from './VersionRankingPanel';
import { X } from 'lucide-react';
import type { ProcessingScheme, RuleExample, SchemeVersion, VersionDetail, VersionScore } from '../../shared/types';
import type { Rule } from '../../shared/quick';
import { api } from '../api';

const date = (at: string) => new Date(at).toLocaleString(i18n.getLocale(), { hour12: false });
const group = (s: VersionScore) => JSON.stringify([s.setId, s.mode, s.model]);
const percentage = (n: number, size: number) => Number((100 * n / size).toFixed(1));

function Scores({ left, right }: { left: VersionScore[]; right: VersionScore[] }) {
  const a = new Map(left.map(s => [group(s), s]));
  const b = new Map(right.map(s => [group(s), s]));
  const groups = new Map([...a, ...b]);
  const cell = (s?: VersionScore) => s ?
    <div><b>{percentage(s.correct, s.size)}%</b> · {s.correct}/{s.size}{i18n.inline("正确", 1, 2)}<small>{date(s.at)}</small></div> : <div>{i18n.t("未回测")}</div>;
  return <>
    <h3>{i18n.t("独立测试集准确率")}</h3>
    {!groups.size && <p>{i18n.t("这两个版本暂无独立回测成绩。")}</p>}
    {[...groups].map(([key, s]) => {
      const first = a.get(key);
      const second = b.get(key);
      const delta = first && second ? percentage(second.correct - first.correct, s.size) : undefined;
      return <section key={key}>
        <div className="desk-line">
          <strong>{s.setName} · {s.mode === 'mock' ? i18n.t("本地模拟") : s.mode === 'local' ? i18n.t("本地模型") : i18n.t("云端")} · {s.model}</strong>
          {delta !== undefined && <b className={delta > 0 ? 'gain' : delta < 0 ? 'loss' : ''}>
            {delta > 0 ? '+' : ''}{delta}{i18n.inline("个百分点", 1, 0)}</b>}
        </div>
        <div className="version-pair">{cell(first)}{cell(second)}</div>
      </section>;
    })}
    <small>{i18n.t("按同一测试集、引擎和模型的最近完整成绩对比，变化量为右侧减左侧。模拟成绩仅用于检查流程。")}</small>
  </>;
}

function criteria(rule?: Rule) {
  if (!rule) return '';
  const lines = [rule.name + (rule.enabled ? '' : i18n.t("（已停用）")), rule.instructions];
  if (rule.questionType === 'noul') {
    lines.push(i18n.t("是非判断 · 阈值 ") + (rule.noulThreshold ?? 0.5));
    if (rule.noulCriteria) lines.push(i18n.t("是 · ") + rule.noulCriteria.true_description, i18n.t("否 · ") + rule.noulCriteria.false_description);
  } else if (rule.questionType === 'choice') {
    lines.push(i18n.t("分类判断"), ...Object.entries(rule.choiceCriteria ?? {}).map(([label, text]) => label + ' · ' + text));
  } else {
    lines.push(i18n.t("评分判断"), ...(rule.scoreCriteria ?? []).map((text, i) => i + ' · ' + text));
  }
  return lines.join('\n');
}

function example(e?: RuleExample) {
  return e ? [i18n.exampleLabel(e), e.text, e.note].filter(Boolean).join('\n') : '';
}

function Row({ a, b }: { a: string; b: string }) {
  return <div className={'version-pair values' + (a !== b ? ' changed' : '')}>
    <div>{a || '—'}</div><div>{b || '—'}</div>
  </div>;
}

function RuleChanges({ left, right }: { left?: Rule; right?: Rule }) {
  const a = new Map(left?.examples.map(e => [e.id, e]));
  const b = new Map(right?.examples.map(e => [e.id, e]));
  const keys = [...new Set([...a.keys(), ...b.keys()])];
  const same = keys.filter(k => example(a.get(k)) === example(b.get(k)));
  const rows = keys.filter(k => example(a.get(k)) !== example(b.get(k)));
  const status = !left ? i18n.t("新增问题") : !right ? i18n.t("移除问题") :
    criteria(left) !== criteria(right) ? i18n.t("标准变化") : i18n.t("标准相同");
  return <section>
    <div className="desk-line"><strong>{right?.name || left?.name} · {status}</strong>
      <small>{i18n.inline("示例新增", 0, 1)}{rows.filter(k => !a.has(k)).length}{i18n.inline("· 移除", 1, 1)}{rows.filter(k => !b.has(k)).length}{i18n.inline("· 修改", 1, 1)}{rows.filter(k => a.has(k) && b.has(k)).length}</small></div>
    <Row a={criteria(left)} b={criteria(right)}/>
    {rows.map(k => <Row key={k} a={example(a.get(k))} b={example(b.get(k))}/>)}
    {!!same.length && <details><summary>{i18n.inline("相同示例（", 0, 2)}{same.length}{i18n.t("）")}</summary>
      {same.map(k => <p key={k}>{example(a.get(k))}</p>)}</details>}
  </section>;
}

function Compare({ left, right }: { left: VersionDetail; right: VersionDetail }) {
  const a = left.template;
  const b = right.template;
  const keys = [...new Set([...a.rules, ...b.rules].map(r => r.key))];
  const info = (t: ProcessingScheme) => [t.name, t.category, t.description, i18n.t("字段 · ") + (t.selectedFields.join('、') || i18n.t("默认")),
    i18n.t("问题顺序 · ") + t.rules.map(r => r.name).join(' → ')].filter(Boolean).join('\n');
  return <>
    <Scores left={left.scores} right={right.scores}/>
    <h3>{i18n.t("判断标准与示例")}</h3>
    <Row a={info(a)} b={info(b)}/>
    {keys.map(k => <RuleChanges key={k} left={a.rules.find(r => r.key === k)} right={b.rules.find(r => r.key === k)}/>)}
  </>;
}

export function VersionHistory({ template, reload, close, supplement }: {
  supplement?: number;
  template: ProcessingScheme; reload: () => Promise<void>; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(template.name);
  const [versions, setVersions] = useState<SchemeVersion[]>([]);
  const [left, setLeft] = useState(0);
  const [right, setRight] = useState(0);
  const [pair, setPair] = useState<VersionDetail[]>();
  const [ranking, setRanking] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<i18n.UiMessage>('');
  const [notice, setNotice] = useState<i18n.UiMessage>('');
  const head = versions[0]?.number;
  const active = versions.find(v => !v.review || v.review.published)?.number;
  const review = versions[0]?.review;
  const candidate = (n: number) => versions.some(v => v.number === n && v.review && !v.review.published);
  function display(list: SchemeVersion[]) {
    setVersions(list);
    const live = list.find(v => !v.review || v.review.published)!;
    setLeft(live === list[0] ? (list[1] ?? live).number : live.number);
    setRight(list[0].number);
  }
  useEffect(() => {
    let live = true;
    dialog.current?.showModal();
    api.versions(template.id).then(list => { if (live) display(list); }).catch(e => { if (live) setError(i18n.errorMessage(e)); });
    return () => { live = false; };
  }, [template.id]);
  useEffect(() => {
    if (!left || !right || ranking) return;
    let live = true;
    setPair(undefined);
    const first = api.versionDetail(template.id, left);
    Promise.all([first, left === right ? first : api.versionDetail(template.id, right)]).then(result => {
      if (live) setPair(result);
    }).catch(e => { if (live) setError(i18n.errorMessage(e)); });
    return () => { live = false; };
  }, [template.id, left, right, ranking]);

  const publish = async () => {
    if (!review || pending || review.blocked || review.published) return;
    setPending(true); setError(''); setNotice('');
    try {
      await api.publishVersion(template.id, head);
      display(await api.versions(template.id));
      setRanking(false);
      setNotice(i18n.parts('V', head, i18n.message(" 已上线，后续快速判断和新应用的批量模板将使用此版本。")));
      await reload();
    } catch (e) { setError(i18n.errorMessage(e)); }
    finally { setPending(false); }
  };

  const restore = async (number: number) => {
    setPending(true); setError(''); setNotice('');
    try {
      const restored = await api.restoreVersion(template.id, number, head);
      setName(restored.name);
      setRanking(false);
      const list = await api.versions(template.id);
      display(list);
      setNotice(i18n.parts(i18n.message("已将 V"), number, i18n.message(" 恢复为 V"), list[0].number, i18n.message("，原版本仍可恢复。")));
      await reload();
    } catch (e) { setError(i18n.errorMessage(e)); }
    finally { setPending(false); }
  };

  return <dialog ref={dialog} className="desk-editor backtest versions"
    onCancel={e => pending ? e.preventDefault() : close()}>
    <div className="desk-line"><h2>{i18n.inline("版本历史 ·", 0, 1)}{name}</h2>
      <button className="plain" disabled={pending} aria-label={i18n.t("关闭版本历史")} onClick={close}><X size={18}/></button></div>
    {head && <div className="version-tabs">
      <button className="plain" aria-pressed={!ranking} disabled={pending} onClick={() => setRanking(false)}>{i18n.t("版本对比")}</button>
      <button className="plain" aria-pressed={ranking} disabled={pending} onClick={() => {
        setNotice(''); setError(''); setRanking(true);
      }}>{i18n.t("批量回测")}</button>
    </div>}
    {review && !review.published && <section className="release-review">
      <div className="desk-line">
        <strong>{i18n.inline("上线审核 · 正式版 V", 0, 2)}{active}{i18n.inline("→ 候选版 V", 1, 2)}{head}</strong>
        <button className="btn btn-primary" disabled={pending || !!review.blocked} onClick={publish}>{i18n.inline("确认上线 V", 0, 2)}{head}</button>
      </div>
      <ReleaseScores review={review}/>
      <p><b className={review.blocked ? 'loss' : 'gain'}>{review.blocked ?? i18n.t("已达标，等待确认")}</b></p>
      <SupplementPanel key={head} autoPreview={supplement === head} id={template.id} target={head} review={review} busy={pending} setBusy={setPending}
        refresh={async () => {
          display(await api.versions(template.id));
          setRanking(false);
          await reload();
        }}/>
      <small>{review.mode === 'mock' ? i18n.t("本地模拟成绩仅用于验证流程，不能证明真实模型效果。") : review.model + ' · '}
        {i18n.inline("确认前快速判断和批量处理继续使用 V", 2, 2)}{active}{i18n.t("。")}</small>
    </section>}
    {error && <p role="alert">{i18n.known(error)}</p>}
    {notice && <p role="status">{i18n.known(notice)}</p>}
    {ranking ? <VersionRankingPanel template={template} versions={versions} pending={pending}
      setPending={setPending} restore={restore} refresh={async () => {
        display(await api.versions(template.id));
        await reload();
      }}/> : <>
    {!!head && <>
      <div className="version-pair selectors">
        {[left, right].map((n, i) => <div key={i}>
          <select className="select" aria-label={i ? i18n.t("对比版本") : i18n.t("基准版本")} disabled={pending} value={n}
            onChange={e => { setNotice(''); setError(''); (i ? setRight : setLeft)(Number(e.target.value)); }}>
            {versions.map(v => <option key={v.number} value={v.number}>
              V{v.number}{v.number === active ? i18n.t("（正式）") : candidate(v.number) ? i18n.t("（候选）") : ' · '}{v.reason} · {v.examples}{i18n.inline("条示例 ·", 1, 1)}{date(v.at)}
            </option>)}
          </select>
          {n === active ? <small>{i18n.inline("当前正式版 V", 0, 2)}{active}</small> : candidate(n) ? <small>{i18n.t("未上线")}</small> :
            <button className="plain" disabled={pending || !pair} onClick={() => restore(n)}>{i18n.inline("恢复 V", 0, 2)}{n}</button>}
        </div>)}
      </div>
      <small>{i18n.t("恢复会将模板信息、所选字段、判断标准和示例一起保存为新版本。原有判断与批量工作区不变。")}</small>
    </>}
    {!pair && !error && <p>{i18n.t("正在读取本机版本…")}</p>}
    {pair && left === right && <p>{head === 1 ? i18n.t("目前只有一个版本。下次保存修改后即可对比。") : i18n.t("两侧选中了同一版本，请切换一侧查看差异。")}</p>}
    {pair && left !== right && <Compare left={pair[0]} right={pair[1]}/>}
    {pair && left === right && <>
      <h3>{pair[0].template.name} · V{left}</h3>
      {pair[0].scores.map(s => <p key={group(s)}>{s.setName} · {s.mode === 'mock' ? i18n.t("本地模拟") : s.mode === 'local' ? i18n.t("本地模型") : i18n.t("云端")} · {s.model} ·
        {percentage(s.correct, s.size)}%（{s.correct}/{s.size}{i18n.t("）")}</p>)}
      {pair[0].template.rules.map(r => <section className="snapshot" key={r.key}>
        <div>{criteria(r)}</div>
        {r.examples.map(e => <div key={e.id}>{example(e)}</div>)}
      </section>)}
    </>}
    </>}
  </dialog>;
}
