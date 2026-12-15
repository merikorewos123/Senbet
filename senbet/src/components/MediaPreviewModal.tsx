import { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Headphones,
  Image as ImageIcon,
  Presentation,
  Video,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  downloadAuthenticatedFile,
  getEntityDownloadUrl,
  getEntityPreviewUrl,
  getFileDownloadUrl,
  getStoredToken,
  type FileEntityKind,
} from '../utils/api';
import type { ResourceType, TelegramPartInfo } from '../types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface MediaPreviewPart {
  id: number;
  label: string;
  fileName: string;
  fileUrl: string;
}

interface MediaPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  fileType: ResourceType;
  fileUrl: string;
  fileName: string;
  entityKind?: FileEntityKind;
  entityId?: number | string;
  parts?: MediaPreviewPart[];
  telegramParts?: TelegramPartInfo[];
  onSelectPart?: (partId: number) => void;
}

type PreviewKind =
  | 'pdf'
  | 'image'
  | 'spreadsheet'
  | 'docx'
  | 'pptx'
  | 'text'
  | 'audio'
  | 'video'
  | 'unsupported';

interface DocxRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

type DocxBlock =
  | {
      kind: 'heading';
      level: 1 | 2 | 3;
      runs: DocxRun[];
    }
  | {
      kind: 'paragraph';
      isList?: boolean;
      runs: DocxRun[];
    }
  | {
      kind: 'table';
      rows: DocxRun[][][];
    };

interface PptxSlide {
  slideNumber: number;
  title: string;
  paragraphs: string[];
}

interface SheetData {
  name: string;
  rows: string[][];
  truncatedRows: boolean;
  truncatedCols: boolean;
}

const MAX_SHEET_ROWS = 250;
const MAX_SHEET_COLS = 40;
const MAX_DOCX_BLOCKS = 800;

function getExtension(name: string): string {
  const clean = (name || '').split('?')[0].split('#')[0].trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1) : '';
}

function classifyPreviewKind(fileName: string, fileType: ResourceType): PreviewKind {
  const ext = getExtension(fileName);
  if (ext === 'pdf' || (fileType === 'pdf' && !ext)) return 'pdf';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif'].includes(ext)) return 'image';
  if (['xlsx', 'xls', 'csv', 'ods', 'tsv'].includes(ext)) return 'spreadsheet';
  if (ext === 'docx') return 'docx';
  if (ext === 'pptx') return 'pptx';
  if (['txt', 'md', 'markdown', 'log', 'json', 'rtf', 'xml', 'yml', 'yaml'].includes(ext)) return 'text';
  if (['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus'].includes(ext) || fileType === 'audio') {
    return 'audio';
  }
  if (['mp4', 'webm', 'mov', 'm4v', 'mkv', 'ogv', 'avi', '3gp'].includes(ext) || fileType === 'video') {
    return 'video';
  }
  if (fileType === 'pdf') return 'pdf';
  return 'unsupported';
}

function extractRtfText(raw: string): string {
  // Decode RTF Unicode escapes (\uN?) and hex escapes (\'hh), then strip control words.
  let text = raw
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\tab/g, '\t')
    .replace(/\\line/g, '\n');

  text = text.replace(/\\u(-?\d+)\??/g, (_m, codeStr) => {
    const code = Number(codeStr);
    const normalized = code < 0 ? code + 65536 : code;
    return Number.isFinite(normalized) ? String.fromCharCode(normalized) : '';
  });

  text = text.replace(/\\'[0-9a-fA-F]{2}/g, '');
  text = text
    .replace(/\{\\([*]\\)?(fonttbl|colortbl|stylesheet|info|pict|object)[^}]*\}/gs, '')
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || raw;
}

function parseDocxParagraph(pEl: Element): { level: 0 | 1 | 2 | 3; isList: boolean; runs: DocxRun[] } {
  let level: 0 | 1 | 2 | 3 = 0;
  let isList = false;

  const pPr = Array.from(pEl.children).find((c) => c.localName === 'pPr');
  if (pPr) {
    for (const child of Array.from(pPr.children)) {
      if (child.localName === 'pStyle') {
        const val = (child.getAttribute('w:val') || child.getAttribute('val') || '').toLowerCase();
        if (val.includes('title') || val === 'heading1' || val === '1') level = 1;
        else if (val === 'heading2' || val === '2') level = 2;
        else if (val.includes('heading') || val === 'subtitle') level = 3;
      } else if (child.localName === 'numPr') {
        isList = true;
      }
    }
  }

  const runs: DocxRun[] = [];
  const collectRuns = (node: Element) => {
    for (const child of Array.from(node.children)) {
      if (child.localName === 'r') {
        const rPr = Array.from(child.children).find((c) => c.localName === 'rPr');
        let bold = false;
        let italic = false;
        let underline = false;
        if (rPr) {
          for (const fmt of Array.from(rPr.children)) {
            const val = fmt.getAttribute('w:val') || fmt.getAttribute('val');
            if (fmt.localName === 'b' && val !== '0' && val !== 'false') bold = true;
            if (fmt.localName === 'i' && val !== '0' && val !== 'false') italic = true;
            if (fmt.localName === 'u' && val !== 'none') underline = true;
          }
        }
        let chunkText = '';
        for (const rChild of Array.from(child.children)) {
          if (rChild.localName === 't') chunkText += rChild.textContent || '';
          else if (rChild.localName === 'tab') chunkText += '\t';
          else if (rChild.localName === 'br' || rChild.localName === 'cr') chunkText += '\n';
        }
        if (chunkText) {
          runs.push({ text: chunkText, bold, italic, underline });
        }
      } else if (child.localName === 'hyperlink' || child.localName === 'smartTag' || child.localName === 'sdtContent') {
        collectRuns(child);
      }
    }
  };

  collectRuns(pEl);
  return { level, isList, runs };
}

async function parseDocxBuffer(buf: ArrayBuffer): Promise<DocxBlock[]> {
  const zip = await JSZip.loadAsync(buf);
  const docEntry = zip.file('word/document.xml');
  if (!docEntry) throw new Error('የWord ሰነዱን (document.xml) ማንበብ አልተቻለም።');
  const xmlText = await docEntry.async('text');
  const xml = new DOMParser().parseFromString(xmlText, 'text/xml');
  const body = Array.from(xml.documentElement.children).find((c) => c.localName === 'body');
  if (!body) return [];

  const blocks: DocxBlock[] = [];
  for (const child of Array.from(body.children)) {
    if (blocks.length >= MAX_DOCX_BLOCKS) break;
    if (child.localName === 'p') {
      const parsed = parseDocxParagraph(child);
      if (parsed.runs.length > 0) {
        if (parsed.level === 1 || parsed.level === 2 || parsed.level === 3) {
          blocks.push({ kind: 'heading', level: parsed.level, runs: parsed.runs });
        } else {
          blocks.push({ kind: 'paragraph', isList: parsed.isList, runs: parsed.runs });
        }
      }
    } else if (child.localName === 'tbl') {
      const rows: DocxRun[][][] = [];
      for (const tr of Array.from(child.children).filter((c) => c.localName === 'tr')) {
        const rowCells: DocxRun[][] = [];
        for (const tc of Array.from(tr.children).filter((c) => c.localName === 'tc')) {
          const cellRuns: DocxRun[] = [];
          const pNodes = Array.from(tc.children).filter((c) => c.localName === 'p');
          pNodes.forEach((pNode, idx) => {
            const parsed = parseDocxParagraph(pNode);
            if (idx > 0 && parsed.runs.length > 0 && cellRuns.length > 0) {
              cellRuns.push({ text: '\n' });
            }
            cellRuns.push(...parsed.runs);
          });
          rowCells.push(cellRuns);
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
      if (rows.length > 0) blocks.push({ kind: 'table', rows });
    }
  }
  return blocks;
}

async function parsePptxBuffer(buf: ArrayBuffer): Promise<PptxSlide[]> {
  const zip = await JSZip.loadAsync(buf);
  const slideEntries = Object.keys(zip.files)
    .map((path) => {
      const m = path.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      return m ? { path, slideNumber: Number(m[1]) } : null;
    })
    .filter((item): item is { path: string; slideNumber: number } => Boolean(item))
    .sort((a, b) => a.slideNumber - b.slideNumber);

  const slides: PptxSlide[] = [];
  for (const entry of slideEntries) {
    const file = zip.file(entry.path);
    if (!file) continue;
    const xmlText = await file.async('text');
    const xml = new DOMParser().parseFromString(xmlText, 'text/xml');
    const pNodes = Array.from(xml.getElementsByTagName('*')).filter((el) => el.localName === 'p');
    const lines: string[] = [];
    for (const pNode of pNodes) {
      const tNodes = Array.from(pNode.getElementsByTagName('*')).filter((el) => el.localName === 't');
      const line = tNodes.map((t) => t.textContent || '').join('').trim();
      if (line) lines.push(line);
    }
    const title = lines[0] || `ስላይድ ${entry.slideNumber}`;
    slides.push({
      slideNumber: entry.slideNumber,
      title,
      paragraphs: lines.slice(1),
    });
  }
  return slides;
}

function parseSpreadsheetBuffer(buf: ArrayBuffer, ext: string): SheetData[] {
  const wb =
    ext === 'csv' || ext === 'tsv'
      ? XLSX.read(new TextDecoder('utf-8').decode(new Uint8Array(buf)), {
          type: 'string',
          FS: ext === 'tsv' ? '\t' : ',',
        })
      : XLSX.read(new Uint8Array(buf), { type: 'array' });

  return wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const rawRows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
    const truncatedRows = rawRows.length > MAX_SHEET_ROWS;
    const slicedRows = rawRows.slice(0, MAX_SHEET_ROWS);
    let maxCols = 0;
    for (const row of slicedRows) {
      if (Array.isArray(row) && row.length > maxCols) maxCols = row.length;
    }
    const truncatedCols = maxCols > MAX_SHEET_COLS;
    const colCount = Math.max(1, Math.min(maxCols, MAX_SHEET_COLS));
    const rows = slicedRows.map((row) => {
      const arr = Array.isArray(row) ? row : [row];
      return Array.from({ length: colCount }, (_, i) => {
        const val = arr[i];
        return val === null || val === undefined ? '' : String(val);
      });
    });
    return { name, rows, truncatedRows, truncatedCols };
  });
}

function formatTextPreview(buf: ArrayBuffer, ext: string): string {
  const raw = new TextDecoder('utf-8').decode(new Uint8Array(buf));
  if (ext === 'rtf') return extractRtfText(raw);
  if (ext === 'json') {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

function renderDocxRuns(runs: DocxRun[]) {
  return runs.map((run, idx) => {
    const cls = [
      run.bold ? 'font-bold text-slate-950' : '',
      run.italic ? 'italic' : '',
      run.underline ? 'underline' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <span key={idx} className={cls || undefined}>
        {run.text}
      </span>
    );
  });
}

export function MediaPreviewModal({
  isOpen,
  onClose,
  title,
  description,
  fileType,
  fileUrl,
  fileName,
  entityKind,
  entityId,
  parts,
  telegramParts,
  onSelectPart,
}: MediaPreviewModalProps) {
  const [selectedTgPart, setSelectedTgPart] = useState<number | null>(null);

  // Generic loader state
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [blobUrl, setBlobUrl] = useState('');

  // PDF.js state
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfTotalPages, setPdfTotalPages] = useState(0);
  const [pdfZoom, setPdfZoom] = useState(1);
  const [pdfRendering, setPdfRendering] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);

  // Image zoom state
  const [imageZoom, setImageZoom] = useState(1);

  // Parsed document state
  const [sheets, setSheets] = useState<SheetData[]>([]);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [docxBlocks, setDocxBlocks] = useState<DocxBlock[]>([]);
  const [pptxSlides, setPptxSlides] = useState<PptxSlide[]>([]);
  const [textContent, setTextContent] = useState('');

  const pdfWrapRef = useRef<HTMLDivElement | null>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    setSelectedTgPart(null);
  }, [entityId, fileUrl]);

  // Escape key closes modal
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const hasTelegramParts = !parts && Array.isArray(telegramParts) && telegramParts.length > 0;
  const activeTgPart =
    hasTelegramParts && selectedTgPart !== null
      ? telegramParts!.find((p) => p.partIndex === selectedTgPart) || null
      : null;

  const activeFileName = activeTgPart ? activeTgPart.partFilename : fileName;
  const activeExt = getExtension(activeFileName);
  const previewKind = classifyPreviewKind(activeFileName, fileType);

  const downloadHref = activeTgPart
    ? activeTgPart.downloadUrl
    : entityKind && entityId
    ? getEntityDownloadUrl(entityKind, entityId, fileUrl, fileName)
    : getFileDownloadUrl(fileUrl, fileName);
  const rawPreviewSrc = activeTgPart
    ? activeTgPart.previewUrl
    : getEntityPreviewUrl(entityKind, entityId, fileUrl);

  // Audio/Video only need bearer fetch for `message` attachments (allows HTTP 206 seeking for public/cookie-auth files).
  // All visual documents (pdf, image, spreadsheet, docx, pptx, text) fetch into memory so mobile & desktop render inline reliably.
  const shouldFetchIntoMemory =
    isOpen &&
    Boolean(rawPreviewSrc) &&
    previewKind !== 'unsupported' &&
    (previewKind !== 'audio' && previewKind !== 'video'
      ? true
      : entityKind === 'message');

  // Measure PDF wrapper width responsively across mobile/desktop orientation & resizing
  useEffect(() => {
    if (!isOpen || previewKind !== 'pdf') return;
    const el = pdfWrapRef.current;
    if (!el) return;
    const updateWidth = () => {
      const next = Math.max(240, Math.floor(el.clientWidth - 16));
      setContainerWidth((prev) => (Math.abs(prev - next) >= 4 ? next : prev));
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isOpen, previewKind, pdfTotalPages]);

  // Fetch & decode selected file into memory
  useEffect(() => {
    setLoadError('');
    setBlobUrl('');
    setPdfBytes(null);
    setPdfPage(1);
    setPdfTotalPages(0);
    setPdfZoom(1);
    setImageZoom(1);
    setSheets([]);
    setActiveSheetIdx(0);
    setDocxBlocks([]);
    setPptxSlides([]);
    setTextContent('');

    if (!shouldFetchIntoMemory) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let createdBlobUrl = '';
    setLoading(true);

    const token = getStoredToken();
    fetch(rawPreviewSrc, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'same-origin',
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const contentType = res.headers.get('content-type') || '';
        const buf = await res.arrayBuffer();
        if (cancelled) return;

        if (previewKind === 'pdf') {
          const blob = new Blob([buf], { type: 'application/pdf' });
          createdBlobUrl = URL.createObjectURL(blob);
          setBlobUrl(createdBlobUrl);
          setPdfBytes(new Uint8Array(buf));
        } else if (previewKind === 'image' || previewKind === 'audio' || previewKind === 'video') {
          const blob = new Blob([buf], { type: contentType || undefined });
          createdBlobUrl = URL.createObjectURL(blob);
          setBlobUrl(createdBlobUrl);
        } else if (previewKind === 'spreadsheet') {
          const parsedSheets = parseSpreadsheetBuffer(buf, activeExt);
          if (!cancelled) setSheets(parsedSheets);
        } else if (previewKind === 'docx') {
          const blocks = await parseDocxBuffer(buf);
          if (!cancelled) setDocxBlocks(blocks);
        } else if (previewKind === 'pptx') {
          const slides = await parsePptxBuffer(buf);
          if (!cancelled) setPptxSlides(slides);
        } else if (previewKind === 'text') {
          const formatted = formatTextPreview(buf, activeExt);
          if (!cancelled) setTextContent(formatted);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('Preview load failed:', err);
          setLoadError('ፋይሉን በቅድመ-ዕይታ መክፈት አልተቻለም። እባክዎ «አውርድ» ይጠቀሙ።');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    };
  }, [shouldFetchIntoMemory, rawPreviewSrc, previewKind, activeExt]);

  // Open PDF document via pdfjs-dist when pdfBytes arrives
  useEffect(() => {
    if (!pdfBytes || previewKind !== 'pdf') {
      setPdfDoc(null);
      return;
    }
    let cancelled = false;
    let openedDoc: pdfjsLib.PDFDocumentProxy | null = null;
    const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice() });

    loadingTask.promise
      .then((doc) => {
        if (cancelled) {
          doc.cleanup().catch(() => {});
          return;
        }
        openedDoc = doc;
        setPdfDoc(doc);
        setPdfTotalPages(doc.numPages);
        setPdfPage(1);
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('PDF parse failed:', err);
          setLoadError('የPDF ፋይሉን መክፈት አልተቻለም። እባክዎ «አውርድ» ይጠቀሙ።');
        }
      });

    return () => {
      cancelled = true;
      loadingTask.destroy().catch(() => {});
      if (openedDoc) openedDoc.cleanup().catch(() => {});
    };
  }, [pdfBytes, previewKind]);

  // Render active PDF page to canvas scaled to fit container width * user zoom
  useEffect(() => {
    if (!pdfDoc || previewKind !== 'pdf') return;
    const canvas = pdfCanvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    setPdfRendering(true);

    pdfDoc
      .getPage(pdfPage)
      .then((page) => {
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const targetWidth = containerWidth > 0 ? containerWidth : 340;
        const fitScale = targetWidth / Math.max(1, baseViewport.width);
        const cssScale = Math.max(0.4, fitScale * pdfZoom);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        const cssViewport = page.getViewport({ scale: cssScale });
        const renderViewport = page.getViewport({ scale: cssScale * dpr });

        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        canvas.style.width = `${Math.floor(cssViewport.width)}px`;
        canvas.style.height = `${Math.floor(cssViewport.height)}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport: renderViewport,
        });
        return renderTask.promise;
      })
      .catch((err: unknown) => {
        const name = (err as { name?: string })?.name || '';
        if (!cancelled && name !== 'RenderingCancelledException') {
          console.warn('PDF render error:', err);
          setLoadError('ገጹን ማሳየት አልተቻለም። እባክዎ «አውርድ» ይጠቀሙ።');
        }
      })
      .finally(() => {
        if (!cancelled) setPdfRendering(false);
      });

    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [pdfDoc, pdfPage, pdfZoom, containerWidth, previewKind]);

  if (!isOpen) return null;

  const mediaSrc = shouldFetchIntoMemory ? blobUrl : rawPreviewSrc;
  const currentSheet = sheets[activeSheetIdx] || null;
  const needsAuthWaiting = shouldFetchIntoMemory && (loading || (!loadError && !mediaSrc && (previewKind === 'image' || previewKind === 'audio' || previewKind === 'video')));

  const renderBadgeIcon = () => {
    switch (previewKind) {
      case 'pdf':
        return <FileText className="h-3.5 w-3.5 text-amber-300" />;
      case 'image':
        return <ImageIcon className="h-3.5 w-3.5 text-amber-300" />;
      case 'spreadsheet':
        return <FileSpreadsheet className="h-3.5 w-3.5 text-amber-300" />;
      case 'pptx':
        return <Presentation className="h-3.5 w-3.5 text-amber-300" />;
      case 'text':
        return <FileCode2 className="h-3.5 w-3.5 text-amber-300" />;
      case 'audio':
        return <Headphones className="h-3.5 w-3.5 text-amber-300" />;
      case 'video':
        return <Video className="h-3.5 w-3.5 text-amber-300" />;
      default:
        return <FileText className="h-3.5 w-3.5 text-amber-300" />;
    }
  };

  const formatLabel = activeExt ? activeExt.toUpperCase() : fileType.toUpperCase();

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-1.5 backdrop-blur-md sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="glass-window flex max-h-[95vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl sm:max-h-[90vh] sm:rounded-[24px]">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-white/15 px-3.5 py-3 sm:gap-4 sm:px-6 sm:py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] text-white/70 sm:gap-2 sm:text-xs">
              {renderBadgeIcon()}
              <span className="shrink-0 font-semibold text-amber-200">{formatLabel}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate">{activeFileName}</span>
            </div>
            <h3 className="mt-0.5 truncate text-sm font-semibold text-white sm:text-lg">{title}</h3>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {entityKind === 'message' ? (
              <button
                type="button"
                onClick={() => downloadAuthenticatedFile(downloadHref, activeFileName)}
                className="glass-btn-secondary px-2.5 py-1.5 text-xs sm:px-3.5 sm:py-2"
              >
                <Download className="h-3.5 w-3.5" />
                <span>አውርድ</span>
              </button>
            ) : (
              <a
                href={downloadHref}
                download={activeFileName}
                className="glass-btn-secondary px-2.5 py-1.5 text-xs sm:px-3.5 sm:py-2"
              >
                <Download className="h-3.5 w-3.5" />
                <span>አውርድ</span>
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white/80 transition-colors hover:bg-white/20 hover:text-white sm:h-9 sm:w-9"
              aria-label="ዝጋ"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto bg-slate-950/35 p-3 sm:p-6">
          {description && (
            <p className="mb-3 text-xs leading-relaxed text-white/80 sm:mb-4 sm:text-sm">{description}</p>
          )}

          {parts && parts.length > 1 && onSelectPart && (
            <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 p-2.5 sm:mb-4 sm:gap-2 sm:p-3">
              <span className="mr-1 text-[11px] font-semibold text-white/70">ክፍሎች / Parts:</span>
              {parts.map((part) => {
                const active = part.id === entityId;
                return (
                  <button
                    key={part.id}
                    type="button"
                    onClick={() => onSelectPart(part.id)}
                    className={`whitespace-nowrap rounded-xl px-2.5 py-1 text-xs font-semibold transition-colors sm:px-3 sm:py-1.5 ${
                      active
                        ? 'bg-amber-300 text-zinc-950 shadow-sm'
                        : 'border border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
                    }`}
                  >
                    {part.label}
                  </button>
                );
              })}
            </div>
          )}

          {hasTelegramParts && telegramParts!.length > 1 && (
            <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 p-2.5 sm:mb-4 sm:gap-2 sm:p-3">
              <span className="mr-1 text-[11px] font-semibold text-white/70">ማጫወቻ / ክፍሎች:</span>
              <button
                type="button"
                onClick={() => setSelectedTgPart(null)}
                className={`whitespace-nowrap rounded-xl px-2.5 py-1 text-xs font-semibold transition-colors sm:px-3 sm:py-1.5 ${
                  selectedTgPart === null
                    ? 'bg-amber-300 text-zinc-950 shadow-sm'
                    : 'border border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
                }`}
              >
                ሙሉ ፋይል / Full
              </button>
              {telegramParts!.map((part) => {
                const active = selectedTgPart === part.partIndex;
                return (
                  <button
                    key={part.partIndex}
                    type="button"
                    onClick={() => setSelectedTgPart(part.partIndex)}
                    className={`whitespace-nowrap rounded-xl px-2.5 py-1 text-xs font-semibold transition-colors sm:px-3 sm:py-1.5 ${
                      active
                        ? 'bg-amber-300 text-zinc-950 shadow-sm'
                        : 'border border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
                    }`}
                  >
                    {part.partLabel}
                  </button>
                );
              })}
            </div>
          )}

          {loading && (
            <div className="glass-card rounded-2xl p-8 text-center text-xs text-white/80 sm:text-sm">
              ፋይሉ ለቅድመ-ዕይታ በመዘጋጀት ላይ ነው...
            </div>
          )}

          {loadError && !loading && (
            <div className="rounded-2xl border border-rose-400/35 bg-rose-950/55 p-6 text-center text-xs text-rose-100">
              <p>{loadError}</p>
              <div className="mt-4 flex justify-center">
                {entityKind === 'message' ? (
                  <button
                    type="button"
                    onClick={() => downloadAuthenticatedFile(downloadHref, activeFileName)}
                    className="glass-btn-primary px-4 py-2"
                  >
                    <Download className="h-4 w-4" />
                    <span>አውርድ</span>
                  </button>
                ) : (
                  <a href={downloadHref} download={activeFileName} className="glass-btn-primary px-4 py-2">
                    <Download className="h-4 w-4" />
                    <span>አውርድ</span>
                  </a>
                )}
              </div>
            </div>
          )}

          {/* 1. PDF Preview via PDF.js Canvas (Works uniformly on Mobile & Desktop) */}
          {!loading && !loadError && previewKind === 'pdf' && (
            <div className="space-y-2.5 sm:space-y-3">
              {pdfTotalPages > 0 && (
                <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/15 bg-slate-900/90 px-3 py-2 text-xs text-white backdrop-blur-md">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={pdfPage <= 1}
                      onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white disabled:opacity-35"
                      aria-label="ቀዳሚ ገጽ"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <span className="min-w-[4.5rem] text-center font-semibold text-amber-200">
                      ገጽ {pdfPage} / {pdfTotalPages}
                    </span>
                    <button
                      type="button"
                      disabled={pdfPage >= pdfTotalPages}
                      onClick={() => setPdfPage((p) => Math.min(pdfTotalPages, p + 1))}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white disabled:opacity-35"
                      aria-label="ቀጣይ ገጽ"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={pdfZoom <= 0.6}
                      onClick={() => setPdfZoom((z) => Math.max(0.6, Number((z - 0.2).toFixed(2))))}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white disabled:opacity-35"
                      aria-label="አሳንስ"
                    >
                      <ZoomOut className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setPdfZoom(1)}
                      className="rounded-lg border border-white/20 bg-white/10 px-2 py-1 text-[11px] font-semibold text-white/90"
                    >
                      {Math.round(pdfZoom * 100)}%
                    </button>
                    <button
                      type="button"
                      disabled={pdfZoom >= 2.4}
                      onClick={() => setPdfZoom((z) => Math.min(2.4, Number((z + 0.2).toFixed(2))))}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white disabled:opacity-35"
                      aria-label="አጉላ"
                    >
                      <ZoomIn className="h-3.5 w-3.5" />
                    </button>
                    {blobUrl && (
                      <a
                        href={blobUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ml-1 inline-flex h-8 items-center gap-1 rounded-lg border border-amber-300/35 bg-amber-400/15 px-2.5 text-[11px] font-semibold text-amber-200 hover:bg-amber-400/25"
                      >
                        <ExternalLink className="h-3 w-3" />
                        <span className="hidden sm:inline">ሙሉ ገጽ</span>
                      </a>
                    )}
                  </div>
                </div>
              )}

              <div
                ref={pdfWrapRef}
                className="relative flex min-h-[300px] justify-center overflow-x-auto rounded-2xl border border-white/20 bg-slate-900/70 p-2"
              >
                {pdfRendering && (
                  <span className="absolute right-3 top-3 rounded-lg bg-slate-950/75 px-2.5 py-1 text-[11px] text-amber-200">
                    በመሳል ላይ...
                  </span>
                )}
                <canvas
                  ref={pdfCanvasRef}
                  className="mx-auto block rounded-lg bg-white shadow-lg"
                />
              </div>
            </div>
          )}

          {/* 2. Image Preview with Zoom */}
          {!loading && !loadError && previewKind === 'image' && !needsAuthWaiting && mediaSrc && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={imageZoom <= 0.6}
                  onClick={() => setImageZoom((z) => Math.max(0.6, Number((z - 0.25).toFixed(2))))}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white disabled:opacity-35"
                  aria-label="አሳንስ"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setImageZoom(1)}
                  className="rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white/90"
                >
                  {Math.round(imageZoom * 100)}%
                </button>
                <button
                  type="button"
                  disabled={imageZoom >= 2.5}
                  onClick={() => setImageZoom((z) => Math.min(2.5, Number((z + 0.25).toFixed(2))))}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white disabled:opacity-35"
                  aria-label="አጉላ"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="flex justify-center overflow-auto rounded-2xl border border-white/20 bg-slate-950/65 p-3 sm:p-4">
                <img
                  src={mediaSrc}
                  alt={activeFileName}
                  style={{ transform: `scale(${imageZoom})`, transformOrigin: 'center top' }}
                  className="max-h-[65vh] rounded-xl object-contain transition-transform duration-150"
                />
              </div>
            </div>
          )}

          {/* 3. Spreadsheet Preview (.xlsx, .xls, .csv, .ods) */}
          {!loading && !loadError && previewKind === 'spreadsheet' && (
            <div className="space-y-3">
              {sheets.length > 1 && (
                <div className="flex flex-wrap gap-1.5">
                  {sheets.map((sheet, idx) => (
                    <button
                      key={sheet.name}
                      type="button"
                      onClick={() => setActiveSheetIdx(idx)}
                      className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors ${
                        idx === activeSheetIdx
                          ? 'bg-amber-300 text-zinc-950'
                          : 'border border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
                      }`}
                    >
                      {sheet.name}
                    </button>
                  ))}
                </div>
              )}

              {currentSheet && currentSheet.rows.length > 0 ? (
                <div className="overflow-hidden rounded-2xl border border-white/20 bg-white text-slate-900 shadow-lg">
                  {(currentSheet.truncatedRows || currentSheet.truncatedCols) && (
                    <div className="border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] font-medium text-amber-900">
                      ለፈጣን የሞባይል ቅድመ-ዕይታ የመጀመሪያዎቹ {MAX_SHEET_ROWS} ረድፎች እና {MAX_SHEET_COLS} አምዶች ይታያሉ፤ ሙሉውን ለማየት «አውርድ» ይጫኑ።
                    </div>
                  )}
                  <div className="max-h-[62vh] overflow-auto">
                    <table className="min-w-full border-collapse text-left text-xs">
                      <tbody>
                        {currentSheet.rows.map((row, rIdx) => (
                          <tr
                            key={rIdx}
                            className={
                              rIdx === 0
                                ? 'sticky top-0 z-10 bg-slate-100 font-semibold text-slate-900 shadow-sm'
                                : rIdx % 2 === 1
                                ? 'bg-white'
                                : 'bg-slate-50/75'
                            }
                          >
                            <td className="border border-slate-200 bg-slate-100/90 px-2 py-1.5 text-right font-mono text-[10px] text-slate-500">
                              {rIdx + 1}
                            </td>
                            {row.map((cell, cIdx) => (
                              <td
                                key={cIdx}
                                className="max-w-[220px] whitespace-pre-wrap break-words border border-slate-200 px-2.5 py-1.5 align-top"
                              >
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="glass-card rounded-2xl p-6 text-center text-xs text-white/75">
                  ይህ ሰንጠረዥ ባዶ ነው።
                </div>
              )}
            </div>
          )}

          {/* 4. Word Document Preview (.docx) */}
          {!loading && !loadError && previewKind === 'docx' && (
            <div className="mx-auto max-w-3xl rounded-2xl border border-white/20 bg-white px-4 py-5 text-slate-900 shadow-xl sm:px-8 sm:py-7">
              {docxBlocks.length === 0 ? (
                <p className="text-center text-xs text-slate-500">በዚህ ሰነድ ውስጥ የሚታይ ጽሁፍ አልተገኘም።</p>
              ) : (
                <div className="space-y-3 text-sm leading-relaxed">
                  {docxBlocks.map((block, bIdx) => {
                    if (block.kind === 'heading') {
                      const cls =
                        block.level === 1
                          ? 'text-lg sm:text-xl font-bold text-slate-950 border-b border-slate-200 pb-1.5 pt-1'
                          : block.level === 2
                          ? 'text-base sm:text-lg font-bold text-slate-900 pt-1'
                          : 'text-sm sm:text-base font-semibold text-slate-900';
                      return (
                        <div key={bIdx} className={cls}>
                          {renderDocxRuns(block.runs)}
                        </div>
                      );
                    }
                    if (block.kind === 'paragraph') {
                      return (
                        <p
                          key={bIdx}
                          className={`whitespace-pre-wrap break-words text-slate-800 ${
                            block.isList ? 'pl-5 relative before:content-["•"] before:absolute before:left-1.5 before:text-slate-500' : ''
                          }`}
                        >
                          {renderDocxRuns(block.runs)}
                        </p>
                      );
                    }
                    return (
                      <div key={bIdx} className="overflow-x-auto rounded-lg border border-slate-200">
                        <table className="min-w-full border-collapse text-xs">
                          <tbody>
                            {block.rows.map((row, rIdx) => (
                              <tr key={rIdx} className={rIdx === 0 ? 'bg-slate-100 font-semibold' : 'bg-white'}>
                                {row.map((cellRuns, cIdx) => (
                                  <td
                                    key={cIdx}
                                    className="whitespace-pre-wrap break-words border border-slate-200 px-2.5 py-1.5 align-top"
                                  >
                                    {renderDocxRuns(cellRuns)}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* 5. PowerPoint Presentation Preview (.pptx) */}
          {!loading && !loadError && previewKind === 'pptx' && (
            <div className="space-y-3 sm:space-y-4">
              {pptxSlides.length === 0 ? (
                <div className="glass-card rounded-2xl p-6 text-center text-xs text-white/75">
                  በዚህ የPowerPoint ፋይል ውስጥ የሚታይ ስላይድ አልተገኘም።
                </div>
              ) : (
                pptxSlides.map((slide) => (
                  <div
                    key={slide.slideNumber}
                    className="mx-auto max-w-3xl rounded-2xl border border-white/20 bg-white p-4 text-slate-900 shadow-lg sm:p-6"
                  >
                    <div className="mb-2 flex items-center justify-between border-b border-slate-200 pb-2">
                      <span className="rounded-md bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900">
                        ስላይድ {slide.slideNumber} / {pptxSlides.length}
                      </span>
                    </div>
                    <h4 className="text-base font-bold text-slate-950 sm:text-lg">{slide.title}</h4>
                    {slide.paragraphs.length > 0 && (
                      <ul className="mt-2.5 space-y-1.5 pl-4 text-xs leading-relaxed text-slate-800 sm:text-sm">
                        {slide.paragraphs.map((line, lIdx) => (
                          <li key={lIdx} className="list-disc break-words">
                            {line}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {/* 6. Text / Markdown / JSON / RTF Preview */}
          {!loading && !loadError && previewKind === 'text' && (
            <div className="mx-auto max-w-4xl overflow-x-auto rounded-2xl border border-white/20 bg-slate-950/90 p-4 text-xs leading-relaxed text-slate-100 sm:p-6 sm:text-sm">
              <pre className="whitespace-pre-wrap break-words font-sans">{textContent || '(ባዶ ፋይል)'}</pre>
            </div>
          )}

          {/* 7. Audio Preview */}
          {!loading && !loadError && previewKind === 'audio' && !needsAuthWaiting && mediaSrc && (
            <div className="glass-card flex flex-col items-center justify-center rounded-2xl px-4 py-10 sm:px-6 sm:py-12">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-amber-300/30 bg-amber-400/20 text-amber-200">
                <Headphones className="h-7 w-7" />
              </div>
              <p className="mb-4 text-center text-sm font-medium text-white break-all">{activeFileName}</p>
              <audio
                key={mediaSrc}
                controls
                preload="metadata"
                src={mediaSrc}
                className="w-full max-w-lg"
              />
            </div>
          )}

          {/* 8. Video Preview */}
          {!loading && !loadError && previewKind === 'video' && !needsAuthWaiting && mediaSrc && (
            <div className="overflow-hidden rounded-2xl border border-white/20 bg-zinc-950">
              <video
                key={mediaSrc}
                controls
                playsInline
                preload="metadata"
                src={mediaSrc}
                className="max-h-[65vh] w-full"
              />
            </div>
          )}

          {/* 9. Fallback for Unsupported Legacy Binary Formats (.doc, .ppt, etc.) */}
          {!loading && !loadError && previewKind === 'unsupported' && (
            <div className="glass-card flex flex-col items-center justify-center rounded-2xl px-5 py-10 text-center sm:px-6 sm:py-12">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-amber-300/30 bg-amber-400/20 text-amber-200">
                <FileSpreadsheet className="h-7 w-7" />
              </div>
              <p className="break-all text-sm font-semibold text-white">{activeFileName}</p>
              <p className="mt-1.5 max-w-md text-xs text-white/75">
                ይህ የቆየ ወይም ልዩ ቅርጸት ያለው ፋይል በብራውዘር ውስጥ በቀጥታ መታየት አልቻለም። በመሳሪያዎ ላይ ለመክፈት «አውርድ» የሚለውን ይጫኑ።
              </p>
              {entityKind === 'message' ? (
                <button
                  type="button"
                  onClick={() => downloadAuthenticatedFile(downloadHref, activeFileName)}
                  className="glass-btn-primary mt-5 px-5"
                >
                  <Download className="h-4 w-4" />
                  <span>ሰነዱን አውርድ ({activeFileName})</span>
                </button>
              ) : (
                <a
                  href={downloadHref}
                  download={activeFileName}
                  className="glass-btn-primary mt-5 px-5"
                >
                  <Download className="h-4 w-4" />
                  <span>ሰነዱን አውርድ ({activeFileName})</span>
                </a>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
