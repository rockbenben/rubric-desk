import { useState } from 'react';
import { mistakeKind, type HoldoutInfo, type VersionRanking } from '../../shared/backtest';

const filters = ['全部错题', '反复出错', '共同错误', '新增错误', '已纠正错误'] as const;
type Filter = typeof filters[number];

export function RankingMistakes({ ranking, sets }: { ranking: VersionRanking; sets: HoldoutInfo[] }) {
  const versions = ranking.rows.map(row => row.number).sort((a, b) => a - b);
  const [base, setBase] = useState(versions[0]);
  const [target, setTarget] = useState(versions[versions.length - 1]);
  const [filter, setFilter] = useState<Filter>('全部错题');
  if (!ranking.mistakes) return <p>旧排名未保存逐题答案，重新批量回测后可查看错题分析。</p>;
  if (!ranking.mistakes.length) return <p>本次参测版本全部答对，没有错题。</p>;

  const items = ranking.mistakes.map(item => ({
    ...item, kind: mistakeKind(item, base, target), misses: Object.keys(item.wrong).length,
  })).sort((a, b) => b.misses - a.misses);
  const matches = (item: typeof items[number], label: Filter) =>
    label === '全部错题' || (label === '反复出错' ? item.misses >= 2 : label === item.kind);
  const materials = new Map<string, typeof items>();
  for (const item of items) {
    if (!matches(item, filter)) continue;
    const key = JSON.stringify([item.setId, item.materialGroup ?? item.id]);
    const group = materials.get(key);
    if (group) group.push(item);
    else materials.set(key, [item]);
  }
  const options = versions.map(n => <option key={n} value={n}>V{n}</option>);
  return <div className="mistakes">
    <div className="desk-line">
      <h3>错题分析</h3>
      <div className="desk-line">
        <label>基准版本 <select className="select" value={base} onChange={e => {
          const n = Number(e.target.value);
          if (n === target) setTarget(base);
          setBase(n);
        }}>{options}</select></label>
        <span>→</span>
        <label>对比版本 <select className="select" value={target} onChange={e => {
          const n = Number(e.target.value);
          if (n === base) setBase(target);
          setTarget(n);
        }}>{options}</select></label>
      </div>
    </div>
    <small>反复出错指至少两个参测版本答错。共同、新增和已纠正按 V{base} → V{target} 比较。</small>
    <div className="mistake-filters">
      {filters.map(label => <button key={label} className="btn" aria-pressed={filter === label}
        onClick={() => setFilter(label)}>{label} {items.filter(item => matches(item, label)).length}</button>)}
    </div>
    {!materials.size ? <p>没有符合条件的错题。</p> : <>
      <small>{materials.size} 份材料 · 优先显示答错版本最多的题</small>
      <div className="mistake-list">
        {[...materials].map(([key, group]) => <article key={key}>
          <small>{sets.find(set => set.id === group[0].setId)?.name}</small>
          <p>{group[0].preview || '附件材料'}</p>
          {group.map(item => <div key={item.id} className="mistake-question">
            <div className="desk-line">
              <b>{item.question} · 人工答案「{item.expected}」</b>
              <span className={item.kind === '已纠正错误' ? 'gain' : 'loss'}>
                {item.kind} · {item.misses}/{versions.length} 版答错
              </span>
            </div>
            <div className="mistake-answers">
              {versions.map(n => <span key={n} className={item.wrong[n] === undefined ? 'gain' : 'loss'}>
                {n === base ? '基准 ' : n === target ? '对比 ' : ''}V{n} {item.wrong[n] ?? item.expected}
                {item.wrong[n] === undefined ? ' ✓' : ' ✗'}
              </span>)}
            </div>
          </div>)}
        </article>)}
      </div>
    </>}
  </div>;
}
