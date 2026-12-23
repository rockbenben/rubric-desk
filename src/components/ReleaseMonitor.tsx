import { useEffect, useRef, useState } from 'react';
import { Activity, X } from 'lucide-react';
import type { Counts, ReleaseMonitor } from '../../shared/learning';
import { api } from '../api';

export const accuracy = ({ correct, reviewed }: Counts) =>
  reviewed ? Number((100 * correct / reviewed).toFixed(2)) + '%' : '暂无复核';

export function MonitorButton({ monitor, open }: { monitor: ReleaseMonitor; open: () => void }) {
  const current = monitor.versions[0];
  return <button className="plain monitor-link" onClick={open}>
    <Activity size={15}/>上线监控 · V{current.number} · {accuracy(current.actual)}
  </button>;
}

export function MonitorDialog({ id, name, monitor, reload, close, rollback, pending }: {
  id: string; name: string; monitor: ReleaseMonitor; reload: () => Promise<void>; close: () => void;
  rollback: () => Promise<void>; pending: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [minimum, setMinimum] = useState(String(monitor.minimum));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [current, previous] = monitor.versions;
  const valid = minimum !== '' && Number(minimum) >= 0 && Number(minimum) <= 100;
  const busy = pending || saving;
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function save() {
    if (!valid || busy) return;
    setSaving(true); setError(''); setNotice('');
    try {
      await api.saveWarning(id, Number(minimum));
      await reload();
      setNotice('预警门槛已保存。');
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  }
  return <dialog ref={dialog} className="desk-editor monitor-dialog" onCancel={e => busy ? e.preventDefault() : close()}>
    <div className="desk-line">
      <h2>上线监控 · {name}</h2>
      <button className="plain" aria-label="关闭上线监控" disabled={busy} onClick={close}><X size={18}/></button>
    </div>
    <section>
      <div className="desk-line"><strong>正式版 V{current.number} · 人工复核准确率</strong>
        <b className={monitor.warning ? 'below-limit' : ''}>{accuracy(current.actual)}</b></div>
      <div>答对 {current.actual.correct} 题 · 有效复核 {current.actual.reviewed} 题 · 共判断 {current.actual.total} 题</div>
      {monitor.warning && <strong role="alert">准确率低于 {monitor.minimum}% 的预警门槛</strong>}
      <div className="desk-line">
        <label>预警门槛（%） <input type="number" className="input" min="0" max="100" step="any"
          value={minimum} disabled={busy} onChange={e => { setMinimum(e.target.value); setNotice(''); }}/></label>
        <button className="btn" disabled={busy || !valid || Number(minimum) === monitor.minimum} onClick={save}>保存门槛</button>
      </div>
      <small>至少一条有效复核后开始预警。仅统计真实模型，模拟、试运行和自动确认不计入。此设置不影响上线审核。</small>
    </section>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    <h3>正式版本记录</h3>
    <div className="monitor-table">
      <table><thead><tr><th>版本</th><th>快速判断</th><th>批量处理</th><th>综合准确率</th></tr></thead>
        <tbody>{monitor.versions.map(v => <tr key={v.number}>
          <th>V{v.number}</th>
          {[v.quick, v.batch].map((c, i) => <td key={i}>{c.reviewed ? c.correct + ' / ' + c.reviewed : '—'}</td>)}
          <td>{accuracy(v.actual)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <small>分项显示答对数 / 有效复核数。重复复核以最后一次为准，无法确定版本的旧记录仅计入历版总统计。</small>
    {previous && <div className="desk-line monitor-footer">
      <small>回退会另存为新正式版，保留历史和已有工作区。</small>
      <button className="btn btn-primary" disabled={busy} onClick={async () => {
        try { await rollback(); close(); }
        catch (e) { setError(e instanceof Error ? e.message : String(e)); }
      }}>回退到 V{previous.number}</button>
    </div>}
  </dialog>;
}
