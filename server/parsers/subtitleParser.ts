import type { RawInputFile } from '../../shared/types.js';
import type { MaterialParser, ParsedDraftItem } from './index.js';

export interface SubtitleCue {
  index: number;
  timecode: string;
  lines: string[];
}

const SUBTITLE_EXT_RE = /\.(srt|vtt|ass|ssa)$/i;
const SRT_VTT_TIME_RE =
  /^(\d{1,2}:)?\d{2}:\d{2}[.,]\d{2,3}\s*-->\s*(\d{1,2}:)?\d{2}:\d{2}[.,]\d{2,3}/;
const ASS_DIALOGUE_RE = /^Dialogue:\s*([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),(.*)$/;

function stripSubtitleMarkup(text: string): string {
  return text
    .replace(/\{\\[^}]*\}/g, '') // ASS override tags like {\an8} {\i1}
    .replace(/<\/?(?:i|b|u|font|c|v|lang|ruby|rt)(?:[.\s][^>]*)?>/gi, '')
    .replace(/\\N|\\n/g, '\n')
    .trim();
}

export function isSubtitleContent(file: RawInputFile): boolean {
  if (file.base64Data || file.mimeType === 'application/pdf') return false;
  const text = (file.content || '').replace(/^\uFEFF/, '').trim();
  if (!text) return false;
  const lines = text.split(/\r?\n/, 40).map((line) => line.trim());
  const candidate = SUBTITLE_EXT_RE.test(file.name) || /^WEBVTT\b/i.test(text) ||
    /^\[Script Info\]/im.test(text) ||
    SRT_VTT_TIME_RE.test(lines[0]) || (/^\d+$/.test(lines[0]) && SRT_VTT_TIME_RE.test(lines[1])) ||
    lines.filter((line) => SRT_VTT_TIME_RE.test(line)).length >= 2 ||
    /^Dialogue:\s*[^,\n]*,/m.test(text);
  return candidate && parseSubtitleCues(text).length > 0;
}

export function parseSubtitleCues(content: string): SubtitleCue[] {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  // ASS / SSA format
  if (normalized.split('\n').some((line) => ASS_DIALOGUE_RE.test(line.trim()))) {
    const cues: SubtitleCue[] = [];
    let idx = 1;
    for (const rawLine of normalized.split('\n')) {
      const m = rawLine.trim().match(ASS_DIALOGUE_RE);
      if (!m) continue;
      const start = m[2].trim();
      const end = m[3].trim();
      const body = stripSubtitleMarkup(m[10] || '');
      const lines = body
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) continue;
      cues.push({ index: idx, timecode: `${start} --> ${end}`, lines });
      idx += 1;
    }
    return cues;
  }

  // SRT / VTT format
  const blocks = normalized
    .replace(/^WEBVTT[^\n]*\n+/i, '')
    .split(/\n(?:[ \t]*\n)+/)
    .map((b) => b.trim())
    .filter(Boolean);

  const cues: SubtitleCue[] = [];
  let fallbackIndex = 1;
  for (const block of blocks) {
    const rawLines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const timeIdx = rawLines.findIndex((l) => SRT_VTT_TIME_RE.test(l));
    if (timeIdx < 0) continue;
    const maybeIndex = timeIdx > 0 && /^\d+$/.test(rawLines[timeIdx - 1]) ? Number(rawLines[timeIdx - 1]) : fallbackIndex;
    const timecode = rawLines[timeIdx].match(SRT_VTT_TIME_RE)![0];
    const textLines = rawLines
      .slice(timeIdx + 1)
      .map((l) => stripSubtitleMarkup(l))
      .flatMap((l) => l.split('\n'))
      .map((l) => l.trim())
      .filter(Boolean);
    if (textLines.length === 0) continue;
    cues.push({ index: maybeIndex, timecode, lines: textLines });
    fallbackIndex += 1;
  }
  return cues;
}

function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text);
}

function splitBilingualLines(lines: string[]): { sourceText: string; targetText: string } | null {
  if (lines.length < 2) return null;
  // A line wrap alone is not evidence of a translation.
  const firstCjk = hasCjk(lines[0]);
  const boundary = lines.findIndex((line) => hasCjk(line) !== firstCjk);
  if (boundary < 1 || lines.slice(boundary).some((line) => hasCjk(line) === firstCjk)) return null;
  const first = lines.slice(0, boundary).join(' ');
  const second = lines.slice(boundary).join(' ');
  return firstCjk ? { sourceText: second, targetText: first } : { sourceText: first, targetText: second };
}

function timedCues(content: string) {
  const seconds = (stamp: string) => stamp.trim().replace(',', '.').split(':')
    .reduce((total, part) => total * 60 + Number(part), 0);
  return parseSubtitleCues(content).map((cue) => {
    const [start, end] = cue.timecode.split('-->').map(seconds);
    return { ...cue, start, end };
  }).sort((a, b) => a.start - b.start || a.index - b.index);
}

function alignCues(source: string, target: string) {
  const left = timedCues(source);
  const right = timedCues(target);
  const sourceStarts = new Set(left.map((cue) => cue.start));
  const targetStarts = new Set(right.map((cue) => cue.start));
  const pairs: [SubtitleCue | undefined, SubtitleCue | undefined][] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    const a = left[i];
    const b = right[j];
    // Prefer matching timestamps even when one track was renumbered after a gap.
    if (a && b && (a.start === b.start ||
      (a.index === b.index && a.start < b.end && b.start < a.end &&
        !sourceStarts.has(b.start) && !targetStarts.has(a.start)))) {
      pairs.push([a, b]);
      i++;
      j++;
    } else if (!b || (a && a.start < b.start)) {
      pairs.push([a, undefined]);
      i++;
    } else {
      pairs.push([undefined, b]);
      j++;
    }
  }
  return pairs;
}

function guessSourceAndTargetFile(a: RawInputFile, b: RawInputFile): [RawInputFile, RawInputFile] {
  const isTargetName = (name: string) => /(?:^|[._ -])(?:zh|cn|chs|cht|hans|hant|target|trans|translation)(?:[._ -]|$)|中文|译文/i.test(name);
  if (isTargetName(a.name) && !isTargetName(b.name)) return [b, a];
  if (isTargetName(b.name) && !isTargetName(a.name)) return [a, b];
  // Fallback: whichever has higher CJK ratio is treated as target translation
  const cjkRatio = (s: string) => (s.match(/[\u4e00-\u9fff]/g)?.length ?? 0) / Math.max(1, s.length);
  return cjkRatio(a.content) > cjkRatio(b.content) ? [b, a] : [a, b];
}

export const subtitleParser: MaterialParser = {
  id: 'subtitle_srt_vtt_ass',
  canHandle(files) {
    if (files.length === 1 && isSubtitleContent(files[0])) return 0.97;
    if (files.length === 2 && files.every((f) => isSubtitleContent(f))) return 0.98;
    return 0;
  },
  detect(files) {
    if (files.length === 2) {
      const [srcFile, tgtFile] = guessSourceAndTargetFile(files[0], files[1]);
      return {
        structure: 'subtitle_entries',
        label: '双文件双语字幕对照（自动按时间轴/序号配对）',
        note: `检测到两份字幕文件，已将「${srcFile.name}」作为原文、「${tgtFile.name}」作为译文逐条配对，可直接进行翻译质量评分与返工筛选。`,
        recommendedSplitMode: 'subtitle_cue',
      };
    }
    const cues = parseSubtitleCues(files[0].content);
    const bilingualCount = cues.filter((c) => splitBilingualLines(c.lines)).length;
    const isBilingual = cues.length > 0 && bilingualCount / cues.length >= 0.4;
    return {
      structure: 'subtitle_entries',
      label: isBilingual ? '双语字幕文件（SRT / VTT / ASS）' : '字幕文件（SRT / VTT / ASS）',
      note: isBilingual
        ? `识别到 ${cues.length} 条双语字幕（含时间轴、原文与译文），非常适合直接做字幕翻译质量评分、错译识别与返工筛选。`
        : `识别到 ${cues.length} 条字幕条目（含时间轴），可按条进行质量评估、语义分类或重点筛选。`,
      recommendedSplitMode: 'subtitle_cue',
    };
  },
  parse(files) {
    // Dual-file paired bilingual subtitles
    if (files.length === 2) {
      const [srcFile, tgtFile] = guessSourceAndTargetFile(files[0], files[1]);
      const items: ParsedDraftItem[] = [];
      for (const [sc, tc] of alignCues(srcFile.content, tgtFile.content)) {
        const timecode = sc?.timecode || tc?.timecode || '';
        const sourceText = sc ? sc.lines.join(' ') : '(缺失原文)';
        const targetText = tc ? tc.lines.join(' ') : '(缺失译文)';
        const cueNo = sc?.index ?? tc!.index;
        items.push({
          sourceKind: srcFile.kind ?? 'file',
          sourcePath: `${srcFile.name} + ${tgtFile.name}`,
          mimeType: 'text/plain',
          title: `#${cueNo} [${timecode.split('-->')[0]?.trim() || ''}]`,
          primaryText: `原文：${sourceText}\n译文：${targetText}`,
          fields: {
            序号: String(cueNo),
            时间轴: timecode,
            原文: sourceText,
            译文: targetText,
            原文文件: srcFile.name,
            译文文件: tgtFile.name,
          },
          attachments: [],
        });
      }
      return items;
    }

    // Single subtitle file or pasted subtitle block
    const f = files[0];
    const cues = parseSubtitleCues(f.content);
    const sourcePath = f.relativePath || f.name;
    const sourceKind = f.kind ?? 'file';
    return cues.map((cue): ParsedDraftItem => {
      const pair = splitBilingualLines(cue.lines);
      const startStamp = cue.timecode.split('-->')[0]?.trim() || '';
      if (pair) {
        return {
          sourceKind,
          sourcePath,
          mimeType: 'text/plain',
          title: `#${cue.index} [${startStamp}]`,
          primaryText: `原文：${pair.sourceText}\n译文：${pair.targetText}`,
          fields: {
            序号: String(cue.index),
            时间轴: cue.timecode,
            原文: pair.sourceText,
            译文: pair.targetText,
          },
          attachments: [],
        };
      }
      const text = cue.lines.join(' ');
      return {
        sourceKind,
        sourcePath,
        mimeType: 'text/plain',
        title: `#${cue.index} [${startStamp}]`,
        primaryText: text,
        fields: {
          序号: String(cue.index),
          时间轴: cue.timecode,
          字幕文本: text,
        },
        attachments: [],
      };
    });
  },
};
