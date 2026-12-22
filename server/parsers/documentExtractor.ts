import { createRequire } from 'node:module';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import type { RawInputFile } from '../../shared/types.js';

const require = createRequire(import.meta.url);

type PdfParseFn = (dataBuffer: Uint8Array) => Promise<{ text: string; numpages?: number }>;

let cachedPdfParse: PdfParseFn | null = null;
function getPdfParse(): PdfParseFn {
  if (!cachedPdfParse) {
    cachedPdfParse = require('pdf-parse/lib/pdf-parse.js') as PdfParseFn;
  }
  return cachedPdfParse;
}

const DOCX_EXT_RE = /\.docx$/i;
const EXCEL_EXT_RE = /\.(xlsx|xls|ods)$/i;
const PDF_EXT_RE = /\.pdf$/i;

export function isRichBinaryDocument(file: Pick<RawInputFile, 'name' | 'mimeType'>): 'docx' | 'excel' | 'pdf' | null {
  const mime = (file.mimeType || '').toLowerCase();
  const name = file.name || '';
  if (
    DOCX_EXT_RE.test(name) ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'docx';
  }
  if (
    EXCEL_EXT_RE.test(name) ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.ms-excel'
  ) {
    return 'excel';
  }
  if (PDF_EXT_RE.test(name) || mime === 'application/pdf') {
    return 'pdf';
  }
  return null;
}

export async function extractRichFile(file: RawInputFile): Promise<RawInputFile> {
  const kind = isRichBinaryDocument(file);
  if (!kind || !file.base64Data) {
    return file;
  }

  const buffer = Buffer.from(file.base64Data, 'base64');

  if (kind === 'docx') {
    try {
      const result = await mammoth.extractRawText({ buffer });
      const text = (result.value || '').trim();
      return {
        ...file,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        content: text || `[Word 文档无提取文本：${file.name}]`,
        base64Data: undefined,
      };
    } catch (err) {
      return {
        ...file,
        content: `[Word 文档解析失败：${file.name} (${err instanceof Error ? err.message : String(err)})]`,
      };
    }
  }

  if (kind === 'excel') {
    try {
      const workbook = XLSX.read(buffer, { type: 'buffer' });
      const allRecords: Array<Record<string, string>> = [];
      const multiSheet = workbook.SheetNames.length > 1;

      for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];
        if (!sheet) continue;
        const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
        for (const row of rows) {
          const cleanRow: Record<string, string> = {};
          if (multiSheet) cleanRow['工作表'] = sheetName;
          let hasValue = false;
          for (const [k, v] of Object.entries(row)) {
            const str = String(v ?? '').trim();
            if (str) hasValue = true;
            cleanRow[k] = str;
          }
          if (hasValue) allRecords.push(cleanRow);
        }
      }

      if (allRecords.length > 0) {
        return {
          ...file,
          name: file.name,
          mimeType: 'application/json',
          content: JSON.stringify(allRecords),
          base64Data: undefined,
        };
      }

      return {
        ...file,
        content: `[Excel 工作簿为空：${file.name}]`,
        base64Data: undefined,
      };
    } catch (err) {
      return {
        ...file,
        content: `[Excel 解析失败：${file.name} (${err instanceof Error ? err.message : String(err)})]`,
      };
    }
  }

  try {
    const pdfParse = getPdfParse();
    // PDF.js expects Uint8Array.slice() to copy, unlike Buffer.slice().
    const parsed = await pdfParse(new Uint8Array(buffer));
    const extracted = (parsed.text || '').replace(/\n{3,}/g, '\n\n').trim();
    const pageNote = parsed.numpages ? `（共 ${parsed.numpages} 页）` : '';
    return {
      ...file,
      mimeType: 'application/pdf',
      content: extracted || `[扫描版或无文本层 PDF${pageNote}：${file.name}，可勾选发送 PDF 附件由多模态模型直接判断]`,
    };
  } catch (err) {
    return {
      ...file,
      mimeType: 'application/pdf',
      content: `[PDF 文本提取受限：${file.name} (${err instanceof Error ? err.message : String(err)})，仍可发送原 PDF 附件给多模态模型判断]`,
    };
  }
}

export async function preprocessRawFiles(files: RawInputFile[]): Promise<RawInputFile[]> {
  const out: RawInputFile[] = [];
  for (const f of files) {
    out.push(await extractRichFile(f));
  }
  return out;
}
