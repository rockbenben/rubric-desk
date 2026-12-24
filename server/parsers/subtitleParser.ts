import type { RawInputFile } from '../../shared/types.js';
import type { MaterialParser, ParsedDraftItem } from './index.js';

export interface SubtitleCue {
  index: number;
  timecode: string;
  lines: string[];
}

type LineScript = 'cjk' | 'non_cjk' | 'neutral';
type BilingualOrder = 'non_cjk_first' | 'cjk_first';

const SUBTITLE_EXT_RE = /\.(srt|vtt|ass|ssa|lrc)$/i;
const SRT_VTT_TIME_RE =
  /^(\d{1,2}:)?\d{2}:\d{2}[.,]\d{2,3}\s*-->\s*(\d{1,2}:)?\d{2}:\d{2}[.,]\d{2,3}/;
const ASS_DIALOGUE_RE = /^Dialogue:\s*([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),([^,]*),(.*)$/;
const LRC_STRICT_LINE_RE = /^((?:\[\d{1,2}:\d{2}[.:]\d{2,3}\])+)\s*(.*)$/;
const LRC_RELAXED_LINE_RE = /^((?:\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\])+)\s*(.*)$/;
const LRC_STAMP_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/g;
const UNICODE_LETTER_RE = /\p{L}/gu;

function stripSubtitleMarkup(text: string): string {
  return text
    .replace(/\{\\[^}]*\}/g, '') // ASS override tags like {\an8} {\i1}
    .replace(/\\h/g, ' ') // ASS hard space
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{2,3}>/g, '') // WebVTT inline timestamps
    .replace(/<\/?(?:i|b|u|font|c|v|lang|ruby|rt)(?:[.\s][^>]*)?>/gi, '')
    .replace(/\\N|\\n/g, '\n')
    .trim();
}

export function isSubtitleContent(file: RawInputFile): boolean {
  if (file.base64Data || file.mimeType === 'application/pdf') return false;
  const text = (file.content || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text) return false;
  const lines = text.split('\n', 40).map((line) => line.trim());
  const isLrcFile = /\.lrc$/i.test(file.name);
  const lrcCount = lines.filter((line) => LRC_STRICT_LINE_RE.test(line)).length;
  const candidate =
    SUBTITLE_EXT_RE.test(file.name) ||
    /^WEBVTT\b/i.test(text) ||
    /^\[Script Info\]/im.test(text) ||
    SRT_VTT_TIME_RE.test(lines[0]) ||
    (/^\d+$/.test(lines[0]) && SRT_VTT_TIME_RE.test(lines[1])) ||
    lines.filter((line) => SRT_VTT_TIME_RE.test(line)).length >= 2 ||
    /^Dialogue:\s*[^,\n]*,/m.test(text) ||
    lrcCount >= 2;
  return candidate && parseSubtitleCues(text, { allowRelaxedLrc: isLrcFile }).length > 0;
}

function parseLrcCues(normalized: string, allowRelaxed = false): SubtitleCue[] {
  const lineRe = allowRelaxed ? LRC_RELAXED_LINE_RE : LRC_STRICT_LINE_RE;
  const timed: Array<{ startSec: number; timecode: string; text: string; order: number }> = [];
  let order = 0;
  for (const rawLine of normalized.split('\n')) {
    const m = rawLine.trim().match(lineRe);
    if (!m) continue;
    const text = stripSubtitleMarkup(m[2] || '');
    if (!text) continue;
    for (const stampMatch of m[1].matchAll(LRC_STAMP_RE)) {
      const mins = Number(stampMatch[1]);
      const secs = Number(stampMatch[2]);
      const fracRaw = stampMatch[3] || '00';
      const fracSec = Number(fracRaw) / Math.pow(10, fracRaw.length);
      const startSec = mins * 60 + secs + fracSec;
      const ms = Math.round(fracSec * 1000)
        .toString()
        .padStart(3, '0');
      const timecode = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${ms}`;
      timed.push({ startSec, timecode, text, order: order++ });
    }
  }
  timed.sort((a, b) => a.startSec - b.startSec || a.order - b.order);
  return timed.map((entry, idx) => ({
    index: idx + 1,
    timecode: entry.timecode,
    lines: entry.text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  }));
}

function splitMultiCueBlock(rawLines: string[]): string[][] {
  const timePositions: number[] = [];
  rawLines.forEach((line, i) => {
    if (SRT_VTT_TIME_RE.test(line)) timePositions.push(i);
  });
  if (timePositions.length <= 1) return [rawLines];

  const subBlocks: string[][] = [];
  let start = 0;
  for (let k = 1; k < timePositions.length; k += 1) {
    const timeIdx = timePositions[k];
    const hasIndexLine =
      timeIdx - 1 > timePositions[k - 1] && /^\d+$/.test(rawLines[timeIdx - 1]);
    const cutAt = hasIndexLine ? timeIdx - 1 : timeIdx;
    subBlocks.push(rawLines.slice(start, cutAt));
    start = cutAt;
  }
  subBlocks.push(rawLines.slice(start));
  return subBlocks;
}

export function parseSubtitleCues(
  content: string,
  opts?: { allowRelaxedLrc?: boolean },
): SubtitleCue[] {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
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
    const allLines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const rawLines of splitMultiCueBlock(allLines)) {
      const timeIdx = rawLines.findIndex((l) => SRT_VTT_TIME_RE.test(l));
      if (timeIdx < 0) continue;
      const maybeIndex =
        timeIdx > 0 && /^\d+$/.test(rawLines[timeIdx - 1])
          ? Number(rawLines[timeIdx - 1])
          : fallbackIndex;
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
  }
  if (cues.length > 0) return cues;

  // LRC format
  return parseLrcCues(normalized, Boolean(opts?.allowRelaxedLrc));
}

function classifyLineScript(line: string): LineScript {
  const cjkMatches = line.match(CJK_CHAR_RE);
  if (cjkMatches && cjkMatches.length > 0) return 'cjk';
  const nonCjkLetters = line.match(UNICODE_LETTER_RE);
  if (nonCjkLetters && nonCjkLetters.length >= 2) return 'non_cjk';
  return 'neutral';
}

function splitBilingualLines(
  lines: string[],
  preferredOrder?: BilingualOrder,
): { sourceText: string; targetText: string; order: BilingualOrder } | null {
  if (lines.length < 2) return null;
  // A line wrap alone (or a numeric/symbol line like "100%" / "♪") is not evidence of a translation.
  const scripts = lines.map(classifyLineScript);
  const cjkIndices: number[] = [];
  const nonCjkIndices: number[] = [];
  scripts.forEach((script, idx) => {
    if (script === 'cjk') cjkIndices.push(idx);
    else if (script === 'non_cjk') nonCjkIndices.push(idx);
  });
  if (cjkIndices.length === 0 || nonCjkIndices.length === 0) return null;

  const cjkFirst = cjkIndices[cjkIndices.length - 1] < nonCjkIndices[0];
  const nonCjkFirst = nonCjkIndices[nonCjkIndices.length - 1] < cjkIndices[0];
  if (!cjkFirst && !nonCjkFirst) return null;

  const order: BilingualOrder = cjkFirst ? 'cjk_first' : 'non_cjk_first';
  if (preferredOrder && order !== preferredOrder) return null;

  const splitAt = cjkFirst ? nonCjkIndices[0] : cjkIndices[0];
  const first = lines.slice(0, splitAt).join(' ');
  const second = lines.slice(splitAt).join(' ');
  const sourceText = cjkFirst ? second : first;
  const targetText = cjkFirst ? first : second;

  // Reject heavily lopsided line wraps (e.g. a Chinese sentence ending with a wrapped "OK" / "API").
  const cjkLen = targetText.match(CJK_CHAR_RE)?.length ?? 0;
  const nonCjkLen = sourceText.match(UNICODE_LETTER_RE)?.length ?? 0;
  if (cjkLen >= 4 && nonCjkLen < cjkLen * 0.6) return null;
  if (nonCjkLen >= 25 && cjkLen <= 2) return null;

  return { sourceText, targetText, order };
}

function analyzeBilingualTrack(cues: SubtitleCue[]): {
  isBilingual: boolean;
  dominantOrder?: BilingualOrder;
} {
  if (cues.length === 0) return { isBilingual: false };
  let nonCjkFirst = 0;
  let cjkFirst = 0;
  for (const cue of cues) {
    const pair = splitBilingualLines(cue.lines);
    if (!pair) continue;
    if (pair.order === 'non_cjk_first') nonCjkFirst += 1;
    else cjkFirst += 1;
  }
  const dominantCount = Math.max(nonCjkFirst, cjkFirst);
  const dominantOrder: BilingualOrder = nonCjkFirst >= cjkFirst ? 'non_cjk_first' : 'cjk_first';
  const isBilingual =
    cues.length === 1 ? dominantCount === 1 : dominantCount / cues.length >= 0.5;
  return isBilingual ? { isBilingual: true, dominantOrder } : { isBilingual: false };
}

function timedCues(content: string, fileName = '') {
  const seconds = (stamp: string) =>
    stamp
      .trim()
      .replace(',', '.')
      .split(':')
      .reduce((total, part) => total * 60 + Number(part), 0);
  return parseSubtitleCues(content, { allowRelaxedLrc: /\.lrc$/i.test(fileName) })
    .map((cue) => {
      const parts = cue.timecode.split('-->');
      const start = seconds(parts[0] || '0');
      const end = parts[1] ? seconds(parts[1]) : start;
      return { ...cue, start, end };
    })
    .sort((a, b) => a.start - b.start || a.index - b.index);
}

function alignCues(source: RawInputFile, target: RawInputFile) {
  const left = timedCues(source.content, source.name);
  const right = timedCues(target.content, target.name);
  const sourceStarts = new Set(left.map((cue) => cue.start));
  const targetStarts = new Set(right.map((cue) => cue.start));
  const pairs: [SubtitleCue | undefined, SubtitleCue | undefined][] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    const a = left[i];
    const b = right[j];
    // Prefer matching timestamps even when one track was renumbered after a gap.
    if (
      a &&
      b &&
      (a.start === b.start ||
        (a.index === b.index &&
          a.start < b.end &&
          b.start < a.end &&
          !sourceStarts.has(b.start) &&
          !targetStarts.has(a.start)))
    ) {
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
  const isTargetName = (name: string) =>
    /(?:^|[._ -])(?:zh|cn|chs|cht|hans|hant|target|trans|translation)(?:[._ -]|$)|中文|译文/i.test(name);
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
    const cues = parseSubtitleCues(files[0].content, {
      allowRelaxedLrc: /\.lrc$/i.test(files[0].name),
    });
    const { isBilingual } = analyzeBilingualTrack(cues);
    return {
      structure: 'subtitle_entries',
      label: isBilingual ? '双语字幕文件（SRT / VTT / ASS）' : '单语字幕文件（SRT / VTT / ASS / LRC）',
      note: isBilingual
        ? `识别到 ${cues.length} 条双语字幕（含时间轴、原文与译文），非常适合直接做字幕翻译质量评分、错译识别与返工筛选。`
        : `识别到 ${cues.length} 条单语字幕（含时间轴，已统一按单语字幕文本拆分），适合做错别字/听写校对、病句质检、内容分类或重点片段筛选。`,
      recommendedSplitMode: 'subtitle_cue',
    };
  },
  parse(files) {
    // Dual-file paired bilingual subtitles
    if (files.length === 2) {
      const [srcFile, tgtFile] = guessSourceAndTargetFile(files[0], files[1]);
      const items: ParsedDraftItem[] = [];
      for (const [sc, tc] of alignCues(srcFile, tgtFile)) {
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
    const cues = parseSubtitleCues(f.content, { allowRelaxedLrc: /\.lrc$/i.test(f.name) });
    const { isBilingual, dominantOrder } = analyzeBilingualTrack(cues);
    const sourcePath = f.relativePath || f.name;
    const sourceKind = f.kind ?? 'file';
    return cues.map((cue): ParsedDraftItem => {
      const pair = isBilingual ? splitBilingualLines(cue.lines, dominantOrder) : null;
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
