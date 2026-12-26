import { confirmAction } from '../confirmAction';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, BookmarkPlus, ChevronRight, CircleHelp, Copy, FileCheck2, History, ImagePlus,
  Inbox, ListOrdered, MessageSquareText, Pencil, Plus, Search, ShieldCheck, Star, Trash2, X, Zap } from 'lucide-react';
import type { AppSettings, ProcessingScheme } from '../../shared/types';
import { presets, question, type QuickRecord, type Template } from '../../shared/quick';
import {
  classifyQuickFile,
  decodeTextBuffer,
  formatByteSize,
  QUICK_FILE_ACCEPT,
  QUICK_MAX_TEXT_BYTES,
} from '../../shared/inputLimits';
import { api } from '../api';
import { hasDraggedFiles, type PendingQuickDrop } from '../fileDrop';
import type { Capture } from '../../shared/capture';
import { DesktopShortcuts } from './DesktopShortcuts';
import { accuracy, DeclineSummary, MonitorButton, MonitorDialog } from './ReleaseMonitor';
import { PriorityReviewDialog } from './PriorityReviewDialog';
import { ValidationReminders } from './ValidationReminders';
import { VersionHistory } from './VersionHistory';
import { Holdouts } from './Holdouts';
import { Backtest } from './Backtest';
import { ReviewAnswer } from './ReviewAnswer';
import { DailyReviewCard } from './DailyReviewCard';
import type { DailyReviews, TemplateStats, Counts } from '../../shared/learning';
import { TemplateEditor } from './TemplateEditor';

export type Page = 'quick' | 'library' | 'batch' | 'history';
const icons = [MessageSquareText, ListOrdered, Inbox, ShieldCheck, FileCheck2, Copy];
const labels = { noul: '是非', choice: '分类', score: '评分' };
const blank: Template = { name: '', description: '', category: '我的模板', selectedFields: [], rules: [question('')] };
const date = (s: string) => new Date(s).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function Rate({ counts, label }: { counts?: Counts; label: string }) {
  const { correct = 0, reviewed = 0, total = 0, invalid = 0 } = counts ?? {};
  return <div className="rate">
    <div className="desk-line"><span>{label}</span>
      <b>{reviewed ? Number((100 * correct / reviewed).toFixed(1)) + '%' : '暂无数据'}</b></div>
    {total > 0 && <small>正确 {correct} / 复核 {reviewed} · 共 {total} 题{invalid > 0 && ' · 无法比对 ' + invalid}</small>}
  </div>;
}

export function Daily({ page, navigate, schemes, reload, settings, refreshReviews, pendingDrop, onConsumeDrop, onDropNative }: {
  refreshReviews: () => Promise<void>;
  page: Page;
  navigate: (page: Page) => void;
  schemes: ProcessingScheme[];
  reload: () => Promise<void>;
  settings: AppSettings;
  pendingDrop?: PendingQuickDrop | null;
  onConsumeDrop?: (id: number) => void;
  onDropNative?: (event: DragEvent) => void;
}) {
  const [pending, setPending] = useState<Capture>();
  const [text, setText] = useState('');
  const [image, setImage] = useState<string>();
  const [custom, setCustom] = useState('');
  const [snapshotSource, setSnapshotSource] = useState<string>();
  const [snapshot, setSnapshot] = useState<ProcessingScheme>();
  const [selected, setSelected] = useState('');
  const [librarySearch, setLibrarySearch] = useState('');
  const [historySearch, setHistorySearch] = useState('');
  const [filter, setFilter] = useState('全部');
  const [stars, setStars] = useState<string[]>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('desk-stars') || '[]');
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  });
  const [daily, setDaily] = useState<DailyReviews>();
  const [priority, setPriority] = useState<{ template: ProcessingScheme; target: number; daily?: DailyReviews }>();
  const [versions, setVersions] = useState<{ template: ProcessingScheme; supplement?: number }>();
  const [holdouts, setHoldouts] = useState<ProcessingScheme>();
  const [backtest, setBacktest] = useState<ProcessingScheme>();
  const [monitorId, setMonitorId] = useState('');
  const [rollingBack, setRollingBack] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [stats, setStats] = useState<TemplateStats>();
  const [history, setHistory] = useState<QuickRecord[]>([]);
  const [record, setRecord] = useState<QuickRecord>();
  const [editor, setEditor] = useState<{ value: Template; id?: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const consumedDropId = useRef(0);
  const file = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const questionField = useRef<HTMLInputElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const templates = [...schemes, ...presets].sort((a, b) => Number(stars.includes(b.id)) - Number(stars.includes(a.id)));
  const choices = snapshot ? [snapshot, ...templates] : templates;
  const active = choices.find(t => t.id === selected);
  const library = page === 'library';
  const quick = page === 'quick';
  const cloud = settings.adapterMode === 'gemini';
  const search = quick ? '' : library ? librarySearch : historySearch;
  const setSearch = library ? setLibrarySearch : setHistorySearch;
  const searchLabel = library ? '搜索模板或问题' : '搜索材料、模板或复核结论';
  const query = search.trim().toLowerCase();
  const clearSearch = () => {
    setSearch('');
    searchField.current?.focus();
  };
  const showError = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  useEffect(() => { api.history().then(setHistory).catch(showError); }, []);
  useEffect(() => {
    let current = true;
    let sequence = 0;
    const refresh = () => {
      const request = ++sequence;
      void api.dashboard(monitorId).then(data => {
        if (current && request === sequence) {
          setStats(data.stats);
          setDaily(data.daily);
        }
      }).catch(e => { if (current && request === sequence) showError(e); });
    };
    void refresh();
    window.addEventListener('focus', refresh);
    let timer: number;
    function nextDay() {
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(() => { refresh(); nextDay(); }, midnight.getTime() - Date.now() + 100);
    }
    nextDay();
    return () => { current = false; window.clearTimeout(timer); window.removeEventListener('focus', refresh); };
  }, [page, history, schemes, monitorId, settings, versions, holdouts, backtest, priority]);
  useEffect(() => {
    const reset = () => {
      dragDepth.current = 0;
      setDragging(false);
    };
    window.addEventListener('drop', reset);
    window.addEventListener('dragend', reset);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('drop', reset);
      window.removeEventListener('dragend', reset);
      window.removeEventListener('blur', reset);
    };
  }, []);
  useEffect(() => {
    if (!pendingDrop || pendingDrop.id === consumedDropId.current) return;
    consumedDropId.current = pendingDrop.id;
    onConsumeDrop?.(pendingDrop.id);
    if (busy) {
      setError('正在判断中，请等待当前判断完成后再拖入文件。');
      return;
    }
    if (pendingDrop.error) {
      setError(pendingDrop.error);
      return;
    }
    if (pendingDrop.file) {
      void attach(pendingDrop.file);
      requestAnimationFrame(() => field.current?.focus());
    }
  }, [pendingDrop, busy, record, onConsumeDrop]);
  const useTemplate = (id: string) => {
    if (record) {
      setText(record.text);
      setImage(record.image);
    }
    setSelected(id);
    setRecord(undefined);
    setError('');
    navigate('quick');
    requestAnimationFrame(() => field.current?.focus());
  };
  const attach = async (f: File) => {
    try {
      let kind = classifyQuickFile({ name: f.name, type: f.type, size: f.size });
      if (kind.kind === 'needs_sniff') {
        const sample = new Uint8Array(await f.slice(0, 8192).arrayBuffer());
        kind = classifyQuickFile({ name: f.name, type: f.type, size: f.size }, sample);
      }
      if (kind.kind === 'error') {
        setError(kind.message);
        return;
      }
      if (kind.kind === 'text') {
        const decoded = decodeTextBuffer(new Uint8Array(await f.arrayBuffer()));
        if (!decoded.isText) {
          setError('该文件包含二进制内容，无法作为纯文本读取。请使用批量处理。');
          return;
        }
        if (!decoded.text.trim()) {
          setError('该文本文件为空，请重新选择。');
          return;
        }
        if (record) {
          setImage(undefined);
          setRecord(undefined);
        }
        setError('');
        setText(decoded.text);
        return;
      }
      if (kind.kind !== 'image') return;
      const imageMime = kind.mimeType;
      const reader = new FileReader();
      reader.onload = async () => {
        const raw = String(reader.result || '');
        const comma = raw.indexOf(',');
        if (comma < 0) {
          setError('无法读取图片，请重新选择。');
          return;
        }
        const preview = new Image();
        preview.src = `data:${imageMime};base64,${raw.slice(comma + 1)}`;
        try {
          await preview.decode();
        } catch {
          setError('无法解码图片，请检查文件是否损坏或重新选择图片。');
          return;
        }
        if (record) {
          setText('');
          setRecord(undefined);
        }
        setError('');
        setImage(preview.src);
      };
      reader.onerror = () => setError('无法读取图片，请重新选择。');
      reader.readAsDataURL(f);
    } catch {
      setError('无法读取该文件（可能为文件夹或缺少读取权限）。文件夹或多文件请使用批量处理。');
    }
  };
  const customTemplate = { ...blank, rules: [question(custom.trim().slice(0, 48), custom.trim())] };
  const missing = !text.trim() && !image
    ? { field, hint: '请输入文字或添加图片' }
    : !active && !custom.trim()
      ? { field: questionField, hint: '请填写判断问题或选择模板' }
      : undefined;
  const run = async () => {
    if (busy) return;
    if (missing) {
      missing.field.current?.focus();
      return;
    }
    const textBytes = new TextEncoder().encode(text).length;
    if (textBytes > QUICK_MAX_TEXT_BYTES) {
      setError(`文本内容超过 1 MB 上限（当前 ${formatByteSize(textBytes)}）。大段材料请使用批量处理。`);
      return;
    }
    if (cloud && !await confirmAction('将向 Gemini 发送脱敏后的正文、问题及示例，以及分类或评分标准。' +
      (image ? '图片将原样发送，请先检查敏感内容。' : '') + '确认继续？')) return;
    setBusy(true);
    setError('');
    try {
      const template = active?.id === 'snapshot' ? { ...active, id: snapshotSource } :
        active ?? { ...customTemplate, name: custom.trim().slice(0, 48) };
      const result = await api.judge({ text, image, mode: settings.adapterMode, template });
      setHistory(old => [result, ...old]);
      setRecord(result);
    } catch (e) { showError(e); } finally { setBusy(false); }
  };
  const open = async (item: QuickRecord) => {
    try {
      const loaded = item.hasImage ? await api.getQuick(item.id) : item;
      setRecord(loaded);
      setError('');
      navigate('quick');
      window.scrollTo(0, 0);
    } catch (e) { showError(e); }
  };
  const review = async (ruleId: string, value: string) => {
    if (!record || busy || !value.trim()) return false;
    setBusy(true);
    try {
      const next = await api.reviewQuick(record.id, ruleId, value);
      setHistory(old => old.map(h => h.id === next.id ? next : h));
      setRecord(next);
      return true;
    } catch (e) { showError(e); return false; } finally { setBusy(false); }
  };
  const visible = library ? templates.filter(t =>
    (filter === '全部' || (filter === '收藏' ? stars.includes(t.id) : filter === '我的' ? schemes.includes(t) : presets.includes(t))) &&
    [t.name, t.description, ...t.rules.map(r => r.instructions)].join(' ').toLowerCase().includes(query)) : templates.slice(0, 4);
  const recent = quick ? history.slice(0, 3) : history.filter(h =>
    [h.template.name, h.text, ...Object.values(h.reviews)].join(' ').toLowerCase().includes(query));
  const applyCapture = (capture: Capture) => {
    setText(capture.text);
    setImage(capture.image);
    setRecord(undefined);
    setError('');
    setPending(undefined);
    navigate('quick');
    requestAnimationFrame(() => {
      window.scrollTo(0, 0);
      field.current?.focus();
    });
  };
  const receive = (capture: Capture) => {
    if (busy || priority || monitorId || editor || versions || holdouts || backtest || pending || document.querySelector('.modal-backdrop') || (!record && (text || image))) {
      setPending(capture);
      if (!priority && !editor && !versions && !holdouts && !backtest) {
        navigate('quick');
        window.scrollTo(0, 0);
      }
    } else {
      applyCapture(capture);
    }
  };
  const monitored = schemes.find(s => s.id === monitorId);
  const startDaily = (plan: DailyReviews) => {
    const task = plan.tasks[0];
    const template = schemes.find(s => s.id === task?.templateId);
    setPriority(template ? { template, target: task.target, daily: plan } : undefined);
  };
  const monitor = stats?.[monitorId]?.monitor;
  const rollback = async (template: ProcessingScheme) => {
    const data = stats?.[template.id]?.monitor;
    if (!data || rollingBack || !data.versions[1]) return;
    setRollingBack(true); setFeedback('');
    try {
      const [active, previous] = data.versions;
      await api.restoreVersion(template.id, previous.number, data.head, active.number);
      await reload();
      setFeedback('「' + template.name + '」已回退到 V' + previous.number + '，另存为正式版 V' + (data.head + 1) + '。');
    } finally { setRollingBack(false); }
  };
  return <>
    {daily && (library || daily.tasks.length > 0 || daily.completed > 0 || daily.forecast.length > 0) &&
      <DailyReviewCard library={library} daily={daily} schemes={schemes} start={() => startDaily(daily)} save={async limit => {
        await api.setDailyLimit(limit);
        const data = await api.dashboard(monitorId);
        setStats(data.stats);
        setDaily(data.daily);
      }}/>}
    <ValidationReminders stats={stats} schemes={schemes} library={library}
      prioritize={(template, target) => setPriority({ template, target })}
      open={(template, supplement) => setVersions({ template, supplement })}/>
    {priority && <PriorityReviewDialog key={priority.daily?.tasks[0].results.join(',')} daily={priority.daily} id={priority.template.id} name={priority.template.name} target={priority.target}
      close={() => setPriority(undefined)} supplement={() => {
        setVersions({ template: priority.template, supplement: priority.target });
        setPriority(undefined);
      }} refresh={async () => {
        const [list, current] = await Promise.all([api.history(), record && api.getQuick(record.id), refreshReviews()]);
        setHistory(list);
        if (current) setRecord(current);
        if (priority.daily) {
          const data = await api.dashboard();
          setDaily(data.daily);
          setStats(data.stats);
          startDaily(data.daily);
        }
      }}/>}
    {versions && <VersionHistory template={versions.template} supplement={versions.supplement}
      reload={reload} close={() => setVersions(undefined)}/>}
    {schemes.map(t => {
      const data = stats?.[t.id]?.monitor;
      if (!data || (!data.warning && !data.decline.warning)) return null;
      const [current, previous] = data.versions;
      return <div role="alert" className="desk-line monitor-warning" key={t.id}>
        <div className="warning-reasons">
          <b>{data.decline.warning ? '近期准确率下滑预警' : '准确率预警'} · {t.name} V{current.number}</b>
          {data.decline.warning && <DeclineSummary monitor={data}/>}
          {data.warning && <span>累计准确率 {accuracy(current.actual)}（{current.actual.correct}/{current.actual.reviewed}）
            低于 {data.minimum}%</span>}
        </div>
        <div className="desk-line">
          <button className="plain" onClick={() => setMonitorId(t.id)}>{data.decline.warning ? '查看下滑原因' : '查看监控'}</button>
          {previous && <button className="btn" disabled={rollingBack || busy}
            onClick={() => rollback(t).catch(e => setFeedback(e.message))}>回退到 V{previous.number}</button>}
        </div>
      </div>;
    })}
    {feedback && <div className="desk-line monitor-feedback" role="status">{feedback}
      <button className="plain" aria-label="关闭提示" onClick={() => setFeedback('')}><X size={16}/></button></div>}
    {monitor && monitored && <MonitorDialog id={monitorId} name={monitored.name} monitor={monitor}
      reload={reload} close={() => setMonitorId('')} pending={rollingBack} rollback={() => rollback(monitored)}/>}
    <main className="daily" hidden={page === 'batch'}>
    <div className="desk-line daily-title">
      <h1>{library ? '判断模板库' : quick ? record ? '判断结果' : '快速判断' : '判断历史'}</h1>
      {library ? <button className="btn btn-primary" onClick={() => setEditor({ value: blank })}><Plus size={16}/>新建模板</button>
        : quick && record ? <button className="btn" disabled={busy} onClick={() => {
          setText(''); setImage(undefined); setRecord(undefined); setError('');
          requestAnimationFrame(() => field.current?.focus());
        }}><Plus size={16}/>新判断</button>
        : <span className="privacy"><ShieldCheck size={16}/>{cloud ? '发送前脱敏，图片除外' : settings.adapterMode === 'local' ? '本地判断模型 · 文本发送前脱敏' : '本地模拟，仅供体验'}</span>}
    </div>
    {pending && <div className="desk-line capture-pending" role="status">
      <span>收到{pending.image ? '截图' : '选中文字'}，要替换当前材料吗？</span>
      <button className="btn" onClick={() => setPending(undefined)}>忽略</button>
      <button className="btn btn-primary" disabled={busy} onClick={() => applyCapture(pending)}>使用新材料</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {!quick && <div className="desk-line tools">
      {library && <div>{['全部', '我的', '收藏', '内置'].map(tab =>
        <button key={tab} className="plain" aria-pressed={tab === filter} onClick={() => setFilter(tab)}>{tab}</button>)}</div>}
      <div className="desk-search">
        <Search size={16}/>
        <input ref={searchField} aria-label={searchLabel} placeholder={searchLabel}
          value={search} onChange={e => setSearch(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) clearSearch();
          }}/>
        {search && <button className="plain" aria-label="清空搜索" onClick={clearSearch}><X size={16}/></button>}
      </div>
    </div>}
    {quick && !record && <section className={`composer${dragging ? ' dragging' : ''}`}
      onDragEnter={e => {
        if (!hasDraggedFiles(e.dataTransfer)) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={e => {
        if (!hasDraggedFiles(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragging(true);
      }}
      onDragLeave={e => {
        if (dragDepth.current <= 0) return;
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          dragDepth.current = 0;
          setDragging(false);
          return;
        }
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={e => {
        dragDepth.current = 0;
        setDragging(false);
        if (!hasDraggedFiles(e.dataTransfer)) return;
        e.preventDefault();
        if (onDropNative) {
          onDropNative(e.nativeEvent);
          return;
        }
        const droppedEntries = Array.from(e.dataTransfer.items || [], item => item.webkitGetAsEntry?.());
        if (droppedEntries.some(entry => entry?.isDirectory)) {
          setError('快速判断不支持文件夹，请使用批量处理。');
          return;
        }
        if (e.dataTransfer.files.length > 1) {
          setError('快速判断一次仅支持 1 个文件，多文件或双语字幕配对请使用批量处理。');
          return;
        }
        const f = e.dataTransfer.files[0];
        if (f) void attach(f);
      }}
      onPaste={e => {
        if (e.clipboardData.files.length > 1) {
          e.preventDefault();
          setError('快速判断一次仅支持 1 个文件，多文件或双语字幕配对请使用批量处理。');
          return;
        }
        const f = e.clipboardData.files[0];
        if (f) { e.preventDefault(); void attach(f); }
      }}
      onKeyDown={e => {
        if (!(e.ctrlKey || e.metaKey) || e.key !== 'Enter' || e.nativeEvent.isComposing) return;
        e.preventDefault();
        if (!e.repeat) void run();
      }}>
      <textarea ref={field} aria-label="判断内容" value={text} disabled={busy} onChange={e => setText(e.target.value)}
        placeholder="在这里输入、粘贴，或直接拖入图片 / 文本文件（字幕、多文件、文件夹及 PDF / Office 将自动转入批量处理）…"/>
      {image && <div className="attachment"><img src={image} alt="待判断图片"/><button className="plain" aria-label="移除图片" onClick={() => setImage(undefined)}><X size={16}/></button></div>}
      <div className="desk-line file-line">
        <input ref={file} type="file" hidden accept={QUICK_FILE_ACCEPT}
          onChange={e => { const f = e.target.files?.[0]; if (f) void attach(f); e.target.value = ''; }}/>
        <button className="plain" onClick={() => file.current?.click()}><ImagePlus size={17}/>添加图片或文本</button>
        <span><span role="status">{busy ? '判断中…' : missing?.hint ?? '可以开始判断'}</span> · {text.length} 字</span>
      </div>
      <div className="ask">
        <div className="question-row">
          <CircleHelp size={18}/>
          {active ? <details><summary>{active.name} · {active.rules.filter(r => r.enabled).length} 个问题</summary>
            {active.rules.filter(r => r.enabled).map((r,i) => <p key={i}>{r.instructions} {r.examples.map(ex => ex.text).join(' ')}</p>)}
          </details> : <input ref={questionField} aria-label="判断问题" value={custom} disabled={busy} onChange={e => setCustom(e.target.value)}
            placeholder="想判断什么？例如，这条消息需要今天回复吗？"/>}
          {active ? <button className="plain" aria-label="取消模板" onClick={() => setSelected('')}><X size={17}/></button>
            : <button className="plain" title="保存为模板" aria-label="保存为模板" onClick={() => setEditor({ value: customTemplate })}><BookmarkPlus size={18}/></button>}
        </div>
        <div className="desk-line">
          <select aria-label="选择模板" value={active?.id ?? ''} onChange={e => setSelected(e.target.value)}>
            <option value="">自定义是非判断</option>
            {choices.map(t => <option value={t.id} key={t.id}>{t.name}</option>)}
          </select>
          <button
            disabled={busy || Boolean(missing)}
            title={missing?.hint}
            className="btn btn-primary run"
            onClick={run}
          ><Zap size={17}/>{busy ? '判断中…' : cloud ? '发送并判断' : '开始判断'}<kbd>Ctrl ↵</kbd></button>
        </div>
      </div>
    </section>}
    {quick && record && <section className="answer">
      <div className="desk-line"><h2>{record.template.name}</h2><small>{record.mode === 'mock' ? '本地模拟' : record.results[0].model} · {date(record.createdAt)}</small></div>
      {record.mode === 'mock' && <small>仅按文本关键词模拟，无法识别图片或核对译文语义。请人工复核。</small>}
      <p className="source">{record.text}</p>
      {record.image && <img src={record.image} alt="原始图片"/>}
      {record.results.map((result, index) => <ReviewAnswer key={result.id} record={record} index={index}
        threshold={settings.lowConfidenceThreshold} schemes={schemes} busy={busy} review={review}
        onSaved={async id => { await reload(); setSelected(id); }}/>)}
      <div className="desk-line">
        <button className="btn" disabled={busy} onClick={() => {
          setText(record.text); setImage(record.image); setRecord(undefined);
          if (!record.template.id && record.template.rules[0].key === 'question') {
            setCustom(record.template.rules[0].instructions);
            setSelected('');
          } else {
            setSnapshotSource(record.template.id);
            setSnapshot({ ...record.template, id: 'snapshot', createdAt: record.createdAt, updatedAt: record.createdAt,
              name: record.template.name.replace(/（历史版本）$/, '') + '（历史版本）' });
            setSelected('snapshot');
          }
        }}>重新编辑材料</button>
        <button className="btn" onClick={() => setEditor({ value: record.template })}><BookmarkPlus size={16}/>另存为模板</button>
      </div>
    </section>}
    <div hidden={!quick}><DesktopShortcuts onCapture={receive}/></div>
    {library && <details className="stats-help">
      <summary>准确率怎么算？</summary>
      每个问题单独计数。准确率为模型原判与人工最终答案一致的题数 ÷ 可比对的逐项复核题数。评分四舍五入到最近等级。
      按模板累计各版本的快速判断及仍有效的批量结果。跳过试运行、批量确认和未复核题目。模拟结果单列。
      复核样本可能有偏差，不能代表未复核材料。
    </details>}
    {(quick || library) && <>
      {quick && <div className="desk-line section-title"><h2>常用模板</h2>
        <button className="plain" onClick={() => navigate('library')}>全部模板<ChevronRight size={15}/></button></div>}
      <div className="template-grid">
        {visible.map(t => {
          const index = presets.indexOf(t);
          const Icon = icons[index] ?? FileCheck2;
          const starred = stars.includes(t.id);
          return <article key={t.id} className={active?.id === t.id ? 'picked' : ''}>
            <button className="template-pick" onClick={() => useTemplate(t.id)}>
              <span className={'tile tile' + index}><Icon size={20}/></span>
              <strong>{t.name}</strong>
              <span>{t.description || t.rules[0]?.instructions}</span>
              {library && <small>{index < 0 ? '我的' : '内置'} · {t.rules.map(r => labels[r.questionType]).join(' / ')}</small>}
            </button>
            <button className="plain favorite" aria-label={'收藏' + t.name} aria-pressed={starred} onClick={() => {
              const next = starred ? stars.filter(s => s !== t.id) : [t.id, ...stars];
              setStars(next); localStorage.setItem('desk-stars', JSON.stringify(next));
            }}><Star size={16} fill={starred ? 'currentColor' : 'none'}/></button>
            {library && <div className="template-stats">
              {stats ? <>
                {stats[t.id]?.monitor && <MonitorButton monitor={stats[t.id].monitor!} open={() => setMonitorId(t.id)}/>}
                <Rate counts={stats[t.id]?.gemini} label={index < 0 ? '历版实测准确率' : '实测准确率'}/>
                {Boolean(stats[t.id]?.local?.total) && <Rate counts={stats[t.id].local} label="本地模型准确率"/>}
                {Boolean(stats[t.id]?.mock.total) && <Rate counts={stats[t.id].mock} label="模拟一致率"/>}
              </> : <small>正在读取统计…</small>}
              <small>示例 {t.rules.reduce((n, rule) => n + rule.examples.length, 0)} 条</small>
              <div className="desk-line test-link">
                {index < 0 && <button className="plain" onClick={() => setVersions({ template: t })}>版本历史</button>}
                <button className="plain" onClick={() => setHoldouts(t)}>独立测试集</button>
                <button className="plain" onClick={() => setBacktest(t)}>模板回测</button>
              </div>
            </div>}
            {library && <div className="desk-line">
              <button className="plain" onClick={() => setEditor({ value: t, id: index < 0 ? t.id : undefined })}>
                <Pencil size={14}/>{index < 0 ? '编辑' : '复制编辑'}</button>
              {index < 0 && <button className="plain" aria-label={'删除' + t.name} onClick={async () => {
                if (!await confirmAction('删除模板「' + t.name + '」？版本历史和最佳版本也会删除。已完成的判断和独立测试集会保留。')) return;
                try { await api.deleteScheme(t.id); await reload(); } catch (e) { showError(e); }
              }}><Trash2 size={15}/></button>}
              <button className="plain" onClick={() => useTemplate(t.id)}>使用<ArrowRight size={14}/></button>
            </div>}
          </article>;
        })}
      </div>
      {!visible.length && <p className="empty">
        {library && (query || filter !== '全部') ? <>没有匹配的模板
          <button className="plain" onClick={() => { setFilter('全部'); clearSearch(); }}>清除搜索和筛选</button>
        </> : '暂无模板，可以新建模板。'}
      </p>}
    </>}
    {!library && <>
      {quick && <div className="desk-line section-title"><h2>最近判断</h2>
        <button className="plain" onClick={() => navigate('history')}>全部历史<ChevronRight size={15}/></button></div>}
      <section className="recent">
        {!recent.length && <p className="empty"><History size={20}/>{query ? '没有匹配的记录' : '完成判断后，材料和结果会保存在本机'}</p>}
        {recent.map(h => <div className="desk-line" key={h.id}>
          <button onClick={() => open(h)}>
            <span>{h.text.trim() || '图片判断'}</span><span>{h.template.name}</span>
            <b>{h.reviews[h.results[0].ruleId] || h.results[0].verdictLabel}{h.results.length > 1 && ' 等'}</b>
            <small>{h.mode === 'mock' && '模拟 · '}{date(h.createdAt)}</small>
          </button>
          {!quick && <button className="plain" aria-label="删除记录" onClick={async () => {
            if (!await confirmAction('删除这条本地判断记录和原始材料？独立测试集中的副本会保留。')) return;
            try {
              await api.deleteQuick(h.id); setHistory(history.filter(item => item.id !== h.id));
              if (record?.id === h.id) setRecord(undefined);
            } catch (e) { showError(e); }
          }}><Trash2 size={16}/></button>}
        </div>)}
      </section>
    </>}
    {holdouts && <Holdouts template={holdouts} reload={reload} close={() => setHoldouts(undefined)}/>}
    {backtest && <Backtest template={backtest} close={() => setBacktest(undefined)}/>}
    {editor && <TemplateEditor initial={editor.value} close={() => setEditor(undefined)} onSave={async value => {
      const saved = await api.saveScheme(value, editor.id);
      await reload();
      if (quick) useTemplate(saved.id);
      else if (library) { setFilter('我的'); setLibrarySearch(''); }
    }}/>}
  </main></>;
}
