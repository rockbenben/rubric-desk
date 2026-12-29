import * as i18n from '../i18n';
import React, { useEffect, useRef, useState } from 'react';
import { MAX_BODY_CHARS } from '../../shared/inputCoverage';
import type { MaterialItem, ParsePreviewResult, RawInputFile, RawSourceRecord, SplitMode } from '../../shared/types';
import {
  API_BODY_LIMIT_BYTES,
  API_BODY_LIMIT_MB,
  formatByteSize,
  IGNORED_SCAN_DIRS,
  MAX_BATCH_FILES,
} from '../../shared/inputLimits';
import subtitleSample from '../../samples/bilingual-subtitle-qa.srt?raw';
import candidateSample from '../../samples/candidate-screening.jsonl?raw';
import ticketSample from '../../samples/product-tickets.csv?raw';
import { api } from '../api';
import {
  captureDataTransfer,
  formatSkippedNotice,
  hasDraggedFiles,
  readBrowserFile,
  readCapturedDrop,
  type CapturedDrop,
  type PendingBatchDrop,
  type ReadFilesOutcome,
  type SkippedFile,
} from '../fileDrop';

interface Props {
  workspaceId: string;
  existingItems: MaterialItem[];
  rawSources: Array<Omit<RawSourceRecord, 'rawContent'> & { preview: string }>;
  pendingDrop?: PendingBatchDrop | null;
  onConsumeDrop?: (id: number) => void;
  onDropNative?: (event: DragEvent) => void;
  onIngested: () => Promise<void>;
  onNext: () => void;
}

const SYNTHETIC_FEEDBACK_SAMPLE = `订单号: SY-1001 | 渠道: 小程序
昨天收到的便携咖啡机一开机就漏水，客服电话一直占线，要求立刻退款并承担运费。

订单号: SY-1002 | 渠道: 应用商店
整体界面很清爽，导出功能很好用，就是希望以后能加一个夜间护眼主题。

订单号: SY-1003 | 渠道: 网页端
我的年度会员被重复扣款两次，账单流水号都在手里，请财务尽快核实退回多余的一笔！

订单号: SY-1004 | 渠道: 微信群
请问这个设备支持 110V 电压吗？下个月带去出差想提前确认一下。

订单号: SY-1005 | 渠道: 邮件
升级到 2.4 版本后点击导出 PDF 直接闪退，试了三台电脑都必现，明天要交汇报急需修复。

订单号: SY-1006 | 渠道: 社区
用了两周体验很稳定，比之前用的工具省心多了，已经推荐给同事。`;

const SYNTHETIC_CHAT_SAMPLE = `[2026-12-20 09:12] 林敏: 大家早，下周三发版前把导出模块的 CSV 编码问题再测一遍，我来负责复测。
[2026-12-20 09:15] 周凯: 收到，我今天下午把修复补丁合进去。
[2026-12-20 09:16] 陈悦: 哈哈今天楼下咖啡店新品拿铁不错。
[2026-12-20 09:20] 王博: 提醒一下，目前测试环境证书快过期了，如果周五前不换会阻塞联调，需要运维协助。
[2026-12-20 09:25] 林敏: 结论：发版时间维持下周三不变，证书续期由王博今天跟进运维。`;

const samples = [
  { label: '双语字幕质检 (SRT)', name: 'bilingual-subtitle-qa.srt', text: subtitleSample },
  { label: '杂乱用户反馈', name: '合成示例-用户反馈.txt', text: SYNTHETIC_FEEDBACK_SAMPLE },
  { label: '项目群聊', name: '合成示例-项目群聊.txt', text: SYNTHETIC_CHAT_SAMPLE },
  { label: '简历初筛 (JSONL)', name: 'candidate-screening.jsonl', text: candidateSample },
  { label: '需求与工单 (CSV)', name: 'product-tickets.csv', text: ticketSample },
];

export const StepImport: React.FC<Props> = ({
  workspaceId,
  existingItems,
  rawSources,
  pendingDrop,
  onConsumeDrop,
  onDropNative,
  onIngested,
  onNext,
}) => {
  const [viewingRaw, setViewingRaw] = useState<RawSourceRecord | null>(null);
  const [loadingRawId, setLoadingRawId] = useState('');
  const [dragging, setDragging] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [localPath, setLocalPath] = useState('');
  const [scannedLocalPath, setScannedLocalPath] = useState('');
  const [scanNote, setScanNote] = useState<i18n.UiMessage>('');
  const [dropNote, setDropNote] = useState<i18n.UiMessage>('');
  const [skipNote, setSkipNote] = useState<i18n.UiMessage>('');
  const [stagedFiles, setStagedFiles] = useState<RawInputFile[]>([]);
  const [splitMode, setSplitMode] = useState<SplitMode>('auto');
  const [preview, setPreview] = useState<ParsePreviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [ingesting, setIngesting] = useState(false);
  const [error, setError] = useState<i18n.UiMessage>('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const consumedDropId = useRef(0);

  const previewRequest = useRef(0);
  const beginPreview = () => {
    setPreview(null);
    setLoading(true);
    setError('');
    return ++previewRequest.current;
  };

  const runPreview = async (files: RawInputFile[], mode: SplitMode, existingRequest?: number) => {
    if (files !== stagedFiles) {
      setScanNote('');
      setScannedLocalPath('');
    }
    const payloadBytes = new TextEncoder().encode(JSON.stringify({ files, splitMode: mode })).length;
    if (payloadBytes > API_BODY_LIMIT_BYTES) {
      if (existingRequest === undefined || existingRequest === previewRequest.current) {
        setLoading(false);
        setPreview(null);
        setError(
          i18n.message("本次上传总大小超过 {0} MB 上限（当前 {1}）。请分批上传，或使用下方「本地目录 / 文件路径只读直读」。", API_BODY_LIMIT_MB, formatByteSize(payloadBytes)),
        );
      }
      return;
    }
    const request = existingRequest ?? beginPreview();
    if (request !== previewRequest.current) return;
    try {
      const res = await api.previewParse(files, mode);
      if (request === previewRequest.current) setPreview(res);
    } catch (err) {
      if (request === previewRequest.current) setError(i18n.errorMessage(err));
    } finally {
      if (request === previewRequest.current) setLoading(false);
    }
  };

  const applyReadOutcome = async (outcome: ReadFilesOutcome, autoSwitched = false, request?: number) => {
    if (request !== undefined && request !== previewRequest.current) return;
    const notice = formatSkippedNotice(outcome.skipped, outcome.truncated);
    setSkipNote(notice);
    setScannedLocalPath('');
    if (outcome.files.length === 0) {
      setLoading(false);
      setDropNote('');
      setStagedFiles([]);
      setPreview(null);
      setError(notice || i18n.message("未检测到可支持的文件。支持单文件 ≤ 20 MB 的纯文本/字幕、DOCX/XLSX/ODS/PDF 与图片。"));
      return;
    }
    setDropNote(
      autoSwitched
        ? i18n.message("已自动切换至批量处理并载入 {0} 个文件，确认整理预览后点击「确认导入」即可。", outcome.files.length)
        : '',
    );
    setStagedFiles(outcome.files);
    setSplitMode('auto');
    await runPreview(outcome.files, 'auto', request);
  };

  const handleCapturedDrop = async (captured: CapturedDrop, autoSwitched = false) => {
    setScanNote('');
    setScannedLocalPath('');
    setDropNote('');
    const request = beginPreview();
    try {
      const outcome = await readCapturedDrop(captured);
      if (request !== previewRequest.current) return;
      if (outcome.files.length > 0 || outcome.skipped.length > 0) {
        await applyReadOutcome(outcome, autoSwitched, request);
      } else {
        setLoading(false);
      }
    } catch (err) {
      if (request === previewRequest.current) {
        setLoading(false);
        setError(i18n.message("读取拖入内容失败：{0}", i18n.errorMessage(err)));
      }
    }
  };

  useEffect(() => {
    const reset = () => {
      dragDepthRef.current = 0;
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
    void handleCapturedDrop(pendingDrop.captured, pendingDrop.autoSwitched);
  }, [pendingDrop, onConsumeDrop]);

  const handleFilesSelected = async (selected: File[], isFolder: boolean) => {
    if (selected.length === 0) return;
    setScanNote('');
    setScannedLocalPath('');
    setDropNote('');
    const request = beginPreview();
    try {
      const files: RawInputFile[] = [];
      const skipped: SkippedFile[] = [];
      let truncated = false;
      for (const f of selected) {
        if (request !== previewRequest.current) return;
        const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
        if (isFolder) {
          const segments = rel.split('/').filter(Boolean);
          const dirs = segments.slice(1, -1);
          const fileName = segments[segments.length - 1] || f.name;
          if (
            dirs.some((d) => IGNORED_SCAN_DIRS.has(d) || (d.startsWith('.') && d !== '.env.example')) ||
            (fileName.startsWith('.') && fileName !== '.env.example')
          ) {
            continue;
          }
        }
        if (files.length >= MAX_BATCH_FILES) {
          truncated = true;
          break;
        }
        const out = await readBrowserFile(f, rel, isFolder ? 'folder_entry' : 'file');
        if ('file' in out) files.push(out.file);
        else skipped.push(out.skipped);
      }
      await applyReadOutcome({ files, skipped, truncated }, false, request);
    } catch (err) {
      if (request === previewRequest.current) {
        setLoading(false);
        setError(i18n.message("读取文件失败：{0}", i18n.errorMessage(err)));
      }
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    dragDepthRef.current = 0;
    setDragging(false);
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (onDropNative) {
      onDropNative(e.nativeEvent);
      return;
    }
    const captured = captureDataTransfer(e.dataTransfer);
    await handleCapturedDrop(captured, false);
  };

  const handlePreviewPaste = async (textOverride?: string, nameOverride?: string) => {
    const text = textOverride ?? pasteText;
    if (!text.trim()) return;
    setSkipNote('');
    setDropNote('');
    const file: RawInputFile = {
      name: nameOverride || i18n.t("粘贴的原始内容.txt"),
      relativePath: nameOverride || 'pasted-content',
      mimeType: 'text/plain',
      content: text,
      kind: 'paste',
    };
    setStagedFiles([file]);
    setSplitMode('auto');
    await runPreview([file], 'auto');
  };

  const handleScanLocalPath = async (pathOverride?: string, mode: SplitMode = 'auto') => {
    const target = (pathOverride ?? localPath).trim();
    if (!target) return;
    setScanNote('');
    setDropNote('');
    setSkipNote('');
    const request = beginPreview();
    try {
      const res = await api.scanLocalPath(target, mode);
      if (request !== previewRequest.current) return;
      setScannedLocalPath(res.rootPath);
      setStagedFiles(res.files);
      setSplitMode(mode);
      setPreview(res.preview);
      setScanNote(
        i18n.message("已只读读取本地路径：{0}（共 {1} 个文件{2}{3}）", res.rootPath, res.files.length, res.skippedCount > 0 ? i18n.message("，跳过 {0} 个不支持或过大文件", res.skippedCount) : '', res.truncated ? i18n.message("，已达单次 200 文件上限") : ''),
      );
    } catch (err) {
      if (request === previewRequest.current) setError(i18n.errorMessage(err));
    } finally {
      if (request === previewRequest.current) setLoading(false);
    }
  };

  const hasTauriPicker = Boolean(
    typeof window !== 'undefined' &&
      (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke,
  );

  const handleTauriPickFolder = async () => {
    const tauri = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: (cmd: string) => Promise<string | null> } }).__TAURI_INTERNALS__;
    if (!tauri?.invoke) {
      setError(i18n.message("当前在浏览器模式运行：请直接粘贴本地文件夹路径，或使用桌面端（Tauri）唤起系统目录选择器。"));
      return;
    }
    try {
      const picked = await tauri.invoke('pick_local_folder');
      if (picked) {
        setLocalPath(picked);
        await handleScanLocalPath(picked);
      }
    } catch (err) {
      setError(i18n.errorMessage(err));
    }
  };

  const handleSplitChange = async (nextMode: SplitMode) => {
    setSplitMode(nextMode);
    if (scannedLocalPath) {
      await handleScanLocalPath(scannedLocalPath, nextMode);
    } else if (stagedFiles.length > 0) {
      await runPreview(stagedFiles, nextMode);
    }
  };

  const handleCommitIngest = async () => {
    if (!preview || loading || ingesting || (!scannedLocalPath && stagedFiles.length === 0)) return;
    setIngesting(true);
    setError('');
    try {
      await api.ingest(workspaceId, scannedLocalPath ? [] : stagedFiles, splitMode, scannedLocalPath || undefined);
      setStagedFiles([]);
      setScannedLocalPath('');
      setPreview(null);
      setPasteText('');
      setDropNote('');
      await onIngested();
      onNext();
    } catch (err) {
      setError(i18n.errorMessage(err));
    } finally {
      setIngesting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">{i18n.t("1. 导入任意材料（原始数据只读留存）")}</h2>
            <p className="card-sub">
              {i18n.t("直接拖入杂乱文本、表格、聊天记录、多个文档或整个文件夹，也可以直接粘贴。系统会自动识别结构并保留原始副本，绝不破坏原文件。")}
            </p>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {samples.map(({ label, name, text }) => (
              <button
                key={name}
                className="btn btn-soft btn-sm"
                disabled={loading || ingesting}
                onClick={() => {
                  setPasteText(text);
                  void handlePreviewPaste(text, name);
                }}
              >
                {i18n.inline("示例：", 0, 2)}{i18n.known(label)}
              </button>
            ))}
          </div>
        </div>

        <div className="grid-2">
          <div
            className={`dropzone ${dragging ? 'dragging' : ''}`}
            onDragEnter={(e) => {
              if (!hasDraggedFiles(e.dataTransfer)) return;
              e.preventDefault();
              dragDepthRef.current += 1;
              setDragging(true);
            }}
            onDragOver={(e) => {
              if (!hasDraggedFiles(e.dataTransfer)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              setDragging(true);
            }}
            onDragLeave={(e) => {
              if (dragDepthRef.current <= 0) return;
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                dragDepthRef.current = 0;
                setDragging(false);
                return;
              }
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0) setDragging(false);
            }}
            onDrop={handleDrop}
          >
            <p style={{ margin: '0 0 8px', fontWeight: 600 }}>{i18n.t("拖入文件或整个文件夹到这里")}</p>
            <p className="muted" style={{ margin: '0 0 14px' }}>
              {i18n.t("支持 SRT / VTT / ASS / LRC 字幕（单语按条拆分、双文件自动配对）、DOCX / XLSX / ODS / PDF / TXT / Markdown / CSV / JSON / 聊天记录 / 图片 / 多文件目录（单文件 ≤ 20 MB）")}
            </p>
            <div className="row" style={{ justifyContent: 'center' }}>
              <button className="btn" onClick={() => fileInputRef.current?.click()}>
                {i18n.t("选择文件")}
              </button>
              <button className="btn" onClick={() => folderInputRef.current?.click()}>
                {i18n.t("选择文件夹")}
              </button>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                const picked = Array.from(e.target.files || []);
                e.target.value = '';
                void handleFilesSelected(picked, false);
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              webkitdirectory=""
              style={{ display: 'none' }}
              onChange={(e) => {
                const picked = Array.from(e.target.files || []);
                e.target.value = '';
                void handleFilesSelected(picked, true);
              }}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label className="field-label">{i18n.t("或直接粘贴任意杂乱内容")}</label>
            <textarea dir="auto"
              className="textarea"
              style={{ minHeight: 132 }}
              placeholder={i18n.t("把零散笔记、客服留言、聊天记录、CSV 或 JSON 直接粘进来...")}
              value={pasteText}
              disabled={loading || ingesting}
              onChange={(e) => {
                setPasteText(e.target.value);
                if (stagedFiles[0]?.kind === 'paste') setPreview(null);
              }}
            />
            <div className="space-between">
              <span className="muted">{i18n.t("系统会先生成可调整的整理预览，确认后再入库")}</span>
              <button
                className="btn btn-primary"
                disabled={!pasteText.trim() || loading}
                onClick={() => handlePreviewPaste()}
              >
                {loading ? i18n.t("识别中...") : i18n.t("识别结构并预览")}
              </button>
            </div>
          </div>
        </div>

        <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
          <label className="field-label">{i18n.t("本地目录 / 文件路径只读直读（适合大文件夹、DOCX/XLSX/PDF 混合目录）")}</label>
          <div className="row">
            <input dir="ltr"
              className="input"
              style={{ flex: 1 }}
              placeholder={i18n.t("输入本机路径，例如 D:\\Documents\\客户反馈 或 C:\\Users\\...\\report.docx")}
              value={localPath}
              onChange={(e) => setLocalPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && localPath.trim()) handleScanLocalPath();
              }}
            />
            <button className="btn btn-soft" disabled={loading || !localPath.trim()} onClick={() => handleScanLocalPath()}>
              {loading ? i18n.t("读取中...") : i18n.t("只读扫描路径")}
            </button>
            {hasTauriPicker && (
              <button className="btn" disabled={loading || ingesting} onClick={handleTauriPickFolder}>
                {i18n.t("桌面端选目录")}
              </button>
            )}
          </div>
          {scanNote && (
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--success)' }}>{i18n.known(scanNote)}</div>
          )}
        </div>

        {dropNote && !error && (
          <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: 'var(--primary-soft)', color: 'var(--primary)', fontSize: 13 }}>
            {i18n.known(dropNote)}
          </div>
        )}

        {skipNote && !error && (
          <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: 'var(--warn-soft, var(--surface-subtle))', color: 'var(--warn)', fontSize: 13 }}>
            {i18n.known(skipNote)}
          </div>
        )}

        {error && (
          <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 13 }}>
            {i18n.known(error)}
          </div>
        )}
      </div>

      {preview && (
        <div className="card">
          <div className="card-header">
            <div>
              <div className="row" style={{ marginBottom: 4 }}>
                <h3 className="card-title">{i18n.t("自动整理预览")}</h3>
                <span className="badge badge-blue">{i18n.known(preview.structureLabel)}</span>
                <span className="badge badge-green">{i18n.inline("共识别", 0, 1)}{preview.totalItems}{i18n.inline("条材料", 1, 0)}</span>
              </div>
              <p className="card-sub">{i18n.known(preview.confidenceNote)}</p>
            </div>
            <div className="row">
              <select
                className="select"
                style={{ width: 'auto', minWidth: 180 }}
                value={splitMode}
                onChange={(e) => handleSplitChange(e.target.value as SplitMode)}
              >
                {preview.availableSplitModes.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {i18n.inline("拆分方式：", 0, 2)}{i18n.known(opt.label)}
                  </option>
                ))}
              </select>
              <button className="btn btn-primary" disabled={ingesting || preview.totalItems === 0} onClick={handleCommitIngest}>
                {ingesting ? i18n.t("保存中...") : i18n.t("确认导入这 {0} 条材料 →", preview.totalItems)}
              </button>
            </div>
          </div>

          {['long_text', 'paragraph', 'heading'].includes(preview.appliedSplitMode) && preview.totalItems > 1 ? (
            <div className="row" role="status">
              {i18n.inline("各段独立判断。需要对照前后文时，按整篇导入并在第 3 步调整正文上限（最多", 0, 1)}{MAX_BODY_CHARS}{i18n.inline("字）。", 1, 2)}
              <button className="btn btn-sm" disabled={ingesting || loading} onClick={() => handleSplitChange('whole_document')}>{i18n.t("预览整篇判断")}</button>
            </div>
          ) : preview.items.some(item => item.primaryText.length > 20000) && (
            <div className="row" role="status">
              {preview.items.some(item => item.primaryText.length > MAX_BODY_CHARS)
                ? i18n.t("单条正文超过 60000 字，整篇判断会截断后文。")
                : i18n.t("需要关联前后文时，请保留整篇，并在第 3 步将上限调至最长正文。分段后各段独立判断。")}
              <button className="btn btn-sm" disabled={ingesting || loading} onClick={() => handleSplitChange('long_text')}>{i18n.t("预览长文分段")}</button>
            </div>
          )}

          {preview.detectedFields.length > 0 && (
            <div className="pill-list" style={{ marginBottom: 12 }}>
              <span className="muted">{i18n.t("识别到的附加字段：")}</span>
              {preview.detectedFields.map((f) => (
                <span key={f} className="badge">
                  {f}
                </span>
              ))}
            </div>
          )}

          <div className="grid-2">
            {preview.items.slice(0, 6).map((item, idx) => (
              <div key={idx} className="item-card">
                <div className="space-between">
                  <strong style={{ fontSize: 14 }}>{item.title}</strong>
                  <span className="badge">{item.sourcePath}</span>
                </div>
                <p style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>
                  {item.primaryText.slice(0, 220)}
                  {item.primaryText.length > 220 ? '...' : ''}
                </p>
              </div>
            ))}
          </div>
          {preview.totalItems > 6 && (
            <p className="muted" style={{ marginTop: 10 }}>
              {i18n.t("仅预览前 6 条，确认导入后将全部保存至本地 SQLite 并保留原始只读快照。")}
            </p>
          )}
        </div>
      )}

      {existingItems.length > 0 && (
        <div className="card">
          <div className="space-between">
            <div>
              <h3 className="card-title">{i18n.inline("当前工作区已有", 0, 1)}{existingItems.length}{i18n.inline("条材料", 1, 0)}</h3>
              <p className="card-sub">{i18n.t("你可以继续追加导入新材料（支持增量处理），或直接前往下一步设定处理目标。")}</p>
            </div>
            <button className="btn btn-primary" onClick={onNext}>
              {i18n.t("下一步：设定目标与规则 →")}
            </button>
          </div>

          {rawSources.length > 0 && (
            <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
              <div className="space-between" style={{ marginBottom: 8 }}>
                <span className="field-label" style={{ margin: 0 }}>
                  {i18n.inline("已留存原始只读快照（", 0, 2)}{rawSources.length}{i18n.inline("份 · 只读防篡改）", 1, 0)}
                </span>
                <span className="muted" style={{ fontSize: 12 }}>
                  {i18n.t("仅保存在本机 SQLite，随时可核对原始文本")}
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {rawSources.slice(0, 8).map((rs) => (
                  <div
                    key={rs.id}
                    className="space-between"
                    style={{
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: 'var(--surface-subtle)',
                      fontSize: 12,
                    }}
                  >
                    <div className="row" style={{ gap: 8 }}>
                      <strong>{rs.name}</strong>
                      <span className="badge">{rs.relativePath}</span>
                      <span className="muted">{Math.max(1, Math.round(rs.byteSize / 1024))} KB</span>
                      <span className="muted">SHA256: {rs.contentHash.slice(0, 10)}</span>
                    </div>
                    <button
                      className="btn btn-sm"
                      disabled={loadingRawId === rs.id}
                      onClick={async () => {
                        setLoadingRawId(rs.id);
                        setError('');
                        try {
                          const full = await api.getRawSource(workspaceId, rs.id);
                          setViewingRaw(full);
                        } catch (err) {
                          setError(i18n.errorMessage(err));
                        } finally {
                          setLoadingRawId('');
                        }
                      }}
                    >
                      {loadingRawId === rs.id ? i18n.t("读取中...") : i18n.t("查看只读原文")}
                    </button>
                  </div>
                ))}
              </div>
              {viewingRaw && (
                <div
                  style={{
                    marginTop: 10,
                    padding: 12,
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    background: 'var(--bg)',
                  }}
                >
                  <div className="space-between" style={{ marginBottom: 8 }}>
                    <div className="row" style={{ fontSize: 13 }}>
                      <strong>{i18n.inline("只读原始快照：", 0, 2)}{viewingRaw.name}</strong>
                      <span className="badge">SHA256: {viewingRaw.contentHash.slice(0, 16)}</span>
                    </div>
                    <button className="btn btn-sm" onClick={() => setViewingRaw(null)}>
                      {i18n.t("收起")}
                    </button>
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      maxHeight: 240,
                      overflow: 'auto',
                      fontSize: 12,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {viewingRaw.rawContent}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
