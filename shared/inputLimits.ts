export const QUICK_MAX_TEXT_BYTES = 1024 * 1024; // 1 MiB
export const QUICK_MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const BATCH_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MAX_BATCH_FILES = 200;
export const API_BODY_LIMIT_MB = 50;
export const API_BODY_LIMIT_BYTES = API_BODY_LIMIT_MB * 1024 * 1024;

export const IGNORED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-server',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
]);

export type QuickImageMime = 'image/png' | 'image/jpeg' | 'image/webp';
export type BatchMediaKind = 'image' | 'pdf' | 'docx' | 'excel';

export const QUICK_IMAGE_MIME_TYPES = new Set<QuickImageMime>([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export const QUICK_IMAGE_EXT_MIME: Record<string, QuickImageMime> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export const BATCH_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const BATCH_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const RICH_DOC_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.xls', '.ods']);
export const BATCH_BINARY_EXTS = new Set([...BATCH_IMAGE_EXTS, ...RICH_DOC_EXTS]);
export const SUBTITLE_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa', '.lrc']);

export const TEXT_EXTS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.srt',
  '.vtt',
  '.ass',
  '.ssa',
  '.sub',
  '.lrc',
  '.log',
  '.xml',
  '.html',
  '.htm',
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.conf',
  '.cfg',
  '.env',
  '.properties',
  '.sql',
  '.css',
  '.scss',
  '.less',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.jsx',
  '.py',
  '.sh',
  '.bat',
  '.ps1',
  '.java',
  '.kt',
  '.go',
  '.rs',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.vue',
  '.svelte',
  '.rst',
  '.tex',
  '.org',
  '.eml',
  '.ics',
  '.vcf',
]);

export const KNOWN_BINARY_EXTS = new Set([
  ...BATCH_BINARY_EXTS,
  '.doc',
  '.ppt',
  '.pptx',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.exe',
  '.dll',
  '.msi',
  '.dmg',
  '.iso',
  '.bin',
  '.bmp',
  '.ico',
  '.tif',
  '.tiff',
  '.avif',
  '.heic',
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.m4a',
  '.mp4',
  '.mkv',
  '.avi',
  '.mov',
  '.webm',
  '.sqlite',
  '.db',
  '.wasm',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.class',
  '.pyc',
]);

export const MIME_MAP: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/json',
  '.srt': 'text/plain',
  '.vtt': 'text/vtt',
  '.ass': 'text/plain',
  '.ssa': 'text/plain',
  '.sub': 'text/plain',
  '.lrc': 'text/plain',
  '.log': 'text/plain',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const TEXT_LIKE_APPLICATION_MIMES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/csv',
  'application/x-ndjson',
  'application/jsonl',
  'application/x-subrip',
  'application/x-ass',
  'application/x-ssa',
  'application/sql',
  'application/x-sh',
]);

export const QUICK_FILE_ACCEPT = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'text/vtt',
  'application/json',
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.srt',
  '.vtt',
  '.ass',
  '.ssa',
  '.sub',
  '.lrc',
  '.log',
  '.xml',
  '.yaml',
  '.yml',
].join(',');

export function getFileExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() || name;
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return '';
  return base.slice(idx).toLowerCase();
}

export function isSubtitleFileName(name: string): boolean {
  return SUBTITLE_EXTS.has(getFileExtension(name));
}

export function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb >= 10 ? mb.toFixed(1) : mb.toFixed(2).replace(/\.?0+$/, '')} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

export function normalizeMimeType(mimeType?: string): string {
  const clean = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (clean === 'image/jpg') return 'image/jpeg';
  return clean;
}

export function resolveQuickImageMime(name: string, mimeType?: string): QuickImageMime | null {
  const mime = normalizeMimeType(mimeType);
  if (QUICK_IMAGE_MIME_TYPES.has(mime as QuickImageMime)) {
    return mime as QuickImageMime;
  }
  if (!mime || mime === 'application/octet-stream') {
    const ext = getFileExtension(name);
    return QUICK_IMAGE_EXT_MIME[ext] ?? null;
  }
  return null;
}

export function isKnownTextFile(name: string, mimeType?: string): boolean {
  const ext = getFileExtension(name);
  if (ext && TEXT_EXTS.has(ext)) return true;
  if (ext && KNOWN_BINARY_EXTS.has(ext)) return false;
  const mime = normalizeMimeType(mimeType);
  return mime.startsWith('text/') || TEXT_LIKE_APPLICATION_MIMES.has(mime);
}

export function isKnownBinaryFile(name: string, mimeType?: string): boolean {
  const ext = getFileExtension(name);
  if (ext && TEXT_EXTS.has(ext)) return false;
  if (ext && KNOWN_BINARY_EXTS.has(ext)) return true;
  const mime = normalizeMimeType(mimeType);
  if (!mime || mime === 'application/octet-stream') return false;
  if (mime.startsWith('text/') || TEXT_LIKE_APPLICATION_MIMES.has(mime)) return false;
  return (
    mime.startsWith('image/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/') ||
    mime.startsWith('font/') ||
    mime === 'application/pdf' ||
    mime === 'application/zip' ||
    mime.includes('officedocument') ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.oasis.opendocument.spreadsheet' ||
    mime === 'application/msword' ||
    mime === 'application/vnd.ms-powerpoint'
  );
}

export function resolveBatchMediaKind(name: string, mimeType?: string): BatchMediaKind | null {
  const ext = getFileExtension(name);
  // Windows often assigns application/vnd.ms-excel to .csv files; keep known text files as text.
  if (ext && TEXT_EXTS.has(ext)) return null;
  const mime = normalizeMimeType(mimeType);
  if (ext === '.docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return 'docx';
  }
  if (
    ext === '.xlsx' ||
    ext === '.xls' ||
    ext === '.ods' ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.oasis.opendocument.spreadsheet'
  ) {
    return 'excel';
  }
  if (ext === '.pdf' || mime === 'application/pdf') {
    return 'pdf';
  }
  if (BATCH_IMAGE_EXTS.has(ext) || BATCH_IMAGE_MIME_TYPES.has(mime)) {
    return 'image';
  }
  return null;
}

export function resolveEffectiveMimeType(name: string, mimeType?: string, isText = false): string {
  const ext = getFileExtension(name);
  if (ext && MIME_MAP[ext]) return MIME_MAP[ext];
  const mime = normalizeMimeType(mimeType);
  if (mime && mime !== 'application/octet-stream') return mime;
  return isText ? 'text/plain' : 'application/octet-stream';
}

function looksBinaryBytes(bytes: Uint8Array): boolean {
  const checkLen = Math.min(bytes.length, 8192);
  if (checkLen === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < checkLen; i += 1) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c && b !== 0x08 && b !== 0x1b) {
      suspicious += 1;
    }
  }
  return suspicious / checkLen > 0.1;
}

export function decodeTextBuffer(
  bytes: Uint8Array,
  opts?: { partial?: boolean },
): { text: string; isText: boolean } {
  if (bytes.length === 0) return { text: '', isText: true };
  const stream = Boolean(opts?.partial);

  // UTF-16 LE BOM
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = new TextDecoder('utf-16le').decode(bytes.subarray(2), { stream }).replace(/^\uFEFF/, '');
    return { text, isText: !text.includes('\u0000') };
  }
  // UTF-16 BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = new TextDecoder('utf-16be').decode(bytes.subarray(2), { stream }).replace(/^\uFEFF/, '');
    return { text, isText: !text.includes('\u0000') };
  }
  // UTF-8 BOM
  const body =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;

  if (looksBinaryBytes(body)) {
    return { text: '', isText: false };
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body, { stream });
    return { text, isText: true };
  } catch {
    // Fallback for legacy GBK / GB18030 plain text & Chinese subtitle files
    try {
      const text = new TextDecoder('gb18030', { fatal: true }).decode(body, { stream });
      return { text, isText: true };
    } catch {
      return { text: '', isText: false };
    }
  }
}

export type QuickFileClassification =
  | { kind: 'image'; mimeType: QuickImageMime }
  | { kind: 'text' }
  | { kind: 'needs_sniff' }
  | {
      kind: 'error';
      reason: 'image_too_large' | 'text_too_large' | 'unsupported_format';
      message: string;
    };

export function classifyQuickFile(
  file: { name: string; type?: string; size: number },
  sampleBytes?: Uint8Array,
): QuickFileClassification {
  const imageMime = resolveQuickImageMime(file.name, file.type);
  if (imageMime) {
    if (file.size > QUICK_MAX_IMAGE_BYTES) {
      return {
        kind: 'error',
        reason: 'image_too_large',
        message: `图片大小超过 5 MB 上限（当前 ${formatByteSize(file.size)}）。大文件请使用批量处理。`,
      };
    }
    return { kind: 'image', mimeType: imageMime };
  }

  if (isKnownTextFile(file.name, file.type)) {
    if (file.size > QUICK_MAX_TEXT_BYTES) {
      return {
        kind: 'error',
        reason: 'text_too_large',
        message: `纯文本文件大小超过 1 MB 上限（当前 ${formatByteSize(file.size)}）。大文件或需要按条拆分的材料请使用批量处理。`,
      };
    }
    return { kind: 'text' };
  }

  if (!isKnownBinaryFile(file.name, file.type)) {
    if (!sampleBytes) return { kind: 'needs_sniff' };
    const decoded = decodeTextBuffer(sampleBytes, { partial: file.size > sampleBytes.length });
    if (decoded.isText) {
      if (file.size > QUICK_MAX_TEXT_BYTES) {
        return {
          kind: 'error',
          reason: 'text_too_large',
          message: `纯文本文件大小超过 1 MB 上限（当前 ${formatByteSize(file.size)}）。大文件或需要按条拆分的材料请使用批量处理。`,
        };
      }
      return { kind: 'text' };
    }
  }

  return {
    kind: 'error',
    reason: 'unsupported_format',
    message:
      '快速判断仅支持 PNG、JPEG、WebP 图片（≤ 5 MB）或纯文本文件（≤ 1 MB，含 TXT、Markdown、CSV、JSON、SRT/VTT/ASS 字幕等）。PDF、Word、Excel 等文件请使用批量处理。',
  };
}

export type SingleDropRoute =
  | { target: 'quick'; kind: 'image'; mimeType: QuickImageMime }
  | { target: 'quick'; kind: 'text' }
  | { target: 'needs_sniff' }
  | { target: 'batch'; reason: 'rich_media' | 'size_exceeds_quick' | 'structured_subtitle' }
  | { target: 'error'; message: string };

export function routeSingleDroppedFile(
  file: { name: string; type?: string; size: number },
  sampleBytes?: Uint8Array,
): SingleDropRoute {
  if (isSubtitleFileName(file.name)) {
    if (file.size <= BATCH_MAX_FILE_BYTES) {
      return { target: 'batch', reason: 'structured_subtitle' };
    }
    return {
      target: 'error',
      message: `文件大小超过 20 MB 单文件上限（当前 ${formatByteSize(file.size)}）。`,
    };
  }
  const quick = classifyQuickFile(file, sampleBytes);
  if (quick.kind === 'image') {
    return { target: 'quick', kind: 'image', mimeType: quick.mimeType };
  }
  if (quick.kind === 'text') {
    return { target: 'quick', kind: 'text' };
  }
  if (quick.kind === 'needs_sniff') {
    return { target: 'needs_sniff' };
  }
  if (quick.reason === 'image_too_large' || quick.reason === 'text_too_large') {
    if (file.size <= BATCH_MAX_FILE_BYTES) {
      return { target: 'batch', reason: 'size_exceeds_quick' };
    }
    return {
      target: 'error',
      message: `文件大小超过 20 MB 单文件上限（当前 ${formatByteSize(file.size)}）。`,
    };
  }
  if (resolveBatchMediaKind(file.name, file.type)) {
    if (file.size <= BATCH_MAX_FILE_BYTES) {
      return { target: 'batch', reason: 'rich_media' };
    }
    return {
      target: 'error',
      message: `文件大小超过 20 MB 单文件上限（当前 ${formatByteSize(file.size)}）。`,
    };
  }
  return { target: 'error', message: quick.message };
}
