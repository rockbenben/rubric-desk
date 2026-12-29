import * as i18n from './i18n';
import type { RawInputFile } from '../shared/types';
import {
  BATCH_MAX_FILE_BYTES,
  decodeTextBuffer,
  formatByteSize,
  IGNORED_SCAN_DIRS,
  isKnownBinaryFile,
  isKnownTextFile,
  MAX_BATCH_FILES,
  resolveBatchMediaKind,
  resolveEffectiveMimeType,
  routeSingleDroppedFile,
  type SingleDropRoute,
} from '../shared/inputLimits';

export interface SkippedFile {
  name: string;
  reason: string;
}

export interface ReadFilesOutcome {
  files: RawInputFile[];
  skipped: SkippedFile[];
  truncated?: boolean;
}

export interface CapturedDrop {
  entries: FileSystemEntry[];
  files: File[];
  hasDirectory: boolean;
}

export interface PendingBatchDrop {
  id: number;
  captured: CapturedDrop;
  autoSwitched: boolean;
}

export interface PendingQuickDrop {
  id: number;
  file?: File;
  error?: string;
}

const handledDropEvents = new WeakSet<Event>();

export function markDropEventHandled(event: Event): boolean {
  if (handledDropEvents.has(event)) return false;
  handledDropEvents.add(event);
  return true;
}

export function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types || []);
  if (types.includes('Files') || types.includes('application/x-moz-file')) {
    return true;
  }
  return Array.from(dataTransfer.items || []).some((item) => item.kind === 'file');
}

export function isInteractiveDialogOpen(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('.modal-backdrop, dialog[open]'));
}

export function captureDataTransfer(dataTransfer: DataTransfer): CapturedDrop {
  const entries: FileSystemEntry[] = [];
  const files: File[] = [];
  const seenFiles = new Set<File>();

  for (const item of Array.from(dataTransfer.items || [])) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry) {
      entries.push(entry);
    } else {
      const f = item.getAsFile?.();
      if (f && !seenFiles.has(f)) {
        seenFiles.add(f);
        files.push(f);
      }
    }
  }

  for (const f of Array.from(dataTransfer.files || [])) {
    if (!seenFiles.has(f)) {
      seenFiles.add(f);
      files.push(f);
    }
  }

  const hasDirectory = entries.some((entry) => entry.isDirectory);
  return { entries, files, hasDirectory };
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      const idx = str.indexOf(',');
      resolve(idx >= 0 ? str.slice(idx + 1) : str);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function readBrowserFile(
  file: File,
  relPath: string,
  kind: 'file' | 'folder_entry',
): Promise<{ file: RawInputFile } | { skipped: SkippedFile }> {
  if (file.size > BATCH_MAX_FILE_BYTES) {
    return {
      skipped: {
        name: file.name,
        reason: i18n.source("超过 20 MB 单文件上限（当前 {0}）", formatByteSize(file.size)),
      },
    };
  }

  try {
    const mediaKind = resolveBatchMediaKind(file.name, file.type);
    if (mediaKind) {
      const base64Data = await fileToBase64(file);
      const mimeType = resolveEffectiveMimeType(file.name, file.type, false);
      const label = mediaKind === 'image' ? '图片' : mediaKind === 'pdf' ? 'PDF文档' : '文档';
      return {
        file: {
          name: file.name,
          relativePath: relPath || file.name,
          mimeType,
          content: `[${label}：${file.name}，大小 ${formatByteSize(file.size)}]`,
          base64Data,
          size: file.size,
          kind,
        },
      };
    }

    const knownText = isKnownTextFile(file.name, file.type);
    if (knownText || !isKnownBinaryFile(file.name, file.type)) {
      if (!knownText && file.size > 8192) {
        const sample = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
        if (!decodeTextBuffer(sample, { partial: true }).isText) {
          return {
            skipped: {
              name: file.name,
              reason: i18n.source("不支持的二进制格式"),
            },
          };
        }
      }
      const decoded = decodeTextBuffer(new Uint8Array(await file.arrayBuffer()));
      if (decoded.isText) {
        return {
          file: {
            name: file.name,
            relativePath: relPath || file.name,
            mimeType: resolveEffectiveMimeType(file.name, file.type, true),
            content: decoded.text,
            size: file.size,
            kind,
          },
        };
      }
    }

    return {
      skipped: {
        name: file.name,
        reason: i18n.source("不支持的文件格式"),
      },
    };
  } catch {
    return {
      skipped: {
        name: file.name,
        reason: i18n.source("文件无法读取（可能被占用或无权限）"),
      },
    };
  }
}

export function formatSkippedNotice(skipped: SkippedFile[], truncated = false): i18n.UiMessage {
  const notices: i18n.UiMessage[] = [];
  if (skipped.length > 0) {
    const details: unknown[] = [];
    for (const skippedFile of skipped.slice(0, 5)) {
      if (details.length > 0) details.push(i18n.message('、'));
      details.push(i18n.parts(skippedFile.name, i18n.message('（{0}）', i18n.knownMessage(skippedFile.reason))));
    }
    const more = skipped.length > 5 ? i18n.message(" 等 {0} 个文件", skipped.length) : '';
    notices.push(i18n.message("已跳过 {0} 个文件：{1}{2}", skipped.length, i18n.parts(...details), more));
  }
  if (truncated) {
    if (notices.length > 0) notices.push(i18n.message('；'));
    notices.push(i18n.message("已达到单次 {0} 个文件上限，其余文件未导入。", MAX_BATCH_FILES));
  }
  return notices.length > 0 ? i18n.parts(...notices) : '';
}

export async function readCapturedDrop(captured: CapturedDrop): Promise<ReadFilesOutcome> {
  const files: RawInputFile[] = [];
  const skipped: SkippedFile[] = [];
  let truncated = false;

  const pushFile = async (file: File, relPath: string, kind: 'file' | 'folder_entry') => {
    if (files.length >= MAX_BATCH_FILES) {
      truncated = true;
      return;
    }
    const out = await readBrowserFile(file, relPath, kind);
    if ('file' in out) files.push(out.file);
    else skipped.push(out.skipped);
  };

  const traverseEntry = async (entry: FileSystemEntry, prefix = ''): Promise<void> => {
    if (files.length >= MAX_BATCH_FILES) {
      truncated = true;
      return;
    }
    if (entry.isFile) {
      if (prefix && entry.name.startsWith('.') && entry.name !== '.env.example') {
        return;
      }
      const fileEntry = entry as FileSystemFileEntry;
      try {
        const file = await new Promise<File>((resolve, reject) => fileEntry.file(resolve, reject));
        await pushFile(file, prefix ? `${prefix}/${file.name}` : file.name, prefix ? 'folder_entry' : 'file');
      } catch {
        skipped.push({
          name: entry.name,
          reason: i18n.source("文件无法读取（可能被占用或无权限）"),
        });
      }
      return;
    }
    if (entry.isDirectory) {
      if (prefix && (IGNORED_SCAN_DIRS.has(entry.name) || (entry.name.startsWith('.') && entry.name !== '.env.example'))) {
        return;
      }
      const dirEntry = entry as FileSystemDirectoryEntry;
      const reader = dirEntry.createReader();
      let children: FileSystemEntry[] = [];
      try {
        children = await new Promise<FileSystemEntry[]>((resolve, reject) => {
          const all: FileSystemEntry[] = [];
          const readBatch = () => {
            reader.readEntries((batch) => {
              if (batch.length === 0) resolve(all);
              else {
                all.push(...batch);
                readBatch();
              }
            }, reject);
          };
          readBatch();
        });
      } catch {
        skipped.push({
          name: entry.name,
          reason: i18n.source("目录无法读取（可能无访问权限）"),
        });
        return;
      }
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      for (const child of children) {
        if (files.length >= MAX_BATCH_FILES) {
          truncated = true;
          return;
        }
        await traverseEntry(child, nextPrefix);
      }
    }
  };

  if (captured.entries.length > 0) {
    for (const entry of captured.entries) {
      await traverseEntry(entry);
    }
    return { files, skipped, truncated };
  }

  for (const file of captured.files) {
    await pushFile(file, file.name, 'file');
  }
  return { files, skipped, truncated };
}

export async function resolveSingleDropRoute(file: File): Promise<Exclude<SingleDropRoute, { target: 'needs_sniff' }>> {
  const initial = routeSingleDroppedFile({ name: file.name, type: file.type, size: file.size });
  if (initial.target !== 'needs_sniff') return initial;
  try {
    const sample = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
    const sniffed = routeSingleDroppedFile({ name: file.name, type: file.type, size: file.size }, sample);
    if (sniffed.target !== 'needs_sniff') return sniffed;
    return { target: 'error', message: i18n.source("无法识别该文件格式，请使用批量处理。") };
  } catch {
    return {
      target: 'error',
      message: i18n.source("无法读取该文件（可能为文件夹或缺少读取权限）。文件夹或多文件请使用批量处理。"),
    };
  }
}
