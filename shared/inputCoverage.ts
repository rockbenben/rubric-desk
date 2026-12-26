import type { CloudFieldConfig, MaterialItem } from './types.js';

export const MAX_BODY_CHARS = 60000;

export function textLimit(value: number) {
  return Number.isFinite(value) && value > 0 ? Math.min(MAX_BODY_CHARS, Math.max(200, Math.floor(value))) : 3000;
}

export function needsOriginal(item: Pick<MaterialItem, 'mimeType' | 'primaryText'>) {
  if (item.mimeType.startsWith('image/')) return true;
  if (item.mimeType !== 'application/pdf') return false;
  const text = item.primaryText.trim();
  return !text || /^\[(扫描版或无文本层 PDF|PDF 文本提取受限|PDF附件：|非文本文件：)/.test(text) ||
    /^(?:-- \d+ of \d+ --\s*)+$/.test(text);
}

export function inputCoverage(items: MaterialItem[], config: CloudFieldConfig) {
  const limit = textLimit(config.maxTextChars);
  let missing = 0;
  let truncated = 0;
  let longest = 0;
  for (const item of items) {
    const hasOriginal = config.includeAttachments && item.attachments.some(a =>
      (a.kind === 'image' || a.kind === 'pdf') && a.base64Data);
    if (needsOriginal(item)) {
      if (!hasOriginal) missing++;
      continue;
    }
    const length = config.includePrimaryText ? item.primaryText.trim().length : 0;
    longest = Math.max(longest, length);
    if (length > limit) truncated++;
    if (!length && !hasOriginal && !(config.includeTitle && item.title.trim()) &&
        !config.selectedFields.some(key => item.fields[key]?.trim())) missing++;
  }
  return { missing, truncated, longest };
}
