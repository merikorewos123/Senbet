import type { SystemSettings } from '../types';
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

export async function apiFetch<T = any>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  const method = String(options.method || 'GET').toUpperCase();
  const canRetryGet = method === 'GET' || method === 'HEAD';
  const maxAttempts = canRetryGet ? 2 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetch(url, {
      ...options,
      headers,
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = await res.text().catch(() => '');
    const trimmedText = rawText.replace(/^\uFEFF/, '').trim();
    const looksHtml =
      contentType.includes('text/html') ||
      /^<!doctype\s+html/i.test(trimmedText) ||
      /^<html[\s>]/i.test(trimmedText);

    if (
      canRetryGet &&
      attempt < maxAttempts - 1 &&
      (res.status === 502 || res.status === 503 || res.status === 504 || (res.ok && looksHtml))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 450));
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
      if (data && typeof data.error === 'string' && data.error.trim()) {
        const traceSuffix = data.traceId ? ` [Trace: ${data.traceId}]` : '';
        throw new Error(`${data.error}${traceSuffix}`);
      }
      if (res.status === 413) {
        throw new Error('የፋይሉ መጠን ለፋይሉ አይነት ከተፈቀደው ገደብ በልጧል።');
      }
      if (res.status === 502 || res.status === 504) {
        throw new Error('የአገልጋይ ግንኙነት ጊዜው አልፏል ወይም ተቋርጧል። እባክዎ እንደገና ይሞክሩ።');
      }
      throw new Error(`የአገልጋይ ስህተት (HTTP ${res.status}) ተከስቷል።`);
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

export type FileEntityKind = 'resource' | 'material' | 'report';

export function getEntityDownloadUrl(
  kind: FileEntityKind,
  id: number,
  fileUrl?: string | null,
  fileName?: string | null
): string {
  if (id > 0) {
    return `/api/files/download?kind=${encodeURIComponent(kind)}&id=${id}`;
  }
  return fileUrl ? getFileDownloadUrl(fileUrl, fileName || undefined) : '#';
}

export function getEntityPreviewUrl(
  kind: FileEntityKind | undefined,
  id: number | undefined,
  fileUrl: string
): string {
  if (kind && id && id > 0) {
    return `/api/files/preview?kind=${encodeURIComponent(kind)}&id=${id}`;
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
}

export const SINGLE_UPLOAD_LIMIT = 18_874_368; // 18 MiB
export const CHUNK_THRESHOLD = SINGLE_UPLOAD_LIMIT;
export const DOC_LIMIT_BYTES = 70 * 1024 * 1024; // 70 MB
export const MEDIA_LIMIT_BYTES = 250 * 1024 * 1024;
const TELEGRAM_POLICY_MAX_BYTES = 20 * 1024 * 1024; // 250 MB

export const FILE_LIMITS = {
  pdf: DOC_LIMIT_BYTES,
  doc: DOC_LIMIT_BYTES,
  audio: MEDIA_LIMIT_BYTES,
  video: MEDIA_LIMIT_BYTES,
} as const;

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi']);
const DOC_EXTENSIONS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'rtf', 'odt', 'ods', 'odp', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
const BLOCKED_EXTENSIONS = new Set(['html', 'htm', 'js', 'mjs', 'cjs', 'exe', 'msi', 'bat', 'cmd', 'sh', 'php', 'jsp', 'asp', 'aspx', 'dll', 'so']);

export function validateUploadFile(file: File): string | null {
  const extension = file.name.toLowerCase().split('.').pop() || '';
  if (BLOCKED_EXTENSIONS.has(extension)) {
    return 'ይህ የፋይል አይነት ለደህንነት ሲባል አይፈቀድም።';
  }
  const kind =
    extension === 'pdf' || file.type === 'application/pdf'
      ? 'pdf'
      : AUDIO_EXTENSIONS.has(extension) || file.type.startsWith('audio/')
      ? 'audio'
      : VIDEO_EXTENSIONS.has(extension) || file.type.startsWith('video/')
      ? 'video'
      : DOC_EXTENSIONS.has(extension) || file.type.startsWith('image/') || file.type.startsWith('text/')
      ? 'doc'
      : null;

  if (!kind) {
    return 'የተፈቀዱ የፋይል አይነቶች PDF፣ Word/Excel/PPT፣ ምስሎች እና የድምጽ/ቪዲዮ ፋይሎች ብቻ ናቸው።';
  }
  const limit = FILE_LIMITS[kind];
  if (file.size > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    return kind === 'pdf' || kind === 'doc'
      ? `ሰነዶች እና PDF እስከ ${mb} MB ብቻ ናቸው።`
      : `የድምጽና ቪዲዮ ፋይሎች እስከ ${mb} MB ብቻ ናቸው።`;
  }
  return null;
}

function uploadFormDataWithProgress(
  url: string,
  form: FormData,
  onProgress: (loaded: number, total: number) => void
): Promise<any> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    const token = getStoredToken();
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(event.loaded, event.total);
      }
    };
    xhr.onerror = () => reject(new Error('የኔትወርክ ግንኙነት ተቋርጧል። እባክዎ እንደገና ይሞክሩ።'));
    xhr.ontimeout = () => reject(new Error('የፋይል መጫኛ ጊዜው አልፏል።'));
    xhr.onload = () => {
      const trimmed = (xhr.responseText || '').replace(/^\uFEFF/, '').trim();
      let data: any = null;
      try {
        data = trimmed ? JSON.parse(trimmed) : null;
      } catch {
        data = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (typeof data?.error === 'string' && data.error.trim()) {
          reject(new Error(data.error));
        } else if (xhr.status === 413) {
          reject(new Error('የፋይሉ መጠን ለፋይሉ አይነት ከተፈቀደው ገደብ በልጧል።'));
        } else if (xhr.status === 502 || xhr.status === 504) {
          reject(new Error('የማከማቻ አገልግሎት ጊዜው አልፏል ወይም ምላሽ አልሰጠም። እባክዎ እንደገና ይሞክሩ።'));
        } else {
          reject(new Error('የአገልጋይ ስህተት (HTTP ' + xhr.status + ') ተከስቷል።'));
        }
        return;
      }
      if (!data || typeof data !== 'object') {
        reject(new Error('የአገልጋዩ ምላሽ በትክክል አልተነበበም። እባክዎ እንደገና ይሞክሩ።'));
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

interface UploadServerConfig {
  enabled: boolean;
  directUpload: boolean;
  telegramEnabled: boolean;
  serverMediaSplit: boolean;
}

let cachedUploadConfig: { token: string; promise: Promise<UploadServerConfig> } | null = null;
let directDriveBlockedForSession = false;

export function invalidateUploadConfigCache() {
  cachedUploadConfig = null;
}

async function getUploadConfig(): Promise<UploadServerConfig> {
  const token = getStoredToken() || '';
  if (!cachedUploadConfig || cachedUploadConfig.token !== token) {
    cachedUploadConfig = {
      token,
      promise: apiFetch<{
        enabled?: boolean;
        directUpload?: boolean;
        telegramEnabled?: boolean;
        serverMediaSplit?: boolean;
      }>('/api/files/upload-config')
        .then((res) => ({
          enabled: Boolean(res?.enabled),
          directUpload: res?.directUpload ?? Boolean(res?.enabled),
          telegramEnabled: Boolean(res?.telegramEnabled),
          serverMediaSplit: Boolean(res?.serverMediaSplit),
        }))
        .catch(() => ({
          enabled: false,
          directUpload: false,
          telegramEnabled: false,
          serverMediaSplit: false,
        })),
    };
  }
  return cachedUploadConfig.promise;
}

async function canUseDirectDriveUpload(): Promise<boolean> {
  if (directDriveBlockedForSession) return false;
  const cfg = await getUploadConfig();
  return Boolean(cfg.enabled && cfg.directUpload !== false);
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
  storageMode?: 'both' | 'gdrive_temp' | 'gdrive_perm' | 'telegram';
  skipTelegram?: boolean;
  telegramSegmented?: boolean;
}

async function tryDirectDriveUpload(
  file: File,
  uploadId: string,
  mimeType: string,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void,
  options?: UploadStorageOptions
): Promise<boolean> {
  if (!(await canUseDirectDriveUpload())) return false;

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

async function triggerTelegramRelay(uploadId: string, file: File, options?: UploadStorageOptions): Promise<void> {
  if (
    file.size > TELEGRAM_POLICY_MAX_BYTES ||
    options?.skipTelegram ||
    options?.telegramSegmented ||
    options?.storageMode === 'gdrive_temp'
  ) return;

  try {
    const result = await apiFetch<{ ok?: boolean; warning?: string }>('/api/files/relay', {
      method: 'POST',
      body: JSON.stringify({ uploadId }),
    });
    if (result?.warning) {
      console.warn('[SENBET] Drive upload succeeded; Telegram relay warning:', result.warning);
    }
  } catch (error) {
    // Telegram is secondary storage. Never turn a successful Drive upload into a failed upload.
    console.warn('[SENBET] Drive upload succeeded; Telegram relay failed:', error);
  }
}

export async function uploadFileToStorage(
  file: File,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void,
  options?: UploadStorageOptions
): Promise<StoredFileUploadResult> {
  if (!file || file.size <= 0) {
    throw new Error('እባክዎ ባዶ ያልሆነ ፋይል ይምረጡ።');
  }
  const validationError = validateUploadFile(file);
  if (validationError) throw new Error(validationError);

  const uploadId = crypto.randomUUID();
  const mimeType = file.type || 'application/octet-stream';
  const totalChunks = file.size > CHUNK_THRESHOLD ? Math.ceil(file.size / SINGLE_UPLOAD_LIMIT) : 1;
  onProgress?.(0, 0, file.size, 'ወደ Google Drive ለመጫን በማዘጋጀት ላይ...');

  const uploadedDirectly = await tryDirectDriveUpload(file, uploadId, mimeType, onProgress, options);
  if (uploadedDirectly) {
    await triggerTelegramRelay(uploadId, file, options);
    onProgress?.(100, file.size, file.size, 'ፋይሉ ወደ Google Drive ተጭኗል።');
    return { uploadId, originalFileName: file.name, mimeType };
  }

  if (file.size <= CHUNK_THRESHOLD) {
    const form = new FormData();
    form.append('uploadId', uploadId);
    form.append('chunkIndex', '0');
    form.append('totalChunks', '1');
    form.append('fileSize', String(file.size));
    form.append('originalName', file.name);
    form.append('mimeType', mimeType);
    if (options?.deptId) form.append('deptId', options.deptId);
    if (options?.storageMode) form.append('storageMode', options.storageMode);
    if (options?.skipTelegram) form.append('skipTelegram', 'true');
    form.append('file', file, file.name);

    await uploadFormDataWithProgress('/api/files/upload', form, (loaded, total) => {
      onProgress?.(Math.min(95, Math.round((loaded / total) * 95)), loaded, file.size, 'ሙሉ ፋይሉን ወደ Google Drive በመጫን ላይ...');
    });
    await triggerTelegramRelay(uploadId, file, options);
    onProgress?.(100, file.size, file.size, 'ፋይሉ ወደ Google Drive ተጭኗል።');
  } else {
    let completedBytes = 0;
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const start = chunkIndex * SINGLE_UPLOAD_LIMIT;
      const end = Math.min(start + SINGLE_UPLOAD_LIMIT, file.size);
      const chunk = file.slice(start, end, mimeType);
      const chunkSize = chunk.size;
      const form = new FormData();
      form.append('uploadId', uploadId);
      form.append('chunkIndex', String(chunkIndex));
      form.append('totalChunks', String(totalChunks));
      form.append('fileSize', String(file.size));
      form.append('originalName', file.name);
      form.append('mimeType', mimeType);
      if (options?.deptId) form.append('deptId', options.deptId);
      form.append('file', chunk, file.name);

      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await uploadFormDataWithProgress('/api/files/upload-chunk', form, (loaded) => {
            const transferred = Math.min(file.size, completedBytes + Math.min(chunkSize, loaded));
            onProgress?.(
              Math.min(92, Math.round((transferred / file.size) * 92)),
              transferred,
              file.size,
              `ሙሉ ፋይሉን ወደ Google Drive በመጫን ላይ (${chunkIndex + 1}/${totalChunks})`
            );
          });
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
        }
      }
      if (lastError) throw lastError;
      completedBytes = end;
      onProgress?.(
        Math.min(92, Math.round((completedBytes / file.size) * 92)),
        completedBytes,
        file.size,
        `ወደ Google Drive ተልኳል (${chunkIndex + 1}/${totalChunks})`
      );
    }

    onProgress?.(95, file.size, file.size, 'ሙሉ ፋይሉን በGoogle Drive ላይ በማጠናቀቅ ላይ...');
    await apiFetch('/api/files/finalize', {
      method: 'POST',
      body: JSON.stringify({ uploadId, deptId: options?.deptId || undefined, storageMode: options?.storageMode || 'both', skipTelegram: Boolean(options?.skipTelegram), telegramSegmented: Boolean(options?.telegramSegmented) }),
    });
    await triggerTelegramRelay(uploadId, file, options);
    onProgress?.(100, file.size, file.size, 'ፋይሉ ወደ Google Drive ተጭኗል።');
  }

  return { uploadId, originalFileName: file.name, mimeType };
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
  if (file.size <= TELEGRAM_POLICY_MAX_BYTES) {
    const stored = await uploadFileToStorage(file, onProgress, { ...options, storageMode: 'gdrive_perm' });
    return { ...stored, telegramPartCount: 0 };
  }

  const extension = file.name.toLowerCase().split('.').pop() || '';
  const splitSupported = extension === 'pdf' || isMediaFile(file);
  const cfg = await getUploadConfig();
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
      splitWarning: !splitSupported
        ? 'Original saved in Google Drive. This large format is not currently split safely, so Telegram mirroring was skipped.'
        : 'Original saved in Google Drive. Telegram storage is not configured, so no Telegram parts were created.',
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
