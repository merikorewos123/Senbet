import type { PDFDocument } from 'pdf-lib';
import { formatTimestampForFile, formatTimestampLabel, splitMediaFile } from './mediaSplitter';

export const SPLIT_THRESHOLD_BYTES = 18_000_000;
export const TARGET_PDF_ESTIMATE_BYTES = 16_800_000;
export const MAX_PART_BYTES = 17_500_000;

export interface PreparedUploadPart {
  file: File;
  partIndex: number;
  partLabel: string | null;
  partFilename: string;
}

export interface PreparedUploadBatch {
  isSplit: boolean;
  groupId: string | null;
  parts: PreparedUploadPart[];
}

function stripExtension(fileName: string): { base: string; ext: string } {
  const clean = fileName.trim() || 'file';
  const dot = clean.lastIndexOf('.');
  if (dot <= 0) return { base: clean, ext: '' };
  return { base: clean.slice(0, dot), ext: clean.slice(dot + 1).toLowerCase() };
}

function hasPdfHeader(bytes: Uint8Array, allowOffset = false): boolean {
  if (bytes.length < 5) return false;
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return true;
  }
  if (!allowOffset) return false;
  const limit = Math.min(bytes.length - 5, 1024);
  for (let i = 1; i <= limit; i++) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d
    ) {
      return true;
    }
  }
  return false;
}

function assertValidPdfBytes(bytes: Uint8Array, label: string): void {
  if (!hasPdfHeader(bytes, false)) {
    throw new Error(`የተፈጠረው PDF ክፍል (${label}) ትክክለኛ የPDF ቅርጸት (%PDF-) የለውም።`);
  }
}

async function buildPdfSubset(
  PDFDocumentCtor: typeof PDFDocument,
  srcDoc: PDFDocument,
  fromIdx: number,
  toIdx: number
): Promise<Uint8Array> {
  const subDoc = await PDFDocumentCtor.create();
  const indices: number[] = [];
  for (let i = fromIdx; i <= toIdx; i++) indices.push(i);
  const copied = await subDoc.copyPages(srcDoc, indices);
  for (const page of copied) subDoc.addPage(page);
  const bytes = await subDoc.save();
  assertValidPdfBytes(bytes, `Pages ${fromIdx + 1}-${toIdx + 1}`);
  return bytes;
}

async function splitPdfByPageRange(
  file: File,
  maxPartBytes: number,
  onProgress?: (status: string, percent: number) => void
): Promise<PreparedUploadPart[]> {
  const { base } = stripExtension(file.name);
  onProgress?.('PDF ገጾችን በማዘጋጀት ላይ...', 5);

  const { PDFDocument: PDFDocumentCtor } = await import('pdf-lib');
  const srcBytes = await file.arrayBuffer();
  const srcDoc = await PDFDocumentCtor.load(srcBytes, { ignoreEncryption: true });
  const totalPages = srcDoc.getPageCount();
  if (totalPages === 0) {
    throw new Error('የተመረጠው PDF ፋይል ምንም ገጽ የለውም።');
  }

  const targetEstimateBytes =
    maxPartBytes === MAX_PART_BYTES
      ? TARGET_PDF_ESTIMATE_BYTES
      : Math.max(2048, Math.round(maxPartBytes * (TARGET_PDF_ESTIMATE_BYTES / MAX_PART_BYTES)));

  let avgBytesPerPage = Math.max(1024, file.size / totalPages);
  const parts: PreparedUploadPart[] = [];
  let startIdx = 0;

  while (startIdx < totalPages) {
    const estPages = Math.max(1, Math.floor(targetEstimateBytes / avgBytesPerPage));
    let bestEnd = Math.min(totalPages - 1, startIdx + estPages - 1);

    let bestBytes = await buildPdfSubset(PDFDocumentCtor, srcDoc, startIdx, bestEnd);

    while (bestBytes.byteLength > maxPartBytes && bestEnd > startIdx) {
      const currentPages = bestEnd - startIdx + 1;
      const actualPerPage = bestBytes.byteLength / currentPages;
      const adjustedPages = Math.max(
        1,
        Math.min(currentPages - 1, Math.floor(targetEstimateBytes / actualPerPage))
      );
      bestEnd = startIdx + adjustedPages - 1;
      bestBytes = await buildPdfSubset(PDFDocumentCtor, srcDoc, startIdx, bestEnd);
    }

    const pagesInPart = bestEnd - startIdx + 1;
    const observedPerPage = Math.max(1024, bestBytes.byteLength / pagesInPart);
    avgBytesPerPage = Math.max(1024, avgBytesPerPage * 0.35 + observedPerPage * 0.65);

    if (bestBytes.byteLength > SPLIT_THRESHOLD_BYTES) {
      throw new Error(
        `ገጽ ${startIdx + 1} ብቻውን ከ18 MB (${(bestBytes.byteLength / 1_000_000).toFixed(1)} MB) በላይ ስለሆነ መጫን አልተቻለም።`
      );
    }

    const startPage = startIdx + 1;
    const endPage = bestEnd + 1;
    const partFilename = `${base}_Pages_${startPage}-${endPage}.pdf`;
    const partLabel = startPage === endPage ? `ገጽ ${startPage}` : `ከገጽ ${startPage} – ${endPage}`;
    assertValidPdfBytes(bestBytes, partFilename);
    const partFile = new File([new Uint8Array(bestBytes)], partFilename, { type: 'application/pdf' });

    parts.push({
      file: partFile,
      partIndex: parts.length + 1,
      partLabel,
      partFilename,
    });

    startIdx = bestEnd + 1;
    const pct = Math.min(95, Math.round((startIdx / totalPages) * 90) + 5);
    onProgress?.(`PDF ክፍል ${parts.length} ተዘጋጅቷል (${partLabel})`, pct);
    if (startIdx < totalPages) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  return parts;
}

async function splitExcelByRowRange(
  file: File,
  maxPartBytes: number,
  onProgress?: (status: string, percent: number) => void
): Promise<PreparedUploadPart[]> {
  const { base } = stripExtension(file.name);
  onProgress?.('Excel ሰንጠረዡን በረድፍ ክፍሎች በማዘጋጀት ላይ...', 10);
  const [XLSX, buf] = await Promise.all([import('xlsx'), file.arrayBuffer()]);
  const wb = XLSX.read(buf, { type: 'array' });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) {
    throw new Error('የተመረጠው Excel ፋይል ባዶ ነው።');
  }
  const sheet = wb.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: '' });
  if (rows.length <= 1) {
    return [{ file, partIndex: 1, partLabel: null, partFilename: file.name }];
  }

  const headerRow = rows[0];
  const dataRows = rows.slice(1);
  const estParts = Math.max(2, Math.ceil(file.size / (maxPartBytes * 0.85)));
  const rowsPerPart = Math.max(100, Math.ceil(dataRows.length / estParts));

  const parts: PreparedUploadPart[] = [];
  for (let start = 0; start < dataRows.length; start += rowsPerPart) {
    const slice = dataRows.slice(start, start + rowsPerPart);
    const partWb = XLSX.utils.book_new();
    const partWs = XLSX.utils.aoa_to_sheet([headerRow, ...slice]);
    XLSX.utils.book_append_sheet(partWb, partWs, sheetName.slice(0, 31));
    const outArr = XLSX.write(partWb, { bookType: 'xlsx', type: 'array' });
    const rowStart = start + 1;
    const rowEnd = start + slice.length;
    const partFilename = `${base}_Rows_${rowStart}-${rowEnd}.xlsx`;
    const partLabel = `ረድፍ ${rowStart} – ${rowEnd}`;
    const partFile = new File([outArr], partFilename, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    parts.push({
      file: partFile,
      partIndex: parts.length + 1,
      partLabel,
      partFilename,
    });
    onProgress?.(`Excel ክፍል ${parts.length} ተዘጋጅቷል (${partLabel})`, Math.min(95, Math.round(((start + slice.length) / dataRows.length) * 90)));
  }
  return parts;
}

export async function prepareUploadParts(
  file: File,
  onProgress?: (status: string, percent: number) => void
): Promise<PreparedUploadBatch> {
  const { base, ext } = stripExtension(file.name);
  const isPdf = ext === 'pdf' || file.type === 'application/pdf';
  const isExcel = ['xls', 'xlsx'].includes(ext);

  if (isPdf) {
    const headerBytes = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
    if (!hasPdfHeader(headerBytes, true)) {
      throw new Error('የተመረጠው ፋይል ትክክለኛ PDF (%PDF-) አይደለም ወይም ተበላሽቷል።');
    }
  }

  if (file.size <= SPLIT_THRESHOLD_BYTES) {
    return {
      isSplit: false,
      groupId: null,
      parts: [
        {
          file,
          partIndex: 1,
          partLabel: null,
          partFilename: file.name,
        },
      ],
    };
  }

  const isMedia =
    file.type.startsWith('audio/') ||
    file.type.startsWith('video/') ||
    ['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac', 'mp4', 'webm', 'mov', 'mkv', 'avi'].includes(ext);

  if (isPdf) {
    const parts = await splitPdfByPageRange(file, MAX_PART_BYTES, onProgress);
    if (parts.length === 1) {
      const singleBytes = new Uint8Array(await parts[0].file.arrayBuffer());
      assertValidPdfBytes(singleBytes, file.name);
      return {
        isSplit: false,
        groupId: null,
        parts: [
          {
            ...parts[0],
            partLabel: null,
            partFilename: file.name,
            file: new File([singleBytes], file.name, { type: 'application/pdf' }),
          },
        ],
      };
    }
    return {
      isSplit: true,
      groupId: crypto.randomUUID(),
      parts,
    };
  }

  if (isExcel) {
    const parts = await splitExcelByRowRange(file, MAX_PART_BYTES, onProgress);
    if (parts.length <= 1) {
      return { isSplit: false, groupId: null, parts };
    }
    return {
      isSplit: true,
      groupId: crypto.randomUUID(),
      parts,
    };
  }

  if (isMedia) {
    onProgress?.('የድምጽ/ቪዲዮ ፋይሉን በሰዓት ክፍሎች በመከፋፈል ላይ...', 15);
    const segments = await splitMediaFile(file, MAX_PART_BYTES);
    for (const seg of segments) {
      if (!seg.blob || seg.blob.size <= 0 || seg.blob.size > MAX_PART_BYTES) {
        throw new Error('የተከፈለው የሚዲያ ክፍል መጠን ትክክል አይደለም።');
      }
    }
    if (segments.length === 1) {
      const single = segments[0];
      const useSingleSeg = file.size > SPLIT_THRESHOLD_BYTES;
      const singleName = ext === single.extension ? file.name : `${base}.${single.extension}`;
      const singleFile = useSingleSeg
        ? new File([single.blob], singleName, { type: single.mimeType || file.type })
        : file;
      return {
        isSplit: false,
        groupId: null,
        parts: [
          {
            file: singleFile,
            partIndex: 1,
            partLabel: null,
            partFilename: singleName,
          },
        ],
      };
    }

    const parts: PreparedUploadPart[] = segments.map((seg, idx) => {
      const startFile = formatTimestampForFile(seg.startSec);
      const endFile = formatTimestampForFile(seg.endSec);
      const partFilename = `${base}_${startFile}-${endFile}.${seg.extension}`;
      const partLabel = `${formatTimestampLabel(seg.startSec)} – ${formatTimestampLabel(seg.endSec)}`;
      const partFile = new File([seg.blob], partFilename, { type: seg.mimeType });
      return {
        file: partFile,
        partIndex: idx + 1,
        partLabel,
        partFilename,
      };
    });

    onProgress?.(`${parts.length} የድምጽ/ቪዲዮ ክፍሎች ተዘጋጅተዋል።`, 95);
    return {
      isSplit: true,
      groupId: crypto.randomUUID(),
      parts,
    };
  }

  // Word/PowerPoint/other large documents (>18 MB) upload seamlessly via 18 MiB chunked Resumable Drive upload
  return {
    isSplit: false,
    groupId: null,
    parts: [
      {
        file,
        partIndex: 1,
        partLabel: null,
        partFilename: file.name,
      },
    ],
  };
}

const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac']);

export function isVideoFile(file: File | null | undefined): boolean {
  if (!file) return false;
  const { ext } = stripExtension(file.name);
  return file.type.startsWith('video/') || VIDEO_EXTS.has(ext);
}

export function isMediaFile(file: File | null | undefined): boolean {
  if (!file) return false;
  const { ext } = stripExtension(file.name);
  return (
    file.type.startsWith('video/') ||
    file.type.startsWith('audio/') ||
    VIDEO_EXTS.has(ext) ||
    AUDIO_EXTS.has(ext)
  );
}

export async function prepareMediaTelegramParts(
  file: File,
  onProgress?: (status: string, percent: number) => void
): Promise<PreparedUploadPart[]> {
  const { base } = stripExtension(file.name);
  if (file.size <= SPLIT_THRESHOLD_BYTES) {
    return [
      {
        file,
        partIndex: 0,
        partLabel: null,
        partFilename: file.name,
      },
    ];
  }

  onProgress?.('ለTelegram ቋሚ ማከማቻ (<18 MB) በሰዓት በመቁረጥ ላይ...', 15);
  const segments = await splitMediaFile(file, MAX_PART_BYTES);
  for (const seg of segments) {
    if (!seg.blob || seg.blob.size <= 0 || seg.blob.size > MAX_PART_BYTES) {
      throw new Error('የተከፈለው የሚዲያ ክፍል መጠን ትክክል አይደለም።');
    }
  }
  const parts: PreparedUploadPart[] = segments.map((seg, idx) => {
    const startFile = formatTimestampForFile(seg.startSec);
    const endFile = formatTimestampForFile(seg.endSec);
    const partFilename = `${base}_${startFile}-${endFile}.${seg.extension}`;
    const partLabel = `${formatTimestampLabel(seg.startSec)} – ${formatTimestampLabel(seg.endSec)}`;
    const partFile = new File([seg.blob], partFilename, { type: seg.mimeType });
    return {
      file: partFile,
      partIndex: idx,
      partLabel,
      partFilename,
    };
  });

  onProgress?.(`ለTelegram ${parts.length} ክፍሎች (<18 MB) ተዘጋጅተዋል።`, 95);
  return parts;
}

export const prepareVideoTelegramParts = prepareMediaTelegramParts;
