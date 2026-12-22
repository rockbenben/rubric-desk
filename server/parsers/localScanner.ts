import fs from 'node:fs';
import path from 'node:path';
import type { RawInputFile } from '../../shared/types.js';

const IGNORED_DIRS = new Set([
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

const TEXT_EXTS = new Set([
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
  '.log',
  '.xml',
  '.html',
  '.htm',
  '.yml',
  '.yaml',
  '.ini',
  '.conf',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
]);

const MIME_MAP: Record<string, string> = {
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
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const BINARY_SUPPORTED_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.xls', '.png', '.jpg', '.jpeg', '.webp', '.gif']);

export interface LocalScanResult {
  rootPath: string;
  files: RawInputFile[];
  skippedCount: number;
  truncated: boolean;
}

export function scanLocalPath(
  targetPath: string,
  opts?: { maxFiles?: number; maxFileSizeMb?: number },
): LocalScanResult {
  const resolved = path.resolve(targetPath.trim().replace(/^["']|["']$/g, ''));
  if (!fs.existsSync(resolved)) {
    throw new Error(`本地路径不存在：${resolved}`);
  }

  const maxFiles = Math.max(1, Math.min(500, opts?.maxFiles ?? 200));
  const maxBytes = Math.max(1, opts?.maxFileSizeMb ?? 20) * 1024 * 1024;
  const files: RawInputFile[] = [];
  let skippedCount = 0;
  let truncated = false;

  const stat = fs.statSync(resolved);

  const readSingleFile = (fullPath: string, relPath: string, kind: 'file' | 'folder_entry') => {
    const fstat = fs.statSync(fullPath);
    if (!fstat.isFile()) return;
    if (fstat.size > maxBytes) {
      skippedCount += 1;
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const name = path.basename(fullPath);
    const mimeType = MIME_MAP[ext] || (TEXT_EXTS.has(ext) ? 'text/plain' : 'application/octet-stream');

    if (TEXT_EXTS.has(ext)) {
      const content = fs.readFileSync(fullPath, 'utf8');
      files.push({
        name,
        relativePath: relPath,
        mimeType,
        content,
        size: fstat.size,
        kind,
      });
      return;
    }

    if (BINARY_SUPPORTED_EXTS.has(ext)) {
      const buf = fs.readFileSync(fullPath);
      files.push({
        name,
        relativePath: relPath,
        mimeType,
        content: '',
        base64Data: buf.toString('base64'),
        size: fstat.size,
        kind,
      });
      return;
    }

    skippedCount += 1;
  };

  if (stat.isFile()) {
    readSingleFile(resolved, path.basename(resolved), 'file');
    return { rootPath: resolved, files, skippedCount, truncated };
  }

  const walk = (dir: string) => {
    if (files.length >= maxFiles) {
      truncated = true;
      return;
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(resolved, full).replace(/\\/g, '/');
        readSingleFile(full, rel, 'folder_entry');
      }
    }
  };

  walk(resolved);
  return { rootPath: resolved, files, skippedCount, truncated };
}
