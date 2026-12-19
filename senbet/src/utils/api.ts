import type {
  DeliveryStatus,
  DirectMessageRecord,
  DirectoryRecipient,
  InfrastructureSnapshot,
  MessageKind,
  MessageTargetMode,
  DepartmentMaterial,
  EducationalResource,
  PermanentStorageProvider,
  RemoteUploadRef,
  SystemSettings,
  TeleCloudConfig,
  TeleCloudDiagnostics,
  TeleDriveAuthSendCodeResult,
  TeleDriveAuthVerifyResult,
  TeleDriveConfig,
  TeleDriveDiagnostics,
  TeleDriveEdition,
  TeleDrivePublicStatus,
} from '../types';
import { prepareUploadParts, isMediaFile, MAX_PART_BYTES } from './fileSplitter';

const TOKEN_KEY = 'senbet_auth_token';

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_KEY);
  }
}

function createHttpError(
  message: string,
  status?: number,
  retryable = false,
  meta?: { code?: string; authExpired?: boolean }
): Error {
  const err = new Error(message) as Error & {
    status?: number;
    retryable?: boolean;
    code?: string;
    authExpired?: boolean;
  };
  if (status != null) err.status = status;
  err.retryable = retryable;
  if (meta?.code) err.code = meta.code;
  if (meta?.authExpired) err.authExpired = true;
  return err;
}

const MTPROTO_AUTH_ERR_RE =
  /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/i;

function isRetryableUploadError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { status?: number; retryable?: boolean; message?: string; code?: string; authExpired?: boolean };
  const msg = String(anyErr.message || '');
  if (anyErr.authExpired || anyErr.code === 'MTPROTO_AUTH_UNREGISTERED' || MTPROTO_AUTH_ERR_RE.test(msg)) {
    return false;
  }
  if (anyErr.retryable === false) return false;
  if (anyErr.retryable) return true;
  if (anyErr.status != null && [408, 429, 502, 503, 504].includes(Number(anyErr.status))) return true;
  return /HTTP\s*(429|502|503|504)|ኔትወርክ|ጊዜው አልፏል|መጨናነቅ|network|timeout|Failed to fetch/i.test(msg);
}

export function shouldAutoFallbackToPortal(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { status?: number; message?: string; name?: string; code?: string; authExpired?: boolean };
  const msg = String(anyErr?.message || err || '');
  if (!msg && anyErr?.status == null) return false;
  if (/^(Paused|Cancelled|Aborted)$/i.test(msg) || /Paused|Cancelled|abort/i.test(msg) || anyErr?.name === 'AbortError') {
    return false;
  }
  if (anyErr?.authExpired || anyErr?.code === 'MTPROTO_AUTH_UNREGISTERED' || MTPROTO_AUTH_ERR_RE.test(msg)) {
    return true;
  }
  const status = anyErr?.status != null ? Number(anyErr.status) : null;
  if (status !== null && [400, 401, 403, 413, 415].includes(status)) {
    return false;
  }
  if (/የደህንነት ገደብ|ፈቃድ የለዎትም|አልተፈቀደም|ከተፈቀደው ገደብ|ባዶ ያልሆነ|ትክክለኛ PDF|ትክክለኛ የ|Base64/i.test(msg)) {
    return false;
  }
  if (status !== null && [404, 408, 429, 500, 502, 503, 504].includes(status)) {
    return true;
  }
  return /HTTP\s*(404|408|429|500|502|503|504)|Error\s*1102|CORS|network|timeout|Failed to fetch|ኔትወርክ|ጊዜው አልፏል|መጨናነቅ|አገልጋይ|TeleDrive|TeleCloud|Google Drive|MTProto|አልነቃም|አልተዋቀረም|አልተቻለም|አልተነበበም|HTML ምላሽ/i.test(
    msg
  );
}

export async function apiFetch<T = any>(
  url: string,
  options: RequestInit & { retryOnTransient?: boolean } = {}
): Promise<T> {
  const { retryOnTransient = false, ...fetchOptions } = options;
  const token = getStoredToken();
  const headers = new Headers(fetchOptions.headers || {});

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  if (!(fetchOptions.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  const method = String(fetchOptions.method || 'GET').toUpperCase();
  const canRetryGet = method === 'GET' || method === 'HEAD';
  const canRetry = canRetryGet || retryOnTransient;
  const maxAttempts = canRetry ? 3 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        ...fetchOptions,
        headers,
      });
    } catch (fetchErr) {
      if (canRetry && attempt < maxAttempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
        continue;
      }
      throw createHttpError(
        (fetchErr as Error)?.message || 'የኔትወርክ ግንኙነት ተቋርጧል። እባክዎ እንደገና ይሞክሩ።',
        undefined,
        true
      );
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = await res.text().catch(() => '');
    const trimmedText = rawText.replace(/^\uFEFF/, '').trim();
    const looksHtml =
      contentType.includes('text/html') ||
      /^<!doctype\s+html/i.test(trimmedText) ||
      /^<html[\s>]/i.test(trimmedText);

    if (
      canRetry &&
      attempt < maxAttempts - 1 &&
      (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504 || (res.ok && looksHtml))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      continue;
    }

    let data: any = {};
    let jsonParseFailed = false;
    if (trimmedText) {
      try {
        data = JSON.parse(trimmedText);
      } catch {
        jsonParseFailed = true;
        data = {};
      }
    }

    if (!res.ok) {
      const retryableStatus = [408, 429, 502, 503, 504].includes(res.status);
      const isAuthExpired = Boolean(
        data?.authExpired ||
          data?.code === 'MTPROTO_AUTH_UNREGISTERED' ||
          MTPROTO_AUTH_ERR_RE.test(String(data?.error || ''))
      );
      if (data && typeof data.error === 'string' && data.error.trim()) {
        const traceSuffix = data.traceId ? ` [Trace: ${data.traceId}]` : '';
        const computedRetryable = isAuthExpired
          ? false
          : data.retryable === false
            ? false
            : Boolean(data.retryable || retryableStatus);
        throw createHttpError(`${data.error}${traceSuffix}`, res.status, computedRetryable, {
          code: typeof data.code === 'string' ? data.code : undefined,
          authExpired: isAuthExpired,
        });
      }
      if (res.status === 413) {
        throw createHttpError('የፋይሉ መጠን ለፋይሉ አይነት ከተፈቀደው ገደብ በልጧል።', res.status, false);
      }
      if (res.status === 503) {
        throw createHttpError(
          'የአገልጋይ ጊዜያዊ መጨናነቅ (HTTP 503) ተከስቷል። እባክዎ ትንሽ ቆይተው እንደገና ይሞክሩ።',
          res.status,
          true
        );
      }
      if (res.status === 502 || res.status === 504) {
        throw createHttpError('የአገልጋይ ግንኙነት ጊዜው አልፏል ወይም ተቋርጧል። እባክዎ እንደገና ይሞክሩ።', res.status, true);
      }
      throw createHttpError(`የአገልጋይ ስህተት (HTTP ${res.status}) ተከስቷል።`, res.status, retryableStatus);
    }

    if (jsonParseFailed && res.status !== 204) {
      console.error('Unexpected non-JSON API response', {
        url,
        status: res.status,
        contentType,
        snippet: trimmedText.slice(0, 140),
      });
      if (looksHtml) {
        throw new Error('አገልጋዩ የHTML ምላሽ ሰጥቷል፤ እባክዎ ገጹን ያድሱና እንደገና ይሞክሩ።');
      }
      throw new Error('የአገልጋዩ ምላሽ በትክክል አልተነበበም። እባክዎ እንደገና ይሞክሩ።');
    }
    return data as T;
  }

  throw new Error('የአገልጋዩ ምላሽ በትክክል አልተነበበም። እባክዎ እንደገና ይሞክሩ።');
}

export async function getSystemSettings(): Promise<SystemSettings> {
  const data = await apiFetch<{ settings: SystemSettings }>('/api/system-settings');
  return data.settings;
}

export async function updateSystemSettings(patch: Partial<SystemSettings>): Promise<SystemSettings> {
  const data = await apiFetch<{ settings: SystemSettings }>('/api/system-settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return data.settings;
}

export function getFileDownloadUrl(fileUrl: string, fileName?: string): string {
  if (!fileUrl) return '#';
  if (fileUrl.startsWith('/uploads/')) {
    const diskFile = fileUrl.slice('/uploads/'.length);
    const desiredName = (fileName && fileName.trim()) || diskFile;
    return `/api/files/download?file=${encodeURIComponent(diskFile)}&name=${encodeURIComponent(desiredName)}`;
  }
  return fileUrl;
}

export type FileEntityKind = 'resource' | 'material' | 'report' | 'message';

export function getEntityDownloadUrl(
  kind: FileEntityKind,
  id: number | string,
  fileUrl?: string | null,
  fileName?: string | null
): string {
  if (typeof id === 'string' ? id.trim().length > 0 : id > 0) {
    return `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(String(id))}`;
  }
  return fileUrl ? getFileDownloadUrl(fileUrl, fileName || undefined) : '#';
}

export function getEntityPreviewUrl(
  kind: FileEntityKind | undefined,
  id: number | string | undefined,
  fileUrl: string,
  companion = false
): string {
  if (kind && id !== undefined && (typeof id === 'string' ? id.trim().length > 0 : id > 0)) {
    return `/api/files/preview?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(String(id))}${companion ? '&companion=1' : ''}`;
  }
  return fileUrl;
}

export async function downloadAuthenticatedFile(
  url: string,
  fallbackFileName = 'download'
): Promise<void> {
  const token = getStoredToken();
  const headers = new Headers();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const res = await fetch(url, { method: 'GET', headers });
  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    let msg = `HTTP ${res.status}`;
    try {
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed?.error) msg = String(parsed.error);
    } catch {
      if (raw.trim()) msg = raw.trim().slice(0, 180);
    }
    throw new Error(msg);
  }
  const cd = res.headers.get('content-disposition') || '';
  let fileName = fallbackFileName || 'download';
  const utf8Match = cd.match(/filename\*\s*=\s*UTF-8''([^;\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      fileName = decodeURIComponent(utf8Match[1].trim());
    } catch {
      fileName = utf8Match[1].trim();
    }
  } else {
    const asciiMatch = cd.match(/filename\s*=\s*"?([^";\n]+)"?/i);
    if (asciiMatch?.[1]) fileName = asciiMatch[1].trim();
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  }
}

export interface StoredFileUploadResult {
  uploadId: string;
  originalFileName: string;
  mimeType: string;
  telecloudBucket?: string | null;
  telecloudObjectKey?: string | null;
  telecloudEtag?: string | null;
  telecloudSizeBytes?: number | null;
  teledriveFileId?: string | null;
  providerId?: string | null;
  providerEdition?: TeleDriveEdition | null;
  retentionPolicy?: 'TEMP_21_DAYS' | 'UNTIL_UPLOADER_DELETED';
}

export const SINGLE_UPLOAD_LIMIT = 4 * 1024 * 1024; // 4 MiB safe per-request HTTP chunk ceiling
export const CHUNK_THRESHOLD = SINGLE_UPLOAD_LIMIT;
export const DOC_LIMIT_BYTES = 250 * 1024 * 1024; // 250 MiB (262,144,000 bytes)
export const MEDIA_LIMIT_BYTES = 2000 * 1024 * 1024; // 2,000 MiB (2 GB Audio & Video)
export const TELECLOUD_MAX_FILE_BYTES = 2000 * 1024 * 1024; // 2,000 MiB
export const TELEDRIVE_MAX_FILE_BYTES = 2000 * 1024 * 1024; // 2,000 MiB
export const TELEDRIVE_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB = 8 * 512 KiB MTProto parts
const TELEGRAM_POLICY_MAX_BYTES = 20 * 1024 * 1024; // 20 MB

export const FILE_LIMITS = {
  pdf: DOC_LIMIT_BYTES,
  doc: DOC_LIMIT_BYTES,
  audio: MEDIA_LIMIT_BYTES,
  video: MEDIA_LIMIT_BYTES,
} as const;

export const BLOCKED_UPLOAD_EXTENSIONS = new Set([
  'html', 'htm', 'xhtml', 'js', 'mjs', 'cjs', 'exe', 'bat', 'cmd', 'msi', 'ps1', 'vbs', 'com', 'scr', 'pif',
]);
const OFFICE_DOC_EXTENSIONS = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'oga', 'aac', 'flac', 'opus', 'weba', 'wma', 'amr', 'mid', 'midi', 'mka']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v', '3gp', '3g2', 'flv', 'f4v', 'wmv', 'ogv', 'mpeg', 'mpg', 'ts', 'mts', 'm2ts', 'vob', 'rmvb', 'asf', 'mxf', 'divx']);

export const MAX_BUNDLE_BYTES = 2000 * 1024 * 1024; // 2,000 MiB (2,097,152,000 bytes = 4,000 * 512 KiB)

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function classifyUploadKind(file: File): 'pdf' | 'audio' | 'video' | 'doc' {
  const extension = file.name.toLowerCase().split('.').pop() || '';
  const mime = (file.type || '').toLowerCase();
  if (extension === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (AUDIO_EXTENSIONS.has(extension) || mime.startsWith('audio/')) return 'audio';
  if (VIDEO_EXTENSIONS.has(extension) || mime.startsWith('video/')) return 'video';
  return 'doc';
}

export function validateUploadFile(
  file: File,
  options?: { allowLargeTelecloud?: boolean; allowLargeTeledrive?: boolean; strictLegacyCap?: boolean; maxBytes?: number }
): string | null {
  if (!file || file.size <= 0) {
    return 'እባክዎ ባዶ ያልሆነ ፋይል ይምረጡ።';
  }
  const extension = (file.name.toLowerCase().split('.').pop() || '').trim();
  if (BLOCKED_UPLOAD_EXTENSIONS.has(extension)) {
    return `የደህንነት ገደብ: .${extension} (HTML/Script/Executable) ፋይሎችን መጫን አይፈቀድም።`;
  }
  const kind = classifyUploadKind(file);
  const baseCategoryMax = kind === 'audio' || kind === 'video' ? MEDIA_LIMIT_BYTES : DOC_LIMIT_BYTES;
  const categoryMax =
    !options?.strictLegacyCap && (options?.allowLargeTeledrive || options?.allowLargeTelecloud)
      ? TELEDRIVE_MAX_FILE_BYTES
      : baseCategoryMax;
  const limit =
    typeof options?.maxBytes === 'number' && options.maxBytes > 0
      ? Math.min(options.maxBytes, categoryMax)
      : categoryMax;
  if (file.size > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    if (limit >= TELEDRIVE_MAX_FILE_BYTES) {
      return `ነጠላ ፋይል እስከ 2 GB (${mb} MB) ብቻ ይፈቀዳል።`;
    }
    return kind === 'pdf' || kind === 'doc'
      ? `ሰነዶች እና PDF/Office ፋይሎች እስከ ${mb} MB ብቻ ይፈቀዳሉ።`
      : `የድምጽና ቪዲዮ ፋይሎች እስከ 2 GB (${mb} MB) ብቻ ይፈቀዳሉ።`;
  }
  return null;
}

export async function preFlightValidateFile(
  file: File,
  options?: { allowLargeTelecloud?: boolean; allowLargeTeledrive?: boolean; strictLegacyCap?: boolean; maxBytes?: number }
): Promise<string | null> {
  const syncErr = validateUploadFile(file, options);
  if (syncErr) return syncErr;
  const ext = (file.name.toLowerCase().split('.').pop() || '').trim();
  try {
    const ab = await file.slice(0, 4096).arrayBuffer();
    const bytes = new Uint8Array(ab);
    if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
      return 'የደህንነት ገደብ: PE/MZ Executable ፋይል መጫን አይፈቀድም።';
    }
    if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
      return 'የደህንነት ገደብ: ELF Binary Executable ፋይል መጫን አይፈቀድም።';
    }
    const asciiHead = new TextDecoder('utf-8', { fatal: false })
      .decode(bytes.subarray(0, 512))
      .trimStart()
      .toLowerCase();
    if (/^<!doctype\s+html|^<html[\s>]|^<script[\s>]/i.test(asciiHead)) {
      return 'የደህንነት ገደብ: HTML/Script ይዘት ያለው ፋይል መጫን አይፈቀድም።';
    }
    if (ext === 'pdf') {
      const pdfSig = new TextDecoder().decode(bytes.subarray(0, 5));
      if (!pdfSig.startsWith('%PDF-')) {
        return 'ትክክለኛ PDF ፋይል አይደለም (%PDF- ፊርማ አልተገኘም)።';
      }
    } else if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx') {
      if (!(bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07))) {
        return `ትክክለኛ .${ext} (OOXML ZIP) ሰነድ አይደለም።`;
      }
    } else if (ext === 'doc' || ext === 'xls' || ext === 'ppt') {
      const isOle2 = bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
      const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
      const isRtf = asciiHead.startsWith('{\\rtf');
      if (!isOle2 && !isZip && !isRtf) {
        return `ትክክለኛ የ .${ext} ሰነድ ፊርማ አልተገኘም።`;
      }
    } else if (OFFICE_DOC_EXTENSIONS.has(ext) === false && classifyUploadKind(file) === 'audio') {
      // Audio container verification permissive for raw/MP3 ID3/ADTS/OGG/FLAC/RIFF
    }
  } catch {
    // Allow if slice unreadable temporarily; backend re-checks too
  }
  return null;
}

function uploadFormDataWithProgress(
  url: string,
  form: FormData,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<any> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Paused'));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.timeout = 180_000;
    const token = getStoredToken();
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.setRequestHeader('Accept', 'application/json');

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      reject(new Error('Paused'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(event.loaded, event.total);
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(createHttpError('የኔትወርክ ግንኙነት ተቋርጧል። እባክዎ እንደገና ይሞክሩ።', undefined, true));
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(createHttpError('የፋይል መጫኛ ጊዜው አልፏል።', 504, true));
    };
    xhr.onload = () => {
      cleanup();
      const trimmed = (xhr.responseText || '').replace(/^\uFEFF/, '').trim();
      let data: any = null;
      try {
        data = trimmed ? JSON.parse(trimmed) : null;
      } catch {
        data = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const retryableStatus = [408, 429, 502, 503, 504].includes(xhr.status);
        const isAuthExpired = Boolean(
          data?.authExpired ||
            data?.code === 'MTPROTO_AUTH_UNREGISTERED' ||
            MTPROTO_AUTH_ERR_RE.test(String(data?.error || ''))
        );
        if (typeof data?.error === 'string' && data.error.trim()) {
          const computedRetryable = isAuthExpired
            ? false
            : data?.retryable === false
              ? false
              : Boolean(data?.retryable || retryableStatus);
          reject(
            createHttpError(data.error, xhr.status, computedRetryable, {
              code: typeof data?.code === 'string' ? data.code : undefined,
              authExpired: isAuthExpired,
            })
          );
        } else if (xhr.status === 413) {
          reject(createHttpError('የፋይሉ መጠን ለፋይሉ አይነት ከተፈቀደው ገደብ በልጧል።', xhr.status, false));
        } else if (xhr.status === 503) {
          reject(
            createHttpError(
              'የአገልጋይ ጊዜያዊ መጨናነቅ (HTTP 503) ተከስቷል። እባክዎ ትንሽ ቆይተው እንደገና ይሞክሩ።',
              xhr.status,
              true
            )
          );
        } else if (xhr.status === 502 || xhr.status === 504) {
          reject(
            createHttpError(
              'የማከማቻ አገልግሎት ጊዜው አልፏል ወይም ምላሽ አልሰጠም። እባክዎ እንደገና ይሞክሩ።',
              xhr.status,
              true
            )
          );
        } else {
          reject(createHttpError('የአገልጋይ ስህተት (HTTP ' + xhr.status + ') ተከስቷል።', xhr.status, retryableStatus));
        }
        return;
      }
      if (!data || typeof data !== 'object') {
        reject(createHttpError('የአገልጋዩ ምላሽ በትክክል አልተነበበም። እባክዎ እንደገና ይሞክሩ።', xhr.status, true));
        return;
      }
      resolve(data);
    };
    xhr.send(form);
  });
}

class DirectDriveUploadError extends Error {
  readonly shouldFallback: boolean;
  constructor(message: string, shouldFallback = true) {
    super(message);
    this.shouldFallback = shouldFallback;
  }
}

export interface UploadServerConfig {
  enabled: boolean;
  directUpload: boolean;
  driveEnabled: boolean;
  telegramEnabled: boolean;
  telecloudEnabled: boolean;
  teledriveEnabled: boolean;
  teledriveMtprotoConnected?: boolean;
  teledriveMtprotoExpired?: boolean;
  teledriveMaxFileBytes?: number;
  teledriveEdition?: TeleDriveEdition;
  permanentStorageProvider: PermanentStorageProvider;
  telecloudMaxFileBytes: number;
  serverMediaSplit: boolean;
  driveCount: number;
  runtime?: 'cloudflare-worker' | 'node';
  workerSafeChunkBytes?: number;
  recommendedChunkConcurrency?: number;
}

export type UploadConfigInfo = UploadServerConfig;

const cachedUploadConfigs = new Map<string, Promise<UploadServerConfig>>();
let directDriveBlockedForSession = false;

export function invalidateUploadConfigCache() {
  cachedUploadConfigs.clear();
}

export async function getUploadConfig(purpose?: 'message' | 'default'): Promise<UploadServerConfig> {
  const token = getStoredToken() || '';
  const cacheKey = `${token}:${purpose || 'default'}`;
  if (!cachedUploadConfigs.has(cacheKey)) {
    const endpoint =
      purpose === 'message' ? '/api/files/upload-config?purpose=message' : '/api/files/upload-config';
    cachedUploadConfigs.set(
      cacheKey,
      apiFetch<Partial<UploadServerConfig>>(endpoint)
        .then((res): UploadServerConfig => ({
          enabled: Boolean(res?.enabled),
          directUpload: res?.directUpload ?? Boolean(res?.driveEnabled),
          driveEnabled: res?.driveEnabled ?? Boolean(res?.directUpload),
          telegramEnabled: Boolean(res?.telegramEnabled),
          telecloudEnabled: Boolean(res?.telecloudEnabled),
          teledriveEnabled: Boolean(res?.teledriveEnabled),
          teledriveMtprotoConnected: Boolean(res?.teledriveMtprotoConnected),
          teledriveMtprotoExpired: Boolean(res?.teledriveMtprotoExpired),
          teledriveMaxFileBytes: Number(res?.teledriveMaxFileBytes || TELEDRIVE_MAX_FILE_BYTES),
          teledriveEdition: res?.teledriveEdition === 'teldrive' ? 'teldrive' : 'senapati484',
          permanentStorageProvider: (
            res?.permanentStorageProvider === 'TELECLOUD' ||
            res?.permanentStorageProvider === 'TELEDRIVE' ||
            res?.permanentStorageProvider === 'BOTH_REDUNDANT'
              ? res.permanentStorageProvider
              : 'TELEGRAM'
          ) as PermanentStorageProvider,
          telecloudMaxFileBytes: Number(res?.telecloudMaxFileBytes || TELECLOUD_MAX_FILE_BYTES),
          serverMediaSplit: Boolean(res?.serverMediaSplit),
          driveCount: Number(res?.driveCount || 0),
          runtime: res?.runtime === 'cloudflare-worker' ? 'cloudflare-worker' : 'node',
          workerSafeChunkBytes: Number(res?.workerSafeChunkBytes || SINGLE_UPLOAD_LIMIT),
          recommendedChunkConcurrency: Number(res?.recommendedChunkConcurrency || (res?.runtime === 'cloudflare-worker' ? 1 : 3)),
        }))
        .catch(() => {
          cachedUploadConfigs.delete(cacheKey);
          return {
            enabled: false,
            directUpload: false,
            driveEnabled: false,
            telegramEnabled: false,
            telecloudEnabled: false,
            teledriveEnabled: false,
            teledriveMtprotoConnected: false,
            teledriveMtprotoExpired: false,
            teledriveMaxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
            teledriveEdition: 'senapati484' as TeleDriveEdition,
            permanentStorageProvider: 'TELEGRAM' as PermanentStorageProvider,
            telecloudMaxFileBytes: TELECLOUD_MAX_FILE_BYTES,
            serverMediaSplit: false,
            driveCount: 0,
            runtime: 'node' as const,
            workerSafeChunkBytes: SINGLE_UPLOAD_LIMIT,
            recommendedChunkConcurrency: 1,
          };
        })
    );
  }
  return cachedUploadConfigs.get(cacheKey)!;
}

async function canUseDirectDriveUpload(purpose?: 'message' | 'default'): Promise<boolean> {
  if (directDriveBlockedForSession) return false;
  const cfg = await getUploadConfig(purpose);
  return Boolean(cfg.driveEnabled && cfg.directUpload !== false);
}

function uploadRawBinaryPutWithProgress(
  uploadUrl: string,
  file: File,
  mimeType: string,
  onProgress: (loaded: number, total: number) => void
): Promise<{ id: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', mimeType || 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(event.loaded, event.total);
      }
    };
    xhr.onerror = () => reject(new DirectDriveUploadError('Direct Drive network/CORS failure.', true));
    xhr.ontimeout = () => reject(new DirectDriveUploadError('Direct Drive upload timed out.', true));
    xhr.onload = () => {
      if (xhr.status === 0) {
        reject(new DirectDriveUploadError('Direct Drive upload blocked by CORS.', true));
        return;
      }
      let data: any = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        data = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new DirectDriveUploadError(`Direct Drive HTTP ${xhr.status}`, true));
        return;
      }
      const driveId =
        typeof data?.id === 'string' && data.id.trim()
          ? data.id.trim()
          : typeof data?.fileId === 'string' && data.fileId.trim()
          ? data.fileId.trim()
          : '';
      if (!driveId) {
        reject(new DirectDriveUploadError('Google Drive did not return a file id.', true));
        return;
      }
      resolve({ id: driveId });
    };
    xhr.send(file);
  });
}

export interface UploadStorageOptions {
  deptId?: string | null;
  grade?: string | number | null;
  storageMode?: 'both' | 'gdrive_temp' | 'gdrive_perm' | 'telegram' | 'telecloud' | 'teledrive' | 'both_redundant';
  skipTelegram?: boolean;
  telegramSegmented?: boolean;
  forMessage?: boolean;
  signal?: AbortSignal;
  forcePortalFallback?: boolean;
  allowLargeTeledrive?: boolean;
}

async function computeSmallSha256Hex(file: File): Promise<string> {
  if (file.size > 32 * 1024 * 1024 || typeof crypto === 'undefined' || !crypto.subtle) return '';
  try {
    const buf = await file.arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return '';
  }
}

export async function uploadFileToTeleDrive(
  file: File,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void,
  options?: UploadStorageOptions
): Promise<StoredFileUploadResult> {
  const validationErr = validateUploadFile(file, { allowLargeTeledrive: true });
  if (validationErr) throw new Error(validationErr);

  const uploadId = crypto.randomUUID();
  const mimeType = file.type || 'application/octet-stream';
  const cfg = await getUploadConfig(options?.forMessage ? 'message' : undefined).catch(() => null);
  onProgress?.(2, 0, file.size, 'ፋይሉን በTeleDrive (እስከ 2 GB ቋሚ ማከማቻ) ለመጫን በማዘጋጀት ላይ...');

  const uploadSingleChannelTeleDrive = async (): Promise<StoredFileUploadResult> => {
    const form = new FormData();
    form.append('uploadId', uploadId);
    form.append('originalFileName', file.name);
    form.append('mimeType', mimeType);
    if (options?.deptId) form.append('deptId', String(options.deptId));
    if (options?.grade != null) form.append('grade', String(options.grade));
    if (options?.forMessage) form.append('forMessage', '1');
    form.append('file', file, file.name);

    const res = await uploadFormDataWithProgress(
      '/api/files/teledrive/upload',
      form,
      (loaded, total) => {
        const pct = Math.min(95, Math.max(5, Math.round((loaded / Math.max(1, total)) * 95)));
        onProgress?.(pct, loaded, total, 'ፋይሉን በTeleDrive በመጫን ላይ...');
      },
      options?.signal
    );
    onProgress?.(100, file.size, file.size, 'ፋይሉ በTeleDrive በቋሚነት ተቀምጧል (የጫነው ተጠቃሚ እስኪሰርዘው ድረስ ይቆያል)።');
    return {
      uploadId: String(res?.uploadId || uploadId),
      originalFileName: String(res?.originalFileName || file.name),
      mimeType: String(res?.mimeType || mimeType),
      teledriveFileId: res?.teledriveFileId ?? null,
      providerId: res?.providerId ?? 'TELEDRIVE',
      providerEdition: res?.providerEdition ?? null,
      retentionPolicy: 'UNTIL_UPLOADER_DELETED',
    };
  };

  // On Cloudflare Workers, files <= 20 MB upload cleanly via Bot API -> TeleDrive channel without touching user MTProto keys
  const preferDirectChannelForSmall =
    file.size <= TELEGRAM_POLICY_MAX_BYTES &&
    (cfg?.runtime === 'cloudflare-worker' || !cfg?.teledriveMtprotoConnected);

  if (preferDirectChannelForSmall) {
    try {
      return await uploadSingleChannelTeleDrive();
    } catch (smallErr) {
      if (!cfg?.teledriveMtprotoConnected || options?.signal?.aborted) {
        if (!shouldAutoFallbackToPortal(smallErr)) throw smallErr;
        return uploadFileToStorage(file, onProgress, {
          ...options,
          allowLargeTeledrive: true,
          storageMode: 'both',
          forcePortalFallback: true,
        });
      }
    }
  }

  if (cfg?.teledriveMtprotoConnected) {
    try {
      const init = await apiFetch<{
        ok: boolean;
        uploadId: string;
        chunkSize: number;
        totalChunks: number;
        recommendedConcurrency?: number;
        runtime?: 'cloudflare-worker' | 'node';
      }>('/api/files/teledrive/upload-init', {
        method: 'POST',
        retryOnTransient: true,
        signal: options?.signal,
        body: JSON.stringify({
          uploadId,
          originalFileName: file.name,
          mimeType,
          fileSize: file.size,
          deptId: options?.deptId || undefined,
          grade: options?.grade ?? undefined,
          forMessage: Boolean(options?.forMessage),
        }),
      });

      const isWorkerRuntime = init?.runtime === 'cloudflare-worker' || cfg?.runtime === 'cloudflare-worker';
      const chunkSize = Number(init?.chunkSize || (isWorkerRuntime ? 1024 * 1024 : TELEDRIVE_CHUNK_BYTES));
      const totalChunks = Math.max(1, Number(init?.totalChunks || Math.ceil(file.size / chunkSize)));
      const chunkLoaded = new Array<number>(totalChunks).fill(0);
      let nextChunk = 0;
      let completedCount = 0;
      let maxBytesReported = 0;
      let aborted = false;

      const initialConcurrency = Math.max(
        1,
        Math.min(3, Number(init?.recommendedConcurrency || (isWorkerRuntime ? 1 : 3)), totalChunks)
      );
      let maxAllowedConcurrency = initialConcurrency;

      const emitChunkProgress = (chunkIdx: number, loadedForChunk: number, chunkLen: number, customStatus?: string) => {
        chunkLoaded[chunkIdx] = Math.min(chunkLen, Math.max(chunkLoaded[chunkIdx], loadedForChunk));
        const summed = Math.min(file.size, chunkLoaded.reduce((acc, v) => acc + v, 0));
        if (summed > maxBytesReported) maxBytesReported = summed;
        const pct = Math.min(94, Math.max(2, Math.round((maxBytesReported / Math.max(1, file.size)) * 94)));
        onProgress?.(
          pct,
          maxBytesReported,
          file.size,
          customStatus || `ፋይሉን በTeleDrive በመጫን ላይ (${completedCount}/${totalChunks})...`
        );
      };

      const workers = Array.from({ length: initialConcurrency }, async (_, workerIdx) => {
        while (!aborted) {
          if (options?.signal?.aborted) {
            aborted = true;
            throw new Error('Paused');
          }
          if (workerIdx >= maxAllowedConcurrency) return;
          const chunkIndex = nextChunk++;
          if (chunkIndex >= totalChunks) return;
          const start = chunkIndex * chunkSize;
          const end = Math.min(file.size, start + chunkSize);
          const slice = file.slice(start, end, mimeType);

          let lastErr: unknown = null;
          const maxRetries = 6;
          for (let attempt = 0; attempt < maxRetries; attempt += 1) {
            if (aborted || options?.signal?.aborted) {
              throw new Error('Paused');
            }
            try {
              const form = new FormData();
              form.append('uploadId', uploadId);
              form.append('chunkIndex', String(chunkIndex));
              form.append('file', slice, file.name);
              await uploadFormDataWithProgress(
                '/api/files/teledrive/upload-chunk',
                form,
                (loaded) => {
                  emitChunkProgress(chunkIndex, loaded, slice.size);
                },
                options?.signal
              );
              lastErr = null;
              break;
            } catch (e) {
              lastErr = e;
              chunkLoaded[chunkIndex] = 0;
              if (options?.signal?.aborted || /Paused|Cancelled|abort/i.test(String((e as Error)?.message || ''))) {
                throw e;
              }
              const retryable = isRetryableUploadError(e);
              if (retryable) {
                maxAllowedConcurrency = 1;
              }
              if (!retryable || attempt >= maxRetries - 1) {
                break;
              }
              const backoffMs = Math.min(10_000, 750 * Math.pow(2, attempt)) + Math.round(Math.random() * 250);
              emitChunkProgress(
                chunkIndex,
                0,
                slice.size,
                `አገልጋዩ ተጨናንቋል — ክፍል ${chunkIndex + 1}/${totalChunks} ዳግም በመሞከር ላይ (${attempt + 1}/${maxRetries - 1})...`
              );
              await new Promise((resolve) => setTimeout(resolve, backoffMs));
            }
          }
          if (lastErr) {
            aborted = true;
            throw lastErr;
          }
          completedCount += 1;
          emitChunkProgress(chunkIndex, slice.size, slice.size);
        }
      });

      await Promise.all(workers);

      onProgress?.(96, file.size, file.size, 'ፋይሉን በTeleDrive ቻናል ላይ በማጠናቀቅ ላይ...');
      const sha256Hash = await computeSmallSha256Hex(file);
      const completed = await apiFetch<any>('/api/files/teledrive/upload-complete', {
        method: 'POST',
        retryOnTransient: true,
        signal: options?.signal,
        body: JSON.stringify({ uploadId, sha256Hash }),
      });
      onProgress?.(100, file.size, file.size, 'ፋይሉ በTeleDrive በቋሚነት ተቀምጧል (የጫነው ተጠቃሚ እስኪሰርዘው ድረስ ይቆያል)።');
      return {
        uploadId: String(completed?.uploadId || uploadId),
        originalFileName: String(completed?.originalFileName || file.name),
        mimeType: String(completed?.mimeType || mimeType),
        teledriveFileId: completed?.teledriveFileId ?? null,
        providerId: completed?.providerId ?? 'TELEDRIVE',
        providerEdition: completed?.providerEdition ?? null,
        retentionPolicy: 'UNTIL_UPLOADER_DELETED',
      };
    } catch (mtErr: any) {
      if (
        mtErr?.authExpired ||
        mtErr?.code === 'MTPROTO_AUTH_UNREGISTERED' ||
        MTPROTO_AUTH_ERR_RE.test(String(mtErr?.message || ''))
      ) {
        invalidateUploadConfigCache();
        if (file.size <= TELEGRAM_POLICY_MAX_BYTES) {
          try {
            return await uploadSingleChannelTeleDrive();
          } catch {
            // Fall through to Portal/Telegram recovery
          }
        }
      }
      throw mtErr;
    }
  }

  if (file.size > SINGLE_UPLOAD_LIMIT) {
    return uploadFileToStorage(file, onProgress, {
      ...options,
      allowLargeTeledrive: true,
      storageMode: 'both',
      forcePortalFallback: true,
    });
  }

  return uploadSingleChannelTeleDrive();
}

function putBlobToPresignedS3Url(
  presignedUrl: string,
  payload: Blob,
  contentType: string | undefined,
  onProgress: (loaded: number, total: number) => void
): Promise<{ etag: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', presignedUrl, true);
    if (contentType) {
      xhr.setRequestHeader('Content-Type', contentType);
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(event.loaded, event.total);
      }
    };
    xhr.onerror = () =>
      reject(
        new Error(
          'ወደ TeleCloud Bucket ቀጥታ መጫን አልተቻለም (CORS ወይም የኔትወርክ ችግር)። በTeleCloud Bucket CORS ውስጥ PUT ከዚህ ድረ-ገጽ መፈቀዱን ያረጋግጡ።'
        )
      );
    xhr.ontimeout = () => reject(new Error('የTeleCloud ፋይል መጫኛ ጊዜው አልፏል።'));
    xhr.onload = () => {
      if (xhr.status === 0) {
        reject(new Error('TeleCloud Direct PUT በCORS ታግዷል።'));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(`TeleCloud Upload ስህተት (HTTP ${xhr.status}): ${(xhr.responseText || '').slice(0, 140)}`));
        return;
      }
      const etag = (xhr.getResponseHeader('ETag') || xhr.getResponseHeader('etag') || '')
        .replace(/^"+|"+$/g, '')
        .trim();
      resolve({ etag });
    };
    xhr.send(payload);
  });
}

export async function uploadFileToTeleCloudDirect(
  file: File,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void,
  options?: UploadStorageOptions
): Promise<StoredFileUploadResult> {
  const uploadId = crypto.randomUUID();
  const mimeType = file.type || 'application/octet-stream';
  onProgress?.(0, 0, file.size, 'ወደ Ethio telecom TeleCloud ለመጫን በማዘጋጀት ላይ...');

  const init = await apiFetch<{
    ok: boolean;
    mode: 'single' | 'multipart';
    uploadId: string;
    bucketName: string;
    objectKey: string;
    presignedUrl?: string;
    s3UploadId?: string;
    partSize?: number;
    totalParts?: number;
    contentType?: string;
  }>('/api/files/telecloud/upload-init', {
    method: 'POST',
    body: JSON.stringify({
      uploadId,
      originalFileName: file.name,
      mimeType,
      fileSize: file.size,
      deptId: options?.deptId || undefined,
      storageMode: options?.storageMode || 'telecloud',
      telegramSegmented: Boolean(options?.telegramSegmented),
      forMessage: Boolean(options?.forMessage),
    }),
  });

  if (init.mode === 'single' && init.presignedUrl) {
    const { etag } = await putBlobToPresignedS3Url(init.presignedUrl, file, undefined, (loaded, total) => {
      const clamped = Math.min(file.size, loaded);
      const pct = Math.min(96, Math.round((clamped / Math.max(1, total)) * 96));
      onProgress?.(pct, clamped, file.size, 'ሙሉ ፋይሉን በቀጥታ ወደ TeleCloud በመጫን ላይ...');
    });
    const completed = await apiFetch<StoredFileUploadResult>('/api/files/telecloud/complete', {
      method: 'POST',
      body: JSON.stringify({ uploadId: init.uploadId, etag: etag || undefined, forMessage: Boolean(options?.forMessage) }),
    });
    onProgress?.(100, file.size, file.size, 'ሙሉ ፋይሉ በTeleCloud ተቀምጧል።');
    return completed;
  }

  const partSize = init.partSize || 64 * 1024 * 1024;
  const totalParts = init.totalParts || Math.ceil(file.size / partSize);
  const completedParts: Array<{ partNumber: number; etag: string }> = [];
  const partLoaded = new Array<number>(totalParts).fill(0);
  let nextPart = 1;
  let finishedParts = 0;
  let maxBytesReported = 0;
  let aborted = false;

  const emitPartProgress = (partIdx: number, loadedForPart: number, partLen: number) => {
    partLoaded[partIdx] = Math.min(partLen, Math.max(partLoaded[partIdx], loadedForPart));
    const summed = Math.min(file.size, partLoaded.reduce((acc, v) => acc + v, 0));
    if (summed > maxBytesReported) maxBytesReported = summed;
    const pct = Math.min(96, Math.round((maxBytesReported / Math.max(1, file.size)) * 96));
    onProgress?.(
      pct,
      maxBytesReported,
      file.size,
      `ሙሉ ፋይሉን ወደ TeleCloud በመጫን ላይ (${finishedParts}/${totalParts})`
    );
  };

  const partWorkers = Array.from({ length: Math.min(3, totalParts) }, async () => {
    while (!aborted) {
      const partNumber = nextPart++;
      if (partNumber > totalParts) return;
      const start = (partNumber - 1) * partSize;
      const end = Math.min(start + partSize, file.size);
      const slice = file.slice(start, end);
      const signed = await apiFetch<{ presignedUrl: string }>('/api/files/telecloud/sign-part', {
        method: 'POST',
        body: JSON.stringify({
          uploadId: init.uploadId,
          partNumber,
          forMessage: Boolean(options?.forMessage),
        }),
      });
      let partEtag = '';
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (aborted) return;
        try {
          const res = await putBlobToPresignedS3Url(signed.presignedUrl, slice, undefined, (loaded) => {
            emitPartProgress(partNumber - 1, loaded, slice.size);
          });
          partEtag = res.etag;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          partLoaded[partNumber - 1] = 0;
          if (attempt < 2) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
      }
      if (lastErr) {
        aborted = true;
        throw lastErr;
      }
      if (!partEtag) {
        aborted = true;
        throw new Error(
          `TeleCloud Multipart ክፍል ${partNumber} ETag አልመለሰም (በTeleCloud Bucket CORS ውስጥ ExposeHeaders: ETag መጨመሩን ያረጋግጡ)።`
        );
      }
      finishedParts += 1;
      emitPartProgress(partNumber - 1, slice.size, slice.size);
      completedParts.push({ partNumber, etag: partEtag });
    }
  });

  await Promise.all(partWorkers);
  completedParts.sort((a, b) => a.partNumber - b.partNumber);

  onProgress?.(97, file.size, file.size, 'የTeleCloud Multipart Uploadን በማጠናቀቅ ላይ...');
  const completed = await apiFetch<StoredFileUploadResult>('/api/files/telecloud/complete', {
    method: 'POST',
    body: JSON.stringify({
      uploadId: init.uploadId,
      parts: completedParts,
      forMessage: Boolean(options?.forMessage),
    }),
  });
  onProgress?.(100, file.size, file.size, 'ሙሉ ፋይሉ በTeleCloud ተቀምጧል።');
  return completed;
}

async function tryDirectDriveUpload(
  file: File,
  uploadId: string,
  mimeType: string,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void,
  options?: UploadStorageOptions
): Promise<boolean> {
  if (!(await canUseDirectDriveUpload(options?.forMessage ? 'message' : undefined))) return false;

  let session: { uploadUrl?: string; driveId?: string };
  try {
    session = await apiFetch<{ uploadUrl?: string; driveId?: string }>('/api/files/create-upload-session', {
      method: 'POST',
      body: JSON.stringify({
        fileName: file.name,
        mimeType,
        fileSize: file.size,
        deptId: options?.deptId || undefined,
        grade: options?.grade || undefined,
        storageMode: options?.storageMode || 'both',
        forMessage: Boolean(options?.forMessage),
      }),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (/missing base64|unsupported|አልተዋቀረም|መፍጠር አልቻለም|ጊዜው አልፏል/i.test(msg)) {
      directDriveBlockedForSession = true;
    }
    return false;
  }

  const uploadUrl = typeof session?.uploadUrl === 'string' ? session.uploadUrl.trim() : '';
  if (!uploadUrl) return false;

  try {
    const driveRes = await uploadRawBinaryPutWithProgress(uploadUrl, file, mimeType, (loaded, total) => {
      const clampedLoaded = Math.min(file.size, loaded);
      onProgress?.(
        Math.min(92, Math.round((clampedLoaded / Math.max(1, total)) * 92)),
        clampedLoaded,
        file.size,
        'በGoogle Drive Resumable በመጫን ላይ...'
      );
    });

    await apiFetch('/api/files/register-drive-upload', {
      method: 'POST',
      body: JSON.stringify({
        uploadId,
        googleDriveFileId: driveRes.id,
        driveId: session.driveId || 'D1',
        originalFileName: file.name,
        mimeType,
        fileSize: file.size,
        deptId: options?.deptId || undefined,
        storageMode: options?.storageMode || 'both',
        skipTelegram: Boolean(options?.skipTelegram),
        telegramSegmented: Boolean(options?.telegramSegmented),
        forMessage: Boolean(options?.forMessage),
      }),
    });
    return true;
  } catch (err) {
    if (err instanceof DirectDriveUploadError && err.shouldFallback) {
      directDriveBlockedForSession = true;
    }
    onProgress?.(0, 0, file.size, 'በሰርቨር በኩል እንደገና በመሞከር ላይ...');
    return false;
  }
}

async function triggerTelegramRelay(uploadId: string, file: File, options?: UploadStorageOptions): Promise<string | undefined> {
  if (
    file.size > TELEGRAM_POLICY_MAX_BYTES ||
    options?.skipTelegram ||
    options?.telegramSegmented ||
    options?.storageMode === 'gdrive_temp' ||
    options?.storageMode === 'telecloud'
  ) return undefined;

  try {
    const result = await apiFetch<{ ok?: boolean; warning?: string }>('/api/files/relay', {
      method: 'POST',
      body: JSON.stringify({ uploadId, forMessage: Boolean(options?.forMessage) }),
    });
    if (result?.warning) {
      console.warn('[SENBET] Primary upload succeeded; Telegram relay warning:', result.warning);
      return result.warning;
    }
  } catch (error) {
    // Telegram is secondary storage. Never turn a successful primary upload into a failed upload.
    console.warn('[SENBET] Primary upload succeeded; Telegram relay failed:', error);
    return (error as Error)?.message || 'Telegram relay warning';
  }
  return undefined;
}

export async function uploadFileToStorage(
  file: File,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void,
  options?: UploadStorageOptions
): Promise<StoredFileUploadResult> {
  if (!file || file.size <= 0) {
    throw new Error('እባክዎ ባዶ ያልሆነ ፋይል ይምረጡ።');
  }
  const allowLargeTd = Boolean(options?.allowLargeTeledrive || options?.forcePortalFallback);
  const validationError = validateUploadFile(file, { allowLargeTeledrive: allowLargeTd });
  if (validationError) throw new Error(validationError);

  const cfg = await getUploadConfig(options?.forMessage ? 'message' : undefined).catch(() => null);
  const isWorkerRuntime = cfg?.runtime === 'cloudflare-worker';
  const effectiveChunkSize = isWorkerRuntime
    ? Math.max(256 * 1024, Math.min(SINGLE_UPLOAD_LIMIT, cfg?.workerSafeChunkBytes || 1024 * 1024))
    : SINGLE_UPLOAD_LIMIT;
  const effectiveThreshold = isWorkerRuntime ? Math.min(CHUNK_THRESHOLD, effectiveChunkSize) : CHUNK_THRESHOLD;
  const uploadId = crypto.randomUUID();
  const mimeType = file.type || 'application/octet-stream';
  const totalChunks = file.size > effectiveThreshold ? Math.ceil(file.size / effectiveChunkSize) : 1;
  const usePortalFallback = Boolean(options?.forcePortalFallback);

  try {
    onProgress?.(
      0,
      0,
      file.size,
      usePortalFallback ? 'በተለዋጭ የፖርታል/Telegram ማከማቻ በመጫን ላይ...' : 'ወደ ማከማቻ ለመጫን በማዘጋጀት ላይ...'
    );

    if (!usePortalFallback) {
      const uploadedDirectly = await tryDirectDriveUpload(file, uploadId, mimeType, onProgress, options);
      if (uploadedDirectly) {
        await triggerTelegramRelay(uploadId, file, options);
        onProgress?.(100, file.size, file.size, 'ፋይሉ ወደ Google Drive ተጭኗል።');
        return { uploadId, originalFileName: file.name, mimeType };
      }
    }

    if (file.size <= effectiveThreshold) {
      const form = new FormData();
      form.append('uploadId', uploadId);
      form.append('chunkIndex', '0');
      form.append('totalChunks', '1');
      form.append('fileSize', String(file.size));
      form.append('originalName', file.name);
      form.append('mimeType', mimeType);
      if (options?.deptId) form.append('deptId', options.deptId);
      if (options?.grade != null && options.grade !== '') form.append('grade', String(options.grade));
      if (options?.storageMode) form.append('storageMode', options.storageMode);
      if (options?.skipTelegram) form.append('skipTelegram', 'true');
      if (options?.forMessage) form.append('forMessage', '1');
      if (allowLargeTd) form.append('allowLargeTeledrive', '1');
      if (usePortalFallback) form.append('fallback', 'portal');
      form.append('file', file, file.name);

      const uploadRes = await uploadFormDataWithProgress(
        usePortalFallback ? '/api/files/upload?fallback=portal' : '/api/files/upload',
        form,
        (loaded, total) => {
          onProgress?.(
            Math.min(95, Math.round((loaded / total) * 95)),
            loaded,
            file.size,
            usePortalFallback ? 'ፋይሉን በተለዋጭ ማከማቻ በመጫን ላይ...' : 'ፋይሉን በመጫን ላይ...'
          );
        },
        options?.signal
      );
      if (uploadRes?.providerId !== 'PORTAL_KV' && uploadRes?.providerId !== 'TELEGRAM_BOT') {
        await triggerTelegramRelay(uploadId, file, options);
      }
      onProgress?.(100, file.size, file.size, 'ፋይሉ ተጭኗል።');
      return {
        uploadId,
        originalFileName: file.name,
        mimeType,
        providerId: uploadRes?.providerId ?? undefined,
      };
    } else {
      const chunkLoaded = new Array<number>(totalChunks).fill(0);
      let nextChunk = 0;
      let completedCount = 0;
      let maxBytesReported = 0;
      let aborted = false;
      // Sequential 1-by-1 chunks on Cloudflare Workers OR Google Drive resumable upload (required by Drive Content-Range order)
      const initialStorageConcurrency = isWorkerRuntime || (cfg?.driveEnabled && !usePortalFallback) ? 1 : Math.min(3, totalChunks);
      let maxStorageConcurrency = initialStorageConcurrency;

      const emitStorageChunkProgress = (chunkIdx: number, loadedForChunk: number, chunkLen: number, customStatus?: string) => {
        chunkLoaded[chunkIdx] = Math.min(chunkLen, Math.max(chunkLoaded[chunkIdx], loadedForChunk));
        const summed = Math.min(file.size, chunkLoaded.reduce((acc, v) => acc + v, 0));
        if (summed > maxBytesReported) maxBytesReported = summed;
        onProgress?.(
          Math.min(92, Math.round((maxBytesReported / file.size) * 92)),
          maxBytesReported,
          file.size,
          customStatus || `ሙሉ ፋይሉን በመጫን ላይ (${completedCount}/${totalChunks})`
        );
      };

      const storageWorkers = Array.from({ length: initialStorageConcurrency }, async (_, workerIdx) => {
        while (!aborted) {
          if (options?.signal?.aborted) {
            aborted = true;
            throw new Error('Paused');
          }
          if (workerIdx >= maxStorageConcurrency) return;
          const chunkIndex = nextChunk++;
          if (chunkIndex >= totalChunks) return;
          const start = chunkIndex * effectiveChunkSize;
          const end = Math.min(start + effectiveChunkSize, file.size);
          const chunk = file.slice(start, end, mimeType);
          const chunkSize = chunk.size;

          let lastError: unknown;
          const maxRetries = 6;
          for (let attempt = 0; attempt < maxRetries; attempt += 1) {
            if (aborted || options?.signal?.aborted) {
              throw new Error('Paused');
            }
            try {
              const form = new FormData();
              form.append('uploadId', uploadId);
              form.append('chunkIndex', String(chunkIndex));
              form.append('totalChunks', String(totalChunks));
              form.append('chunkSize', String(effectiveChunkSize));
              form.append('fileSize', String(file.size));
              form.append('originalName', file.name);
              form.append('mimeType', mimeType);
              if (options?.deptId) form.append('deptId', options.deptId);
              if (options?.grade != null && options.grade !== '') form.append('grade', String(options.grade));
              if (options?.forMessage) form.append('forMessage', '1');
              if (allowLargeTd) form.append('allowLargeTeledrive', '1');
              if (usePortalFallback) form.append('fallback', 'portal');
              form.append('file', chunk, file.name);

              await uploadFormDataWithProgress(
                usePortalFallback ? '/api/files/upload-chunk?fallback=portal' : '/api/files/upload-chunk',
                form,
                (loaded) => {
                  emitStorageChunkProgress(chunkIndex, loaded, chunkSize);
                },
                options?.signal
              );
              lastError = null;
              break;
            } catch (error) {
              lastError = error;
              chunkLoaded[chunkIndex] = 0;
              if (options?.signal?.aborted || /Paused|Cancelled|abort/i.test(String((error as Error)?.message || ''))) {
                throw error;
              }
              const retryable = isRetryableUploadError(error);
              if (retryable) {
                maxStorageConcurrency = 1;
              }
              if (!retryable || attempt >= maxRetries - 1) {
                break;
              }
              const backoffMs = Math.min(10_000, 750 * Math.pow(2, attempt)) + Math.round(Math.random() * 250);
              emitStorageChunkProgress(
                chunkIndex,
                0,
                chunkSize,
                `አገልጋዩ ተጨናንቋል — ክፍል ${chunkIndex + 1}/${totalChunks} ዳግም በመሞከር ላይ (${attempt + 1}/${maxRetries - 1})...`
              );
              await new Promise((resolve) => setTimeout(resolve, backoffMs));
            }
          }
          if (lastError) {
            aborted = true;
            throw lastError;
          }
          completedCount += 1;
          emitStorageChunkProgress(chunkIndex, chunkSize, chunkSize);
        }
      });

      await Promise.all(storageWorkers);

      onProgress?.(95, file.size, file.size, 'ሙሉ ፋይሉን በማጠናቀቅ ላይ...');
      const finRes = await apiFetch<any>(
        usePortalFallback ? '/api/files/finalize?fallback=portal' : '/api/files/finalize',
        {
          method: 'POST',
          retryOnTransient: true,
          signal: options?.signal,
          body: JSON.stringify({
            uploadId,
            deptId: options?.deptId || undefined,
            storageMode: usePortalFallback ? undefined : (options?.storageMode || 'both'),
            skipTelegram: Boolean(options?.skipTelegram),
            telegramSegmented: Boolean(options?.telegramSegmented),
            forMessage: Boolean(options?.forMessage),
            ...(usePortalFallback ? { fallback: 'portal' } : {}),
          }),
        }
      );
      if (finRes?.providerId !== 'PORTAL_KV' && finRes?.providerId !== 'TELEGRAM_BOT') {
        await triggerTelegramRelay(uploadId, file, options);
      }
      onProgress?.(100, file.size, file.size, 'ፋይሉ ተጭኗል።');
      return {
        uploadId,
        originalFileName: file.name,
        mimeType,
        providerId: finRes?.providerId ?? undefined,
      };
    }
  } catch (err) {
    if (!usePortalFallback && shouldAutoFallbackToPortal(err)) {
      onProgress?.(0, 0, file.size, 'ወደ ተለዋጭ የፖርታል/Telegram ማከማቻ በመቀየር ላይ...');
      return uploadFileToStorage(file, onProgress, {
        ...options,
        allowLargeTeledrive: true,
        storageMode: 'both',
        forcePortalFallback: true,
      });
    }
    throw err;
  }
}

export interface ParallelUploadProgress {
  percent: number;
  loadedBytes: number;
  totalBytes: number;
  completedParts: number;
  totalParts: number;
}

export async function uploadPartsToStorage<T extends { file: File }>(
  parts: T[],
  options?: {
    concurrency?: number;
    deptId?: string | null;
    grade?: string | number | null;
    storageMode?: 'both' | 'gdrive_temp' | 'telegram';
    skipTelegram?: boolean;
    onProgress?: (progress: ParallelUploadProgress) => void;
  }
): Promise<StoredFileUploadResult[]> {
  if (parts.length === 0) return [];
  const totalBytes = parts.reduce((sum, p) => sum + p.file.size, 0);
  const partLoadedBytes = new Array<number>(parts.length).fill(0);
  const results = new Array<StoredFileUploadResult>(parts.length);
  let completedParts = 0;
  let nextIdx = 0;

  const emitProgress = () => {
    const loadedBytes = partLoadedBytes.reduce((sum, b) => sum + b, 0);
    const percent = Math.min(100, Math.round((loadedBytes / Math.max(1, totalBytes)) * 100));
    options?.onProgress?.({
      percent,
      loadedBytes,
      totalBytes,
      completedParts,
      totalParts: parts.length,
    });
  };

  const workerCount = Math.min(Math.max(1, Math.min(3, options?.concurrency ?? 3)), parts.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= parts.length) return;
      const partFile = parts[idx].file;

      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const uploaded = await uploadFileToStorage(
            partFile,
            (pct, loaded) => {
              partLoadedBytes[idx] = Math.min(partFile.size, loaded ?? Math.round((pct / 100) * partFile.size));
              emitProgress();
            },
            {
              deptId: options?.deptId,
              grade: options?.grade,
              storageMode: options?.storageMode,
              skipTelegram: options?.skipTelegram,
            }
          );
          results[idx] = uploaded;
          partLoadedBytes[idx] = partFile.size;
          completedParts += 1;
          emitProgress();
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          partLoadedBytes[idx] = 0;
          emitProgress();
          if (attempt < 1) await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
      if (lastErr) throw lastErr;
    }
  });

  await Promise.all(workers);
  return results;
}

export interface SplitAwareUploadResult extends StoredFileUploadResult {
  telegramPartCount: number;
  splitWarning?: string;
}

/**
 * Keep the exact original in Google Drive. For supported large PDFs and media,
 * create valid client-side page/time segments and send only those segments to Telegram.
 * Unsupported formats remain Drive-only rather than being byte-sliced.
 */
export async function uploadOriginalAndTelegramSegments(
  file: File,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void,
  options?: UploadStorageOptions
): Promise<SplitAwareUploadResult> {
  if (!file || file.size <= 0) {
    throw new Error('እባክዎ ባዶ ያልሆነ ፋይል ይምረጡ።');
  }
  const cfg = await getUploadConfig(options?.forMessage ? 'message' : undefined);
  const provider = cfg.permanentStorageProvider || 'TELEGRAM';
  const useTeleDrive = Boolean(
    cfg.teledriveEnabled &&
      (provider === 'TELEDRIVE' ||
        (provider === 'TELEGRAM' && cfg.teledriveMtprotoConnected) ||
        (!cfg.driveEnabled && !cfg.telecloudEnabled))
  );

  // Path T: TeleDrive (Permanent storage until the uploader deletes it)
  if (useTeleDrive) {
    try {
      const stored = await uploadFileToTeleDrive(file, onProgress, {
        ...options,
        allowLargeTeledrive: true,
        storageMode: 'teledrive',
      });
      return { ...stored, telegramPartCount: 0 };
    } catch (tdErr) {
      if (!shouldAutoFallbackToPortal(tdErr)) {
        throw tdErr;
      }
      onProgress?.(0, 0, file.size, 'TeleDrive ስላልተሳካ ወደ ተለዋጭ የፖርታል/Telegram ማከማቻ በመቀየር ላይ...');
      const stored = await uploadFileToStorage(file, onProgress, {
        ...options,
        allowLargeTeledrive: true,
        storageMode: 'both',
        forcePortalFallback: true,
      });
      return { ...stored, telegramPartCount: 0 };
    }
  }

  const useTeleCloud = Boolean(
    cfg.telecloudEnabled && (provider === 'TELECLOUD' || provider === 'BOTH_REDUNDANT' || (!cfg.driveEnabled && !cfg.teledriveEnabled))
  );

  // Path A: TeleCloud Primary / TeleCloud-Only (full unsplit original up to 2 GiB, never split into <=18MB!)
  if (useTeleCloud) {
    try {
      const validationErr = validateUploadFile(file, { allowLargeTelecloud: true });
      if (validationErr) throw new Error(validationErr);

      const isRedundantWithTelegram = provider === 'BOTH_REDUNDANT' && cfg.telegramEnabled && !options?.skipTelegram;
      const stored = await uploadFileToTeleCloudDirect(
        file,
        (pct, loaded, total, status) => {
          const scaled = isRedundantWithTelegram ? Math.round(pct * 0.7) : pct;
          onProgress?.(scaled, loaded, total, status);
        },
        {
          ...options,
          storageMode: isRedundantWithTelegram ? 'both_redundant' : 'telecloud',
          skipTelegram: !isRedundantWithTelegram,
          telegramSegmented: isRedundantWithTelegram && file.size > TELEGRAM_POLICY_MAX_BYTES,
        }
      );

      if (!isRedundantWithTelegram) {
        return { ...stored, telegramPartCount: 0 };
      }

      // Secondary Telegram mirroring when BOTH_REDUNDANT is selected
      if (file.size <= TELEGRAM_POLICY_MAX_BYTES) {
        onProgress?.(85, file.size, file.size, 'ወደ Telegram Permanent Vault በማመሳሰል ላይ...');
        const relayWarn = await triggerTelegramRelay(stored.uploadId, file, {
          ...options,
          storageMode: 'both_redundant',
          skipTelegram: false,
          telegramSegmented: false,
        });
        onProgress?.(100, file.size, file.size, 'ፋይሉ በTeleCloud እና Telegram ተቀምጧል።');
        return {
          ...stored,
          telegramPartCount: relayWarn ? 0 : 1,
          ...(relayWarn ? { splitWarning: `ሙሉ ፋይሉ በTeleCloud ተቀምጧል፤ ግን Telegram ድጋፍ አልተሳካም: ${relayWarn}` } : {}),
        };
      }

      const extension = file.name.toLowerCase().split('.').pop() || '';
      const splitSupported = extension === 'pdf' || isMediaFile(file);
      if (!splitSupported) {
        onProgress?.(100, file.size, file.size, 'ሙሉ ፋይሉ በTeleCloud ተቀምጧል።');
        return {
          ...stored,
          telegramPartCount: 0,
          splitWarning: 'ሙሉ ፋይሉ በTeleCloud ተቀምጧል። ይህ ትልቅ ፋይል በገጽ/በጊዜ መከፈል ስለማይችል ወደ Telegram አልተላከም።',
        };
      }

      let prepared: Awaited<ReturnType<typeof prepareUploadParts>>;
      try {
        prepared = await prepareUploadParts(file, (status, percent) => {
          onProgress?.(70 + Math.round(percent * 0.1), file.size, file.size, status);
        });
      } catch (error) {
        onProgress?.(100, file.size, file.size, 'ሙሉ ፋይሉ በTeleCloud ተቀምጧል።');
        return {
          ...stored,
          telegramPartCount: 0,
          splitWarning: `ሙሉ ፋይሉ በTeleCloud ተቀምጧል፤ ግን ለTelegram መከፋፈል አልተቻለም: ${String((error as Error)?.message || error)}`,
        };
      }

      let uploadedParts = 0;
      for (let index = 0; index < prepared.parts.length; index += 1) {
        const part = prepared.parts[index];
        if (part.file.size <= 0 || part.file.size > MAX_PART_BYTES) {
          return {
            ...stored,
            telegramPartCount: uploadedParts,
            splitWarning: 'ሙሉ ፋይሉ በTeleCloud ተቀምጧል። አንዱ ክፍል ከ18 MB በላይ ስለሆነ Telegram ማመሳሰል ቆሟል።',
          };
        }
        const form = new FormData();
        form.append('uploadId', stored.uploadId);
        form.append('partIndex', String(index));
        form.append('totalParts', String(prepared.parts.length));
        form.append('partFilename', part.partFilename);
        form.append('partLabel', part.partLabel || part.partFilename);
        form.append('mimeType', part.file.type || 'application/octet-stream');
        if (options?.forMessage) form.append('forMessage', '1');
        form.append('file', part.file, part.partFilename);

        try {
          await uploadFormDataWithProgress('/api/files/upload-telegram-part', form, () => {
            const pct = 80 + Math.round(((index + 1) / prepared.parts.length) * 20);
            onProgress?.(pct, file.size, file.size, `Telegram ክፍል ${index + 1}/${prepared.parts.length} በመላክ ላይ...`);
          });
          uploadedParts += 1;
        } catch (error) {
          return {
            ...stored,
            telegramPartCount: uploadedParts,
            splitWarning: `ሙሉ ፋይሉ በTeleCloud ተቀምጧል። Telegram ከ${prepared.parts.length} ውስጥ ${uploadedParts} ከላከ በኋላ ቆሟል: ${String((error as Error)?.message || error)}`,
          };
        }
      }
      onProgress?.(100, file.size, file.size, `ሙሉ ፋይሉ በTeleCloud እና ${uploadedParts} ክፍሎች በTelegram ተቀምጠዋል።`);
      return { ...stored, telegramPartCount: uploadedParts };
    } catch (tcErr) {
      if (!shouldAutoFallbackToPortal(tcErr)) {
        throw tcErr;
      }
      onProgress?.(0, 0, file.size, 'ወደ ተለዋጭ የፖርታል/Telegram ማከማቻ በመቀየር ላይ...');
      const stored = await uploadFileToStorage(file, onProgress, {
        ...options,
        allowLargeTeledrive: true,
        storageMode: 'both',
        forcePortalFallback: true,
      });
      return { ...stored, telegramPartCount: 0 };
    }
  }

  // Path B: Default Google Drive / Portal Storage + Optional Telegram Vault
  if (!cfg.driveEnabled || file.size <= TELEGRAM_POLICY_MAX_BYTES) {
    const stored = await uploadFileToStorage(file, onProgress, {
      ...options,
      storageMode: cfg.driveEnabled ? 'gdrive_perm' : 'both',
    });
    return { ...stored, telegramPartCount: 0 };
  }

  const extension = file.name.toLowerCase().split('.').pop() || '';
  const splitSupported = extension === 'pdf' || isMediaFile(file);
  if (!splitSupported || !cfg.telegramEnabled) {
    const stored = await uploadFileToStorage(file, onProgress, {
      ...options,
      storageMode: 'gdrive_perm',
      skipTelegram: true,
      telegramSegmented: true,
    });
    return {
      ...stored,
      telegramPartCount: 0,
    };
  }

  let prepared: Awaited<ReturnType<typeof prepareUploadParts>>;
  try {
    prepared = await prepareUploadParts(file, (status, percent) => {
      onProgress?.(
        Math.min(25, Math.round(percent * 0.25)),
        Math.round(file.size * percent / 100),
        file.size,
        status
      );
    });
  } catch (error) {
    const stored = await uploadFileToStorage(file, onProgress, {
      ...options,
      storageMode: 'gdrive_perm',
      skipTelegram: true,
      telegramSegmented: true,
    });
    return {
      ...stored,
      telegramPartCount: 0,
      splitWarning: `Original saved in Google Drive, but safe splitting was not possible: ${String((error as Error)?.message || error)}`,
    };
  }

  if (prepared.parts.length < 1 || prepared.parts.length > 64) {
    const stored = await uploadFileToStorage(file, onProgress, {
      ...options,
      storageMode: 'gdrive_perm',
      skipTelegram: true,
      telegramSegmented: true,
    });
    return {
      ...stored,
      telegramPartCount: 0,
      splitWarning: 'Original saved in Google Drive. No valid set of Telegram-sized segments could be produced.',
    };
  }

  // Register the original in Drive first; Telegram is strictly secondary.
  const stored = await uploadFileToStorage(file, onProgress, {
    ...options,
    storageMode: 'gdrive_perm',
    skipTelegram: true,
    telegramSegmented: true,
  });

  let uploadedParts = 0;
  for (let index = 0; index < prepared.parts.length; index += 1) {
    const part = prepared.parts[index];
    if (part.file.size <= 0 || part.file.size > MAX_PART_BYTES) {
      return {
        ...stored,
        telegramPartCount: uploadedParts,
        splitWarning: 'Original saved in Google Drive. A generated segment exceeded the safe Telegram size, so Telegram splitting stopped.',
      };
    }

    const form = new FormData();
    form.append('uploadId', stored.uploadId);
    form.append('partIndex', String(index));
    form.append('totalParts', String(prepared.parts.length));
    form.append('partFilename', part.partFilename);
    form.append('partLabel', part.partLabel || part.partFilename);
    form.append('mimeType', part.file.type || 'application/octet-stream');
    if (options?.forMessage) form.append('forMessage', '1');
    form.append('file', part.file, part.partFilename);

    try {
      await uploadFormDataWithProgress('/api/files/upload-telegram-part', form, () => {
        const pct = 25 + Math.round(((index + 1) / prepared.parts.length) * 75);
        onProgress?.(pct, Math.round(file.size * pct / 100), file.size, `Telegram ክፍል ${index + 1}/${prepared.parts.length} በመላክ ላይ...`);
      });
      uploadedParts += 1;
    } catch (error) {
      return {
        ...stored,
        telegramPartCount: uploadedParts,
        splitWarning: `Original saved in Google Drive. Telegram stopped after ${uploadedParts} of ${prepared.parts.length} parts: ${String((error as Error)?.message || error)}`,
      };
    }
  }

  onProgress?.(100, file.size, file.size, `Original saved in Drive; ${uploadedParts} valid Telegram segments uploaded.`);
  return { ...stored, telegramPartCount: uploadedParts };
}

export interface HybridVideoUploadProgress {
  percent: number;
  loadedBytes: number;
  totalBytes: number;
  status: string;
}

export async function uploadMediaHybridToStorage(
  file: File,
  onProgress?: (progress: HybridVideoUploadProgress) => void,
  options?: UploadStorageOptions
): Promise<StoredFileUploadResult> {
  return uploadFileToStorage(
    file,
    (percent, loadedBytes = 0, totalBytes = file.size, status = 'በመጫን ላይ...') => {
      onProgress?.({
        percent,
        loadedBytes,
        totalBytes,
        status,
      });
    },
    options
  );
}

export const uploadVideoHybridToStorage = uploadMediaHybridToStorage;

// ---------------- TeleCloud Config & Diagnostics APIs ----------------
export async function fetchTeleCloudConfig(): Promise<TeleCloudConfig> {
  const res = await apiFetch<{ config: TeleCloudConfig }>('/api/admin/telecloud-config');
  return res.config;
}

export async function saveTeleCloudConfig(payload: {
  enabled: boolean;
  endpointUrl: string;
  region: string;
  bucketName: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  keyPrefix?: string;
  permanentStorageProvider?: PermanentStorageProvider;
}): Promise<{ ok: boolean; config: TeleCloudConfig; settings?: SystemSettings }> {
  const res = await apiFetch<{ ok: boolean; config: TeleCloudConfig; settings?: SystemSettings }>(
    '/api/admin/telecloud-config',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  invalidateUploadConfigCache();
  return res;
}

export async function testTeleCloudConnection(payload: {
  endpointUrl?: string;
  region?: string;
  bucketName?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  keyPrefix?: string;
}): Promise<TeleCloudDiagnostics & { checkedAt?: string }> {
  return apiFetch<TeleCloudDiagnostics & { checkedAt?: string }>('/api/admin/telecloud-config/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function clearTeleCloudConfig(): Promise<{ ok: boolean; config: TeleCloudConfig; settings?: SystemSettings }> {
  const res = await apiFetch<{ ok: boolean; config: TeleCloudConfig; settings?: SystemSettings }>(
    '/api/admin/telecloud-config',
    { method: 'DELETE' }
  );
  invalidateUploadConfigCache();
  return res;
}

// ---------------- TeleDrive Config & Diagnostics APIs ----------------
export async function fetchTeleDriveConfig(): Promise<TeleDriveConfig> {
  const res = await apiFetch<{ config: TeleDriveConfig }>('/api/admin/teledrive-config');
  return res.config;
}

export async function saveTeleDriveConfig(payload: {
  enabled: boolean;
  edition?: TeleDriveEdition;
  endpointUrl?: string;
  apiToken?: string;
  botToken?: string;
  channelId?: string;
  apiId?: string;
  apiHash?: string;
  phoneNumber?: string;
  permanentStorageProvider?: PermanentStorageProvider;
}): Promise<{ ok: boolean; config: TeleDriveConfig; settings?: SystemSettings }> {
  const res = await apiFetch<{ ok: boolean; config: TeleDriveConfig; settings?: SystemSettings }>(
    '/api/admin/teledrive-config',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  invalidateUploadConfigCache();
  return res;
}

export async function sendTeleDriveLoginCode(payload: {
  apiId: string;
  apiHash: string;
  phoneNumber: string;
  channelId?: string;
}): Promise<TeleDriveAuthSendCodeResult> {
  return apiFetch<TeleDriveAuthSendCodeResult>('/api/admin/teledrive/auth/send-code', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function verifyTeleDriveLoginCode(payload: {
  authSessionId: string;
  phoneCode: string;
  password?: string;
  channelId?: string;
}): Promise<TeleDriveAuthVerifyResult> {
  const res = await apiFetch<TeleDriveAuthVerifyResult>('/api/admin/teledrive/auth/verify-code', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (res?.ok) {
    invalidateUploadConfigCache();
  }
  return res;
}

export async function rotateTeleDriveBearerToken(): Promise<{
  ok: boolean;
  generatedApiToken: string;
  endpointUrl: string;
  config: TeleDriveConfig;
}> {
  const res = await apiFetch<{
    ok: boolean;
    generatedApiToken: string;
    endpointUrl: string;
    config: TeleDriveConfig;
  }>('/api/admin/teledrive/token/rotate', { method: 'POST' });
  invalidateUploadConfigCache();
  return res;
}

export async function testTeleDriveConnection(payload: {
  edition?: TeleDriveEdition;
  endpointUrl?: string;
  apiToken?: string;
  botToken?: string;
  channelId?: string;
}): Promise<TeleDriveDiagnostics & { checkedAt?: string }> {
  return apiFetch<TeleDriveDiagnostics & { checkedAt?: string }>('/api/admin/teledrive-config/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function clearTeleDriveConfig(): Promise<{ ok: boolean; config: TeleDriveConfig; settings?: SystemSettings }> {
  const res = await apiFetch<{ ok: boolean; config: TeleDriveConfig; settings?: SystemSettings }>(
    '/api/admin/teledrive-config',
    { method: 'DELETE' }
  );
  invalidateUploadConfigCache();
  return res;
}

export async function getTeleDrivePublicStatus(): Promise<TeleDrivePublicStatus> {
  return apiFetch<TeleDrivePublicStatus>('/api/teledrive/status');
}

export async function checkDedupHashes(hashes: string[]): Promise<
  Record<
    string,
    {
      teledriveFileId?: string | null;
      remoteChannelId?: string | null;
      remoteMsgId?: number | null;
      previewMsgId?: number | null;
      providerEdition?: TeleDriveEdition;
    }
  >
> {
  if (!hashes.length) return {};
  const res = await apiFetch<{ matches?: Record<string, any> }>('/api/files/dedup-check', {
    method: 'POST',
    body: JSON.stringify({ hashes }),
  });
  return res?.matches || {};
}

export async function registerDirectTeleDriveUpload(
  ref: RemoteUploadRef & { deptId?: string | null; grade?: string | number | null; forMessage?: boolean }
): Promise<StoredFileUploadResult & RemoteUploadRef> {
  return apiFetch('/api/files/teledrive/register-direct', {
    method: 'POST',
    body: JSON.stringify({
      uploadId: ref.uploadId,
      originalFileName: ref.originalFileName,
      mimeType: ref.mimeType,
      fileSize: ref.fileSize,
      teledriveFileId: ref.teledriveFileId,
      remoteChannelId: ref.remoteChannelId,
      remoteMsgId: ref.remoteMsgId,
      previewMsgId: ref.previewMsgId,
      sha256Hash: ref.sha256Hash,
      deptId: ref.deptId || undefined,
      grade: ref.grade ?? undefined,
      forMessage: Boolean(ref.forMessage),
    }),
  });
}

export async function commitResourcesBatch(payload: {
  title?: string;
  description?: string;
  targetDivision?: string;
  targetGrade?: string | number | null;
  groupId?: string | null;
  items: Array<{
    uploadId?: string;
    title?: string;
    description?: string;
    originalFileName?: string;
    fileName?: string;
    mimeType?: string;
    fileSize?: number;
    teledriveFileId?: string | null;
    remoteChannelId?: string | null;
    remoteMsgId?: number | null;
    previewMsgId?: number | null;
    sha256Hash?: string | null;
    providerId?: string | null;
    providerEdition?: TeleDriveEdition | null;
    partLabel?: string | null;
  }>;
}): Promise<{ ok: boolean; resources: EducationalResource[]; count: number }> {
  return apiFetch<{ ok: boolean; resources: EducationalResource[]; count: number }>('/api/resources/batch', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function commitMaterialsBatch(payload: {
  title?: string;
  description?: string;
  department?: string;
  deptId?: string;
  groupId?: string | null;
  items: Array<{
    uploadId?: string;
    title?: string;
    description?: string;
    originalFileName?: string;
    fileName?: string;
    mimeType?: string;
    fileSize?: number;
    teledriveFileId?: string | null;
    remoteChannelId?: string | null;
    remoteMsgId?: number | null;
    previewMsgId?: number | null;
    sha256Hash?: string | null;
    providerId?: string | null;
    providerEdition?: TeleDriveEdition | null;
    partLabel?: string | null;
  }>;
}): Promise<{ ok: boolean; materials: DepartmentMaterial[]; count: number }> {
  return apiFetch<{ ok: boolean; materials: DepartmentMaterial[]; count: number }>('/api/materials/batch', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// ---------------- Dynamic Registry Reorder APIs ----------------
export async function reorderTiDbShards(shardIds: string[]): Promise<InfrastructureSnapshot & { ok: boolean }> {
  return apiFetch<InfrastructureSnapshot & { ok: boolean }>('/api/admin/tidb-shards/reorder', {
    method: 'PATCH',
    body: JSON.stringify({ shardIds, orderedIds: shardIds }),
  });
}

export async function reorderDriveAccounts(
  orderedDriveIds: string[]
): Promise<InfrastructureSnapshot & { ok: boolean }> {
  const res = await apiFetch<InfrastructureSnapshot & { ok: boolean }>('/api/admin/drive-accounts/reorder', {
    method: 'PATCH',
    body: JSON.stringify({ orderedDriveIds, orderedIds: orderedDriveIds }),
  });
  invalidateUploadConfigCache();
  return res;
}

// ---------------- Unified Messaging & Orders APIs ----------------
export async function fetchMessagingRecipients(q?: string): Promise<{
  recipients: DirectoryRecipient[];
  restrictedToStaff: boolean;
  canMessageHead?: boolean;
  canMessageMembers?: boolean;
}> {
  const qs = q && q.trim() ? `?q=${encodeURIComponent(q.trim())}` : '';
  return apiFetch(`/api/messaging/recipients${qs}`);
}

export async function sendDirectMessage(payload: {
  msgKind: MessageKind;
  targetMode: MessageTargetMode;
  targetValue?: string | null;
  recipientIds?: Array<number | string>;
  title: string;
  body: string;
  attachmentMaterialId?: number | null;
  uploadId?: string | null;
  originalFileName?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
}): Promise<{ message: DirectMessageRecord }> {
  return apiFetch<{ message: DirectMessageRecord }>('/api/messages', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function fetchMessageInbox(params?: {
  limit?: number;
  offset?: number;
  kind?: 'ALL' | MessageKind;
  peek?: boolean;
}): Promise<{ messages: DirectMessageRecord[]; unreadCount: number; total: number }> {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  if (params?.kind && params.kind !== 'ALL') sp.set('kind', params.kind);
  if (params?.peek) sp.set('peek', '1');
  const qs = sp.toString();
  return apiFetch(`/api/messages/inbox${qs ? `?${qs}` : ''}`);
}

export async function fetchSentMessages(params?: {
  limit?: number;
  offset?: number;
}): Promise<{ messages: DirectMessageRecord[]; total: number }> {
  const sp = new URLSearchParams();
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.offset) sp.set('offset', String(params.offset));
  const qs = sp.toString();
  return apiFetch(`/api/messages/sent${qs ? `?${qs}` : ''}`);
}

export async function acknowledgeMessage(
  id: string | number,
  action: 'READ' | 'ACKNOWLEDGED'
): Promise<{
  ok: boolean;
  messageId: string;
  deliveryStatus: DeliveryStatus;
  readAt?: string | null;
  acknowledgedAt?: string | null;
}> {
  return apiFetch(`/api/messages/${encodeURIComponent(String(id))}/ack`, {
    method: 'PATCH',
    body: JSON.stringify({ action }),
  });
}

export async function softDeleteMessage(
  id: string | number
): Promise<{ ok: boolean; softDeleted: boolean }> {
  return apiFetch(`/api/messages/${encodeURIComponent(String(id))}`, {
    method: 'DELETE',
  });
}
