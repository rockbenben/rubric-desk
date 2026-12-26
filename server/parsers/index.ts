import type {
  AttachmentMeta,
  DetectedStructure,
  ParsePreviewResult,
  RawInputFile,
  SourceKind,
  SplitMode,
} from '../../shared/types.js';
import { subtitleParser } from './subtitleParser.js';
import { needsOriginal } from '../../shared/inputCoverage.js';
import { safePrefix } from '../engine/payloadBuilder.js';

export interface ParsedDraftItem {
  sourceIndex?: number;
  sourceKind: SourceKind;
  sourcePath: string;
  mimeType: string;
  title: string;
  primaryText: string;
  fields: Record<string, string>;
  attachments: AttachmentMeta[];
}

export interface MaterialParser {
  id: string;
  canHandle(files: RawInputFile[]): number;
  detect(files: RawInputFile[]): {
    structure: DetectedStructure;
    label: string;
    note: string;
    recommendedSplitMode: SplitMode;
  };
  parse(files: RawInputFile[], splitMode: SplitMode): ParsedDraftItem[];
}

function detectCsvDelimiter(sample: string): ',' | '\t' | ';' {
  const lines = sample.split(/\r?\n/).filter((l) => l.trim()).slice(0, 5);
  const score = (delim: string) => {
    const counts = lines.map((l) => l.split(delim).length - 1);
    const min = Math.min(...counts);
    return min >= 1 ? counts.reduce((a, b) => a + b, 0) : 0;
  };
  const tab = score('\t');
  const comma = score(',');
  const semi = score(';');
  if (tab >= comma && tab >= semi && tab > 0) return '\t';
  if (semi > comma && semi > 0) return ';';
  return ',';
}

function parseDelimitedRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || (ch === '\r' && next === '\n')) {
      if (ch === '\r') i += 1;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

const CHAT_LINE_RE =
  /^(?:\[?\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\]?\s*)?([^\n:：]{1,24})\s*[:：]\s*(.+)$/;
const CHAT_HEADER_RE =
  /^([^\n]{1,24})\s+(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+)?\d{1,2}:\d{2}(?::\d{2})?$/;

function splitTextByMode(
  text: string,
  mode: SplitMode,
  sourcePath: string,
  sourceKind: SourceKind,
  mimeType: string,
): ParsedDraftItem[] {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (!clean) return [];

  if (mode === 'long_text') {
    const chunks: ParsedDraftItem[] = [];
    const name = sourcePath.split(/[\\/]/).pop() || '正文';
    for (let start = 0; start < clean.length;) {
      let end = Math.min(start + 3000, clean.length);
      if (end < clean.length) {
        const window = clean.slice(start, end + 256);
        const boundary = Math.max(window.lastIndexOf('\n', 2999), window.lastIndexOf('。', 2999),
          window.lastIndexOf('. ', 2999), window.lastIndexOf('！', 2999), window.lastIndexOf('？', 2999));
        const limit = boundary >= 1500 ? boundary + 1 : 3000;
        const prefix = safePrefix(window, limit, { maskEmail: true, maskPhone: true, maskIdCard: true });
        end = start + (prefix.length || limit);
      }
      const primaryText = clean.slice(start, end);
      if (primaryText.trim()) {
        const part = chunks.length + 1;
        chunks.push({ sourceKind, sourcePath, mimeType, primaryText,
          title: clean.length > 3000 ? `${name} · 第 ${part} 段` : name,
          fields: { 来源文件: sourcePath, 片段序号: String(part) }, attachments: [] });
      }
      start = end;
    }
    return chunks;
  }

  if (mode === 'whole_document') {
    const firstLine = clean.split('\n').find((l) => l.trim()) || sourcePath;
    return [
      {
        sourceKind,
        sourcePath,
        mimeType,
        title: firstLine.replace(/^#+\s*/, '').slice(0, 60),
        primaryText: clean,
        fields: { 来源文件: sourcePath },
        attachments: [],
      },
    ];
  }

  if (mode === 'heading') {
    const sections = clean.split(/\n(?=#{1,3}\s+)/).map((s) => s.trim()).filter(Boolean);
    return sections.map((sec, idx) => {
      const lines = sec.split('\n');
      const heading = lines[0].replace(/^#+\s*/, '').trim();
      const body = lines.slice(1).join('\n').trim() || heading;
      return {
        sourceKind,
        sourcePath,
        mimeType,
        title: heading.slice(0, 60) || `章节 ${idx + 1}`,
        primaryText: body,
        fields: { 章节标题: heading, 来源: sourcePath },
        attachments: [],
      };
    });
  }

  if (mode === 'line') {
    const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.map((line, idx) => ({
      sourceKind,
      sourcePath,
      mimeType,
      title: `条目 ${idx + 1}`,
      primaryText: line.replace(/^[-*•\d.]+\s*/, ''),
      fields: { 行号: String(idx + 1), 来源: sourcePath },
      attachments: [],
    }));
  }

  if (mode === 'chat_turn') {
    const lines = clean.split('\n');
    const turns: Array<{ sender: string; time: string; text: string }> = [];
    let current: { sender: string; time: string; text: string } | null = null;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const headerMatch = line.match(CHAT_HEADER_RE);
      if (headerMatch) {
        if (current && current.text.trim()) turns.push(current);
        current = {
          sender: headerMatch[1].trim(),
          time: line.slice(headerMatch[1].length).trim(),
          text: '',
        };
        continue;
      }
      const inlineMatch = line.match(CHAT_LINE_RE);
      if (inlineMatch) {
        if (current && current.text.trim()) turns.push(current);
        const timeMatch = line.match(/\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?/);
        current = {
          sender: inlineMatch[1].trim(),
          time: timeMatch ? timeMatch[0] : '',
          text: inlineMatch[2].trim(),
        };
        continue;
      }
      if (current) {
        current.text = current.text ? `${current.text}\n${line}` : line;
      } else {
        current = { sender: '未知发言人', time: '', text: line };
      }
    }
    if (current && current.text.trim()) turns.push(current);

    return turns.map((t, idx) => ({
      sourceKind,
      sourcePath,
      mimeType,
      title: `${t.sender}${t.time ? ` (${t.time})` : ''}`,
      primaryText: t.text,
      fields: {
        发言人: t.sender,
        ...(t.time ? { 时间: t.time } : {}),
        消息序号: String(idx + 1),
      },
      attachments: [],
    }));
  }

  const blocks = clean
    .split(/\n{2,}|^-{3,}$/m)
    .map((b) => b.trim())
    .filter(Boolean);
  return blocks.map((block, idx) => {
    const firstLine = block.split('\n')[0].replace(/^[-*•#]+\s*/, '').trim();
    return {
      sourceKind,
      sourcePath,
      mimeType,
      title: firstLine.slice(0, 50) || `片段 ${idx + 1}`,
      primaryText: block,
      fields: { 片段序号: String(idx + 1), 来源: sourcePath },
      attachments: [],
    };
  });
}

const jsonParser: MaterialParser = {
  id: 'json_jsonl',
  canHandle(files) {
    if (files.length !== 1) return 0;
    const f = files[0];
    const trimmed = f.content.trim();
    if (f.name.endsWith('.json') || f.name.endsWith('.jsonl')) return 0.95;
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        JSON.parse(trimmed);
        return 0.9;
      } catch {
        // maybe JSONL
      }
    }
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    if (lines.length >= 2 && lines.slice(0, 3).every((l) => l.trim().startsWith('{') && l.trim().endsWith('}'))) {
      return 0.85;
    }
    return 0;
  },
  detect() {
    return {
      structure: 'json_records',
      label: 'JSON / JSONL 结构化记录',
      note: '识别到多条 JSON 对象记录，已自动提取标题、正文和附加字段。',
      recommendedSplitMode: 'json_record',
    };
  },
  parse(files, splitMode) {
    const f = files[0];
    const sourceKind = f.kind ?? 'file';
    const sourcePath = f.relativePath || f.name;
    if (splitMode !== 'auto' && splitMode !== 'json_record') {
      return splitTextByMode(f.content, splitMode, sourcePath, sourceKind, 'application/json');
    }
    const trimmed = f.content.trim();
    let records: unknown[] = [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        records = parsed;
      } else if (parsed && typeof parsed === 'object') {
        const arrayProp = Object.values(parsed as Record<string, unknown>).find(
          (v) =>
            Array.isArray(v) &&
            v.length > 0 &&
            v.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item)),
        );
        records = Array.isArray(arrayProp) ? arrayProp : [parsed];
      }
    } catch {
      records = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return { text: l };
          }
        });
    }

    return records.map((rec, idx) => {
      if (!rec || typeof rec !== 'object') {
        return {
          sourceKind,
          sourcePath,
          mimeType: 'application/json',
          title: `记录 ${idx + 1}`,
          primaryText: String(rec ?? ''),
          fields: {},
          attachments: [],
        };
      }
      const obj = rec as Record<string, unknown>;
      const fields: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v === null || v === undefined) continue;
        fields[k] = typeof v === 'string' ? v : JSON.stringify(v);
      }
      const titleKey = Object.keys(fields).find((k) => /^(title|name|subject|标题|名称|主题|id)$/i.test(k));
      const textKey = Object.keys(fields).find((k) =>
        /^(content|text|body|message|description|feedback|comment|内容|正文|描述|反馈|评论)$/i.test(k),
      );
      const title = (titleKey ? fields[titleKey] : Object.values(fields)[0] || `记录 ${idx + 1}`).slice(0, 60);
      const primaryText =
        (textKey ? fields[textKey] : '') ||
        Object.entries(fields)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n');
      return {
        sourceKind,
        sourcePath,
        mimeType: 'application/json',
        title,
        primaryText,
        fields,
        attachments: [],
      };
    });
  },
};

const csvTsvParser: MaterialParser = {
  id: 'csv_tsv',
  canHandle(files) {
    if (files.length !== 1) return 0;
    const f = files[0];
    if (f.name.endsWith('.csv') || f.name.endsWith('.tsv')) return 0.95;
    const lines = f.content.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return 0;
    const delim = detectCsvDelimiter(f.content);
    const cols0 = lines[0].split(delim).length;
    const cols1 = lines[1].split(delim).length;
    if (cols0 >= 2 && Math.abs(cols0 - cols1) <= 1 && lines.slice(0, 4).every((l) => l.includes(delim))) {
      return 0.78;
    }
    return 0;
  },
  detect() {
    return {
      structure: 'csv_table',
      label: '表格数据（CSV / TSV）',
      note: '识别到表头与多行记录，已按行拆分为独立材料并保留所有列字段。',
      recommendedSplitMode: 'table_row',
    };
  },
  parse(files, splitMode) {
    const f = files[0];
    const sourceKind = f.kind ?? 'file';
    const sourcePath = f.relativePath || f.name;
    if (splitMode !== 'auto' && splitMode !== 'table_row') {
      return splitTextByMode(f.content, splitMode, sourcePath, sourceKind, 'text/csv');
    }
    const delim = detectCsvDelimiter(f.content);
    const rows = parseDelimitedRows(f.content, delim);
    if (rows.length === 0) return [];
    const headers = rows[0].map((h, i) => h || `列_${i + 1}`);
    const bodyRows = rows.length > 1 ? rows.slice(1) : rows;
    return bodyRows.map((cells, idx) => {
      const fields: Record<string, string> = {};
      headers.forEach((h, i) => {
        if (cells[i] !== undefined && cells[i] !== '') {
          fields[h] = cells[i];
        }
      });
      const titleKey = headers.find((h) => /^(title|name|subject|id|标题|姓名|名称|主题|编号)$/i.test(h)) || headers[0];
      const textKey = headers.find((h) =>
        /^(content|text|body|message|description|feedback|comment|内容|正文|描述|反馈|评论|详情)$/i.test(h),
      );
      const longestCell = Object.entries(fields).sort((a, b) => b[1].length - a[1].length)[0]?.[1] || '';
      const title = (fields[titleKey] || `第 ${idx + 1} 行`).slice(0, 60);
      const primaryText = (textKey && fields[textKey]) || longestCell || Object.values(fields).join(' | ');
      return {
        sourceKind,
        sourcePath,
        mimeType: 'text/csv',
        title,
        primaryText,
        fields,
        attachments: [],
      };
    });
  },
};

const CHAT_TIMESTAMP_RE = /\b\d{1,2}:\d{2}(?::\d{2})?\b/;

const chatLogParser: MaterialParser = {
  id: 'chat_log',
  canHandle(files) {
    if (files.length !== 1) return 0;
    const lines = files[0].content.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return 0;
    const withTime = lines.filter((l) => CHAT_TIMESTAMP_RE.test(l) && (CHAT_LINE_RE.test(l.trim()) || CHAT_HEADER_RE.test(l.trim()))).length;
    if (withTime >= 2 && withTime / lines.length >= 0.35) return 0.88;
    return 0;
  },
  detect() {
    return {
      structure: 'chat_log',
      label: '聊天记录 / 对话日志',
      note: '识别到发言人与时间戳格式，已按单条发言拆分并提取发言人字段。',
      recommendedSplitMode: 'chat_turn',
    };
  },
  parse(files, splitMode) {
    const f = files[0];
    const mode = splitMode === 'auto' ? 'chat_turn' : splitMode;
    return splitTextByMode(f.content, mode, f.relativePath || f.name, f.kind ?? 'paste', f.mimeType || 'text/plain');
  },
};

const folderCollectionParser: MaterialParser = {
  id: 'folder_collection',
  canHandle(files) {
    return files.length > 1 ? 0.96 : 0;
  },
  detect(files) {
    return {
      structure: 'folder_collection',
      label: `多文件 / 文件夹集合（共 ${files.length} 个文件）`,
      note: '检测到多个文件，默认将每个文件作为一条独立材料（也可切换为按段落/标题继续细分）。',
      recommendedSplitMode: 'whole_document',
    };
  },
  parse(files, splitMode) {
    const mode = splitMode === 'auto' ? 'whole_document' : splitMode;
    const all: ParsedDraftItem[] = [];
    for (const [sourceIndex, f] of files.entries()) {
      const firstItem = all.length;
      const pathLabel = f.relativePath || f.name;
      const mime = f.mimeType || 'text/plain';
      if (mode === 'whole_document' || needsOriginal({ mimeType: mime, primaryText: f.content })) {
        all.push({
          sourceKind: f.kind ?? 'folder_entry',
          sourcePath: pathLabel,
          mimeType: mime,
          title: f.name,
          primaryText: f.content.trim() || `[非文本文件：${f.name}]`,
          fields: {
            文件名: f.name,
            相对路径: pathLabel,
            文件类型: mime,
          },
          attachments: mime.startsWith('image/')
            ? [{ kind: 'image', name: f.name, mimeType: mime, size: f.size ?? f.content.length, base64Data: f.base64Data }]
            : mime === 'application/pdf'
              ? [{ kind: 'pdf', name: f.name, mimeType: mime, size: f.size ?? f.content.length, base64Data: f.base64Data }]
              : [],
        });
      } else if (mode === 'table_row' && csvTsvParser.canHandle([f]) > 0) {
        all.push(...csvTsvParser.parse([f], 'table_row'));
      } else if (mode === 'json_record' && jsonParser.canHandle([f]) > 0) {
        all.push(...jsonParser.parse([f], 'json_record'));
      } else {
        all.push(...splitTextByMode(f.content, mode, pathLabel, f.kind ?? 'folder_entry', mime));
      }
      for (let i = firstItem; i < all.length; i++) all[i].sourceIndex = sourceIndex;
    }
    return all;
  },
};

const textMarkdownParser: MaterialParser = {
  id: 'text_markdown',
  canHandle() {
    return 0.5;
  },
  detect(files) {
    const text = files[0]?.content ?? '';
    const headingCount = (text.match(/^#{1,3}\s+/gm) || []).length;
    if (headingCount >= 2) {
      return {
        structure: 'markdown_sections',
        label: 'Markdown / 分章节文档',
        note: `识别到 ${headingCount} 个标题章节，建议按章节拆分为独立材料。`,
        recommendedSplitMode: 'heading',
      };
    }
    const paraCount = text.trim().split(/\n{2,}/).filter(Boolean).length;
    if (paraCount >= 2) {
      return {
        structure: 'freeform_paragraphs',
        label: '自由文本 / 多段笔记',
        note: `识别到 ${paraCount} 个自然段落，默认按空行分段，可随时切换为逐行或整篇。`,
        recommendedSplitMode: 'paragraph',
      };
    }
    return {
      structure: 'single_document',
      label: '单篇文本材料',
      note: '识别为单段文本，若每行是一条独立内容，可在下方切换为「按行拆分」。',
      recommendedSplitMode: 'whole_document',
    };
  },
  parse(files, splitMode) {
    const f = files[0];
    const det = this.detect(files);
    const mode = splitMode === 'auto' ? det.recommendedSplitMode : splitMode;
    return splitTextByMode(f.content, mode, f.relativePath || f.name, f.kind ?? 'paste', f.mimeType || 'text/plain');
  },
};

const multimodalSingleFileParser: MaterialParser = {
  id: 'multimodal_file',
  canHandle(files) {
    if (files.length !== 1) return 0;
    const m = files[0].mimeType || '';
    return m.startsWith('image/') || m === 'application/pdf' ? 0.97 : 0;
  },
  detect(files) {
    const isPdf = files[0].mimeType === 'application/pdf';
    return {
      structure: 'single_document',
      label: isPdf ? 'PDF 文档材料（多模态原生支持）' : '图片材料（多模态原生支持）',
      note: 'Gemini Decision 2 原生支持直接判断图片与 PDF，无需提前转文字。',
      recommendedSplitMode: 'whole_document',
    };
  },
  parse(files, splitMode) {
    const f = files[0];
    const mime = f.mimeType || 'application/octet-stream';
    const kind = mime.startsWith('image/') ? 'image' : 'pdf';
    if (kind === 'pdf' && splitMode !== 'auto' && splitMode !== 'whole_document' &&
        !needsOriginal({ mimeType: mime, primaryText: f.content })) {
      const splitItems = splitTextByMode(f.content, splitMode, f.relativePath || f.name, f.kind ?? 'file', mime);
      if (splitItems.length > 0) return splitItems;
    }
    return [{
      sourceKind: f.kind ?? 'file',
      sourcePath: f.relativePath || f.name,
      mimeType: mime,
      title: f.name,
      primaryText: f.content.trim() || `[${kind === 'image' ? '图片' : 'PDF'}附件：${f.name}]`,
      fields: { 文件名: f.name, 文件类型: mime },
      attachments: [{ kind, name: f.name, mimeType: mime, size: f.size ?? 0, base64Data: f.base64Data }],
    }];
  },
};

const PARSERS: MaterialParser[] = [
  subtitleParser,
  folderCollectionParser,
  multimodalSingleFileParser,
  jsonParser,
  csvTsvParser,
  chatLogParser,
  textMarkdownParser,
];

const SPLIT_MODE_OPTIONS: Array<{ value: SplitMode; label: string }> = [
  { value: 'auto', label: '自动识别（推荐）' },
  { value: 'subtitle_cue', label: '按字幕条目拆分（SRT / VTT / ASS / LRC）' },
  { value: 'table_row', label: '按表格行拆分' },
  { value: 'json_record', label: '按 JSON 记录拆分' },
  { value: 'chat_turn', label: '按聊天发言拆分' },
  { value: 'heading', label: '按 Markdown 标题拆分' },
  { value: 'paragraph', label: '按空行段落拆分' },
  { value: 'line', label: '按每一行拆分' },
  { value: 'whole_document', label: '每个文件作为一整条' },
  { value: 'long_text', label: '长文分段（每段最多 3000 字）' },
];

export function registerParser(parser: MaterialParser): void {
  PARSERS.unshift(parser);
}

export function previewParse(files: RawInputFile[], splitMode: SplitMode = 'auto'): ParsePreviewResult {
  const validFiles = files.filter((f) => (f.content || '').trim().length > 0 || Boolean(f.base64Data) || f.mimeType?.startsWith('image/') || f.mimeType === 'application/pdf');
  if (validFiles.length === 0) {
    return {
      detectedStructure: 'single_document',
      structureLabel: '尚未检测到有效内容',
      confidenceNote: '请拖入文件、文件夹或粘贴任意文本。',
      recommendedSplitMode: 'auto',
      appliedSplitMode: splitMode,
      availableSplitModes: SPLIT_MODE_OPTIONS,
      detectedFields: [],
      totalItems: 0,
      items: [],
    };
  }

  const ranked = PARSERS.map((p) => ({ parser: p, score: p.canHandle(validFiles) })).sort(
    (a, b) => b.score - a.score,
  );
  const isSubtitle = ranked[0].parser === subtitleParser;
  const manualTextSplit = (isSubtitle && splitMode !== 'auto' && splitMode !== 'subtitle_cue') ||
    (splitMode === 'long_text' && ranked[0].parser !== multimodalSingleFileParser);
  const chosen = manualTextSplit
    ? (validFiles.length > 1 ? folderCollectionParser : textMarkdownParser)
    : ranked[0].parser;
  const detection = chosen.detect(validFiles);
  const effectiveMode = splitMode === 'auto' ? detection.recommendedSplitMode : splitMode;
  const items = chosen.parse(validFiles, effectiveMode);
  const originalIndices = validFiles.map(file => files.indexOf(file));
  for (const item of items) item.sourceIndex = originalIndices[item.sourceIndex ?? 0];

  const fieldSet = new Set<string>();
  for (const item of items) {
    Object.keys(item.fields).forEach((k) => fieldSet.add(k));
  }

  return {
    detectedStructure: detection.structure,
    structureLabel: detection.label,
    confidenceNote: effectiveMode === 'long_text' ? '按原文顺序分段，优先在换行或句末断开。' : detection.note,
    recommendedSplitMode: detection.recommendedSplitMode,
    appliedSplitMode: effectiveMode,
    availableSplitModes: SPLIT_MODE_OPTIONS.filter(({ value }) =>
      isSubtitle ? ['auto', 'subtitle_cue', 'whole_document', 'paragraph', 'line', 'heading', 'long_text'].includes(value)
        : value !== 'subtitle_cue'),
    detectedFields: Array.from(fieldSet),
    totalItems: items.length,
    items,
  };
}
