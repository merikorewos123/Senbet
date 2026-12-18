import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as PdfJs from 'pdfjs-dist';
import type JSZip from 'jszip';
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileCode2,
  FileSearch,
  FileSpreadsheet,
  FileText,
  Headphones,
  Image as ImageIcon,
  Info,
  LogOut,
  Presentation,
  Trash2,
  Video,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  downloadAuthenticatedFile,
  formatBytes,
  getEntityDownloadUrl,
  getEntityPreviewUrl,
  getFileDownloadUrl,
  getStoredToken,
  type FileEntityKind,
} from '../utils/api';
import { registerStreamBridgeUrl, inferMediaMimeType } from '../utils/streamBridge';
import type { ResourceType, TelegramPartInfo } from '../types';
import type { DocxBlock, DocxRun, PptxSlide, SheetData } from '../workers/officePreview.worker';

let pdfjsModulePromise: Promise<typeof import('pdfjs-dist')> | null = null;
function loadPdfJs() {
  if (!pdfjsModulePromise) {
    pdfjsModulePromise = Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ]).then(([pdfjs, workerMod]) => {
      pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
      return pdfjs;
    });
  }
  return pdfjsModulePromise;
}

export interface MediaPreviewPart {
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
  fileSize?: number | null;
  localFile?: File | null;
  entityKind?: FileEntityKind;
  entityId?: number | string;
  parts?: MediaPreviewPart[];
  telegramParts?: TelegramPartInfo[];
  onSelectPart?: (partId: number) => void;
  sha256Hash?: string | null;
  remoteChannelId?: string | null;
  remoteMsgId?: number | null;
  previewMsgId?: number | null;
  previewCompanionUrl?: string | null;
  canDelete?: boolean;
  onDelete?: () => Promise<void> | void;
  onPrevItem?: () => void;
  onNextItem?: () => void;
  itemIndexLabel?: string;
}

type PreviewKind =
  | 'pdf'
  | 'image'
  | 'spreadsheet'
  | 'docx'
  | 'pptx'
  | 'text'
  | 'archive'
  | 'audio'
  | 'video'
  | 'universal';

interface ArchiveEntryInfo {
  name: string;
  size: number;
  dir: boolean;
}

interface UniversalPreviewInfo {
  totalBytes: number | null;
  sampledBytes: number;
  mimeType: string;
  signatureLabel: string;
  detectedText: string;
  extractedStrings: string;
  hexLines: string[];
  heavyOfficeSummary?: boolean;
}

const MAX_OFFICE_DIRECT_BYTES = 40 * 1024 * 1024; // 40 MB sandboxed Web Worker limit
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const MAX_ARCHIVE_PREVIEW_BYTES = 80 * 1024 * 1024;
const UNIVERSAL_SAMPLE_BYTES = 262_144;

const IMAGE_PREVIEW_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico', 'jfif']);
const SPREADSHEET_EXTS = new Set(['xlsx', 'xls', 'csv', 'ods', 'tsv']);
const OFFICE_EXTS = new Set(['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'csv', 'ods', 'tsv']);
const ARCHIVE_EXTS = new Set(['zip', 'apk', 'jar', 'epub', 'odt', 'odp']);
const TEXT_PREVIEW_EXTS = new Set([
  'txt', 'md', 'markdown', 'log', 'json', 'rtf', 'xml', 'yml', 'yaml',
  'ini', 'cfg', 'conf', 'env', 'css', 'scss',
  'ts', 'tsx', 'jsx', 'py', 'java', 'c', 'cpp',
  'h', 'hpp', 'cs', 'go', 'rs', 'php', 'rb', 'sh', 'sql',
  'tex', 'srt', 'vtt', 'ics', 'vcf', 'properties', 'toml',
]);
const AUDIO_PREVIEW_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba', 'wma', 'amr', 'mid', 'midi', 'mka']);
const VIDEO_PREVIEW_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv', 'ogv', 'avi', '3gp', 'mpeg', 'mpg', 'ts', 'flv', 'wmv']);

function getExtension(name: string): string {
  const clean = (name || '').split('?')[0].split('#')[0].trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1) : '';
}

function classifyPreviewKind(fileName: string, fileType: ResourceType): PreviewKind {
  const ext = getExtension(fileName);
  if (ext === 'pdf' || (fileType === 'pdf' && !ext)) return 'pdf';
  if (IMAGE_PREVIEW_EXTS.has(ext)) return 'image';
  if (SPREADSHEET_EXTS.has(ext)) return 'spreadsheet';
  if (ext === 'docx' || ext === 'doc') return 'docx';
  if (ext === 'pptx' || ext === 'ppt') return 'pptx';
  if (ARCHIVE_EXTS.has(ext)) return 'archive';
  if (TEXT_PREVIEW_EXTS.has(ext)) return 'text';
  if (AUDIO_PREVIEW_EXTS.has(ext) || (!ext && fileType === 'audio')) return 'audio';
  if (VIDEO_PREVIEW_EXTS.has(ext) || (!ext && fileType === 'video')) return 'video';
  if (fileType === 'pdf') return 'pdf';
  return 'universal';
}

function detectSignatureLabel(bytes: Uint8Array, ext: string): string {
  if (bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    return 'Legacy Microsoft Office Document (OLE2)';
  }
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) {
    return ext === 'apk' ? 'Android Package (APK / ZIP)' : 'ZIP / OOXML Container';
  }
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 && bytes[3] === 0x21) {
    return 'RAR Compressed Archive';
  }
  if (bytes.length >= 6 && bytes[0] === 0x37 && bytes[1] === 0x7a && bytes[2] === 0xbc && bytes[3] === 0xaf) {
    return '7-Zip Compressed Archive';
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return 'GZIP Compressed File';
  }
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return 'PDF Document';
  }
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4, 8)) === 'ftyp') {
    const brand = new TextDecoder().decode(bytes.subarray(8, 12)).trim();
    return `ISO Media Container (${brand || 'MP4/HEIC'})`;
  }
  return ext ? `${ext.toUpperCase()} File` : 'Binary / Data File';
}

function tryDecodeUtf8Text(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return '';
  let nullCount = 0;
  const sampleLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) nullCount += 1;
  }
  if (nullCount > 2) return null;
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  let controlCount = 0;
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code === 0xfffd || (code < 32 && code !== 9 && code !== 10 && code !== 13)) {
      controlCount += 1;
    }
  }
  if (decoded.length > 0 && controlCount / decoded.length > 0.08) return null;
  return decoded;
}

function extractReadableStrings(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let asciiBuf = '';
  for (let i = 0; i < Math.min(bytes.length, 131072); i++) {
    const b = bytes[i];
    if ((b >= 32 && b <= 126) || b === 10 || b === 13 || b === 9) {
      asciiBuf += String.fromCharCode(b);
    } else {
      if (asciiBuf.trim().length >= 8) chunks.push(asciiBuf.trim());
      asciiBuf = '';
    }
  }
  if (asciiBuf.trim().length >= 8) chunks.push(asciiBuf.trim());
  return chunks.slice(0, 120).join('\n').slice(0, 10000);
}

function formatHexPreview(bytes: Uint8Array, maxBytes = 768): string[] {
  const limit = Math.min(bytes.length, maxBytes);
  const lines: string[] = [];
  for (let off = 0; off < limit; off += 16) {
    const slice = bytes.subarray(off, Math.min(limit, off + 16));
    const addr = off.toString(16).padStart(6, '0');
    const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
    const ascii = Array.from(slice, (b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${addr}  ${hex}  |${ascii}|`);
  }
  return lines;
}

function formatTextPreview(buf: ArrayBuffer, ext: string): string {
  const raw = new TextDecoder('utf-8').decode(new Uint8Array(buf));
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

// Custom PDFDataRangeTransport factory so pdfjs-dist stays 0 bytes in initial chunks
function createPdfRangeTransport(
  pdfjsLib: typeof PdfJs,
  length: number,
  initialData: Uint8Array | null,
  opts: {
    sourceUrl: string;
    localFile: File | null;
    channelId: string | null;
    msgId: number | null;
    token: string | null;
  }
) {
  class SenbetPdfRangeTransport extends pdfjsLib.PDFDataRangeTransport {
    private sourceUrl: string;
    private localFile: File | null;
    private channelId: string | null;
    private msgId: number | null;
    private token: string | null;
    private aborted = false;

    constructor() {
      super(length, initialData, false);
      this.sourceUrl = opts.sourceUrl;
      this.localFile = opts.localFile;
      this.channelId = opts.channelId;
      this.msgId = opts.msgId;
      this.token = opts.token;
    }

    requestDataRange(begin: number, end: number): void {
      if (this.aborted) return;
      void (async () => {
        try {
          if (this.localFile) {
            const ab = await this.localFile.slice(begin, end).arrayBuffer();
            if (!this.aborted) this.onDataRange(begin, new Uint8Array(ab));
            return;
          }
          if (this.channelId && this.msgId) {
            try {
              const td = await import('../utils/teledriveClient');
              if (td.getBrowserTeleDriveState().connected) {
                const res = await td.fetchBrowserTeleDriveRange(this.channelId, this.msgId, begin, end - 1);
                if (!this.aborted) {
                  this.onDataRange(begin, res.data);
                  return;
                }
              }
            } catch {
              // Fall through to Worker/Server Range endpoint
            }
          }
          const headers: Record<string, string> = { Range: `bytes=${begin}-${end - 1}` };
          if (this.token) headers.Authorization = `Bearer ${this.token}`;
          const res = await fetch(this.sourceUrl, { headers, credentials: 'same-origin' });
          if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
          const ab = await res.arrayBuffer();
          if (!this.aborted) this.onDataRange(begin, new Uint8Array(ab));
        } catch (err) {
          console.warn('[PDFDataRangeTransport] Range read failed:', err);
        }
      })();
    }

    abort(): void {
      this.aborted = true;
      super.abort();
    }
  }

  return new SenbetPdfRangeTransport();
}

export function MediaPreviewModal({
  isOpen,
  onClose,
  title,
  description,
  fileType,
  fileUrl,
  fileName,
  fileSize,
  localFile,
  entityKind,
  entityId,
  parts,
  telegramParts,
  onSelectPart,
  sha256Hash,
  remoteChannelId,
  remoteMsgId,
  previewMsgId,
  previewCompanionUrl,
  canDelete,
  onDelete,
  onPrevItem,
  onNextItem,
  itemIndexLabel,
}: MediaPreviewModalProps) {
  const [selectedTgPart, setSelectedTgPart] = useState<number | null>(null);
  const [showInspector, setShowInspector] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [blobUrl, setBlobUrl] = useState('');
  const [mediaStreamUrl, setMediaStreamUrl] = useState('');
  const [streamModeLabel, setStreamModeLabel] = useState('HTTP 206 Range');
  const [mediaCodecUnsupported, setMediaCodecUnsupported] = useState(false);
  const [mediaDurationSec, setMediaDurationSec] = useState<number | null>(null);

  // PDF.js state
  const [pdfDoc, setPdfDoc] = useState<PdfJs.PDFDocumentProxy | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfTotalPages, setPdfTotalPages] = useState(0);
  const [pdfZoom, setPdfZoom] = useState(1);
  const [pdfRendering, setPdfRendering] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);

  // Image zoom state
  const [imageZoom, setImageZoom] = useState(1);

  // Office / Text / Archive / Universal state
  const [sheets, setSheets] = useState<SheetData[]>([]);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [docxBlocks, setDocxBlocks] = useState<DocxBlock[]>([]);
  const [pptxSlides, setPptxSlides] = useState<PptxSlide[]>([]);
  const [textContent, setTextContent] = useState('');
  const [textTruncated, setTextTruncated] = useState(false);
  const [archiveEntries, setArchiveEntries] = useState<ArchiveEntryInfo[]>([]);
  const [archiveSelectedName, setArchiveSelectedName] = useState('');
  const [archiveInnerText, setArchiveInnerText] = useState('');
  const [archiveInnerImageUrl, setArchiveInnerImageUrl] = useState('');
  const [archiveZipInstance, setArchiveZipInstance] = useState<JSZip | null>(null);
  const [universalInfo, setUniversalInfo] = useState<UniversalPreviewInfo | null>(null);
  const [mediaRenderFallback, setMediaRenderFallback] = useState(false);
  const [detectedTotalBytes, setDetectedTotalBytes] = useState<number | null>(fileSize ?? localFile?.size ?? null);

  const pdfWrapRef = useRef<HTMLDivElement | null>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    setSelectedTgPart(null);
    setDetectedTotalBytes(fileSize ?? localFile?.size ?? null);
  }, [entityId, fileUrl, fileSize, localFile]);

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
  const isHeavyOfficeWithCompanion = Boolean(
    OFFICE_EXTS.has(activeExt) && (previewMsgId || previewCompanionUrl) && Number(fileSize || localFile?.size || 0) > MAX_OFFICE_DIRECT_BYTES
  );
  const basePreviewKind = mediaRenderFallback
    ? 'universal'
    : isHeavyOfficeWithCompanion
    ? 'pdf'
    : classifyPreviewKind(activeFileName, fileType);

  const downloadHref = useMemo(() => {
    if (localFile && blobUrl) return blobUrl;
    if (activeTgPart) return activeTgPart.downloadUrl;
    if (entityKind && entityId) return getEntityDownloadUrl(entityKind, entityId, fileUrl, fileName);
    return getFileDownloadUrl(fileUrl, fileName);
  }, [localFile, blobUrl, activeTgPart, entityKind, entityId, fileUrl, fileName]);

  const rawPreviewSrc = useMemo(() => {
    if (activeTgPart) return activeTgPart.previewUrl;
    if (isHeavyOfficeWithCompanion && previewCompanionUrl) return previewCompanionUrl;
    if (isHeavyOfficeWithCompanion && entityKind && entityId) {
      return getEntityPreviewUrl(entityKind, entityId, fileUrl, true);
    }
    return getEntityPreviewUrl(entityKind, entityId, fileUrl);
  }, [activeTgPart, isHeavyOfficeWithCompanion, previewCompanionUrl, entityKind, entityId, fileUrl]);

  // Measure PDF container width responsively
  useEffect(() => {
    if (!isOpen || basePreviewKind !== 'pdf') return;
    const el = pdfWrapRef.current;
    if (!el) return;
    const updateWidth = () => {
      const next = Math.max(240, Math.floor(el.clientWidth - 20));
      setContainerWidth((prev) => (Math.abs(prev - next) >= 4 ? next : prev));
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isOpen, basePreviewKind, pdfTotalPages, showInspector]);

  const parseOfficeViaWorker = useCallback(async (buf: ArrayBuffer, ext: string) => {
    return new Promise<{ kind: 'docx' | 'pptx' | 'spreadsheet'; blocks?: DocxBlock[]; slides?: PptxSlide[]; sheets?: SheetData[] }>((resolve, reject) => {
      const worker = new Worker(new URL('../workers/officePreview.worker.ts', import.meta.url), { type: 'module' });
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        worker.terminate();
        reject(new Error('Office worker timeout'));
      }, 25000);
      worker.onmessage = (ev: MessageEvent) => {
        clearTimeout(timer);
        worker.terminate();
        if (ev.data?.ok) resolve(ev.data);
        else reject(new Error(ev.data?.error || 'Office parse failed'));
      };
      worker.onerror = (err) => {
        clearTimeout(timer);
        worker.terminate();
        reject(err);
      };
      worker.postMessage({ id, ext, buffer: buf }, [buf]);
    });
  }, []);

  // Main Preview Loader (Range PDF, Service Worker 206 Media Stream, Sandboxed Office Worker)
  useEffect(() => {
    if (!isOpen) return;
    setLoadError('');
    setBlobUrl('');
    setMediaStreamUrl('');
    setMediaCodecUnsupported(false);
    setMediaDurationSec(null);
    setPdfDoc(null);
    setPdfPage(1);
    setPdfTotalPages(0);
    setPdfZoom(1);
    setImageZoom(1);
    setSheets([]);
    setActiveSheetIdx(0);
    setDocxBlocks([]);
    setPptxSlides([]);
    setTextContent('');
    setTextTruncated(false);
    setArchiveEntries([]);
    setArchiveSelectedName('');
    setArchiveInnerText('');
    setArchiveInnerImageUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    setArchiveZipInstance(null);
    setUniversalInfo(null);

    let cancelled = false;
    let unregisterBridge: (() => void) | null = null;
    let createdBlobUrl = '';
    const abortCtrl = new AbortController();
    const token = getStoredToken();
    const knownSize = Number(fileSize ?? localFile?.size ?? 0);

    async function run() {
      setLoading(true);
      try {
        // 1. Streaming PDF via PDFDataRangeTransport + disableAutoFetch: true
        if (basePreviewKind === 'pdf') {
          const pdfjsLib = await loadPdfJs();
          if (cancelled) return;
          const isMobileViewport = typeof window !== 'undefined' && window.innerWidth < 768;
          const rangeChunkSize = isMobileViewport ? 131_072 : 1_048_576; // 128 KiB mobile / 1 MiB desktop
          setStreamModeLabel('PDFDataRangeTransport · disableAutoFetch');

          if (localFile) {
            const initLen = Math.min(rangeChunkSize, localFile.size);
            const initBuf = new Uint8Array(await localFile.slice(0, initLen).arrayBuffer());
            const transport = createPdfRangeTransport(pdfjsLib, localFile.size, initBuf, {
              sourceUrl: '',
              localFile,
              channelId: null,
              msgId: null,
              token: null,
            });
            const task = pdfjsLib.getDocument({
              range: transport,
              rangeChunkSize,
              disableAutoFetch: true,
              disableStream: false,
            });
            const doc = await task.promise;
            if (cancelled) {
              doc.cleanup().catch(() => {});
              return;
            }
            setPdfDoc(doc);
            setPdfTotalPages(doc.numPages);
            setPdfPage(1);
            return;
          }

          // Try browser-direct MTProto if connected and remoteMsgId available
          const targetPdfMsgId = isHeavyOfficeWithCompanion ? previewMsgId : remoteMsgId;
          if (remoteChannelId && targetPdfMsgId) {
            try {
              const td = await import('../utils/teledriveClient');
              if (td.getBrowserTeleDriveState().connected) {
                const probe = await td.fetchBrowserTeleDriveRange(remoteChannelId, targetPdfMsgId, 0, Math.min(rangeChunkSize - 1, 65535));
                if (!cancelled && probe.totalSize > 0) {
                  setDetectedTotalBytes(probe.totalSize);
                  const transport = createPdfRangeTransport(pdfjsLib, probe.totalSize, probe.data, {
                    sourceUrl: rawPreviewSrc,
                    localFile: null,
                    channelId: remoteChannelId,
                    msgId: targetPdfMsgId,
                    token,
                  });
                  const task = pdfjsLib.getDocument({
                    range: transport,
                    rangeChunkSize,
                    disableAutoFetch: true,
                    disableStream: false,
                  });
                  const doc = await task.promise;
                  if (cancelled) {
                    doc.cleanup().catch(() => {});
                    return;
                  }
                  setPdfDoc(doc);
                  setPdfTotalPages(doc.numPages);
                  setPdfPage(1);
                  return;
                }
              }
            } catch {
              // Fall back to HTTP Range endpoint
            }
          }

          // Server/Worker Range probe (0..65535)
          const hdrs: Record<string, string> = { Range: 'bytes=0-65535' };
          if (token) hdrs.Authorization = `Bearer ${token}`;
          const headRes = await fetch(rawPreviewSrc, { headers: hdrs, credentials: 'same-origin', signal: abortCtrl.signal });
          if (!headRes.ok && headRes.status !== 206) throw new Error(`HTTP ${headRes.status}`);

          const cr = headRes.headers.get('content-range') || '';
          const totalMatch = cr.match(/\/(\d+)$/);
          const totalBytes = totalMatch?.[1] ? Number(totalMatch[1]) : 0;

          if (headRes.status === 206 && totalBytes > 0) {
            setDetectedTotalBytes(totalBytes);
            const initBytes = new Uint8Array(await headRes.arrayBuffer());
            const transport = createPdfRangeTransport(pdfjsLib, totalBytes, initBytes, {
              sourceUrl: rawPreviewSrc,
              localFile: null,
              channelId: remoteChannelId || null,
              msgId: targetPdfMsgId || null,
              token,
            });
            const task = pdfjsLib.getDocument({
              range: transport,
              rangeChunkSize,
              disableAutoFetch: true,
              disableStream: false,
            });
            const doc = await task.promise;
            if (cancelled) {
              doc.cleanup().catch(() => {});
              return;
            }
            setPdfDoc(doc);
            setPdfTotalPages(doc.numPages);
            setPdfPage(1);
            return;
          }

          // Full 200 fallback for small PDFs
          const fullBuf = await headRes.arrayBuffer();
          if (cancelled) return;
          setDetectedTotalBytes(fullBuf.byteLength);
          const blob = new Blob([fullBuf], { type: 'application/pdf' });
          createdBlobUrl = URL.createObjectURL(blob);
          setBlobUrl(createdBlobUrl);
          const doc = await pdfjsLib.getDocument({ data: new Uint8Array(fullBuf) }).promise;
          if (cancelled) {
            doc.cleanup().catch(() => {});
            return;
          }
          setPdfDoc(doc);
          setPdfTotalPages(doc.numPages);
          setPdfPage(1);
          return;
        }

        // 2. Streaming Audio / Video via Service Worker HTTP 206 Partial Content + Codec Check
        if (basePreviewKind === 'audio' || basePreviewKind === 'video') {
          const mime = inferMediaMimeType(activeFileName, localFile?.type || 'video/mp4');
          const el = document.createElement(basePreviewKind);
          const nativeCanPlay = el.canPlayType(mime);
          let probeUnsupported = false;

          if (localFile) {
            const td = await import('../utils/teledriveClient').catch(() => null);
            const probe = td ? await td.probeMediaWithMediabunny(localFile).catch(() => null) : null;
            if (probe?.durationSec) setMediaDurationSec(probe.durationSec);
            if (probe && !probe.supportedByBrowser && !nativeCanPlay) {
              probeUnsupported = true;
            }
          } else if (['mkv', 'avi', 'wmv', 'flv'].includes(activeExt) && !nativeCanPlay && !previewMsgId && !previewCompanionUrl) {
            probeUnsupported = true;
          }

          if (probeUnsupported) {
            setMediaCodecUnsupported(true);
            setStreamModeLabel('Native Player / Download Fallback');
            return;
          }

          const tdState = remoteChannelId
            ? (await import('../utils/teledriveClient').catch(() => null))?.getBrowserTeleDriveState()
            : null;
          const tdConnected = Boolean(tdState?.connected);
          const companionMsgId = previewMsgId && basePreviewKind === 'video' ? previewMsgId : remoteMsgId;
          const useUrlSource = previewCompanionUrl || (entityKind && entityId ? getEntityPreviewUrl(entityKind, entityId, fileUrl, Boolean(previewMsgId)) : rawPreviewSrc);
          const bridge = await registerStreamBridgeUrl({
            fileName: activeFileName,
            mimeType: mime,
            totalSize: knownSize,
            file: localFile || undefined,
            channelId: tdConnected ? remoteChannelId : null,
            msgId: tdConnected ? companionMsgId : null,
            sourceUrl: useUrlSource,
          });
          if (cancelled) {
            bridge.unregister();
            return;
          }
          unregisterBridge = bridge.unregister;
          setMediaStreamUrl(bridge.url);
          setStreamModeLabel(
            localFile
              ? 'Service Worker 206 (Local File.slice)'
              : remoteChannelId && companionMsgId && tdConnected
              ? 'Service Worker 206 (Direct MTProto)'
              : 'Service Worker 206 (HTTP Range)'
          );
          return;
        }

        // 3. Heavy Office (>= 40 MB without companion PDF): safe structured card (no mobile OOM!)
        if ((basePreviewKind === 'docx' || basePreviewKind === 'pptx' || basePreviewKind === 'spreadsheet') && knownSize > MAX_OFFICE_DIRECT_BYTES) {
          setStreamModeLabel('Safe Structured Card (>40 MB)');
          setUniversalInfo({
            totalBytes: knownSize,
            sampledBytes: 0,
            mimeType: localFile?.type || 'application/octet-stream',
            signatureLabel: `${activeExt.toUpperCase()} Large Office Document`,
            detectedText: '',
            extractedStrings: '',
            hexLines: [],
            heavyOfficeSummary: true,
          });
          return;
        }

        // 4. Fetch buffer for <= 40 MB Office (into Web Worker), Image, Text, Archive, Universal
        let buf: ArrayBuffer;
        let fetchedContentType = localFile?.type || '';
        let totalLen = knownSize > 0 ? knownSize : null;

        if (localFile) {
          const cap =
            basePreviewKind === 'universal'
              ? UNIVERSAL_SAMPLE_BYTES
              : basePreviewKind === 'text'
              ? MAX_TEXT_PREVIEW_BYTES
              : localFile.size;
          buf = await localFile.slice(0, cap).arrayBuffer();
        } else {
          const headers: Record<string, string> = {};
          if (token) headers.Authorization = `Bearer ${token}`;
          if (basePreviewKind === 'universal') headers.Range = `bytes=0-${UNIVERSAL_SAMPLE_BYTES - 1}`;
          else if (basePreviewKind === 'text') headers.Range = `bytes=0-${MAX_TEXT_PREVIEW_BYTES - 1}`;
          const res = await fetch(rawPreviewSrc, { headers, credentials: 'same-origin', signal: abortCtrl.signal });
          if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
          fetchedContentType = res.headers.get('content-type') || fetchedContentType;
          const cl = Number(res.headers.get('content-length') || '0');
          const cr = res.headers.get('content-range') || '';
          const m = cr.match(/\/(\d+)$/);
          if (m?.[1]) totalLen = Number(m[1]);
          else if (cl > 0) totalLen = cl;
          if (totalLen) setDetectedTotalBytes(totalLen);

          if ((basePreviewKind === 'docx' || basePreviewKind === 'pptx' || basePreviewKind === 'spreadsheet') && cl > MAX_OFFICE_DIRECT_BYTES) {
            res.body?.cancel().catch(() => {});
            setUniversalInfo({
              totalBytes: cl,
              sampledBytes: 0,
              mimeType: fetchedContentType || 'application/octet-stream',
              signatureLabel: `${activeExt.toUpperCase()} Large Office Document`,
              detectedText: '',
              extractedStrings: '',
              hexLines: [],
              heavyOfficeSummary: true,
            });
            return;
          }
          if (basePreviewKind === 'archive' && cl > MAX_ARCHIVE_PREVIEW_BYTES) {
            res.body?.cancel().catch(() => {});
            throw new Error('Archive exceeds safe 80 MB preview limit');
          }
          buf = await res.arrayBuffer();
        }
        if (cancelled) return;

        if (basePreviewKind === 'image') {
          createdBlobUrl = URL.createObjectURL(new Blob([buf], { type: fetchedContentType || undefined }));
          setBlobUrl(createdBlobUrl);
          setStreamModeLabel('Direct Image Buffer');
        } else if (basePreviewKind === 'docx' || basePreviewKind === 'pptx' || basePreviewKind === 'spreadsheet') {
          setStreamModeLabel('Sandboxed Web Worker');
          const parsed = await parseOfficeViaWorker(buf, activeExt);
          if (cancelled) return;
          if (parsed.kind === 'docx') setDocxBlocks(parsed.blocks || []);
          else if (parsed.kind === 'pptx') setPptxSlides(parsed.slides || []);
          else setSheets(parsed.sheets || []);
        } else if (basePreviewKind === 'text') {
          setStreamModeLabel('512 KiB Bounded Text Slice');
          setTextContent(formatTextPreview(buf.slice(0, MAX_TEXT_PREVIEW_BYTES), activeExt));
          setTextTruncated(buf.byteLength >= MAX_TEXT_PREVIEW_BYTES || (totalLen !== null && totalLen > MAX_TEXT_PREVIEW_BYTES));
        } else if (basePreviewKind === 'archive') {
          setStreamModeLabel('ZIP Structure Explorer');
          const JSZipCtor = (await import('jszip')).default;
          const zip = await JSZipCtor.loadAsync(buf);
          if (cancelled) return;
          setArchiveZipInstance(zip);
          const list: ArchiveEntryInfo[] = Object.keys(zip.files).map((name) => {
            const entry = zip.files[name];
            const rawSize = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
            return { name, dir: entry.dir, size: typeof rawSize === 'number' ? rawSize : 0 };
          });
          list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
          setArchiveEntries(list);
        } else {
          setStreamModeLabel('256 KiB Header / Hex Inspector');
          const bytes = new Uint8Array(buf.slice(0, UNIVERSAL_SAMPLE_BYTES));
          const txt = tryDecodeUtf8Text(bytes) || '';
          setUniversalInfo({
            totalBytes: totalLen ?? bytes.length,
            sampledBytes: bytes.length,
            mimeType: fetchedContentType || 'application/octet-stream',
            signatureLabel: detectSignatureLabel(bytes, activeExt),
            detectedText: txt,
            extractedStrings: txt ? '' : extractReadableStrings(bytes),
            hexLines: formatHexPreview(bytes),
          });
        }
      } catch (err) {
        if (!cancelled) {
          console.warn('Preview load error:', err);
          setLoadError('ፋይሉን በቅድመ-ዕይታ መክፈት አልተቻለም። እባክዎ «Download Original» ይጠቀሙ።');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void run();

    return () => {
      cancelled = true;
      abortCtrl.abort();
      if (unregisterBridge) unregisterBridge();
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    };
  }, [
    isOpen,
    basePreviewKind,
    rawPreviewSrc,
    activeFileName,
    activeExt,
    localFile,
    fileSize,
    entityKind,
    entityId,
    fileUrl,
    remoteChannelId,
    remoteMsgId,
    previewMsgId,
    previewCompanionUrl,
    isHeavyOfficeWithCompanion,
    parseOfficeViaWorker,
  ]);

  // Render active PDF page with renderTask.cancel() during fast paging/scrolling
  useEffect(() => {
    if (!pdfDoc || basePreviewKind !== 'pdf') return;
    const canvas = pdfCanvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    let renderTask: PdfJs.RenderTask | null = null;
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

        renderTask = page.render({ canvas, canvasContext: ctx, viewport: renderViewport });
        return renderTask.promise;
      })
      .catch((err: unknown) => {
        const name = (err as { name?: string })?.name || '';
        if (!cancelled && name !== 'RenderingCancelledException') {
          setLoadError('ገጹን ማሳየት አልተቻለም።');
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
  }, [pdfDoc, pdfPage, pdfZoom, containerWidth, basePreviewKind]);

  if (!isOpen) return null;

  const mediaSrc = mediaStreamUrl || blobUrl || rawPreviewSrc;
  const currentSheet = sheets[activeSheetIdx] || null;
  const formatLabel = activeExt ? activeExt.toUpperCase() : fileType.toUpperCase();
  const displaySize = detectedTotalBytes ?? fileSize ?? localFile?.size ?? null;

  async function handleInspectArchiveEntry(entryName: string) {
    if (!archiveZipInstance) return;
    const entry = archiveZipInstance.file(entryName);
    if (!entry || entry.dir) return;
    setArchiveSelectedName(entryName);
    setArchiveInnerText('');
    setArchiveInnerImageUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    const innerExt = getExtension(entryName);
    if (IMAGE_PREVIEW_EXTS.has(innerExt)) {
      const blob = await entry.async('blob');
      setArchiveInnerImageUrl(URL.createObjectURL(blob));
      return;
    }
    const bytes = await entry.async('uint8array');
    const slice = bytes.subarray(0, 120000);
    const decoded = tryDecodeUtf8Text(slice);
    setArchiveInnerText(decoded !== null ? decoded : `[Binary: ${formatBytes(bytes.byteLength)}]\n\n${formatHexPreview(slice, 512).join('\n')}`);
  }

  const renderFormatIcon = () => {
    switch (basePreviewKind) {
      case 'pdf': return <FileText className="h-4 w-4 text-white/80" />;
      case 'image': return <ImageIcon className="h-4 w-4 text-white/80" />;
      case 'spreadsheet': return <FileSpreadsheet className="h-4 w-4 text-white/80" />;
      case 'pptx': return <Presentation className="h-4 w-4 text-white/80" />;
      case 'text': return <FileCode2 className="h-4 w-4 text-white/80" />;
      case 'archive': return <Archive className="h-4 w-4 text-white/80" />;
      case 'audio': return <Headphones className="h-4 w-4 text-white/80" />;
      case 'video': return <Video className="h-4 w-4 text-white/80" />;
      default: return <FileSearch className="h-4 w-4 text-white/80" />;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-0 backdrop-blur-md md:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Adaptive Theater Overlay: min(95vw, 1280px) x 90vh on desktop, 100vw x 100dvh on mobile */}
      <div className="glass-window flex h-[100dvh] w-screen flex-col overflow-hidden rounded-none md:h-[90vh] md:w-[min(95vw,1280px)] md:rounded-[20px]">
        {/* Zone 1: Top Utility Bar (56px height, 1px solid bottom hairline) */}
        <header className="flex h-[56px] shrink-0 items-center justify-between gap-2 border-b border-white/15 px-3 sm:px-5">
          {/* Left-aligned [Format Pill + Filename + File Size] */}
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-2.5 text-[11px] font-semibold text-white">
              {renderFormatIcon()}
              <span>{formatLabel}</span>
            </span>
            <span className="truncate text-xs font-semibold text-white sm:text-sm" title={activeFileName}>
              {activeFileName || title}
            </span>
            {displaySize != null && displaySize > 0 && (
              <span className="hidden shrink-0 font-mono text-xs tabular-nums text-white/65 sm:inline">
                · {formatBytes(displaySize)}
              </span>
            )}
          </div>

          {/* Centered [Page / Sheet Switcher] when applicable */}
          <div className="hidden items-center gap-2 md:flex">
            {basePreviewKind === 'pdf' && pdfTotalPages > 0 && (
              <div className="flex items-center gap-1 rounded-full border border-white/15 bg-white/10 px-2 py-1 text-xs">
                <button
                  type="button"
                  disabled={pdfPage <= 1}
                  onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full hover:bg-white/15 disabled:opacity-35"
                  aria-label="Previous page"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span className="px-1.5 font-mono tabular-nums text-white">
                  {pdfPage} / {pdfTotalPages}
                </span>
                <button
                  type="button"
                  disabled={pdfPage >= pdfTotalPages}
                  onClick={() => setPdfPage((p) => Math.min(pdfTotalPages, p + 1))}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full hover:bg-white/15 disabled:opacity-35"
                  aria-label="Next page"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {basePreviewKind === 'spreadsheet' && sheets.length > 1 && (
              <div className="flex max-w-[340px] items-center gap-1 overflow-x-auto rounded-full border border-white/15 bg-white/10 p-0.5">
                {sheets.map((s, idx) => (
                  <button
                    key={s.name}
                    type="button"
                    onClick={() => setActiveSheetIdx(idx)}
                    className={`whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      idx === activeSheetIdx ? 'bg-white text-zinc-950' : 'text-white/75 hover:text-white'
                    }`}
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            )}

            {(basePreviewKind === 'audio' || basePreviewKind === 'video') && mediaDurationSec != null && (
              <span className="rounded-full border border-white/15 bg-white/10 px-3 py-1 font-mono text-[11px] tabular-nums text-white/80">
                {Math.floor(mediaDurationSec / 60)}:{String(Math.floor(mediaDurationSec % 60)).padStart(2, '0')}
              </span>
            )}
          </div>

          {/* Right-aligned [Download Original], [Delete] (uploader-only), [Info Drawer Toggle], [Close x] */}
          <div className="flex shrink-0 items-center gap-1.5">
            {entityKind === 'message' && !localFile ? (
              <button
                type="button"
                onClick={() => downloadAuthenticatedFile(downloadHref, activeFileName)}
                className="glass-btn-secondary min-h-[36px] px-2.5 py-1.5 text-xs"
              >
                <Download className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Download Original</span>
              </button>
            ) : (
              <a
                href={downloadHref}
                download={activeFileName}
                className="glass-btn-secondary min-h-[36px] px-2.5 py-1.5 text-xs"
              >
                <Download className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Download Original</span>
              </a>
            )}

            {canDelete && onDelete && (
              <button
                type="button"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await onDelete();
                    onClose();
                  } finally {
                    setDeleting(false);
                  }
                }}
                className="inline-flex h-9 items-center gap-1 rounded-xl border border-white/20 bg-white/10 px-2.5 text-xs font-semibold text-white/90 hover:bg-white/20 disabled:opacity-45"
                title="Delete (Uploader Only)"
                aria-label="Delete"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span className="hidden md:inline">Delete</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowInspector((v) => !v)}
              className={`inline-flex h-9 w-9 items-center justify-center rounded-xl border transition-colors ${
                showInspector
                  ? 'border-white/50 bg-white text-zinc-950'
                  : 'border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
              }`}
              title="File Info & Batch Navigation"
              aria-label="Info Drawer"
            >
              <Info className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white/85 transition-colors hover:bg-white/20 hover:text-white"
              aria-label="Close"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Body: Center Adaptive Stage + Collapsible Inspector Rail */}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* Zone 2: Center Adaptive Stage (flex: 1, min-height: 0, padding: 16px) */}
          <main className="relative flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
            <div className="pointer-events-none sticky top-0 z-20 mb-2 flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="glass-dock pointer-events-auto inline-flex min-h-[40px] items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-white/20 sm:min-h-[36px]"
                aria-label="Out of preview"
                title="Out / ውጣ"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Out · ውጣ</span>
              </button>
            </div>
            {/* Multi-part selectors if applicable */}
            {parts && parts.length > 1 && onSelectPart && (
              <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 p-2">
                <span className="px-1 text-[11px] font-semibold text-white/70">Parts:</span>
                {parts.map((part) => (
                  <button
                    key={part.id}
                    type="button"
                    onClick={() => onSelectPart(part.id)}
                    className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                      part.id === entityId ? 'bg-white text-zinc-950' : 'border border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
                    }`}
                  >
                    {part.label}
                  </button>
                ))}
              </div>
            )}

            {hasTelegramParts && telegramParts!.length > 1 && (
              <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 p-2">
                <button
                  type="button"
                  onClick={() => setSelectedTgPart(null)}
                  className={`rounded-full px-3 py-1 text-xs font-semibold ${
                    selectedTgPart === null ? 'bg-white text-zinc-950' : 'border border-white/20 bg-white/10 text-white/85'
                  }`}
                >
                  Full
                </button>
                {telegramParts!.map((part) => (
                  <button
                    key={part.partIndex}
                    type="button"
                    onClick={() => setSelectedTgPart(part.partIndex)}
                    className={`rounded-full px-3 py-1 text-xs font-semibold ${
                      selectedTgPart === part.partIndex ? 'bg-white text-zinc-950' : 'border border-white/20 bg-white/10 text-white/85'
                    }`}
                  >
                    {part.partLabel}
                  </button>
                ))}
              </div>
            )}

            {loading && (
              <div className="glass-card m-auto rounded-2xl px-8 py-6 text-center text-xs text-white/80 sm:text-sm">
                ፋይሉን በማዘጋጀት ላይ...
              </div>
            )}

            {loadError && !loading && (
              <div className="glass-card m-auto max-w-md rounded-2xl p-6 text-center text-xs text-white/90">
                <p>{loadError}</p>
                <div className="mt-4 flex justify-center">
                  <a href={downloadHref} download={activeFileName} className="glass-btn-primary">
                    <Download className="h-4 w-4" />
                    <span>Download Original</span>
                  </a>
                </div>
              </div>
            )}

            {/* PDF Stage + Floating Bottom-Center Pagination Pill (rounded-full, 16px bottom offset) */}
            {!loading && !loadError && basePreviewKind === 'pdf' && (
              <div className="relative flex min-h-0 flex-1 flex-col items-center">
                <div
                  ref={pdfWrapRef}
                  className="relative flex w-full flex-1 justify-center overflow-auto rounded-2xl border border-white/15 bg-slate-950/50 p-3 pb-16"
                >
                  {pdfRendering && (
                    <span className="absolute right-3 top-3 rounded-full border border-white/20 bg-slate-950/80 px-3 py-1 text-[11px] text-white/85">
                      Rendering…
                    </span>
                  )}
                  <canvas ref={pdfCanvasRef} className="mx-auto block rounded-lg bg-white shadow-lg" />
                </div>

                {pdfTotalPages > 0 && (
                  <div className="glass-dock absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full px-3 py-1.5 text-xs text-white">
                    <button
                      type="button"
                      disabled={pdfPage <= 1}
                      onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/15 disabled:opacity-35"
                      aria-label="Previous page"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <span className="min-w-[4.5rem] text-center font-mono font-semibold tabular-nums">
                      {pdfPage} / {pdfTotalPages}
                    </span>
                    <button
                      type="button"
                      disabled={pdfPage >= pdfTotalPages}
                      onClick={() => setPdfPage((p) => Math.min(pdfTotalPages, p + 1))}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/15 disabled:opacity-35"
                      aria-label="Next page"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                    <span className="h-4 w-px bg-white/20" aria-hidden="true" />
                    <button
                      type="button"
                      disabled={pdfZoom <= 0.6}
                      onClick={() => setPdfZoom((z) => Math.max(0.6, Number((z - 0.2).toFixed(2))))}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/15 disabled:opacity-35"
                      aria-label="Zoom out"
                    >
                      <ZoomOut className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setPdfZoom(1)}
                      className="px-1.5 font-mono text-[11px] tabular-nums"
                    >
                      {Math.round(pdfZoom * 100)}%
                    </button>
                    <button
                      type="button"
                      disabled={pdfZoom >= 2.4}
                      onClick={() => setPdfZoom((z) => Math.min(2.4, Number((z + 0.2).toFixed(2))))}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/15 disabled:opacity-35"
                      aria-label="Zoom in"
                    >
                      <ZoomIn className="h-3.5 w-3.5" />
                    </button>
                    {blobUrl && (
                      <a
                        href={blobUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/15"
                        aria-label="Open full PDF"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Video Stage: Responsive 16:9 frame or non-crashing Download / Open in Native Player fallback */}
            {!loading && !loadError && basePreviewKind === 'video' && (
              mediaCodecUnsupported ? (
                <div className="glass-card m-auto max-w-md rounded-2xl p-6 text-center">
                  <Video className="mx-auto mb-3 h-10 w-10 text-white/75" />
                  <p className="text-sm font-semibold text-white">{activeFileName}</p>
                  <p className="mt-1.5 text-xs text-white/70">
                    ይህ የቪዲዮ ኮዴክ ({activeExt.toUpperCase()}) በዚህ መሳሪያ Browser ውስጥ በቀጥታ አይደገፍም። ሞባይልዎ እንዳይዘጋ ከታች በNative Player ይክፈቱ ወይም ያውርዱ።
                  </p>
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    <a href={downloadHref} download={activeFileName} className="glass-btn-primary">
                      <Download className="h-4 w-4" />
                      <span>Download / Open in Native Player</span>
                    </a>
                  </div>
                </div>
              ) : (
                <div className="m-auto w-full max-w-5xl">
                  <div className="aspect-video w-full overflow-hidden rounded-2xl border border-white/20 bg-zinc-950">
                    <video
                      key={mediaSrc}
                      controls
                      playsInline
                      preload="metadata"
                      src={mediaSrc}
                      onError={() => setMediaCodecUnsupported(true)}
                      className="h-full w-full object-contain"
                    />
                  </div>
                </div>
              )
            )}

            {/* Audio Stage: Centered compact audio deck (max-width: 520px, border-radius: 18px) */}
            {!loading && !loadError && basePreviewKind === 'audio' && (
              mediaCodecUnsupported ? (
                <div className="glass-card m-auto w-full max-w-[520px] rounded-[18px] p-6 text-center">
                  <Headphones className="mx-auto mb-3 h-9 w-9 text-white/75" />
                  <p className="text-sm font-semibold text-white break-all">{activeFileName}</p>
                  <p className="mt-1 text-xs text-white/70">Download or open in your device's native audio player.</p>
                  <div className="mt-4 flex justify-center">
                    <a href={downloadHref} download={activeFileName} className="glass-btn-primary">
                      <Download className="h-4 w-4" />
                      <span>Download / Open in Native Player</span>
                    </a>
                  </div>
                </div>
              ) : (
                <div className="glass-card m-auto flex w-full max-w-[520px] flex-col items-center rounded-[18px] p-6 sm:p-8">
                  <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-white/20 bg-white/10 text-white">
                    <Headphones className="h-7 w-7" />
                  </div>
                  <p className="mb-4 text-center text-sm font-semibold text-white break-all">{activeFileName}</p>
                  <audio
                    key={mediaSrc}
                    controls
                    preload="metadata"
                    src={mediaSrc}
                    onError={() => setMediaCodecUnsupported(true)}
                    className="w-full"
                  />
                </div>
              )
            )}

            {/* Spreadsheet Full-Bleed Grid */}
            {!loading && !loadError && basePreviewKind === 'spreadsheet' && !universalInfo && (
              <div className="flex min-h-0 flex-1 flex-col gap-3">
                {sheets.length > 1 && (
                  <div className="flex flex-wrap gap-1.5 md:hidden">
                    {sheets.map((s, idx) => (
                      <button
                        key={s.name}
                        type="button"
                        onClick={() => setActiveSheetIdx(idx)}
                        className={`rounded-full px-3 py-1 text-xs font-semibold ${
                          idx === activeSheetIdx ? 'bg-white text-zinc-950' : 'border border-white/20 bg-white/10 text-white/80'
                        }`}
                      >
                        {s.name}
                      </button>
                    ))}
                  </div>
                )}
                {currentSheet && currentSheet.rows.length > 0 ? (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-white/20 bg-white text-slate-900">
                    {(currentSheet.truncatedRows || currentSheet.truncatedCols) && (
                      <div className="border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] font-medium text-slate-700">
                        Previewing first 400 rows × 40 columns. Download Original for full workbook.
                      </div>
                    )}
                    <div className="flex-1 overflow-auto">
                      <table className="min-w-full border-collapse text-left text-xs tabular-nums">
                        <tbody>
                          {currentSheet.rows.map((row, rIdx) => (
                            <tr key={rIdx} className={rIdx === 0 ? 'sticky top-0 z-10 bg-slate-100 font-semibold' : rIdx % 2 === 1 ? 'bg-white' : 'bg-slate-50/75'}>
                              <td className="border border-slate-200 bg-slate-100 px-2 py-1.5 text-right font-mono text-[10px] text-slate-500">
                                {rIdx + 1}
                              </td>
                              {row.map((cell, cIdx) => (
                                <td key={cIdx} className="max-w-[220px] whitespace-pre-wrap break-words border border-slate-200 px-2.5 py-1.5 align-top">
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
                  <div className="glass-card m-auto rounded-2xl p-6 text-xs text-white/75">Empty sheet.</div>
                )}
              </div>
            )}

            {/* DOCX Vertically Scrollable Page Canvas */}
            {!loading && !loadError && basePreviewKind === 'docx' && !universalInfo && (
              <div className="mx-auto w-full max-w-3xl rounded-2xl border border-white/20 bg-white px-5 py-6 text-slate-900 shadow-lg sm:px-8">
                {docxBlocks.length === 0 ? (
                  <p className="text-center text-xs text-slate-500">No text extracted from document.</p>
                ) : (
                  <div className="space-y-3 text-sm leading-relaxed">
                    {docxBlocks.map((block, bIdx) => {
                      if (block.kind === 'heading') {
                        return (
                          <div key={bIdx} className={block.level === 1 ? 'border-b border-slate-200 pb-1 text-lg font-bold' : 'text-base font-bold'}>
                            {renderDocxRuns(block.runs)}
                          </div>
                        );
                      }
                      if (block.kind === 'paragraph') {
                        return (
                          <p key={bIdx} className={`whitespace-pre-wrap break-words ${block.isList ? 'pl-5' : ''}`}>
                            {block.isList && <span className="mr-1.5">•</span>}
                            {renderDocxRuns(block.runs)}
                          </p>
                        );
                      }
                      return (
                        <div key={bIdx} className="overflow-x-auto rounded-lg border border-slate-200">
                          <table className="min-w-full border-collapse text-xs">
                            <tbody>
                              {block.rows.map((row, rIdx) => (
                                <tr key={rIdx} className={rIdx === 0 ? 'bg-slate-100 font-semibold' : ''}>
                                  {row.map((cellRuns, cIdx) => (
                                    <td key={cIdx} className="border border-slate-200 px-2.5 py-1.5 align-top">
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

            {/* PPTX Vertically Scrollable Slides */}
            {!loading && !loadError && basePreviewKind === 'pptx' && !universalInfo && (
              <div className="mx-auto w-full max-w-3xl space-y-4">
                {pptxSlides.length === 0 ? (
                  <div className="glass-card rounded-2xl p-6 text-center text-xs text-white/75">No slide content found.</div>
                ) : (
                  pptxSlides.map((slide) => (
                    <div key={slide.slideNumber} className="rounded-2xl border border-white/20 bg-white p-5 text-slate-900 shadow-lg">
                      <div className="mb-2 border-b border-slate-200 pb-1.5 text-[11px] font-mono font-semibold text-slate-500">
                        Slide {slide.slideNumber} / {pptxSlides.length}
                      </div>
                      <h4 className="text-base font-bold text-slate-950">{slide.title}</h4>
                      {slide.paragraphs.length > 0 && (
                        <ul className="mt-2 space-y-1 pl-4 text-xs leading-relaxed text-slate-800 sm:text-sm">
                          {slide.paragraphs.map((line, idx) => (
                            <li key={idx} className="list-disc break-words">{line}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Image Preview */}
            {!loading && !loadError && basePreviewKind === 'image' && blobUrl && (
              <div className="flex flex-1 flex-col items-center justify-center gap-3">
                <div className="flex items-center gap-1.5 self-end">
                  <button type="button" onClick={() => setImageZoom((z) => Math.max(0.6, z - 0.25))} className="glass-btn-secondary px-2.5 py-1">
                    <ZoomOut className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" onClick={() => setImageZoom(1)} className="glass-btn-secondary px-2.5 py-1 font-mono text-xs tabular-nums">
                    {Math.round(imageZoom * 100)}%
                  </button>
                  <button type="button" onClick={() => setImageZoom((z) => Math.min(2.5, z + 0.25))} className="glass-btn-secondary px-2.5 py-1">
                    <ZoomIn className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="flex max-h-full w-full flex-1 items-center justify-center overflow-auto rounded-2xl border border-white/15 bg-slate-950/60 p-3">
                  <img
                    src={blobUrl}
                    alt={activeFileName}
                    onError={() => setMediaRenderFallback(true)}
                    style={{ transform: `scale(${imageZoom})`, transformOrigin: 'center' }}
                    className="max-h-full rounded-xl object-contain transition-transform duration-150"
                  />
                </div>
              </div>
            )}

            {/* Text Preview */}
            {!loading && !loadError && basePreviewKind === 'text' && (
              <div className="mx-auto w-full max-w-4xl space-y-2">
                {textTruncated && (
                  <div className="rounded-xl border border-white/20 bg-white/10 px-3 py-1.5 text-[11px] text-white/80">
                    Showing first 512 KiB. Download Original for the complete file.
                  </div>
                )}
                <div className="rounded-2xl border border-white/20 bg-slate-950/90 p-4 text-xs text-slate-100">
                  <pre className="whitespace-pre-wrap break-words font-mono">{textContent || '(Empty)'}</pre>
                </div>
              </div>
            )}

            {/* Archive Explorer */}
            {!loading && !loadError && basePreviewKind === 'archive' && !universalInfo && (
              <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="flex min-h-0 flex-col rounded-2xl border border-white/15 bg-slate-950/75 p-4">
                  <div className="mb-2 border-b border-white/10 pb-2 text-xs font-semibold text-white">
                    Archive Contents ({archiveEntries.filter((e) => !e.dir).length})
                  </div>
                  <div className="flex-1 space-y-1 overflow-y-auto pr-1">
                    {archiveEntries.filter((e) => !e.dir).map((entry) => (
                      <button
                        key={entry.name}
                        type="button"
                        onClick={() => handleInspectArchiveEntry(entry.name)}
                        className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs ${
                          archiveSelectedName === entry.name ? 'bg-white text-zinc-950 font-semibold' : 'bg-white/5 text-white/85 hover:bg-white/15'
                        }`}
                      >
                        <span className="truncate">{entry.name}</span>
                        <span className="shrink-0 font-mono text-[10px] opacity-75">{entry.size > 0 ? formatBytes(entry.size) : ''}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex min-h-0 flex-col rounded-2xl border border-white/15 bg-slate-950/85 p-4">
                  <p className="mb-2 truncate border-b border-white/10 pb-2 text-xs font-semibold text-white/85">
                    {archiveSelectedName || 'Select an entry to preview'}
                  </p>
                  {archiveInnerImageUrl ? (
                    <img src={archiveInnerImageUrl} alt={archiveSelectedName} className="max-h-full rounded-xl object-contain" />
                  ) : (
                    <pre className="flex-1 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-slate-100">
                      {archiveInnerText || 'Click any file on the left.'}
                    </pre>
                  )}
                </div>
              </div>
            )}

            {/* Heavy Office (>40 MB without companion) or Universal Structured Summary Card */}
            {!loading && !loadError && (basePreviewKind === 'universal' || universalInfo) && (
              <div className="mx-auto w-full max-w-3xl space-y-4">
                <div className="glass-card flex flex-wrap items-center justify-between gap-3 rounded-2xl p-5">
                  <div className="min-w-0 space-y-1">
                    <p className="break-all text-sm font-bold text-white">{activeFileName}</p>
                    <p className="text-xs text-white/75">
                      {universalInfo?.signatureLabel || formatLabel}
                      {universalInfo?.totalBytes != null ? ` · ${formatBytes(universalInfo.totalBytes)}` : ''}
                    </p>
                    {universalInfo?.heavyOfficeSummary && (
                      <p className="text-xs text-white/70">
                        ይህ ትልቅ የOffice ሰነድ (&gt;40 MB) የስልክ ሚሞሪ እንዳይሞላ በቀጥታ ከመጫን ይልቅ ወዲያውኑ ማውረድ ይችላሉ።
                      </p>
                    )}
                  </div>
                  <a href={downloadHref} download={activeFileName} className="glass-btn-primary">
                    <Download className="h-4 w-4" />
                    <span>Download Original</span>
                  </a>
                </div>

                {universalInfo?.detectedText && (
                  <div className="rounded-2xl border border-white/15 bg-slate-950/85 p-4">
                    <pre className="max-h-[42vh] overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-slate-100">
                      {universalInfo.detectedText}
                    </pre>
                  </div>
                )}

                {universalInfo && universalInfo.hexLines.length > 0 && !universalInfo.heavyOfficeSummary && (
                  <div className="rounded-2xl border border-white/15 bg-slate-950/85 p-4">
                    <p className="mb-2 text-xs font-semibold text-white/75">Header Sample ({formatBytes(universalInfo.sampledBytes)})</p>
                    <pre className="max-h-[32vh] overflow-auto font-mono text-[11px] text-slate-300">
                      {universalInfo.hexLines.join('\n')}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </main>

          {/* Zone 3: Collapsible Inspector Rail (300px right sidebar on desktop; bottom slide-over sheet on mobile) */}
          {showInspector && (
            <aside className="absolute inset-x-0 bottom-0 z-20 flex max-h-[65vh] flex-col justify-between gap-4 border-t border-white/20 bg-slate-950/95 p-4 backdrop-blur-2xl md:static md:max-h-none md:w-[300px] md:shrink-0 md:border-l md:border-t-0">
              <div className="space-y-3 overflow-y-auto text-xs">
                <div className="flex items-center justify-between border-b border-white/15 pb-2">
                  <span className="font-semibold text-white">File & Stream Details</span>
                  <button
                    type="button"
                    onClick={() => setShowInspector(false)}
                    className="rounded-lg p-1 text-white/70 hover:bg-white/10 md:hidden"
                    aria-label="Hide details"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {description && (
                  <div>
                    <p className="text-[11px] text-white/55">Description</p>
                    <p className="mt-0.5 text-white/85">{description}</p>
                  </div>
                )}

                <div>
                  <p className="text-[11px] text-white/55">Stream / Codec Mode</p>
                  <p className="mt-0.5 font-mono text-[11px] text-white/90">{streamModeLabel}</p>
                </div>

                <div>
                  <p className="text-[11px] text-white/55">TeleDrive Channel & Message IDs</p>
                  <p className="mt-0.5 font-mono text-[11px] tabular-nums text-white/90">
                    Channel: {remoteChannelId || 'Local / API'}
                    <br />
                    Message: {remoteMsgId ?? '—'}
                    {previewMsgId ? ` · Companion: ${previewMsgId}` : ''}
                  </p>
                </div>

                <div>
                  <p className="text-[11px] text-white/55">SHA-256 Digest</p>
                  <p className="mt-0.5 break-all font-mono text-[11px] text-white/80">
                    {sha256Hash || 'Pending / Direct Upload'}
                  </p>
                </div>
              </div>

              {(onPrevItem || onNextItem) && (
                <div className="flex items-center justify-between gap-2 border-t border-white/15 pt-3">
                  <button
                    type="button"
                    disabled={!onPrevItem}
                    onClick={onPrevItem}
                    className="glass-btn-secondary flex-1 px-3 py-1.5 text-xs disabled:opacity-35"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    <span>Previous</span>
                  </button>
                  {itemIndexLabel && (
                    <span className="font-mono text-[11px] tabular-nums text-white/65">{itemIndexLabel}</span>
                  )}
                  <button
                    type="button"
                    disabled={!onNextItem}
                    onClick={onNextItem}
                    className="glass-btn-secondary flex-1 px-3 py-1.5 text-xs disabled:opacity-35"
                  >
                    <span>Next</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
