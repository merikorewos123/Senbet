import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import dotenv from 'dotenv';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { PDFDocument } from 'pdf-lib';
import { connect as connectTiDb } from '@tidbcloud/serverless';
import {
  TELEDRIVE_MAX_FILE_BYTES,
  TELEDRIVE_TG_PART_BYTES,
  TELEDRIVE_HTTP_CHUNK_BYTES,
  TELEDRIVE_BIG_FILE_THRESHOLD,
  randomTelegramFileIdString,
  parseMtprotoFileRef,
  mtprotoSendLoginCode,
  mtprotoVerifyLoginCode,
  mtprotoGetStatus,
  mtprotoSaveFileChunkParts,
  mtprotoCompleteFileUpload,
  mtprotoUploadSingleBuffer,
  mtprotoDeleteMessage,
  mtprotoOpenDownloadStream,
  isMtprotoAuthError,
  validateMtprotoSessionString,
} from './teledriveMtproto.js';

const invalidMtprotoSessionReasons = new Map<string, { reason: string; expiresAt: number }>();
function mtprotoSessionTag(sessionString: string): string {
  const s = String(sessionString || '').trim();
  if (!s) return '';
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 24);
}
function checkServerMtprotoSession(sessionString: string): { invalid: boolean; reason: string } {
  const structural = validateMtprotoSessionString(sessionString);
  if (!structural.ok) {
    return { invalid: true, reason: String(structural.error?.message || 'AUTH_KEY_UNREGISTERED') };
  }
  const tag = mtprotoSessionTag(sessionString);
  const entry = tag ? invalidMtprotoSessionReasons.get(tag) : undefined;
  if (entry && entry.expiresAt > Date.now()) {
    return { invalid: true, reason: entry.reason };
  }
  if (tag && entry) invalidMtprotoSessionReasons.delete(tag);
  return { invalid: false, reason: '' };
}
function markServerMtprotoSessionInvalid(sessionString: string, reason: string) {
  const tag = mtprotoSessionTag(sessionString);
  if (tag) invalidMtprotoSessionReasons.set(tag, { reason, expiresAt: Date.now() + 300_000 });
}
function clearServerMtprotoSessionInvalid(sessionString: string) {
  const tag = mtprotoSessionTag(sessionString);
  if (tag) invalidMtprotoSessionReasons.delete(tag);
}

const execFileAsync = promisify(execFile);

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const isProd = process.env.NODE_ENV === 'production';

// ---------- Helpers ----------
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const ALL_ROLES = ['admin', 'head', 'deputy', 'secretary', 'dept_head', 'dept_member', 'teacher', 'timihirt_teacher', 'mezmur_teacher', 'accountant', 'student'] as const;
const UPLOADER_ROLES = ['admin', 'head', 'deputy', 'secretary', 'teacher', 'timihirt_teacher', 'mezmur_teacher', 'dept_head', 'accountant'] as const;
const ADMIN_STAFF_ROLES = ['admin', 'head', 'deputy', 'secretary'] as const;
const TEACHER_ROLES = ['teacher', 'timihirt_teacher', 'mezmur_teacher'] as const;
const isTeacherRole = (role: unknown): boolean => TEACHER_ROLES.includes(String(role || '') as any);
const isAdminRole = (role: unknown): boolean => ADMIN_STAFF_ROLES.includes(String(role || '') as any);
const isUserActive = (u: any): boolean => Boolean(u && u.is_active !== false && u.status !== 'DISABLED');
const hasMemberAdminAttendanceAccess = (u: any): boolean =>
  Boolean(u && isUserActive(u) && (isAdminRole(u.role) || u.member_admin_attendance_access === true));
const normalizeRbacDepartment = (raw: unknown, role?: unknown): 'timihirt' | 'mezmur' | 'member_admin' | 'all' | null => {
  if (isAdminRole(role)) return 'all';
  if (role === 'timihirt_teacher') return 'timihirt';
  if (role === 'mezmur_teacher') return 'mezmur';
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'timihirt' || v === 'education') return 'timihirt';
  if (v === 'mezmur' || v === 'choir') return 'mezmur';
  if (v === 'member_admin') return 'member_admin';
  if (v === 'all' && isAdminRole(role)) return 'all';
  if (role === 'teacher') return 'timihirt';
  return null;
};
const parseRecordDepartment = (raw: unknown): 'timihirt' | 'mezmur' | 'member_admin' | null => {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'timihirt' || v === 'education') return 'timihirt';
  if (v === 'mezmur' || v === 'choir') return 'mezmur';
  if (v === 'member_admin') return 'member_admin';
  return null;
};
const getUserClassId = (u: any): string | null => {
  if (!u) return null;
  const raw = u.assigned_class_id != null && String(u.assigned_class_id).trim() !== ''
    ? String(u.assigned_class_id).trim()
    : u.assignedGrade != null && Number(u.assignedGrade) > 0
    ? String(u.assignedGrade)
    : '';
  return raw || null;
};
const getRecordClassId = (r: any): string => {
  if (!r) return '';
  const raw = r.class_id != null && String(r.class_id).trim() !== ''
    ? String(r.class_id).trim()
    : r.grade != null && Number(r.grade) > 0
    ? String(r.grade)
    : '';
  return raw;
};
const getRecordOwnerId = (r: any): number => Number(r?.created_by ?? r?.recordedBy ?? 0);
const getRecordDepartment = (r: any): 'timihirt' | 'mezmur' | 'member_admin' => {
  const direct = parseRecordDepartment(r?.department);
  if (direct) return direct;
  const ownerId = getRecordOwnerId(r);
  if (ownerId && typeof store !== 'undefined' && store?.users) {
    const owner = store.users.get(ownerId);
    const ownerDept = owner ? normalizeRbacDepartment(owner.department, owner.role) : null;
    if (ownerDept === 'mezmur') return 'mezmur';
    if (ownerDept === 'member_admin') return 'member_admin';
  }
  return 'timihirt';
};
const canTeacherAccessRecord = (actor: any, record: any): boolean => {
  if (!isTeacherRole(actor?.role)) return false;
  const actorDept = normalizeRbacDepartment(actor.department, actor.role);
  const actorClassId = getUserClassId(actor);
  if (!actorDept || !actorClassId) return false;
  return (
    getRecordDepartment(record) === actorDept &&
    getRecordClassId(record) === actorClassId &&
    getRecordOwnerId(record) === Number(actor.id)
  );
};
const normalizeClassFields = (rawClassId: unknown, rawGrade: unknown): { assigned_class_id: string | null; assignedGrade: number | null } => {
  const clsStr = rawClassId !== undefined && rawClassId !== null && String(rawClassId).trim() !== ''
    ? String(rawClassId).trim()
    : rawGrade !== undefined && rawGrade !== null && String(rawGrade).trim() !== ''
    ? String(rawGrade).trim()
    : '';
  if (!clsStr) return { assigned_class_id: null, assignedGrade: null };
  const n = Number(clsStr);
  return {
    assigned_class_id: clsStr,
    assignedGrade: Number.isInteger(n) && n > 0 ? n : null,
  };
};
const DELEGATED_PERMISSION_KEYS = ['stats', 'finance', 'accounts', 'exams', 'resources'] as const;
const DELEGATED_PERMS_SET = new Set<string>(DELEGATED_PERMISSION_KEYS);

const PBKDF2_ITERATIONS = 100000;
const MAX_PASSWORD_UTF8_BYTES = 512;
const UPLOAD_CHUNK_SIZE = 18_874_368; // 72 * 256 KiB (18 MiB, < 20 MB Telegram getFile limit)
const DRIVE_SINGLE_BASE64_LIMIT = 35_000_000;
const TELEGRAM_CHUNK_BYTES = 18_000_000;
const FILE_TTL_MS = 21 * 24 * 60 * 60 * 1000;
const SHARD_SOFT_CAP_BYTES = Math.floor(4.5 * 1024 * 1024 * 1024);

const DOC_LIMIT_BYTES = 250 * 1024 * 1024; // 250 MiB (PDF & Office docs)
const MEDIA_LIMIT_BYTES = 2000 * 1024 * 1024; // 2,000 MiB (2 GB Audio & Video)
const BATCH_MAX_BYTES = 2000 * 1024 * 1024; // 2,000 MiB cumulative batch limit
const BLOCKED_EXT = new Set(['html', 'htm', 'xhtml', 'js', 'mjs', 'cjs', 'exe', 'bat', 'cmd', 'msi', 'ps1', 'vbs', 'com', 'scr', 'pif']);
const FILE_LIMITS = { pdf: DOC_LIMIT_BYTES, doc: DOC_LIMIT_BYTES, audio: MEDIA_LIMIT_BYTES, video: MEDIA_LIMIT_BYTES } as const;
const DOC_EXT = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'tsv', 'md', 'markdown', 'log', 'json', 'xml', 'yml', 'yaml', 'rtf', 'odt', 'ods', 'odp', 'epub', 'zip', 'rar', '7z', 'tar', 'gz', 'apk', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'tiff', 'tif', 'avif', 'heic']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'ogg', 'oga', 'aac', 'flac', 'opus', 'weba', 'wma', 'amr', 'mid', 'midi', 'mka']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v', '3gp', '3g2', 'flv', 'f4v', 'wmv', 'ogv', 'mpeg', 'mpg', 'ts', 'mts', 'm2ts', 'vob', 'rmvb', 'asf', 'mxf', 'divx']);

function division(grade: number): 'wetani' | 'maekelawi' | 'wetat' {
  return grade >= 1 && grade <= 4 ? 'wetani' : grade <= 6 ? 'maekelawi' : 'wetat';
}

function gradeByAge(age: number): number {
  return age <= 10 ? 1 : age <= 14 ? 3 : age <= 17 ? 5 : 7;
}

function mimeFor(name: string): string {
  const e = (name.split('.').pop() || '').toLowerCase();
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    odt: 'application/vnd.oasis.opendocument.text',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    odp: 'application/vnd.oasis.opendocument.presentation',
    rtf: 'application/rtf',
    txt: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    log: 'text/plain; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    tsv: 'text/tab-separated-values; charset=utf-8',
    json: 'application/json',
    xml: 'application/xml',
    yml: 'text/yaml; charset=utf-8',
    yaml: 'text/yaml; charset=utf-8',
    html: 'text/plain; charset=utf-8',
    htm: 'text/plain; charset=utf-8',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed',
    gz: 'application/gzip',
    tar: 'application/x-tar',
    epub: 'application/epub+zip',
    apk: 'application/vnd.android.package-archive',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/ogg',
    weba: 'audio/webm',
    m4a: 'audio/mp4',
    aac: 'audio/mp4',
    flac: 'audio/flac',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    avi: 'video/x-msvideo',
    mkv: 'video/x-matroska',
    m4v: 'video/mp4',
    '3gp': 'video/3gpp',
    '3g2': 'video/3gpp2',
    flv: 'video/x-flv',
    f4v: 'video/mp4',
    wmv: 'video/x-ms-wmv',
    ogv: 'video/ogg',
    mpeg: 'video/mpeg',
    mpg: 'video/mpeg',
    ts: 'video/mp2t',
    mts: 'video/mp2t',
    m2ts: 'video/mp2t',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    avif: 'image/avif',
  };
  return map[e] || 'application/octet-stream';
}

function resourceType(name: string, mime: string, explicit?: string): 'pdf' | 'audio' | 'video' | 'doc' {
  const n = (name || '').toLowerCase();
  const m = (mime || '').toLowerCase();
  const ext = (n.split('.').pop() || '').toLowerCase();
  if (m === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (m.startsWith('audio/') || AUDIO_EXT.has(ext)) return 'audio';
  if (m.startsWith('video/') || VIDEO_EXT.has(ext)) return 'video';
  if (explicit === 'pdf' || explicit === 'audio' || explicit === 'video' || explicit === 'doc') return explicit;
  return 'doc';
}

function filePermissionCategory(name: string, mime = ''): 'pdf' | 'excel' | 'ppt' | 'audio' | 'video' | 'doc' {
  const ext = String(name || '').toLowerCase().split('.').pop() || '';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'xls' || ext === 'xlsx' || ext === 'ods' || ext === 'csv' || ext === 'tsv') return 'excel';
  if (ext === 'ppt' || ext === 'pptx' || ext === 'odp') return 'ppt';
  if (AUDIO_EXT.has(ext) || mime.startsWith('audio/')) return 'audio';
  if (VIDEO_EXT.has(ext) || mime.startsWith('video/')) return 'video';
  return 'doc';
}

function fileClass(name: string, mime = ''): 'pdf' | 'audio' | 'video' | 'doc' {
  const ext = String(name || '').toLowerCase().split('.').pop() || '';
  const lowerMime = String(mime || '').toLowerCase();
  if (ext === 'pdf' || lowerMime === 'application/pdf') return 'pdf';
  if (AUDIO_EXT.has(ext) || lowerMime.startsWith('audio/')) return 'audio';
  if (VIDEO_EXT.has(ext) || lowerMime.startsWith('video/')) return 'video';
  return 'doc';
}

const TELECLOUD_MAX_FILE_BYTES = BATCH_MAX_BYTES;

function getFileExtLower(name: string): string {
  const parts = String(name || '').trim().toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() || '' : '';
}

function validateUpload(
  name: string,
  mime: string,
  size: number,
  options: { allowLargeTelecloud?: boolean; allowLargeTeledrive?: boolean; strictLegacyCap?: boolean; allowRawTelecloud?: boolean } = {}
) {
  const ext = getFileExtLower(name);
  if (ext && BLOCKED_EXT.has(ext)) {
    return {
      error: `ለደህንነት ሲባል (.${ext}) አይነት ተፈጻሚ/ስክሪፕት ፋይሎችን መጫን የተከለከለ ነው።`,
      status: 415,
    };
  }
  const kind = fileClass(name, mime);
  const perFileLimit = FILE_LIMITS[kind];
  const limit = options.strictLegacyCap
    ? perFileLimit
    : options.allowLargeTeledrive || options.allowLargeTelecloud || options.allowRawTelecloud
    ? TELEDRIVE_MAX_FILE_BYTES
    : perFileLimit;
  if (size > limit) {
    return {
      error:
        limit >= TELEDRIVE_MAX_FILE_BYTES
          ? 'ነጠላ ፋይል ከፍተኛ ገደብ 2 GB (2,000 MB) ነው።'
          : kind === 'audio' || kind === 'video'
          ? 'የኦዲዮ እና የቪዲዮ ፋይሎች (Audio/Video) ነጠላ ከፍተኛ ገደብ 2 GB (2,000 MB) ነው።'
          : 'የPDF እና የOffice ሰነዶች ነጠላ ከፍተኛ ገደብ 250 MB ነው።',
      status: 413,
    };
  }
  return { kind, limit };
}

function preserveFileName(value: unknown): string {
  return String(value || 'file').split(/[\\/]/).pop()!.replace(/[\r\n\0]/g, '_').trim() || 'file';
}

function disposition(type: 'inline' | 'attachment', name: string): string {
  const n = preserveFileName(name || 'download');
  const ascii = n.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(n)}`;
}

function isPdfMimeOrName(fileName: string, mimeType = ''): boolean {
  return mimeType.toLowerCase().includes('pdf') || fileName.toLowerCase().endsWith('.pdf');
}

function hasPdfSignature(buf: Buffer | Uint8Array): boolean {
  if (!buf || buf.length < 5) return false;
  let firstNonWs = 0;
  while (firstNonWs < Math.min(buf.length, 64) && (buf[firstNonWs] === 0x20 || buf[firstNonWs] === 0x09 || buf[firstNonWs] === 0x0a || buf[firstNonWs] === 0x0d)) {
    firstNonWs++;
  }
  if (firstNonWs < buf.length && (buf[firstNonWs] === 0x3c || buf[firstNonWs] === 0x7b || buf[firstNonWs] === 0x5b)) {
    return false;
  }
  const limit = Math.min(buf.length - 5, 1024);
  for (let i = 0; i <= limit; i++) {
    if (buf[i] === 0x25 && buf[i + 1] === 0x50 && buf[i + 2] === 0x44 && buf[i + 3] === 0x46 && buf[i + 4] === 0x2d) {
      return true;
    }
  }
  return false;
}

function hasZipSignature(buf: Buffer | Uint8Array): boolean {
  return Boolean(
    buf &&
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07) &&
      (buf[3] === 0x04 || buf[3] === 0x06 || buf[3] === 0x08)
  );
}

function hasOle2Signature(buf: Buffer | Uint8Array): boolean {
  return Boolean(
    buf &&
      buf.length >= 8 &&
      buf[0] === 0xd0 &&
      buf[1] === 0xcf &&
      buf[2] === 0x11 &&
      buf[3] === 0xe0 &&
      buf[4] === 0xa1 &&
      buf[5] === 0xb1 &&
      buf[6] === 0x1a &&
      buf[7] === 0xe1
  );
}

function hasExecutableOrHtmlSignature(buf: Buffer | Uint8Array): string | null {
  if (!buf || buf.length < 2) return null;
  if (buf[0] === 0x4d && buf[1] === 0x5a) return 'Executable binary (MZ/PE) ተከልክሏል።';
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'Executable binary (ELF) ተከልክሏል።';
  const prefix = Buffer.from(buf.subarray(0, Math.min(buf.length, 256))).toString('utf8').trimStart().toLowerCase();
  if (prefix.startsWith('<!doctype html') || prefix.startsWith('<html') || prefix.startsWith('<script')) {
    return 'HTML/Script ቅርጸት ያለው ፋይል መጫን አይፈቀድም።';
  }
  return null;
}

function verifyUploadMagicBytes(name: string, mime: string, bytes: Buffer | Uint8Array): string | null {
  const ext = getFileExtLower(name);
  if (ext && BLOCKED_EXT.has(ext)) {
    return `ለደህንነት ሲባል (.${ext}) አይነት ፋይሎች ተከልክለዋል።`;
  }
  if (!bytes || bytes.length === 0) return null;
  const dangerous = hasExecutableOrHtmlSignature(bytes);
  if (dangerous && ext !== 'xml' && ext !== 'svg') return dangerous;
  if (isPdfMimeOrName(name, mime) && !hasPdfSignature(bytes)) {
    return 'የተጫነው ፋይል ትክክለኛ የPDF ቅርጸት (%PDF-) የለውም።';
  }
  if (['docx', 'xlsx', 'pptx'].includes(ext) && !hasZipSignature(bytes)) {
    return `የ.${ext} ፋይል ትክክለኛ የOOXML ZIP ፊርማ (PK) የለውም።`;
  }
  if (['doc', 'xls', 'ppt'].includes(ext)) {
    const isRtf = bytes.length >= 5 && bytes[0] === 0x7b && bytes[1] === 0x5c && bytes[2] === 0x72 && bytes[3] === 0x74 && bytes[4] === 0x66;
    if (!hasOle2Signature(bytes) && !isRtf && !hasZipSignature(bytes)) {
      return `የ.${ext} ፋይል ትክክለኛ የOLE2 ሰነድ ፊርማ የለውም።`;
    }
  }
  return null;
}

function signGasPayload(payload: Record<string, any>, overrideSecret?: string) {
  const secret = String(
    overrideSecret !== undefined
      ? overrideSecret
      : store?.otpConfig?.gasHmacSecret || process.env.GAS_HMAC_SECRET || ''
  ).trim();
  if (!secret) return payload;
  const ts = Date.now();
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const action = String(payload.action || '');
  const canonical = `${ts}:${nonce}:${action}`;
  const sig = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  return { ...payload, ts, nonce, sig };
}

function getValidatedDriveScriptUrl(overrideRaw?: string): URL | null {
  const raw = String(
    overrideRaw !== undefined
      ? overrideRaw
      : store?.telegramConfig?.driveScriptUrl || process.env.GOOGLE_DRIVE_SCRIPT_URL || ''
  ).trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'script.google.com' || parsed.hostname.endsWith('.googleusercontent.com'))
    ) {
      return parsed;
    }
  } catch {
    // Ignore malformed script URL
  }
  return null;
}

const RESERVATION_LOCK_MS = 15 * 60 * 1000;

function sanitizeTiDbHost(rawHost: unknown): string {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .split('?')[0]
    .replace(/:\d+$/, '');
}

function isValidTiDbHost(rawHost: unknown): boolean {
  const host = sanitizeTiDbHost(rawHost);
  if (!host || host.length > 253 || !host.includes('.')) return false;
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if (host.includes(':')) return false;
  return true;
}

function isValidShardId(rawId: unknown): boolean {
  return /^[a-z0-9][a-z0-9_-]{1,62}$/i.test(String(rawId || '').trim());
}

function parseTiDbConnectionUrl(rawUrl: unknown) {
  const str = String(rawUrl || '').trim();
  if (!str) return null;
  let normalized = str;
  if (/^mysqls?:\/\//i.test(str)) normalized = 'http://' + str.replace(/^mysqls?:\/\//i, '');
  else if (/^tidb:\/\//i.test(str)) normalized = 'http://' + str.replace(/^tidb:\/\//i, '');
  else return { error: 'Connection String በmysql://user:pass@host:4000/db ቅርጸት መጀመር አለበት።' };
  try {
    const parsed = new URL(normalized);
    const host = sanitizeTiDbHost(parsed.hostname);
    const portNum = parsed.port ? Number(parsed.port) : 4000;
    const username = decodeURIComponent(parsed.username || '').trim();
    const password = decodeURIComponent(parsed.password || '');
    const database = decodeURIComponent(parsed.pathname || '').replace(/^\/+/, '').trim();
    if (!isValidTiDbHost(host)) return { error: 'በConnection String ውስጥ ያለው TiDB Hostname ትክክል አይደለም።' };
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return { error: 'የTiDB Port ቁጥር ከ1 እስከ 65535 መሆን አለበት።' };
    if (!username || !database) return { error: 'Connection String Username እና Database Name መያዝ አለበት።' };
    return { host, port: portNum, username, password, database };
  } catch {
    return { error: 'የConnection String ቅርጸት ትክክል አይደለም።' };
  }
}

function shardNumericOrder(item: any, fallbackIdx = 0): number {
  const explicit = Number(item?.shardIndex ?? item?.shard_index);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  const legacyMatch = String(item?.shardId || '').trim().match(/^org(\d{2})_s(\d+)$/i);
  if (legacyMatch) return (Number(legacyMatch[1]) - 1) * 5 + Number(legacyMatch[2]);
  const sMatch = String(item?.shardId || '').trim().match(/(\d+)$/);
  if (sMatch && Number(sMatch[1]) > 0) return Number(sMatch[1]);
  return fallbackIdx + 1;
}

function normalizeShardSlot(item: any, fallbackIdx = 0) {
  const connParsed = item?.connectionUrl ? parseTiDbConnectionUrl(item.connectionUrl) : null;
  const fromUrl: any = connParsed && !(connParsed as any).error ? connParsed : {};

  let orgIndex = Number(item?.orgIndex);
  let starterIndex = Number(item?.starterIndex);
  const rawId = String(item?.shardId || '').trim().toLowerCase();
  const idMatch = rawId.match(/^org(\d{2})_s([1-5])$/i);
  if (idMatch) {
    if (!Number.isInteger(orgIndex) || orgIndex < 1) orgIndex = Number(idMatch[1]);
    if (!Number.isInteger(starterIndex) || starterIndex < 1) starterIndex = Number(idMatch[2]);
  }
  const shardIndex = shardNumericOrder(item, fallbackIdx);
  if (!Number.isInteger(orgIndex) || orgIndex < 1) orgIndex = Math.floor((shardIndex - 1) / 5) + 1;
  if (!Number.isInteger(starterIndex) || starterIndex < 1) starterIndex = ((shardIndex - 1) % 5) + 1;

  let shardId = '';
  if (rawId && isValidShardId(rawId)) {
    shardId = rawId;
  } else if (Number.isInteger(Number(item?.orgIndex)) && Number(item?.orgIndex) >= 1 && Number(item?.orgIndex) <= 99 && Number.isInteger(Number(item?.starterIndex)) && Number(item?.starterIndex) >= 1 && Number(item?.starterIndex) <= 5) {
    shardId = `org${String(Number(item.orgIndex)).padStart(2, '0')}_s${Number(item.starterIndex)}`;
  } else {
    shardId = `shard_${String(shardIndex).padStart(2, '0')}`;
  }
  const maxBytes = Number(item?.maxBytes) > 0 ? Number(item.maxBytes) : SHARD_SOFT_CAP_BYTES;
  const portNum = Number(item?.port || fromUrl.port || 4000);
  const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 4000;
  return {
    shardId,
    shardIndex,
    label: String(item?.label || `TiDB Shard #${shardIndex}`).trim().slice(0, 128),
    orgEmailOrNote: String(item?.orgEmailOrNote || item?.org_email_or_note || '').trim().slice(0, 255),
    orgIndex,
    starterIndex,
    host: sanitizeTiDbHost(fromUrl.host || item?.host),
    port,
    username: String(fromUrl.username || item?.username || item?.user || '').trim(),
    password: String(fromUrl.password || item?.password || ''),
    database: String(fromUrl.database || item?.database || '').trim(),
    maxBytes,
    enabled: item?.enabled !== false,
    updatedAt: item?.updatedAt || null,
    updatedBy: item?.updatedBy || null,
  };
}

function sortShards(list: any[]) {
  return list.slice().sort((a, b) => (shardNumericOrder(a) - shardNumericOrder(b)) || String(a.shardId).localeCompare(String(b.shardId)));
}

function parseEnvTiDbShardsOptional() {
  const rawJson = String(process.env.TIDB_SHARDS_JSON || '').trim();
  if (rawJson) {
    try {
      const list = JSON.parse(rawJson);
      if (Array.isArray(list) && list.length > 0) {
        const valid = list
          .map((item, idx) => ({ ...normalizeShardSlot(item, idx), source: 'env' }))
          .filter((s) => s.host && s.username && s.password && s.database);
        if (valid.length > 0) return sortShards(valid);
      }
    } catch {}
  }
  const host = sanitizeTiDbHost(process.env.TIDB_HOST);
  const username = String(process.env.TIDB_USER || '').trim();
  const password = String(process.env.TIDB_PASSWORD || '');
  const database = String(process.env.TIDB_DATABASE || '').trim();
  if (!host || !username || !password || !database) return [];
  return [{ shardId: 'org01_s1', orgIndex: 1, starterIndex: 1, host, username, password, database, maxBytes: SHARD_SOFT_CAP_BYTES, enabled: true, source: 'env' }];
}

const TIDB_SHARD_DDL = [
  'CREATE TABLE IF NOT EXISTS senbet_users (id VARCHAR(191) NOT NULL PRIMARY KEY, username VARCHAR(191) NULL, role VARCHAR(32) NULL, department VARCHAR(191) NULL, assigned_grade INT NULL, assigned_class_id VARCHAR(64) NULL, is_active TINYINT(1) NOT NULL DEFAULT 1, full_name VARCHAR(255) NULL, created_at DATETIME NULL, payload LONGTEXT NOT NULL, KEY idx_su_username (username), KEY idx_su_role_grade (role, assigned_grade), KEY idx_su_department (department)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
  'CREATE TABLE IF NOT EXISTS senbet_resources (id VARCHAR(191) NOT NULL PRIMARY KEY, title VARCHAR(255) NULL, resource_type VARCHAR(32) NULL, target_grade INT NULL, target_division VARCHAR(32) NULL, uploaded_by VARCHAR(191) NULL, group_id VARCHAR(80) NULL, part_index INT NULL, part_label VARCHAR(127) NULL, part_filename VARCHAR(255) NULL, telegram_file_id VARCHAR(191) NULL, telegram_message_id BIGINT NULL, telegram_backed_up_at DATETIME NULL, teledrive_file_id VARCHAR(191) NULL, provider_id VARCHAR(32) NULL, provider_edition VARCHAR(32) NULL, retention_policy VARCHAR(32) NULL, remote_channel_id VARCHAR(191) NULL, remote_msg_id BIGINT NULL, preview_msg_id BIGINT NULL, sha256_hash VARCHAR(64) NULL, backup_status VARCHAR(32) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sr_grade_division (target_grade, target_division), KEY idx_sr_uploaded_by (uploaded_by), KEY idx_sr_group_id (group_id, part_index), KEY idx_sr_sha256 (sha256_hash), KEY idx_sr_created_at (created_at), KEY idx_sr_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
  'CREATE TABLE IF NOT EXISTS senbet_materials (id VARCHAR(191) NOT NULL PRIMARY KEY, department VARCHAR(191) NULL, title VARCHAR(255) NULL, file_type VARCHAR(32) NULL, uploaded_by VARCHAR(191) NULL, group_id VARCHAR(80) NULL, part_index INT NULL, part_label VARCHAR(127) NULL, part_filename VARCHAR(255) NULL, telegram_file_id VARCHAR(191) NULL, telegram_message_id BIGINT NULL, telegram_backed_up_at DATETIME NULL, teledrive_file_id VARCHAR(191) NULL, provider_id VARCHAR(32) NULL, provider_edition VARCHAR(32) NULL, retention_policy VARCHAR(32) NULL, remote_channel_id VARCHAR(191) NULL, remote_msg_id BIGINT NULL, preview_msg_id BIGINT NULL, sha256_hash VARCHAR(64) NULL, backup_status VARCHAR(32) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sm_department (department), KEY idx_sm_uploaded_by (uploaded_by), KEY idx_sm_group_id (group_id, part_index), KEY idx_sm_sha256 (sha256_hash), KEY idx_sm_created_at (created_at), KEY idx_sm_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
  'CREATE TABLE IF NOT EXISTS senbet_reports (id VARCHAR(191) NOT NULL PRIMARY KEY, department VARCHAR(191) NULL, submitted_by VARCHAR(191) NULL, status VARCHAR(32) NULL, title VARCHAR(255) NULL, telegram_file_id VARCHAR(191) NULL, telegram_message_id BIGINT NULL, telegram_backed_up_at DATETIME NULL, backup_status VARCHAR(32) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sp_department_status (department, status), KEY idx_sp_submitted_by (submitted_by), KEY idx_sp_created_at (created_at), KEY idx_sp_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
  'CREATE TABLE IF NOT EXISTS senbet_records (table_name VARCHAR(64) NOT NULL, record_id VARCHAR(191) NOT NULL, created_at DATETIME NULL, payload LONGTEXT NOT NULL, PRIMARY KEY (table_name, record_id), KEY idx_srec_record_id (record_id), KEY idx_srec_created_at (created_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
];

async function execTiDbShardSql(shardCfg: any, statement: string, params?: any) {
  const conn = connectTiDb({
    host: shardCfg.host,
    username: shardCfg.username,
    password: shardCfg.password,
    database: shardCfg.database,
  });
  return conn.execute(statement, params);
}

async function initTiDbShardSchema(shardCfg: any) {
  for (const stmt of TIDB_SHARD_DDL) {
    await execTiDbShardSql(shardCfg, stmt);
  }
}

function sortDriveConfigs(list: any[]) {
  return list.slice().sort((a, b) => {
    const ia = Number(a?.accountIndex ?? a?.account_index) || Number(String(a?.driveId || '').replace(/^D/i, '')) || 999;
    const ib = Number(b?.accountIndex ?? b?.account_index) || Number(String(b?.driveId || '').replace(/^D/i, '')) || 999;
    return ia - ib || String(a?.driveId || '').localeCompare(String(b?.driveId || ''));
  });
}

function getSafeGoogleDownloadUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === 'https:' &&
      (host.endsWith('.googleusercontent.com') || host.endsWith('.google.com') || host.endsWith('.googleapis.com'))
    ) {
      return parsed;
    }
  } catch {
    // Ignore malformed URL
  }
  return null;
}

function detectTelegramUploadMethod(fileName: string, mimeType: string, sizeBytes: number) {
  const lowerName = String(fileName || '').toLowerCase();
  const lowerMime = String(mimeType || '').toLowerCase();
  if ((/^image\/(jpeg|jpg|png|webp)$/.test(lowerMime) || /\.(jpe?g|png|webp)$/.test(lowerName)) && Number(sizeBytes || 0) <= 10 * 1024 * 1024) {
    return { endpoint: 'sendPhoto', field: 'photo' };
  }
  if (/^audio\//.test(lowerMime) || /\.(mp3|m4a|ogg|wav|aac|flac)$/.test(lowerName)) {
    return { endpoint: 'sendAudio', field: 'audio' };
  }
  if (/^video\//.test(lowerMime) || /\.(mp4|mov|webm|mkv)$/.test(lowerName)) {
    return { endpoint: 'sendVideo', field: 'video' };
  }
  return { endpoint: 'sendDocument', field: 'document' };
}

function extractTelegramFileId(result: any): string | null {
  if (!result) return null;
  if (result.document?.file_id) return result.document.file_id;
  if (result.video?.file_id) return result.video.file_id;
  if (result.audio?.file_id) return result.audio.file_id;
  if (result.voice?.file_id) return result.voice.file_id;
  if (result.animation?.file_id) return result.animation.file_id;
  if (Array.isArray(result.photo) && result.photo.length > 0) {
    return result.photo[result.photo.length - 1]?.file_id || null;
  }
  return null;
}

function rowTelegramFileId(row: any): string | null {
  if (typeof row?.telegramFileId === 'string' && row.telegramFileId.trim()) return row.telegramFileId.trim();
  if (Array.isArray(row?.telegramFileIds)) {
    const first = row.telegramFileIds.find((x: unknown) => typeof x === 'string' && x.trim());
    if (first) return String(first).trim();
  }
  if (Array.isArray(row?.telegramParts)) {
    const firstPart = row.telegramParts.find((p: any) => typeof p?.telegramFileId === 'string' && p.telegramFileId.trim());
    if (firstPart) return String(firstPart.telegramFileId).trim();
  }
  return null;
}

function computeBackupStatus(row: any, _cfg?: any) {
  const hasDrive = Boolean(
    extractDriveFileIdFromRecord(row) ||
    (Array.isArray(row?.googleDriveFileIds) && row.googleDriveFileIds.some((id: unknown) => Boolean(id)))
  );
  const hasTg = Boolean(rowTelegramFileId(row));
  const hasTc = Boolean(typeof row?.telecloudObjectKey === 'string' && row.telecloudObjectKey.trim());
  const hasTd = Boolean(
    row?.providerId === 'TELEDRIVE' ||
    row?.storageMode === 'teledrive' ||
    (typeof row?.teledriveFileId === 'string' && row.teledriveFileId.trim())
  );
  if (hasTd) return 'teledrive_backed_up';
  if (hasTc && hasTg) return 'dual_telecloud_telegram';
  if (hasTc) return 'telecloud_only';
  if (hasTg) return 'telegram_backed_up';
  if (hasDrive) return 'drive_only';
  return 'pending';
}

function isValidTeleCloudEndpoint(rawUrl: unknown): boolean {
  const str = String(rawUrl || '').trim();
  if (!str) return false;
  try {
    const u = new URL(str);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
    if (host === '::1' || host.startsWith('[fc') || host.startsWith('[fd') || host.startsWith('[fe80:')) return false;
    return host.includes('.');
  } catch {
    return false;
  }
}

function isValidTeleCloudBucketName(bucket: unknown): boolean {
  const b = String(bucket || '').trim();
  return /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(b) && !/\.\./.test(b);
}

function normalizeTeleCloudPrefix(prefix: unknown): string {
  const clean = String(prefix ?? 'senbet/').trim().replace(/^\/+/, '');
  if (!clean) return 'senbet/';
  return clean.endsWith('/') ? clean : clean + '/';
}

function getTeleCloudConfig() {
  const saved = store.telecloudConfig || {};
  const settings = store.systemSettings || defaultSystemSettings();
  const endpointUrl = String(saved.endpointUrl || process.env.TELECLOUD_ENDPOINT_URL || '').trim().replace(/\/+$/, '');
  const region = String(saved.region || process.env.TELECLOUD_REGION || 'af-east-1').trim() || 'af-east-1';
  const bucketName = String(saved.bucketName || process.env.TELECLOUD_BUCKET || '').trim();
  const accessKeyId = String(saved.accessKeyId || process.env.TELECLOUD_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(saved.secretAccessKey || process.env.TELECLOUD_SECRET_ACCESS_KEY || '').trim();
  const keyPrefix = normalizeTeleCloudPrefix(saved.keyPrefix ?? process.env.TELECLOUD_KEY_PREFIX ?? 'senbet/');
  const enabled = saved.enabled !== undefined
    ? Boolean(saved.enabled)
    : Boolean(settings.telecloud_enabled || (endpointUrl && bucketName && accessKeyId && secretAccessKey));
  const configured = Boolean(isValidTeleCloudEndpoint(endpointUrl) && isValidTeleCloudBucketName(bucketName) && accessKeyId && secretAccessKey);
  const providerRaw = String(saved.permanentStorageProvider || settings.permanent_storage_provider || 'TELEGRAM').toUpperCase();
  const permanentStorageProvider = ['TELEGRAM', 'TELECLOUD', 'BOTH_REDUNDANT'].includes(providerRaw) ? providerRaw : 'TELEGRAM';
  const source: 'admin' | 'env' | 'none' = (saved.endpointUrl || saved.bucketName || saved.accessKeyId) ? 'admin' : (process.env.TELECLOUD_ENDPOINT_URL && process.env.TELECLOUD_BUCKET ? 'env' : 'none');
  return {
    enabled,
    configured,
    endpointUrl,
    region,
    bucketName,
    accessKeyId,
    secretAccessKey,
    keyPrefix,
    permanentStorageProvider,
    source,
    updatedAt: saved.updatedAt || null,
    updatedBy: saved.updatedBy || null,
  };
}

function rfc3986Encode(str: string): string {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeS3ObjectKey(key: string): string {
  return String(key || '').split('/').map((seg) => rfc3986Encode(seg)).join('/');
}

function deriveSigV4KeyNode(secretKey: string, dateStamp: string, region: string, service = 's3'): Buffer {
  const kDate = crypto.createHmac('sha256', 'AWS4' + secretKey).update(dateStamp).digest();
  const kRegion = crypto.createHmac('sha256', kDate).update(region).digest();
  const kService = crypto.createHmac('sha256', kRegion).update(service).digest();
  return crypto.createHmac('sha256', kService).update('aws4_request').digest();
}

function buildTeleCloudTarget(cfg: { endpointUrl: string; bucketName: string }, objectKey: string) {
  const endpoint = new URL(cfg.endpointUrl);
  const basePath = endpoint.pathname.replace(/\/+$/, '');
  const encodedKey = encodeS3ObjectKey(objectKey.replace(/^\/+/, ''));
  const canonicalUri = `${basePath}/${rfc3986Encode(cfg.bucketName)}/${encodedKey}`;
  return { origin: endpoint.origin, host: endpoint.host, canonicalUri };
}

function presignTeleCloudS3Url(cfg: ReturnType<typeof getTeleCloudConfig>, opts: { method?: string; objectKey: string; queryParams?: Record<string, string>; expiresSeconds?: number }): string {
  const iso = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const amzDate = iso;
  const dateStamp = iso.slice(0, 8);
  const region = cfg.region || 'af-east-1';
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const target = buildTeleCloudTarget(cfg, opts.objectKey);
  const allParams = new Map<string, string>();
  for (const [k, v] of Object.entries(opts.queryParams || {})) {
    if (v !== undefined && v !== null && v !== '') allParams.set(String(k), String(v));
  }
  allParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  allParams.set('X-Amz-Credential', `${cfg.accessKeyId}/${scope}`);
  allParams.set('X-Amz-Date', amzDate);
  allParams.set('X-Amz-Expires', String(Math.min(604800, Math.max(30, Number(opts.expiresSeconds || 900)))));
  allParams.set('X-Amz-SignedHeaders', 'host');
  const canonicalQuery = [...allParams.entries()]
    .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalHeaders = `host:${target.host}\n`;
  const canonicalRequest = `${String(opts.method || 'GET').toUpperCase()}\n${target.canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\nhost\nUNSIGNED-PAYLOAD`;
  const reqHash = crypto.createHash('sha256').update(canonicalRequest).digest('hex');
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${reqHash}`;
  const signingKey = deriveSigV4KeyNode(cfg.secretAccessKey, dateStamp, region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return `${target.origin}${target.canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function teleCloudSignedFetch(cfg: ReturnType<typeof getTeleCloudConfig>, opts: { method?: string; objectKey: string; queryParams?: Record<string, string>; bodyBytes?: Uint8Array | Buffer | null; contentType?: string }) {
  const iso = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const amzDate = iso;
  const dateStamp = iso.slice(0, 8);
  const region = cfg.region || 'af-east-1';
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const target = buildTeleCloudTarget(cfg, opts.objectKey);
  const method = String(opts.method || 'GET').toUpperCase();
  const payloadHash = crypto.createHash('sha256').update(opts.bodyBytes ? Buffer.from(opts.bodyBytes) : Buffer.alloc(0)).digest('hex');
  const canonicalQuery = Object.entries(opts.queryParams || {})
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v == null ? '' : String(v))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalHeaders = `host:${target.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = `${method}\n${target.canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const reqHash = crypto.createHash('sha256').update(canonicalRequest).digest('hex');
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${reqHash}`;
  const signingKey = deriveSigV4KeyNode(cfg.secretAccessKey, dateStamp, region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const headers: Record<string, string> = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (opts.contentType) headers['content-type'] = opts.contentType;
  const fullUrl = `${target.origin}${target.canonicalUri}${canonicalQuery ? '?' + canonicalQuery : ''}`;
  return fetch(fullUrl, {
    method,
    headers,
    ...(opts.bodyBytes != null && !['GET', 'HEAD'].includes(method) ? { body: Buffer.from(opts.bodyBytes) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
}

async function probeTeleCloudConnection(cfg: ReturnType<typeof getTeleCloudConfig>) {
  if (!cfg || !cfg.configured) {
    return { ok: false, status: 'NOT_CONFIGURED', latencyMs: 0, error: 'የTeleCloud Endpoint URL፣ Bucket፣ Access Key እና Secret Key አልተሟሉም።' };
  }
  const t0 = Date.now();
  const probeKey = `${cfg.keyPrefix}__senbet_probe_${crypto.randomUUID()}.txt`;
  try {
    const putRes = await teleCloudSignedFetch(cfg, {
      method: 'PUT',
      objectKey: probeKey,
      bodyBytes: Buffer.from('senbet-telecloud-health-probe', 'utf8'),
      contentType: 'text/plain; charset=utf-8',
    });
    if (!putRes.ok) {
      const txt = await putRes.text().catch(() => '');
      return {
        ok: false,
        status: putRes.status === 403 || putRes.status === 401 ? 'AUTH_ERROR' : 'ERROR',
        latencyMs: Date.now() - t0,
        error: `TeleCloud PUT probe HTTP ${putRes.status}: ${txt.slice(0, 180) || putRes.statusText}`,
      };
    }
    const headRes = await teleCloudSignedFetch(cfg, { method: 'HEAD', objectKey: probeKey });
    const delRes = await teleCloudSignedFetch(cfg, { method: 'DELETE', objectKey: probeKey }).catch(() => null);
    const latencyMs = Date.now() - t0;
    if (!headRes.ok) {
      return { ok: false, status: 'DEGRADED', latencyMs, error: `TeleCloud PUT ሰርቷል ግን HEAD probe HTTP ${headRes.status} መልሷል።` };
    }
    if (!delRes || !delRes.ok) {
      return { ok: true, status: 'DEGRADED', latencyMs, error: 'PUT/HEAD ተሳክቷል፤ የሙከራ ፋይል DELETE ማረጋገጫ ማስጠንቀቂያ አለው።' };
    }
    return { ok: true, status: 'HEALTHY', latencyMs, error: null };
  } catch (e: any) {
    return { ok: false, status: 'UNREACHABLE', latencyMs: Date.now() - t0, error: String(e?.message || e) };
  }
}

async function deleteTeleCloudObjectServer(row: any) {
  if (!row || !row.telecloudObjectKey) return;
  const cfg = getTeleCloudConfig();
  if (!cfg.configured) return;
  const targetCfg = row.telecloudBucket && row.telecloudBucket !== cfg.bucketName ? { ...cfg, bucketName: row.telecloudBucket } : cfg;
  await teleCloudSignedFetch(targetCfg, { method: 'DELETE', objectKey: row.telecloudObjectKey }).catch(() => null);
}

function getRequestOrigin(req: Request): string {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function generateTeleDriveBearerToken(): string {
  return `td_live_${crypto.randomBytes(32).toString('hex')}`;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isBuiltInTeleDriveEndpoint(endpointUrl: string, requestOrigin = ''): boolean {
  const clean = String(endpointUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return false;
  if (clean === '/api/teledrive' || clean.startsWith('/api/teledrive/')) return true;
  try {
    const parsed = new URL(clean);
    const sameOrigin = Boolean(requestOrigin && parsed.origin === requestOrigin);
    return sameOrigin && parsed.pathname.startsWith('/api/teledrive');
  } catch {
    return false;
  }
}

function isValidTeleDriveEndpointOrBuiltIn(endpointUrl: string, requestOrigin = ''): boolean {
  const clean = String(endpointUrl || '').trim();
  if (!clean) return true;
  if (isBuiltInTeleDriveEndpoint(clean, requestOrigin)) return true;
  return isValidTeleCloudEndpoint(clean);
}

function getTeleDriveConfig() {
  const saved: any = store.teledriveConfig || {};
  const settings: any = store.systemSettings || defaultSystemSettings();
  const tgCfg = getTelegramConfig();
  const editionRaw = String(saved.edition || process.env.TELEDRIVE_EDITION || 'senapati484').toLowerCase();
  const edition = editionRaw === 'teldrive' ? 'teldrive' : 'senapati484';
  const endpointUrl = String(saved.endpointUrl || process.env.TELEDRIVE_ENDPOINT_URL || '').trim().replace(/\/+$/, '');
  const apiToken = String(saved.apiToken || process.env.TELEDRIVE_API_TOKEN || '').trim();
  const botToken = String(saved.botToken || process.env.TELEDRIVE_BOT_TOKEN || tgCfg.botToken || '').trim();
  const channelId = String(saved.channelId || process.env.TELEDRIVE_CHANNEL_ID || tgCfg.chatId || '').trim();
  const apiId = String(saved.apiId || process.env.TELEDRIVE_API_ID || '').trim();
  const apiHash = String(saved.apiHash || process.env.TELEDRIVE_API_HASH || '').trim();
  const phoneNumber = String(saved.phoneNumber || process.env.TELEDRIVE_PHONE || '').trim();
  const sessionString = String(saved.sessionString || process.env.TELEDRIVE_SESSION || '').trim();
  const accountName = saved.accountName ? String(saved.accountName) : null;
  const accountUsername = saved.accountUsername ? String(saved.accountUsername) : null;
  const isPremiumTelegram = Boolean(saved.isPremiumTelegram);
  const hasMtproto = Boolean(apiId && apiHash && sessionString);
  const hasApi = Boolean(endpointUrl && apiToken);
  const hasChannel = Boolean(botToken && channelId);
  const enabled = saved.enabled !== undefined
    ? Boolean(saved.enabled)
    : Boolean(settings.teledrive_enabled || settings.permanent_storage_provider === 'TELEDRIVE');
  const configured = hasMtproto || hasApi || hasChannel;
  const providerRaw = String(saved.permanentStorageProvider || settings.permanent_storage_provider || 'TELEGRAM').toUpperCase();
  const permanentStorageProvider = ['TELEGRAM', 'TELECLOUD', 'TELEDRIVE', 'BOTH_REDUNDANT'].includes(providerRaw) ? providerRaw : 'TELEGRAM';
  const source: 'admin' | 'env' | 'none' =
    saved.sessionString || saved.endpointUrl || saved.channelId || saved.apiToken || saved.botToken
      ? 'admin'
      : process.env.TELEDRIVE_SESSION || process.env.TELEDRIVE_ENDPOINT_URL || process.env.TELEDRIVE_CHANNEL_ID
      ? 'env'
      : 'none';
  return {
    enabled,
    configured,
    edition: edition as 'senapati484' | 'teldrive',
    endpointUrl,
    apiToken,
    botToken,
    channelId,
    apiId,
    apiHash,
    phoneNumber,
    sessionString,
    accountName,
    accountUsername,
    isPremiumTelegram,
    hasMtproto,
    permanentStorageProvider,
    source,
    updatedAt: saved.updatedAt || null,
    updatedBy: saved.updatedBy || null,
  };
}

function isTeleDriveOwnedRecord(row: any): boolean {
  return Boolean(
    row &&
      (row.providerId === 'TELEDRIVE' ||
        row.storageMode === 'teledrive' ||
        (typeof row.teledriveFileId === 'string' && row.teledriveFileId.trim()))
  );
}

async function probeTeleDriveConnection(cfg: ReturnType<typeof getTeleDriveConfig>, requestOrigin = '') {
  const t0 = Date.now();
  if (!cfg || !cfg.configured) {
    return {
      ok: false,
      status: 'NOT_CONFIGURED',
      latencyMs: 0,
      error: 'የTelegram API ID + API Hash + ስልክ ቁጥር በመጠቀም TeleDriveን ያገናኙ ወይም የBot/Endpoint መረጃ ያስገቡ።',
    };
  }
  let mtprotoOk = false;
  let mtprotoErr = '';
  if (cfg.apiId && cfg.apiHash && cfg.sessionString) {
    try {
      const st = await mtprotoGetStatus({
        apiId: cfg.apiId,
        apiHash: cfg.apiHash,
        sessionString: cfg.sessionString,
        channelId: cfg.channelId || 'me',
      });
      mtprotoOk = Boolean(st?.ok);
    } catch (e: any) {
      mtprotoErr = String(e?.message || e);
    }
  }

  let apiOk = false;
  let apiErr = '';
  const isBuiltIn = isBuiltInTeleDriveEndpoint(cfg.endpointUrl, requestOrigin);
  if (cfg.endpointUrl && cfg.apiToken) {
    if (isBuiltIn) {
      apiOk = Boolean(cfg.apiToken && mtprotoOk);
      if (!mtprotoOk && !apiErr) apiErr = mtprotoErr || 'MTProto session is not connected.';
    } else if (!isValidTeleCloudEndpoint(cfg.endpointUrl)) {
      return { ok: false, status: 'INVALID_URL', latencyMs: 0, error: 'የTeleDrive Endpoint URL ትክክለኛ HTTPS መሆን አለበት።' };
    } else {
      const probePath = cfg.edition === 'teldrive' ? '/api/auth/session' : '/api/v1/users/me';
      try {
        const res = await fetch(`${cfg.endpointUrl}${probePath}`, {
          headers: { Authorization: `Bearer ${cfg.apiToken}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });
        if (res.ok) apiOk = true;
        else apiErr = `TeleDrive API HTTP ${res.status}`;
      } catch (e: any) {
        apiErr = String(e?.message || e);
      }
    }
  }
  let channelOk = false;
  let channelErr = '';
  if (cfg.botToken && cfg.channelId && cfg.channelId !== 'me') {
    try {
      const chatRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(cfg.botToken)}/getChat?chat_id=${encodeURIComponent(cfg.channelId)}`, {
        signal: AbortSignal.timeout(15_000),
      });
      const chatData: any = await chatRes.json().catch(() => null);
      if (chatRes.ok && chatData?.ok) channelOk = true;
      else channelErr = chatData?.description || `Telegram Chat HTTP ${chatRes.status}`;
    } catch (e: any) {
      channelErr = String(e?.message || e);
    }
  }
  const ok = Boolean(mtprotoOk || apiOk || channelOk);
  return {
    ok,
    status: ok ? 'HEALTHY' : 'ERROR',
    latencyMs: Date.now() - t0,
    error: ok ? null : [mtprotoErr, apiErr, channelErr].filter(Boolean).join(' · ') || 'TeleDrive verification failed.',
  };
}

async function telegramDeleteChannelMessageServer(botToken: string, chatId: string, messageId: number | string) {
  if (!botToken || !chatId || messageId == null) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/deleteMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: Number(messageId) }),
      signal: AbortSignal.timeout(15_000),
    });
    const data: any = await res.json().catch(() => null);
    return Boolean(res.ok && data?.ok);
  } catch {
    return false;
  }
}

async function deleteTeleDriveRemoteObjectServer(row: any) {
  if (!row) return;
  const tdCfg = getTeleDriveConfig();
  const tgCfg = getTelegramConfig();
  const remoteFileId = String(row.teledriveFileId || '').trim();
  const mtRef = parseMtprotoFileRef(remoteFileId);
  if (mtRef && tdCfg.hasMtproto) {
    await mtprotoDeleteMessage({
      apiId: tdCfg.apiId,
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      channelId: mtRef.channelId,
      msgId: mtRef.msgId,
    }).catch(() => false);
    if (row.previewMsgId != null && Number(row.previewMsgId) > 0 && Number(row.previewMsgId) !== Number(mtRef.msgId)) {
      await mtprotoDeleteMessage({
        apiId: tdCfg.apiId,
        apiHash: tdCfg.apiHash,
        sessionString: tdCfg.sessionString,
        channelId: row.remoteChannelId || mtRef.channelId,
        msgId: Number(row.previewMsgId),
      }).catch(() => false);
    }
    return;
  }
  if (remoteFileId && !remoteFileId.startsWith('tgmsg:') && tdCfg.endpointUrl && tdCfg.apiToken && !isBuiltInTeleDriveEndpoint(tdCfg.endpointUrl) && isValidTeleCloudEndpoint(tdCfg.endpointUrl)) {
    const delUrl = tdCfg.edition === 'teldrive'
      ? `${tdCfg.endpointUrl}/api/files/delete`
      : `${tdCfg.endpointUrl}/api/v1/files/${encodeURIComponent(remoteFileId)}`;
    await fetch(delUrl, {
      method: tdCfg.edition === 'teldrive' ? 'POST' : 'DELETE',
      headers: {
        Authorization: `Bearer ${tdCfg.apiToken}`,
        ...(tdCfg.edition === 'teldrive' ? { 'content-type': 'application/json' } : {}),
      },
      ...(tdCfg.edition === 'teldrive' ? { body: JSON.stringify({ ids: [remoteFileId] }) } : {}),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
  }
  const msgId = row.remoteMsgId ?? row.telegramMessageId;
  const chId = row.remoteChannelId || tdCfg.channelId || tgCfg.chatId;
  const token = tdCfg.botToken || tgCfg.botToken;
  if (token && chId && msgId != null) {
    await telegramDeleteChannelMessageServer(token, chId, msgId);
  }
  if (token && chId && row.previewMsgId != null && Number(row.previewMsgId) > 0) {
    await telegramDeleteChannelMessageServer(token, chId, Number(row.previewMsgId));
  }
}

async function uploadToTeleDriveStorageServer(
  tdCfg: ReturnType<typeof getTeleDriveConfig>,
  opts: { buffer: Buffer; fileName: string; mimeType: string; sha256Hash: string },
  requestOrigin = ''
) {
  let teledriveFileId: string | null = null;
  let telegramFileId: string | null = null;
  let remoteMsgId: number | null = null;
  let remoteChannelId = tdCfg.channelId || null;

  const useInternalMtproto = Boolean(
    tdCfg.apiId &&
      tdCfg.apiHash &&
      tdCfg.sessionString &&
      (!tdCfg.endpointUrl || isBuiltInTeleDriveEndpoint(tdCfg.endpointUrl, requestOrigin))
  );

  if (useInternalMtproto) {
    const mt = await mtprotoUploadSingleBuffer({
      apiId: tdCfg.apiId,
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      channelId: tdCfg.channelId || 'me',
      buffer: new Uint8Array(opts.buffer),
      fileName: opts.fileName,
      mimeType: opts.mimeType,
      caption: `${String(opts.fileName || '').slice(0, 900)} | sha256:${String(opts.sha256Hash || '').slice(0, 16)}`,
    });
    teledriveFileId = mt.teledriveFileId;
    remoteChannelId = mt.remoteChannelId;
    remoteMsgId = mt.remoteMsgId;
    return { teledriveFileId, telegramFileId, remoteChannelId, remoteMsgId, sha256Hash: opts.sha256Hash };
  }

  const blob = new Blob([new Uint8Array(opts.buffer)], { type: opts.mimeType || 'application/octet-stream' });

  if (tdCfg.endpointUrl && tdCfg.apiToken && !isBuiltInTeleDriveEndpoint(tdCfg.endpointUrl, requestOrigin) && isValidTeleCloudEndpoint(tdCfg.endpointUrl)) {
    try {
      const form = new FormData();
      form.append('file', blob, opts.fileName);
      form.append('name', opts.fileName);
      const endpoint = tdCfg.edition === 'teldrive'
        ? `${tdCfg.endpointUrl}/api/uploads/${encodeURIComponent(crypto.randomUUID())}?fileName=${encodeURIComponent(opts.fileName)}&partName=${encodeURIComponent(opts.fileName)}&partNo=1&totalParts=1`
        : `${tdCfg.endpointUrl}/api/v1/files/upload`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tdCfg.apiToken}` },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      const data: any = await res.json().catch(() => null);
      if (res.ok && (data?.id || data?.file?.id || data?.fileId)) {
        teledriveFileId = String(data?.id || data?.file?.id || data?.fileId);
      }
    } catch {}
  }

  if (tdCfg.botToken && tdCfg.channelId && opts.buffer.length <= 20 * 1024 * 1024) {
    const primaryMethod = detectTelegramUploadMethod(opts.fileName, opts.mimeType, opts.buffer.length);
    const methods = primaryMethod.endpoint === 'sendDocument' ? [primaryMethod] : [primaryMethod, { endpoint: 'sendDocument', field: 'document' }];
    for (const methodCfg of methods) {
      try {
        const form = new FormData();
        form.append('chat_id', tdCfg.channelId);
        form.append('caption', `${String(opts.fileName || '').slice(0, 900)} | sha256:${String(opts.sha256Hash || '').slice(0, 16)}`);
        form.append(methodCfg.field, blob, opts.fileName);
        const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(tdCfg.botToken)}/${methodCfg.endpoint}`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(90_000),
        });
        const data: any = await res.json().catch(() => null);
        const fid = extractTelegramFileId(data?.result);
        if (res.ok && data?.ok && fid) {
          telegramFileId = String(fid);
          remoteMsgId = data?.result?.message_id != null ? Number(data.result.message_id) : null;
          if (!teledriveFileId) teledriveFileId = `tgmsg:${remoteMsgId || telegramFileId}`;
          break;
        }
      } catch {}
    }
  }

  if (!teledriveFileId && !telegramFileId) {
    throw new Error('ወደ TeleDrive ማስቀመጥ አልተቻለም። የTelegram MTProto Session ወይም የTeleDrive API Token ያረጋግጡ።');
  }
  return { teledriveFileId, telegramFileId, remoteChannelId, remoteMsgId, sha256Hash: opts.sha256Hash };
}

async function streamMtprotoDownloadToExpress(
  req: Request,
  res: Response,
  tdCfg: ReturnType<typeof getTeleDriveConfig>,
  mtRef: { channelId: string; msgId: number },
  mode: 'inline' | 'attachment',
  fileName: string,
  contentType: string
) {
  const rangeHeader = String(req.headers.range || '');
  let rangeStart: number | null = null;
  let rangeEnd: number | null = null;
  if (rangeHeader) {
    const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      rangeStart = m[1] ? Number(m[1]) : 0;
      rangeEnd = m[2] ? Number(m[2]) : null;
    }
  }
  const mtStream = await mtprotoOpenDownloadStream({
    apiId: tdCfg.apiId,
    apiHash: tdCfg.apiHash,
    sessionString: tdCfg.sessionString,
    channelId: mtRef.channelId,
    msgId: mtRef.msgId,
    rangeStart,
    rangeEnd,
  });
  res.status(mtStream.isPartial ? 206 : 200);
  res.setHeader('Content-Type', contentType || mtStream.mimeType);
  res.setHeader('Content-Disposition', disposition(mode, fileName));
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Length', String(mtStream.end - mtStream.start + 1));
  if (mtStream.isPartial) {
    res.setHeader('Content-Range', `bytes ${mtStream.start}-${mtStream.end}/${mtStream.totalSize}`);
  }
  const nodeReadable = Readable.fromWeb(mtStream.stream as any);
  res.on('close', () => {
    nodeReadable.destroy();
  });
  nodeReadable.pipe(res);
}

function extractDriveFileIdFromRecord(row: any): string {
  const direct = String(row?.googleDriveFileId || '').trim().replace(/^gdrive:/i, '');
  if (direct) return direct;
  const value = String(row?.fileUrl || row?.pdfUrl || '').trim();
  if (!value) return '';
  if (/^gdrive:/i.test(value)) return value.slice(7).trim();
  return '';
}

class DriveFileDeletedError extends Error {
  constructor(message = 'ፋይሉ ከGoogle Drive ተሰርዟል።') {
    super(message);
    this.name = 'DriveFileDeletedError';
  }
}

function isDriveMissingErrorText(text: string): boolean {
  return /not found|deleted|trashed|no such file|does not exist|no item with the given id|ፋይሉ አልተገኘም|ተሰርዟል/i.test(text || '');
}

let driveUploadSessionUnsupportedUntil = 0;

async function uploadChunkToGoogleDrive(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  extra?: { deptId?: string; grade?: string | number; skipTelegram?: boolean }
): Promise<{ fileId: string | null; telegramFileId: string | null; telegramMessageId?: number | null; telegramBackedUpAt?: string | null }> {
  const scriptUrl = getValidatedDriveScriptUrl();
  if (!scriptUrl) return { fileId: null, telegramFileId: null, telegramMessageId: null, telegramBackedUpAt: null };
  const tgCfg = getTelegramConfig();
  const shouldRelayTg = Boolean(
    !extra?.skipTelegram &&
      tgCfg.autoRelayOnDriveUpload &&
      tgCfg.botToken &&
      tgCfg.chatId &&
      buffer.length <= 20 * 1024 * 1024
  );
  const bodyPayload = JSON.stringify(signGasPayload({
    action: 'uploadBase64',
    fileName,
    mimeType,
    folderId: tgCfg.folderId || undefined,
    deptId: extra?.deptId || undefined,
    grade: extra?.grade != null ? String(extra.grade) : undefined,
    botToken: shouldRelayTg ? tgCfg.botToken : undefined,
    chatId: shouldRelayTg ? tgCfg.chatId : undefined,
    autoRelayToTelegram: shouldRelayTg,
    base64: buffer.toString('base64'),
  }));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(scriptUrl.toString(), {
        method: 'POST',
        headers: { 'content-type': 'text/plain;charset=utf-8' },
        body: bodyPayload,
        redirect: 'follow',
        signal: AbortSignal.timeout(120_000),
      });
      const raw = await res.text();
      let result: any = null;
      try {
        result = raw ? JSON.parse(raw) : null;
      } catch {
        result = null;
      }
      if (!res.ok || !result || result.error || result.status === 'error') {
        const msg = String(result?.error || raw.slice(0, 200));
        console.warn(`Google Drive uploadBase64 failed (HTTP ${res.status}): ${msg}`);
        if (res.status >= 500 && attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        return { fileId: null, telegramFileId: null, telegramMessageId: null, telegramBackedUpAt: null };
      }
      const fileId = typeof result.fileId === 'string' && result.fileId.trim()
        ? result.fileId.trim()
        : typeof result.id === 'string' && result.id.trim()
        ? result.id.trim()
        : null;
      const telegramFileId = typeof result.telegramFileId === 'string' && result.telegramFileId.trim()
        ? result.telegramFileId.trim()
        : null;
      const telegramMessageId = result.telegramMessageId != null ? Number(result.telegramMessageId) : null;
      const telegramBackedUpAt = result.telegramBackedUpAt ? String(result.telegramBackedUpAt) : (telegramFileId ? now() : null);
      return { fileId, telegramFileId, telegramMessageId, telegramBackedUpAt };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      console.warn(`Google Drive uploadBase64 skipped (${msg})`);
      return { fileId: null, telegramFileId: null, telegramMessageId: null, telegramBackedUpAt: null };
    }
  }
  return { fileId: null, telegramFileId: null, telegramMessageId: null, telegramBackedUpAt: null };
}

async function uploadBufferToGoogleDriveResumable(
  buffer: Buffer,
  fileName: string,
  mimeType: string
): Promise<{ fileId: string | null; error?: string }> {
  if (Date.now() < driveUploadSessionUnsupportedUntil) {
    return { fileId: null, error: 'Google Apps Script resumable upload session is not deployed yet.' };
  }
  const session = await createGoogleDriveUploadSession(fileName, mimeType, buffer.length);
  if (!session.uploadUrl) {
    return { fileId: null, error: session.error || 'Google Drive የመጫኛ ክፍለ ጊዜ መፍጠር አልቻለም።' };
  }
  try {
    const total = buffer.length;
    if (total <= UPLOAD_CHUNK_SIZE) {
      const putRes = await fetch(session.uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType || 'application/octet-stream',
          'Content-Length': String(total),
        },
        body: new Uint8Array(buffer),
        signal: AbortSignal.timeout(180_000),
      });
      const data: any = await putRes.json().catch(() => null);
      if (!putRes.ok) {
        return { fileId: null, error: `Google Drive resumable PUT failed (HTTP ${putRes.status})` };
      }
      const id = typeof data?.id === 'string' && data.id.trim()
        ? data.id.trim()
        : typeof data?.fileId === 'string' && data.fileId.trim()
        ? data.fileId.trim()
        : null;
      return { fileId: id, error: id ? undefined : 'Google Drive did not return a file ID.' };
    }

    // Upload in 256 KiB-aligned chunks into ONE single non-chunked Google Drive file
    let finalData: any = null;
    for (let offset = 0; offset < total; offset += UPLOAD_CHUNK_SIZE) {
      const end = Math.min(total, offset + UPLOAD_CHUNK_SIZE);
      const slice = buffer.subarray(offset, end);
      const putRes = await fetch(session.uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType || 'application/octet-stream',
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${offset}-${end - 1}/${total}`,
        },
        body: new Uint8Array(slice),
        signal: AbortSignal.timeout(180_000),
      });
      if (putRes.status === 308) {
        continue;
      }
      const data: any = await putRes.json().catch(() => null);
      if (!putRes.ok) {
        return { fileId: null, error: `Google Drive resumable chunk PUT failed (HTTP ${putRes.status})` };
      }
      finalData = data;
    }
    const id = typeof finalData?.id === 'string' && finalData.id.trim()
      ? finalData.id.trim()
      : typeof finalData?.fileId === 'string' && finalData.fileId.trim()
      ? finalData.fileId.trim()
      : null;
    return { fileId: id, error: id ? undefined : 'Google Drive did not return a file ID.' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { fileId: null, error: `Google Drive resumable upload failed (${msg})` };
  }
}

async function uploadOriginalFileToGoogleDrive(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  extra?: { deptId?: string; grade?: string | number; skipTelegram?: boolean }
): Promise<{ fileId: string | null; telegramFileId?: string | null; telegramMessageId?: number | null; telegramBackedUpAt?: string | null; error?: string }> {
  if (!getValidatedDriveScriptUrl()) {
    return { fileId: null, error: 'Google Drive አልተዋቀረም።' };
  }
  // For files <= 20 MiB, send directly to Apps Script (Code.gs) so Drive save + immediate Telegram relay happen in one step
  if (buffer.length <= 20 * 1024 * 1024) {
    const directGas = await uploadChunkToGoogleDrive(buffer, fileName, mimeType, extra);
    if (directGas.fileId) {
      return {
        fileId: directGas.fileId,
        telegramFileId: directGas.telegramFileId,
        telegramMessageId: directGas.telegramMessageId,
        telegramBackedUpAt: directGas.telegramBackedUpAt,
      };
    }
  }
  const resumable = await uploadBufferToGoogleDriveResumable(buffer, fileName, mimeType);
  if (resumable.fileId) {
    return { fileId: resumable.fileId };
  }
  if (buffer.length > 20 * 1024 * 1024 && buffer.length <= DRIVE_SINGLE_BASE64_LIMIT) {
    const singleGas = await uploadChunkToGoogleDrive(buffer, fileName, mimeType, extra);
    if (singleGas.fileId) {
      return {
        fileId: singleGas.fileId,
        telegramFileId: singleGas.telegramFileId,
        telegramMessageId: singleGas.telegramMessageId,
        telegramBackedUpAt: singleGas.telegramBackedUpAt,
      };
    }
  }
  if (buffer.length > DRIVE_SINGLE_BASE64_LIMIT && Date.now() < driveUploadSessionUnsupportedUntil) {
    return {
      fileId: null,
      error:
        'ከ35 MB በላይ የሆነ ነጠላ ፋይል በቀጥታ ወደ Google Drive ለመጫን እባክዎ የዘመነውን Code.gs በGoogle Apps Script ላይ Manage deployments -> New version አድርገው ያሳትሙ (Deploy)።',
    };
  }
  return {
    fileId: null,
    error: resumable.error || 'ፋይሉን ወደ Google Drive መጫን አልተቻለም።',
  };
}

async function createGoogleDriveUploadSession(
  fileName: string,
  mimeType: string,
  fileSize: number,
  extra?: { deptId?: string; grade?: string | number; driveCfg?: any }
): Promise<{ uploadUrl?: string; error?: string; status?: number }> {
  const driveCfg = extra?.driveCfg;
  const scriptUrl = driveCfg?.scriptUrl ? getValidatedDriveScriptUrl(driveCfg.scriptUrl) : getValidatedDriveScriptUrl();
  if (!scriptUrl) {
    return { status: 503, error: 'የGoogle Drive ማገናኛ አልተዋቀረም።' };
  }
  const tgCfg = getTelegramConfig();
  const folderId = String(driveCfg?.folderId || tgCfg.folderId || '').trim();
  const hmacOverride = driveCfg?.hmacSecret || undefined;
  try {
    const sessionEndpoint = new URL(scriptUrl.toString());
    sessionEndpoint.searchParams.set('action', 'createUploadSession');
    const upstream = await fetch(sessionEndpoint.toString(), {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(signGasPayload({
        action: 'createUploadSession',
        fileName,
        mimeType,
        fileSize,
        folderId: folderId || undefined,
        deptId: extra?.deptId || '',
        grade: extra?.grade != null ? String(extra.grade) : '',
      }, hmacOverride)),
      redirect: 'follow',
      signal: AbortSignal.timeout(20_000),
    });
    const raw = await upstream.text();
    let result: any = null;
    try {
      result = raw ? JSON.parse(raw) : null;
    } catch {
      result = null;
    }
    if (!upstream.ok || !result || result.error || result.status === 'error') {
      const errText = String(result?.error || result?.message || 'Google Drive የመጫኛ ክፍለ ጊዜ መፍጠር አልቻለም።');
      if (/missing base64|unsupported/i.test(errText)) {
        driveUploadSessionUnsupportedUntil = Date.now() + 60_000;
      }
      return {
        status: 502,
        error: errText,
      };
    }
    const uploadUrl = String(result.uploadUrl || '').trim();
    if (!uploadUrl) {
      return { status: 502, error: 'Google Drive የመጫኛ URL አልመለሰም።' };
    }
    const parsed = new URL(uploadUrl);
    if (parsed.protocol !== 'https:' || !/(^|\.)googleapis\.com$/i.test(parsed.hostname)) {
      return { status: 502, error: 'Google Drive የመጫኛ URL ትክክል አይደለም።' };
    }
    driveUploadSessionUnsupportedUntil = 0;
    return { uploadUrl };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Google Drive upload session failed (${msg})`);
    return { status: 502, error: 'Google Drive የመጫኛ ክፍለ ጊዜ መፍጠር አልቻለም።' };
  }
}

async function uploadChunkToTelegramWithMeta(
  buffer: Buffer,
  fileName: string,
  mimeType: string
): Promise<{ fileId: string; messageId: number | null; backedUpAt: string } | null> {
  const { botToken: tgToken, chatId: tgChatId } = getTelegramConfig();
  if (!tgToken || !tgChatId) return null;
  const primary = detectTelegramUploadMethod(fileName, mimeType, buffer.length);
  const methods = primary.endpoint === 'sendDocument' ? [primary] : [primary, { endpoint: 'sendDocument', field: 'document' }];
  for (const methodCfg of methods) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const form = new FormData();
        form.append('chat_id', tgChatId);
        form.append('caption', String(fileName || '').slice(0, 1000));
        form.append(methodCfg.field, new Blob([new Uint8Array(buffer)], { type: mimeType || 'application/octet-stream' }), fileName);
        const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken)}/${methodCfg.endpoint}`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(90_000),
        });
        const data: any = await res.json().catch(() => null);
        const fileId = extractTelegramFileId(data?.result);
        const messageId = data?.result?.message_id != null ? Number(data.result.message_id) : null;
        if (res.ok && data?.ok && typeof fileId === 'string' && fileId.trim()) {
          return { fileId: fileId.trim(), messageId, backedUpAt: now() };
        }
        console.warn(`Telegram ${methodCfg.endpoint} failed (attempt ${attempt + 1}):`, res.status, data?.description || '');
        if (res.status < 500 && res.status !== 429) break;
      } catch (err) {
        console.warn(`Telegram ${methodCfg.endpoint} error (attempt ${attempt + 1}):`, err);
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  return null;
}

async function uploadChunkToTelegram(buffer: Buffer, fileName: string, mimeType: string): Promise<string | null> {
  const res = await uploadChunkToTelegramWithMeta(buffer, fileName, mimeType);
  return res?.fileId || null;
}

async function resolveGoogleDriveDownloadSource(
  fileId: string
): Promise<{
  buffer?: Buffer;
  directUrl?: string;
  authHeader?: string;
}> {
  const scriptUrl = getValidatedDriveScriptUrl();
  if (scriptUrl) {
    try {
      const target = new URL(scriptUrl.toString());
      target.searchParams.set('fileId', fileId);
      const scriptRes = await fetch(target.toString(), { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
      const ct = (scriptRes.headers.get('content-type') || '').toLowerCase();
      if (scriptRes.ok && !ct.includes('text/html')) {
        const rawBuf = Buffer.from(await scriptRes.arrayBuffer());
        const trimmedStart = rawBuf.subarray(0, Math.min(rawBuf.length, 32)).toString('utf8').trimStart();
        if (ct.includes('application/json') || trimmedStart.startsWith('{')) {
          let payload: any = null;
          try {
            payload = JSON.parse(rawBuf.toString('utf8'));
          } catch {
            payload = null;
          }
          if (payload?.deleted === true || payload?.trashed === true) {
            throw new DriveFileDeletedError(String(payload?.error || 'ፋይሉ ከGoogle Drive ተሰርዟል።'));
          }
          if (payload?.error || payload?.status === 'error') {
            const errMsg = String(payload?.error || payload?.message || 'Google Drive file error.');
            if (isDriveMissingErrorText(errMsg)) {
              throw new DriveFileDeletedError(errMsg);
            }
            throw new Error(errMsg);
          }
          const dest = payload?.downloadUrl || payload?.url;
          if (typeof dest === 'string' && dest.trim()) {
            const safeDest = getSafeGoogleDownloadUrl(dest.trim());
            if (safeDest) {
              return {
                directUrl: safeDest.toString(),
                authHeader:
                  typeof payload?.authHeader === 'string' && payload.authHeader.startsWith('Bearer ')
                    ? payload.authHeader
                    : undefined,
              };
            }
          }
          const encoded = payload?.base64 || payload?.data;
          if (typeof encoded === 'string' && encoded.trim()) {
            const cleaned = encoded.includes(',') ? encoded.split(',').pop()! : encoded;
            const decoded = Buffer.from(cleaned, 'base64');
            if (decoded.length > 0) return { buffer: decoded };
          }
        } else if (rawBuf.length > 0) {
          return { buffer: rawBuf };
        }
      }
    } catch (err) {
      if (err instanceof DriveFileDeletedError) throw err;
    }
  }

  return {
    directUrl: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
  };
}

async function fetchFromGoogleDrive(fileId: string, expectPdf: boolean): Promise<Buffer> {
  const source = await resolveGoogleDriveDownloadSource(fileId);
  if (source.buffer) {
    if (expectPdf && !hasPdfSignature(source.buffer)) {
      throw new Error('Google Drive PDF payload failed %PDF- validation.');
    }
    return source.buffer;
  }

  const urlsToTry = [
    source.directUrl,
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&confirm=t&id=${encodeURIComponent(fileId)}`,
  ].filter((u): u is string => Boolean(u));

  let lastErr: Error | null = null;
  for (let i = 0; i < urlsToTry.length; i++) {
    const headers: Record<string, string> = {};
    if (i === 0 && source.authHeader) headers['Authorization'] = source.authHeader;
    const upstream = await fetch(urlsToTry[i], {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
    if (upstream.status === 404 || upstream.status === 410) {
      throw new DriveFileDeletedError(`Google Drive returned HTTP ${upstream.status}.`);
    }
    if (!upstream.ok) {
      lastErr = new Error(`Google Drive download failed (HTTP ${upstream.status}).`);
      continue;
    }
    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/json')) {
      lastErr = new Error(`Google Drive returned invalid content-type (${ct}).`);
      continue;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length === 0) {
      lastErr = new Error('Google Drive returned empty bytes.');
      continue;
    }
    if (expectPdf && !hasPdfSignature(buf)) {
      throw new Error('Google Drive response is not a valid %PDF- document.');
    }
    return buf;
  }

  throw lastErr || new Error('Google Drive download failed.');
}

async function fetchFromTelegram(fileId: string, expectPdf: boolean): Promise<Buffer> {
  const { botToken: tgToken } = getTelegramConfig();
  if (!tgToken) throw new Error('Telegram storage is not configured.');
  const metaRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken)}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const meta: any = await metaRes.json().catch(() => null);
  const filePath = meta?.result?.file_path;
  if (!metaRes.ok || !meta?.ok || !filePath) {
    throw new Error(meta?.description || 'Telegram getFile failed.');
  }
  const fileRes = await fetch(`https://api.telegram.org/file/bot${encodeURIComponent(tgToken)}/${filePath}`);
  const ct = (fileRes.headers.get('content-type') || '').toLowerCase();
  if (!fileRes.ok || ct.includes('text/html') || ct.includes('application/json')) {
    throw new Error(`Telegram file download failed (HTTP ${fileRes.status}).`);
  }
  const buf = Buffer.from(await fileRes.arrayBuffer());
  if (buf.length === 0) throw new Error('Telegram returned an empty file.');
  if (expectPdf && !hasPdfSignature(buf)) {
    throw new Error('Telegram file response is not a valid %PDF- document.');
  }
  return buf;
}

async function trashGoogleDriveFiles(fileIds: Array<string | null | undefined>) {
  const scriptUrl = getValidatedDriveScriptUrl();
  if (!scriptUrl) return;
  const uniqueIds = [...new Set(fileIds.map((id) => String(id || '').trim()).filter(Boolean))];
  for (const fileId of uniqueIds) {
    try {
      const target = new URL(scriptUrl.toString());
      target.searchParams.set('action', 'delete');
      target.searchParams.set('fileId', fileId);
      await fetch(target.toString(), { method: 'GET', redirect: 'follow' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`Google Drive trash skipped (${msg})`);
    }
  }
}

function isRecordExpired(row: any, nowMs = Date.now()): boolean {
  if (!row) return false;
  if (typeof row.telecloudObjectKey === 'string' && row.telecloudObjectKey.trim()) return false;
  if (isTeleDriveOwnedRecord(row)) return false;
  if (row.retentionPolicy === 'UNTIL_UPLOADER_DELETED') return false;
  if (row.storageMode === 'telecloud' || row.storageMode === 'both_redundant' || row.storageMode === 'telegram_perm') return false;
  if (row.expiresAt === null) return false;
  if (Number.isFinite(Number(row.expiresAt)) && Number(row.expiresAt) > 0) {
    return nowMs > Number(row.expiresAt);
  }
  const createdMs = row.createdAt ? Date.parse(String(row.createdAt).replace(' ', 'T') + 'Z') : NaN;
  if (Number.isFinite(createdMs)) {
    return nowMs - createdMs > FILE_TTL_MS;
  }
  return false;
}

function deleteRecordByKindAndId(kind: string, id: string | number) {
  let row: any = null;
  if (kind === 'resource') {
    row = store.resources.get(Number(id));
    store.resources.delete(Number(id));
  } else if (kind === 'material') {
    row = store.materials.get(Number(id));
    store.materials.delete(Number(id));
  } else if (kind === 'report') {
    row = store.reports.get(Number(id));
    store.reports.delete(Number(id));
  } else if (kind === 'finance') {
    row = store.financeTransactions.get(String(id));
    store.financeTransactions.delete(String(id));
  }
  if (row?.uploadId) {
    const stage = store.uploads.get(row.uploadId);
    if (stage) {
      stage.cancelled = true;
      store.uploads.delete(row.uploadId);
    }
  }
  const sk = row?.storageKey || row?.receiptStorageKey;
  if (sk) store.storedFiles.delete(sk);
}

function purgeExpiredServerRecords() {
  const nowMs = Date.now();
  for (const [kind, collection] of [
    ['resource', store.resources] as const,
    ['material', store.materials] as const,
    ['report', store.reports] as const,
  ]) {
    for (const [id, row] of collection.entries()) {
      if (isRecordExpired(row, nowMs)) {
        const driveIds = Array.isArray(row.googleDriveFileIds)
          ? row.googleDriveFileIds
          : extractDriveFileIdFromRecord(row)
          ? [extractDriveFileIdFromRecord(row)]
          : [];
        if (driveIds.length > 0) void trashGoogleDriveFiles(driveIds);
        deleteRecordByKindAndId(kind, id);
      }
    }
  }
}

let lastDriveSyncAt = 0;
async function syncDeletedDriveRecords(force = false) {
  purgeExpiredServerRecords();
  const scriptUrl = getValidatedDriveScriptUrl();
  if (!scriptUrl) return;
  const nowMs = Date.now();
  if (!force && nowMs - lastDriveSyncAt < 20_000) return;
  lastDriveSyncAt = nowMs;

  const tracked: Array<{ kind: 'resource' | 'material' | 'report'; id: number; fileId: string }> = [];
  for (const [kind, collection] of [
    ['resource', store.resources] as const,
    ['material', store.materials] as const,
    ['report', store.reports] as const,
  ]) {
    for (const [id, row] of collection.entries()) {
      const fid =
        (Array.isArray(row.googleDriveFileIds) ? row.googleDriveFileIds.find((x: unknown) => typeof x === 'string' && x.trim()) : '') ||
        extractDriveFileIdFromRecord(row);
      if (fid) tracked.push({ kind, id, fileId: String(fid).trim() });
    }
  }
  if (tracked.length === 0) return;

  const uniqueIds = [...new Set(tracked.map((t) => t.fileId))];
  for (let i = 0; i < uniqueIds.length; i += 60) {
    const batch = uniqueIds.slice(i, i + 60);
    try {
      const target = new URL(scriptUrl.toString());
      target.searchParams.set('action', 'check');
      target.searchParams.set('fileIds', batch.join(','));
      const res = await fetch(target.toString(), { redirect: 'follow', signal: AbortSignal.timeout(15_000) });
      if (!res.ok) continue;
      const data: any = await res.json().catch(() => null);
      const statuses = data?.statuses || data?.results;
      if (!statuses || typeof statuses !== 'object') continue;
      for (const item of tracked) {
        const st = statuses[item.fileId];
        if (st && (st.exists === false || st.trashed === true)) {
          deleteRecordByKindAndId(item.kind, item.id);
        }
      }
    } catch {
      // Ignore transient check errors
    }
  }
}

function makeTraceId(): string {
  return 'tr_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
}

function buildFaultEnvelope(traceId: string, stage: string, targetNode: string, message: string) {
  return { error: message, traceId, stage, targetNode };
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function applyPepperToPassword(password: string, usePepper: boolean): Buffer {
  const raw = String(password || '');
  const rawBuf = Buffer.from(raw, 'utf8');
  if (rawBuf.length > MAX_PASSWORD_UTF8_BYTES) {
    throw new Error('የይለፍ ቃሉ ከ512 ባይት መብለጥ አይችልም።');
  }
  const pepper = String(process.env.PASSWORD_PEPPER || '').trim();
  if (!usePepper || !pepper) return rawBuf;
  return crypto.createHmac('sha256', pepper).update(rawBuf).digest();
}

function hashPassword(password: string, saltBytes: Uint8Array, usePepper = Boolean(process.env.PASSWORD_PEPPER)): Promise<string> {
  return new Promise((resolve, reject) => {
    let keyMaterial: Buffer;
    try {
      keyMaterial = applyPepperToPassword(password, usePepper);
    } catch (err) {
      reject(err);
      return;
    }
    crypto.pbkdf2(keyMaterial, saltBytes, PBKDF2_ITERATIONS, 32, 'sha256', (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey.toString('hex'));
    });
  });
}

async function verifyPassword(user: any, password: string): Promise<boolean> {
  if (Buffer.byteLength(String(password || ''), 'utf8') > MAX_PASSWORD_UTF8_BYTES) return false;
  if (user.passwordHash && user.passwordSalt) {
    const usePepper = Boolean(user.peppered && process.env.PASSWORD_PEPPER);
    const derived = await hashPassword(password, new Uint8Array(user.passwordSalt), usePepper);
    return constantTimeHexEqual(derived, String(user.passwordHash));
  }
  return constantTimeHexEqual(String(user.password || ''), String(password || ''));
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function touchUserPresenceServer(u: any, force = false) {
  if (!u || u.id == null) return;
  const nowMs = Date.now();
  const prevMs = u.lastSeenAt ? new Date(u.lastSeenAt).getTime() : 0;
  if (!force && Number.isFinite(prevMs) && nowMs - prevMs < 60_000) return;
  u.lastSeenAt = new Date(nowMs).toISOString();
  store.users.set(Number(u.id), u);
}

function sanitizeDelegatedPermissions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const key = String(item || '').trim();
    if (DELEGATED_PERMS_SET.has(key) && !out.includes(key)) out.push(key);
  }
  return out;
}

function computeEffectiveDelegatedPermissions(user: any): string[] {
  if (!user) return [];
  if (ADMIN_STAFF_ROLES.includes(user.role)) return [...DELEGATED_PERMISSION_KEYS];
  if (user.role !== 'dept_head' && user.role !== 'dept_member') return [];
  const own = sanitizeDelegatedPermissions(user.delegatedPermissions);
  if (user.role === 'dept_head') return own;
  if (!user.department) return [];
  const headAllowed = new Set<string>();
  for (const h of store.users.values()) {
    if (h.role === 'dept_head' && h.status !== 'DISABLED' && h.department === user.department) {
      for (const p of sanitizeDelegatedPermissions(h.delegatedPermissions)) headAllowed.add(p);
    }
  }
  return own.filter((p) => headAllowed.has(p));
}

function hasActorPerm(actor: any, perm: string): boolean {
  if (!actor) return false;
  if (ADMIN_STAFF_ROLES.includes(actor.role)) return true;
  return computeEffectiveDelegatedPermissions(actor).includes(perm);
}

function canActorUpload(actor: any): boolean {
  if (!actor) return false;
  if ((UPLOADER_ROLES as readonly string[]).includes(actor.role)) return true;
  const perms = computeEffectiveDelegatedPermissions(actor);
  return perms.includes('resources') || perms.includes('finance');
}

function reconcileDeptMemberPermissionsServer(deptId: string | null | undefined) {
  if (!deptId) return;
  const headAllowed = new Set<string>();
  for (const h of store.users.values()) {
    if (h.role === 'dept_head' && h.status !== 'DISABLED' && h.department === deptId) {
      for (const p of sanitizeDelegatedPermissions(h.delegatedPermissions)) headAllowed.add(p);
    }
  }
  for (const m of store.users.values()) {
    if (m.role !== 'dept_member' || m.department !== deptId) continue;
    const cur = sanitizeDelegatedPermissions(m.delegatedPermissions);
    const next = cur.filter((p) => headAllowed.has(p));
    if (next.length !== cur.length) {
      m.delegatedPermissions = next;
      store.users.set(m.id, m);
    }
  }
}

const SAFE_PROFILE_IMAGE_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/;
const MAX_PROFILE_IMAGE_CHARS = 21 * 1024 * 1024;
function sanitizeProfileImage(value: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'የመገለጫ ምስል ቅርጸት ትክክል አይደለም።' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > MAX_PROFILE_IMAGE_CHARS) {
    return { ok: false, error: 'የመገለጫ ምስሉ መጠን ከተፈቀደው ገደብ (15 MB) በልጧል። እባክዎ አነስ ያለ ምስል ይምረጡ።' };
  }
  if (!SAFE_PROFILE_IMAGE_RE.test(trimmed)) {
    return { ok: false, error: 'የሚፈቀዱ የመገለጫ ምስል አይነቶች WebP፣ JPEG እና PNG ብቻ ናቸው።' };
  }
  return { ok: true, value: trimmed };
}

function safeUser(u: any) {
  if (!u) return null;
  const { password: _p, passwordHash: _ph, passwordSalt: _ps, peppered: _pep, ...rest } = u;
  const delegatedPermissions =
    u.role === 'dept_head' || u.role === 'dept_member'
      ? computeEffectiveDelegatedPermissions(u)
      : [];
  const profileImage =
    typeof rest.profileImage === 'string' &&
    rest.profileImage.length <= MAX_PROFILE_IMAGE_CHARS &&
    SAFE_PROFILE_IMAGE_RE.test(rest.profileImage)
      ? rest.profileImage
      : null;
  const active = rest.is_active !== false && (rest.status || 'ACTIVE') !== 'DISABLED';
  const normalizedDept =
    isAdminRole(rest.role)
      ? 'all'
      : isTeacherRole(rest.role)
      ? normalizeRbacDepartment(rest.department, rest.role)
      : rest.department || null;
  const classId = getUserClassId(rest);
  return {
    ...rest,
    email: rest.email || null,
    status: active ? (rest.status || 'ACTIVE') : 'DISABLED',
    is_active: active,
    department: normalizedDept,
    assigned_class_id: classId,
    member_admin_attendance_access: Boolean(rest.member_admin_attendance_access),
    mustChangePassword: Boolean(rest.mustChangePassword),
    tokenVersion: Number(rest.tokenVersion || 1),
    subDeptId: rest.subDeptId || null,
    delegatedPermissions,
    profileImage,
    sessionExpireDays: [30, 90, 180].includes(Number(rest.sessionExpireDays)) ? Number(rest.sessionExpireDays) : 90,
    lastSeenAt: rest.lastSeenAt || null,
  };
}

const sortNewest = (a: any, b: any) =>
  String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || Number(b.id) - Number(a.id);

const sortName = (a: any, b: any) => String(a.fullName || '').localeCompare(String(b.fullName || ''));

interface TelegramPartRecord {
  partIndex: number;
  partLabel: string;
  partFilename: string;
  telegramFileId: string | null;
}

// ---------- In-Memory Store (Mocked Database Layer) ----------
interface UploadStage {
  uploadId: string;
  userId: number;
  originalName: string;
  mimeType: string;
  fileSize: number;
  totalChunks: number;
  chunkSizeBytes?: number;
  chunks: Map<number, Buffer | null>;
  googleDriveFileIds: Map<number, string | null>;
  expectedDriveChunks?: number;
  telegramFileIds: Map<number, string | null>;
  telegramMessageId?: number | null;
  telegramBackedUpAt?: string | null;
  telecloudBucket?: string | null;
  telecloudObjectKey?: string | null;
  telecloudEtag?: string | null;
  telecloudSizeBytes?: number | null;
  teledriveFileId?: string | null;
  providerId?: string | null;
  providerEdition?: 'senapati484' | 'teldrive' | null;
  storageMode?: string | null;
  retentionPolicy?: 'TEMP_21_DAYS' | 'UNTIL_UPLOADER_DELETED';
  remoteChannelId?: string | null;
  remoteMsgId?: number | null;
  previewMsgId?: number | null;
  sha256Hash?: string | null;
  s3UploadId?: string | null;
  partSize?: number;
  totalParts?: number;
  tgFileId?: string | null;
  httpChunkSize?: number;
  totalTgParts?: number;
  isBig?: boolean;
  uploadedChunkIndices?: number[];
  backupStatus?: string;
  telegramParts?: TelegramPartRecord[];
  telegramPartBuffers?: Map<number, Buffer>;
  tempFilePath?: string | null;
  tempFileReadyPromise?: Promise<void>;
  uploadedTempChunks?: Set<number>;
  storageKey?: string;
  finalized: boolean;
  cancelled?: boolean;
  createdAt: number;
}

const seq: Record<string, number> = {
  users: 0,
  resources: 0,
  exams: 0,
  attendance: 0,
  reports: 0,
  directives: 0,
  materials: 0,
  messages: 0,
  sub_departments: 0,
  registration_requests: 0,
  teacher_assignments: 0,
  student_transfers: 0,
};

function nextId(table: string): number {
  seq[table] = (seq[table] || 0) + 1;
  return seq[table];
}

function defaultSystemSettings() {
  return {
    ethiopian_calendar: true,
    absence_alerts: true,
    telegram_bridge_notifications: false,
    registration_approval_queue: true,
    universal_exports: true,
    student_can_message_head: false,
    student_can_message_members: false,
    restrict_order_to_leadership: false,
    message_rate_limit_per_min: 20,
    permanent_storage_provider: 'TELEGRAM',
    telecloud_enabled: false,
    teledrive_enabled: false,
    updatedAt: now(),
    updatedBy: 'system',
  };
}

function defaultDeptPermission(deptId: string) {
  return {
    deptId,
    allowPdf: true,
    allowExcel: true,
    allowDoc: true,
    allowPpt: true,
    allowVideo: true,
    allowAudio: true,
    allowTelegram: true,
    allowGdriveTemp: true,
    updatedAt: now(),
  };
}

const store = {
  users: new Map<number, any>(),
  sessions: new Map<string, { id: string; token: string; sessionId?: string; userId: number; tokenVersion: number; createdAt: string }>(),
  departments: new Map<string, any>(),
  subDepartments: new Map<string, any>(),
  deptPermissions: new Map<string, any>(),
  registrationRequests: new Map<number, any>(),
  teacherAssignments: new Map<number, any>(),
  studentTransfers: new Map<number, any>(),
  resources: new Map<number, any>(),
  exams: new Map<number, any>(),
  attendance: new Map<number, any>(),
  attendanceColumnOrders: new Map<string, string[]>(),
  reports: new Map<number, any>(),
  directives: new Map<number, any>(),
  materials: new Map<number, any>(),
  messages: new Map<number, any>(),
  directMessages: new Map<string, any>(),
  msgRateLimits: new Map<number, { minute: number; count: number }>(),
  uploads: new Map<string, UploadStage>(),
  storedFiles: new Map<
    string,
    {
      buffer: Buffer | null;
      tempFilePath?: string | null;
      fileSize?: number;
      mimeType: string;
      fileName: string;
      googleDriveFileIds: Array<string | null>;
      expectedDriveChunks?: number;
      telegramFileIds: Array<string | null>;
      telegramMessageId?: number | null;
      telegramBackedUpAt?: string | null;
      telecloudBucket?: string | null;
      telecloudObjectKey?: string | null;
      telecloudEtag?: string | null;
      telecloudSizeBytes?: number | null;
      teledriveFileId?: string | null;
      providerId?: string | null;
      providerEdition?: 'senapati484' | 'teldrive' | null;
      storageMode?: string | null;
      retentionPolicy?: 'TEMP_21_DAYS' | 'UNTIL_UPLOADER_DELETED';
      remoteChannelId?: string | null;
      remoteMsgId?: number | null;
      previewMsgId?: number | null;
      sha256Hash?: string | null;
      backupStatus?: string;
      telegramParts?: TelegramPartRecord[];
      telegramPartBuffers?: Map<number, Buffer>;
    }
  >(),
  financeAccounts: new Map<string, any>(),
  financeCategories: new Map<string, any>(),
  financeTransactions: new Map<string, any>(),
  memberContributions: new Map<string, any>(),
  passwordResetOtps: new Map<
    string,
    { id: string; userId: number; email: string; otpHash: string; expiresAt: number; attempts: number; usedAt: number | null; createdAt: number }
  >(),
  otpRateLimits: new Map<string, { count: number; expiresAt: number }>(),
  auditLogs: [] as any[],
  healthLogs: [] as any[],
  systemSettings: defaultSystemSettings(),
  telegramConfig: {
    driveScriptUrl: '',
    botToken: '',
    chatId: '',
    folderId: '',
    autoRelayOnDriveUpload: true,
    telegramBackupEnabled: true,
    botUsername: null as string | null,
    updatedAt: null as string | null,
    updatedBy: null as string | null,
  },
  telecloudConfig: {
    enabled: false,
    endpointUrl: '',
    region: 'af-east-1',
    bucketName: '',
    accessKeyId: '',
    secretAccessKey: '',
    keyPrefix: 'senbet/',
    permanentStorageProvider: 'TELEGRAM',
    updatedAt: null as string | null,
    updatedBy: null as string | null,
  },
  teledriveConfig: {
    enabled: false,
    edition: 'senapati484' as 'senapati484' | 'teldrive',
    endpointUrl: '',
    apiToken: '',
    botToken: '',
    channelId: '',
    apiId: '',
    apiHash: '',
    phoneNumber: '',
    sessionString: '',
    accountName: null as string | null,
    accountUsername: null as string | null,
    isPremiumTelegram: false,
    permanentStorageProvider: 'TELEGRAM',
    updatedAt: null as string | null,
    updatedBy: null as string | null,
  },
  teledriveAuthPending: new Map<string, any>(),
  otpConfig: {
    resendApiKey: '',
    resendFromEmail: '',
    gasOtpUrl: '',
    gasHmacSecret: '',
  },
  tidbShards: new Map<string, any>(),
  tidbShardStatus: new Map<string, any>(),
  driveAccounts: new Map<string, any>(),
  driveQuotas: new Map<string, any>(),
};

function getDeptPermission(deptId: string) {
  const existing = store.deptPermissions.get(deptId);
  if (existing) return existing;
  const dept = store.departments.get(deptId);
  const def = defaultDeptPermission(deptId);
  if (dept && dept.allowsMedia) {
    def.allowVideo = true;
    def.allowAudio = true;
  }
  return def;
}

function recordAuditLog(actor: any, action: string, entityType: string | null, entityId: string | number | null, details: any = '', traceId: string | null = null) {
  store.auditLogs.unshift({
    id: crypto.randomUUID().replace(/-/g, ''),
    actor_id: actor?.id != null ? String(actor.id) : null,
    actor_name: actor?.fullName || actor?.username || 'System',
    actor_role: actor?.role || 'system',
    action: String(action),
    entity_type: entityType ? String(entityType) : null,
    entity_id: entityId != null ? String(entityId) : null,
    details: typeof details === 'string' ? details.slice(0, 1500) : JSON.stringify(details).slice(0, 1500),
    trace_id: traceId,
    created_at: now(),
  });
  if (store.auditLogs.length > 500) store.auditLogs.length = 500;
}

function logHealthEvent(params: { traceId?: string; stage: string; targetNode: string; message: string; details?: string; statusCode?: number }) {
  store.healthLogs.unshift({
    id: crypto.randomUUID().replace(/-/g, ''),
    trace_id: String(params.traceId || makeTraceId()),
    stage: String(params.stage || 'CLOUDFLARE_EDGE'),
    target_node: String(params.targetNode || 'server'),
    message: String(params.message || 'Unknown failure').slice(0, 500),
    details: String(params.details || '').slice(0, 1000),
    status_code: Number(params.statusCode || 500),
    created_at: Date.now(),
  });
  if (store.healthLogs.length > 300) store.healthLogs.length = 300;
}

async function seedDatabase() {
  if (store.users.size > 0) return;

  const initialDepts: Array<[string, string, string, boolean]> = [
    ['education', 'ትምህርት ክፍል', 'የትምህርት ካሪኩለም፣ የመጽሐፍ ቅዱስና የቤተ ክርስቲያን ታሪክ ትምህርቶች አስተባባሪ', true],
    ['choir', 'መዝሙር ክፍል', 'የመዝሙር ልምምድ፣ የበገናና የከበሮ አገልግሎት (PDF፣ ኦዲዮ እና ቪዲዮ ግብአቶች)', true],
    ['property', 'ንብረት ክፍል', 'የሰንበት ትምህርት ቤቱ ንብረቶች፣ መጻሕፍትና ቁሳቁስ አስተዳደር', true],
    ['charity', 'በጎ አድራጎት ክፍል', 'የድጋፍ፣ የጉብኝት እና የበጎ አድራጎት አገልግሎት ማስተባበሪያ', true],
    ['member_admin', 'አባላት አስተዳደር ክፍል', 'የአባላት መረጃ፣ ስነ-ምግባርና ለሁሉም ክፍሎች መልእክት ማስተላለፊያ', true],
  ];

  for (const [id, label, description, allowsMedia] of initialDepts) {
    store.departments.set(id, { id, label, description, allowsMedia, createdAt: now() });
    store.deptPermissions.set(id, defaultDeptPermission(id));
  }

  store.financeAccounts.set('acc_cash', { id: 'acc_cash', name: 'የሰንበት ካዝና (Cash)', accountType: 'cash', currentBalanceCents: 0, isActive: true, createdAt: now() });
  store.financeAccounts.set('acc_bank', { id: 'acc_bank', name: 'የባንክ ሂሳብ (Bank)', accountType: 'bank', currentBalanceCents: 0, isActive: true, createdAt: now() });
  const initialCats: Array<[string, string, 'income' | 'expense', string | null]> = [
    ['cat_monthly', 'ወርሃዊ መዋጮ (Monthly Dues)', 'income', 'member_admin'],
    ['cat_donation', 'ልዩ ስጦታ / በጎ አድራጎት', 'income', 'charity'],
    ['cat_event', 'የበዓልና መርሐ ግብር ገቢ', 'income', null],
    ['cat_materials', 'የትምህርትና ንብረት ወጪ', 'expense', 'property'],
    ['cat_choir', 'የመዝሙር ክፍል ወጪ', 'expense', 'choir'],
    ['cat_other', 'አጠቃላይ ገቢ/ወጪ', 'expense', null],
  ];
  for (const [id, name, txType, deptId] of initialCats) {
    store.financeCategories.set(id, { id, name, txType, deptId, createdAt: now() });
  }

  const salt = crypto.randomBytes(16);
  const peppered = Boolean(process.env.PASSWORD_PEPPER);
  const hash = await hashPassword('admin123', salt, peppered);
  store.users.set(1, {
    id: 1,
    username: 'admin',
    email: 'admin@senbet.local',
    passwordHash: hash,
    passwordSalt: Array.from(salt),
    peppered,
    fullName: 'SENBET Administrator',
    role: 'head',
    status: 'ACTIVE',
    mustChangePassword: false,
    tokenVersion: 1,
    age: 32,
    educationLevel: 'ዲግሪ',
    assignedGrade: null,
    department: null,
    subDeptId: null,
    subject: null,
    phone: null,
    createdAt: now(),
  });
  seq.users = 1;
}

const SESSION_EXPIRE_OPTIONS = [30, 90, 180];
const DEFAULT_SESSION_EXPIRE_DAYS = 90;
const SESSION_LAST_ACTIVE_THROTTLE_MS = 5 * 60 * 1000;

interface UserSessionRow {
  id: string;
  user_id: string;
  device_name: string;
  device_type: 'mobile' | 'tablet' | 'desktop';
  browser_name: string;
  ip_address: string;
  location: string;
  created_at: string;
  last_active_at: string;
  revoked_at: string | null;
}

const userSessionsStore = new Map<string, UserSessionRow>();

function sanitizeSessionExpireDays(val: unknown): number {
  const n = Number(val);
  return SESSION_EXPIRE_OPTIONS.includes(n) ? n : DEFAULT_SESSION_EXPIRE_DAYS;
}

function parseClientDeviceMeta(req?: Request) {
  const ua = String(req?.headers?.['user-agent'] || '');
  let device_type: 'mobile' | 'tablet' | 'desktop' = 'desktop';
  if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua)) {
    device_type = 'tablet';
  } else if (/mobile|iphone|ipod|android|blackberry|iemobile|opera mini/i.test(ua)) {
    device_type = 'mobile';
  }

  let browser_name = 'Browser';
  if (/Edg\//i.test(ua)) browser_name = 'Microsoft Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser_name = 'Opera';
  else if (/SamsungBrowser/i.test(ua)) browser_name = 'Samsung Internet';
  else if (/Firefox\/|FxiOS/i.test(ua)) browser_name = 'Firefox';
  else if (/Chrome\/|CriOS/i.test(ua)) browser_name = 'Chrome';
  else if (/Safari\//i.test(ua)) browser_name = 'Safari';

  let os_name = 'Unknown OS';
  if (/iPhone/i.test(ua)) os_name = 'iPhone';
  else if (/iPad/i.test(ua)) os_name = 'iPad';
  else if (/Android/i.test(ua)) os_name = 'Android';
  else if (/Windows NT/i.test(ua)) os_name = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os_name = 'macOS';
  else if (/CrOS/i.test(ua)) os_name = 'ChromeOS';
  else if (/Linux/i.test(ua)) os_name = 'Linux';

  const device_name = `${browser_name} on ${os_name}`.slice(0, 120);
  const ipHeader = String(req?.headers?.['cf-connecting-ip'] || req?.headers?.['x-forwarded-for'] || req?.ip || 'Unknown');
  const ip_address = (ipHeader.split(',')[0] || 'Unknown').trim().slice(0, 45) || 'Unknown';
  const city = String(req?.headers?.['cf-ipcity'] || '').trim();
  const country = String(req?.headers?.['cf-ipcountry'] || '').trim();
  const location = ([city, country].filter(Boolean).join(', ') || 'Unknown').slice(0, 100);

  return { device_name, device_type, browser_name: browser_name.slice(0, 60), ip_address, location };
}

function makeSessionId(): string {
  return crypto.randomBytes(18).toString('base64url');
}

function revokeUserSessionRowLocal(sessionId: string, userId: number | string) {
  const row = userSessionsStore.get(sessionId);
  if (row && String(row.user_id) === String(userId) && !row.revoked_at) {
    row.revoked_at = now();
    userSessionsStore.set(sessionId, row);
  }
  for (const [token, s] of store.sessions.entries()) {
    if (String(s.userId) === String(userId) && String(s.sessionId) === String(sessionId)) {
      store.sessions.delete(token);
    }
  }
}

function makeToken(user: any, req?: Request): string {
  const token = crypto.randomBytes(24).toString('hex');
  const sessionId = makeSessionId();
  const ts = now();
  const meta = parseClientDeviceMeta(req);
  userSessionsStore.set(sessionId, {
    id: sessionId,
    user_id: String(user.id),
    ...meta,
    created_at: ts,
    last_active_at: ts,
    revoked_at: null,
  });
  store.sessions.set(token, {
    id: token,
    token,
    sessionId,
    userId: user.id,
    tokenVersion: Number(user.tokenVersion || 1),
    createdAt: ts,
  });
  return token;
}

function invalidateUserSessions(userId: number) {
  const ts = now();
  for (const [sid, row] of userSessionsStore.entries()) {
    if (String(row.user_id) === String(userId) && !row.revoked_at) {
      row.revoked_at = ts;
      userSessionsStore.set(sid, row);
    }
  }
  for (const [token, s] of store.sessions.entries()) {
    if (s.userId === userId) store.sessions.delete(token);
  }
}

function publicFileRecord(row: any, kind: 'resource' | 'material' | 'report') {
  const {
    storageKey: _sk,
    storageChunks: _sc,
    googleDriveFileId: _gdf,
    googleDriveFileIds: _gdfs,
    telegramFileId: _tf,
    telegramFileIds: _tfs,
    telegramParts,
    ...safe
  } = row;
  const download = `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}`;
  const hasDrive = Boolean(
    extractDriveFileIdFromRecord(row) ||
    (Array.isArray(row?.googleDriveFileIds) && row.googleDriveFileIds.some((id: unknown) => Boolean(id)))
  );
  const resolvedTgId = rowTelegramFileId(row);
  const hasTelegram = Boolean(resolvedTgId);
  const hasTeleCloud = Boolean(typeof row?.telecloudObjectKey === 'string' && row.telecloudObjectKey.trim());
  const hasTeleDrive = isTeleDriveOwnedRecord(row);
  const backupMeta = {
    driveBackedUp: hasDrive,
    telegramBackedUp: hasTelegram,
    telegramMessageId: row.telegramMessageId != null ? Number(row.telegramMessageId) : null,
    telegramBackedUpAt: row.telegramBackedUpAt || null,
    telecloudBackedUp: hasTeleCloud,
    telecloudBucket: row.telecloudBucket || null,
    telecloudObjectKey: row.telecloudObjectKey || null,
    telecloudEtag: row.telecloudEtag || null,
    telecloudSizeBytes: row.telecloudSizeBytes != null ? Number(row.telecloudSizeBytes) : null,
    teledriveBackedUp: hasTeleDrive,
    teledriveFileId: row.teledriveFileId || null,
    providerId: row.providerId || (hasTeleDrive ? 'TELEDRIVE' : hasTeleCloud ? 'TELECLOUD' : 'DRIVE'),
    providerEdition: row.providerEdition || null,
    storageMode: row.storageMode || (hasTeleDrive ? 'teledrive' : hasTeleCloud ? 'telecloud' : 'both'),
    retentionPolicy:
      row.retentionPolicy ||
      (hasTeleDrive || hasTeleCloud || row.expiresAt === null ? 'UNTIL_UPLOADER_DELETED' : 'TEMP_21_DAYS'),
    expiresAt: row.expiresAt ?? null,
    remoteChannelId: row.remoteChannelId || null,
    remoteMsgId: row.remoteMsgId != null ? Number(row.remoteMsgId) : null,
    previewMsgId: row.previewMsgId != null ? Number(row.previewMsgId) : null,
    previewCompanionUrl: row.previewMsgId ? `/api/files/preview?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}&companion=1` : null,
    sha256Hash: row.sha256Hash || null,
    backupStatus: computeBackupStatus(row, getTelegramConfig()),
    restoreUrl: hasTelegram ? `/api/files/telegram-restore?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}` : null,
  };
  if (kind === 'report') return { ...safe, ...backupMeta, pdfUrl: row.pdfName ? download : null };
  const safeTelegramParts =
    Array.isArray(telegramParts) && telegramParts.length > 0
      ? telegramParts
          .slice()
          .sort((a: any, b: any) => Number(a.partIndex) - Number(b.partIndex))
          .map((p: any) => ({
            partIndex: Number(p.partIndex),
            partLabel: String(p.partLabel || p.partFilename || `Part ${Number(p.partIndex) + 1}`),
            partFilename: preserveFileName(p.partFilename || row.fileName),
            previewUrl: `/api/files/preview?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}&tgPart=${encodeURIComponent(p.partIndex)}`,
            downloadUrl: `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}&tgPart=${encodeURIComponent(p.partIndex)}`,
          }))
      : undefined;
  return { ...safe, ...backupMeta, fileUrl: download, ...(safeTelegramParts ? { telegramParts: safeTelegramParts } : {}) };
}

function getTelegramConfig() {
  const adminScriptUrl = String(store.telegramConfig.driveScriptUrl || '').trim();
  const envScriptUrl = String(process.env.GOOGLE_DRIVE_SCRIPT_URL || '').trim();
  const driveScriptUrl = adminScriptUrl || envScriptUrl;
  const driveScriptSource: 'admin' | 'env' | 'none' =
    adminScriptUrl ? 'admin' : envScriptUrl ? 'env' : 'none';
  const adminToken = String(store.telegramConfig.botToken || '').trim();
  const adminChatId = String(store.telegramConfig.chatId || '').trim();
  const envToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const envChatId = String(process.env.TELEGRAM_STORAGE_CHAT_ID || '').trim();
  const botToken = adminToken || envToken;
  const chatId = adminChatId || envChatId;
  const folderId = String(store.telegramConfig.folderId || process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim();
  const source: 'admin' | 'env' | 'none' =
    adminToken && adminChatId ? 'admin' : envToken && envChatId ? 'env' : 'none';
  const telegramBackupEnabled = store.telegramConfig.telegramBackupEnabled !== undefined
    ? Boolean(store.telegramConfig.telegramBackupEnabled)
    : store.telegramConfig.autoRelayOnDriveUpload !== false;

  return {
    driveScriptUrl,
    driveScriptSource,
    botToken,
    chatId,
    folderId,
    autoRelayOnDriveUpload: telegramBackupEnabled,
    telegramBackupEnabled,
    botUsername: store.telegramConfig.botUsername,
    updatedAt: store.telegramConfig.updatedAt,
    updatedBy: store.telegramConfig.updatedBy,
    source,
  };
}

function getOtpEmailConfig() {
  return {
    resendApiKey: String(store.otpConfig.resendApiKey || process.env.RESEND_API_KEY || '').trim(),
    resendFromEmail: String(store.otpConfig.resendFromEmail || process.env.RESEND_FROM_EMAIL || process.env.OTP_FROM_EMAIL || 'SENBET Portal <onboarding@resend.dev>').trim(),
    gasOtpUrl: String(store.otpConfig.gasOtpUrl || process.env.GAS_OTP_URL || '').trim(),
    gasHmacSecret: String(store.otpConfig.gasHmacSecret || process.env.GAS_HMAC_SECRET || '').trim(),
  };
}

function maskBotToken(token: string): string {
  const t = String(token || '').trim();
  if (!t) return '';
  if (t.length <= 10) return '****';
  return `${t.slice(0, 5)}...${t.slice(-4)}`;
}

function isTelegramConfigured(): boolean {
  const cfg = getTelegramConfig();
  return Boolean(cfg.botToken && cfg.chatId);
}

async function verifyTelegramBotAndChat(botToken: string, chatId: string): Promise<{ ok: boolean; botUsername: string | null; chatTitle?: string | null; error?: string }> {
  try {
    const meRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/getMe`, {
      signal: AbortSignal.timeout(10_000),
    });
    const meData: any = await meRes.json().catch(() => null);
    if (!meRes.ok || !meData?.ok) {
      return { ok: false, botUsername: null, error: meData?.description || `Telegram Bot verification failed (HTTP ${meRes.status})` };
    }
    const botUsername = meData?.result?.username || null;
    const chatRes = await fetch(
      `https://api.telegram.org/bot${encodeURIComponent(botToken)}/getChat?chat_id=${encodeURIComponent(chatId)}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    const chatData: any = await chatRes.json().catch(() => null);
    if (!chatRes.ok || !chatData?.ok) {
      return {
        ok: false,
        botUsername,
        error: chatData?.description || `Telegram Chat ID (${chatId}) verification failed (HTTP ${chatRes.status})`,
      };
    }
    return {
      ok: true,
      botUsername,
      chatTitle: chatData?.result?.title || chatData?.result?.username || null,
    };
  } catch (err: any) {
    return { ok: false, botUsername: null, error: String(err?.message || err || 'Telegram network error') };
  }
}

async function callDriveAppsScriptAction(action: string, payload: Record<string, any>): Promise<any> {
  const scriptUrl = getValidatedDriveScriptUrl();
  if (!scriptUrl) {
    throw new Error('Google Drive Apps Script URL is not configured.');
  }
  const target = new URL(scriptUrl.toString());
  target.searchParams.set('action', action);
  const res = await fetch(target.toString(), {
    method: 'POST',
    headers: { 'content-type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(signGasPayload({ action, ...payload })),
    redirect: 'follow',
    signal: AbortSignal.timeout(90_000),
  });
  const raw = await res.text();
  let parsed: any = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok || !parsed) {
    throw new Error(`Google Apps Script ${action} failed (HTTP ${res.status})`);
  }
  return parsed;
}

function attachTelegramFileIdToRecords(
  uploadId: string,
  chunkIndex: number,
  tgFileId: string,
  meta?: { messageId?: number | null; backedUpAt?: string | null }
) {
  const tgCfg = getTelegramConfig();
  const backedUpAt = meta?.backedUpAt || now();
  const stage = store.uploads.get(uploadId);
  if (stage) {
    stage.telegramFileIds.set(chunkIndex, tgFileId);
    if (meta?.messageId !== undefined) stage.telegramMessageId = meta.messageId;
    stage.telegramBackedUpAt = stage.telegramBackedUpAt || backedUpAt;
    stage.backupStatus = computeBackupStatus({ ...stage, telegramFileIds: [tgFileId] }, tgCfg);
    if (stage.storageKey) {
      const stored = store.storedFiles.get(stage.storageKey);
      if (stored) {
        stored.telegramFileIds[chunkIndex] = tgFileId;
        if (meta?.messageId !== undefined) stored.telegramMessageId = meta.messageId;
        stored.telegramBackedUpAt = stored.telegramBackedUpAt || backedUpAt;
        stored.backupStatus = stage.backupStatus;
      }
    }
  }
  for (const collection of [store.resources, store.materials, store.reports]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage?.storageKey && row.storageKey === stage.storageKey)) {
        if (!Array.isArray(row.telegramFileIds)) row.telegramFileIds = [];
        row.telegramFileIds[chunkIndex] = tgFileId;
        if (meta?.messageId !== undefined) row.telegramMessageId = meta.messageId;
        row.telegramBackedUpAt = row.telegramBackedUpAt || backedUpAt;
        row.backupStatus = computeBackupStatus(row, tgCfg);
      }
    }
  }
}

function attachGoogleDriveFileIdToRecords(uploadId: string, chunkIndex: number, driveFileId: string) {
  const stage = store.uploads.get(uploadId);
  if (stage) {
    stage.googleDriveFileIds.set(chunkIndex, driveFileId);
    if (stage.storageKey) {
      const stored = store.storedFiles.get(stage.storageKey);
      if (stored) stored.googleDriveFileIds[chunkIndex] = driveFileId;
    }
  }
  for (const collection of [store.resources, store.materials, store.reports]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage?.storageKey && row.storageKey === stage.storageKey)) {
        if (!Array.isArray(row.googleDriveFileIds)) row.googleDriveFileIds = [];
        row.googleDriveFileIds[chunkIndex] = driveFileId;
        if (!row.googleDriveFileId && chunkIndex === 0) {
          row.googleDriveFileId = driveFileId;
        }
      }
    }
  }
}

function setExpectedDriveChunksOnRecords(uploadId: string, expectedCount: number) {
  const stage = store.uploads.get(uploadId);
  if (stage) {
    stage.expectedDriveChunks = expectedCount;
    if (stage.storageKey) {
      const stored = store.storedFiles.get(stage.storageKey);
      if (stored) stored.expectedDriveChunks = expectedCount;
    }
  }
  for (const collection of [store.resources, store.materials, store.reports]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage?.storageKey && row.storageKey === stage.storageKey)) {
        row.expectedDriveChunks = expectedCount;
      }
    }
  }
}

async function buildChunkedTelegramParts(
  sourceBuffer: Buffer,
  fileName: string,
  mimeType: string
): Promise<{
  parts: Array<{ partIndex: number; partLabel: string; partFilename: string; mimeType: string; buffer: Buffer }>;
}> {
  const safeName = preserveFileName(fileName);
  const dotIdx = safeName.lastIndexOf('.');
  const baseName = dotIdx > 0 ? safeName.slice(0, dotIdx) : safeName;
  const srcExt = dotIdx > 0 ? safeName.slice(dotIdx + 1).toLowerCase() : 'bin';
  const rType = resourceType(safeName, mimeType);

  if (sourceBuffer.length <= TELEGRAM_CHUNK_BYTES) {
    return {
      parts: [
        {
          partIndex: 0,
          partLabel: safeName,
          partFilename: safeName,
          mimeType,
          buffer: sourceBuffer,
        },
      ],
    };
  }

  // 1. Audio/Video -> clean playable < 14.5 MB segments via ffmpeg
  if ((rType === 'audio' || rType === 'video') && (await checkFfmpegAvailable())) {
    const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'senbet-tg-'));
    try {
      const inputPath = path.join(workDir, `input.${srcExt || 'mp4'}`);
      await fs.promises.writeFile(inputPath, sourceBuffer);

      const { stdout: probeOut } = await execFileAsync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', inputPath],
        { timeout: 15_000 }
      );
      const probeData: any = JSON.parse(probeOut || '{}');
      const totalDurSec = Math.max(1, Number(probeData?.format?.duration || 0));
      const hasVideoStream = Array.isArray(probeData?.streams)
        ? probeData.streams.some((s: any) => s.codec_type === 'video')
        : rType === 'video';
      const outExt = hasVideoStream ? 'mp4' : srcExt === 'mp3' ? 'mp3' : 'm4a';
      const outMime = hasVideoStream ? 'video/mp4' : outExt === 'mp3' ? 'audio/mpeg' : 'audio/mp4';

      const readSegments = async (patternPrefix: string) => {
        const files = (await fs.promises.readdir(workDir))
          .filter((f) => f.startsWith(patternPrefix))
          .sort();
        const list: Array<{ path: string; size: number; durSec: number }> = [];
        for (const f of files) {
          const fp = path.join(workDir, f);
          const st = await fs.promises.stat(fp);
          let segDur = 0;
          try {
            const { stdout: dOut } = await execFileAsync(
              'ffprobe',
              ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', fp],
              { timeout: 10_000 }
            );
            segDur = Number(String(dOut || '').trim()) || 0;
          } catch {
            segDur = 0;
          }
          list.push({ path: fp, size: st.size, durSec: segDur });
        }
        return list;
      };

      let segTimeSec = Math.max(4, Math.min(300, Math.floor((totalDurSec * 10_500_000) / Math.max(1, sourceBuffer.length))));
      let segments: Array<{ path: string; size: number; durSec: number }> = [];

      if (hasVideoStream) {
        const copyPrefix = 'copy_';
        try {
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-v',
              'error',
              '-i',
              inputPath,
              '-c',
              'copy',
              '-f',
              'segment',
              '-segment_time',
              String(segTimeSec),
              '-reset_timestamps',
              '1',
              '-movflags',
              '+faststart',
              path.join(workDir, `${copyPrefix}%03d.mp4`),
            ],
            { timeout: 60_000 }
          );
          segments = await readSegments(copyPrefix);
        } catch {
          segments = [];
        }

        if (segments.length === 0 || segments.some((s) => s.size <= 0 || s.size > TELEGRAM_CHUNK_BYTES)) {
          for (let attempt = 0; attempt < 2; attempt++) {
            const encPrefix = `enc${attempt}_`;
            await execFileAsync(
              'ffmpeg',
              [
                '-y',
                '-v',
                'error',
                '-i',
                inputPath,
                '-c:v',
                'libx264',
                '-preset',
                'veryfast',
                '-crf',
                attempt === 0 ? '23' : '27',
                '-pix_fmt',
                'yuv420p',
                '-g',
                '48',
                '-keyint_min',
                '48',
                '-sc_threshold',
                '0',
                '-force_key_frames',
                'expr:gte(t,n_forced*2)',
                '-c:a',
                'aac',
                '-b:a',
                '128k',
                '-f',
                'segment',
                '-segment_time',
                String(segTimeSec),
                '-reset_timestamps',
                '1',
                '-movflags',
                '+faststart',
                path.join(workDir, `${encPrefix}%03d.mp4`),
              ],
              { timeout: 240_000 }
            );
            segments = await readSegments(encPrefix);
            const maxSegSize = Math.max(0, ...segments.map((s) => s.size));
            if (segments.length > 0 && maxSegSize <= TELEGRAM_CHUNK_BYTES && segments.every((s) => s.size > 0)) {
              break;
            }
            if (maxSegSize > TELEGRAM_CHUNK_BYTES) {
              segTimeSec = Math.max(2, Math.floor((segTimeSec * 10_000_000) / maxSegSize));
            }
          }
        }
      } else {
        const audioPrefix = 'aud_';
        const audioArgs =
          outExt === 'mp3'
            ? ['-c:a', 'libmp3lame', '-b:a', '192k']
            : ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-v',
            'error',
            '-i',
            inputPath,
            '-vn',
            ...audioArgs,
            '-f',
            'segment',
            '-segment_time',
            String(segTimeSec),
            '-reset_timestamps',
            '1',
            path.join(workDir, `${audioPrefix}%03d.${outExt}`),
          ],
          { timeout: 180_000 }
        );
        segments = await readSegments(audioPrefix);
      }

      if (segments.length > 0 && segments.every((s) => s.size > 0 && s.size <= TELEGRAM_CHUNK_BYTES)) {
        let elapsed = 0;
        const out: Array<{ partIndex: number; partLabel: string; partFilename: string; mimeType: string; buffer: Buffer }> = [];
        for (let idx = 0; idx < segments.length; idx++) {
          const seg = segments[idx];
          const segBuf = await fs.promises.readFile(seg.path);
          const startSec = elapsed;
          const endSec = elapsed + Math.max(0.5, seg.durSec || totalDurSec / segments.length);
          elapsed = endSec;
          out.push({
            partIndex: idx,
            partLabel: `${formatServerTimeLabel(startSec)} – ${formatServerTimeLabel(endSec)}`,
            partFilename: `${baseName}_${formatServerTimeForFile(startSec)}-${formatServerTimeForFile(endSec)}.${outExt}`,
            mimeType: outMime,
            buffer: segBuf,
          });
        }
        return { parts: out };
      }
    } catch (err) {
      console.warn('Server ffmpeg Telegram segmentation failed; falling back to binary chunks:', err);
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // 2. PDF -> clean page-range < 14.5 MB PDFs via pdf-lib
  if (rType === 'pdf' && hasPdfSignature(sourceBuffer)) {
    try {
      const srcDoc = await PDFDocument.load(sourceBuffer, { ignoreEncryption: true });
      const totalPages = srcDoc.getPageCount();
      if (totalPages > 1) {
        const out: Array<{ partIndex: number; partLabel: string; partFilename: string; mimeType: string; buffer: Buffer }> = [];
        let startIdx = 0;
        let avgPerPage = Math.max(1024, sourceBuffer.length / totalPages);
        let singlePageTooLarge = false;
        while (startIdx < totalPages) {
          const estPages = Math.max(1, Math.floor(14_000_000 / avgPerPage));
          let bestEnd = Math.min(totalPages - 1, startIdx + estPages - 1);
          const buildSubset = async (fromIdx: number, toIdx: number) => {
            const subDoc = await PDFDocument.create();
            const indices = Array.from({ length: toIdx - fromIdx + 1 }, (_, k) => fromIdx + k);
            const copied = await subDoc.copyPages(srcDoc, indices);
            for (const p of copied) subDoc.addPage(p);
            return Buffer.from(await subDoc.save());
          };
          let subset = await buildSubset(startIdx, bestEnd);
          while (subset.length > TELEGRAM_CHUNK_BYTES && bestEnd > startIdx) {
            const curPages = bestEnd - startIdx + 1;
            const actualPerPage = subset.length / curPages;
            const nextPages = Math.max(1, Math.min(curPages - 1, Math.floor(13_800_000 / actualPerPage)));
            bestEnd = startIdx + nextPages - 1;
            subset = await buildSubset(startIdx, bestEnd);
          }
          if (subset.length > TELEGRAM_CHUNK_BYTES) {
            singlePageTooLarge = true;
            break;
          }
          const pagesInPart = bestEnd - startIdx + 1;
          avgPerPage = Math.max(1024, avgPerPage * 0.35 + (subset.length / pagesInPart) * 0.65);
          const startPage = startIdx + 1;
          const endPage = bestEnd + 1;
          const partIndex = out.length;
          out.push({
            partIndex,
            partLabel: startPage === endPage ? `Page ${startPage}` : `Pages ${startPage}–${endPage}`,
            partFilename: `${baseName}_Pages_${startPage}-${endPage}.pdf`,
            mimeType: 'application/pdf',
            buffer: subset,
          });
          startIdx = bestEnd + 1;
        }
        if (!singlePageTooLarge && out.length > 0) {
          return { parts: out };
        }
      }
    } catch (err) {
      console.warn('PDF Telegram split failed; falling back to binary chunks:', err);
    }
  }

  // 3. Generic binary chunks <= 14.5 MB
  const out: Array<{ partIndex: number; partLabel: string; partFilename: string; mimeType: string; buffer: Buffer }> = [];
  for (let offset = 0; offset < sourceBuffer.length; offset += TELEGRAM_CHUNK_BYTES) {
    const end = Math.min(sourceBuffer.length, offset + TELEGRAM_CHUNK_BYTES);
    const idx = out.length;
    out.push({
      partIndex: idx,
      partLabel: `Part ${idx + 1}`,
      partFilename: `${safeName}.part-${String(idx + 1).padStart(3, '0')}`,
      mimeType,
      buffer: sourceBuffer.subarray(offset, end),
    });
  }
  return { parts: out };
}

async function mirrorDriveFileToTelegramBackground(params: {
  uploadId: string;
  googleDriveFileId: string;
  fileName: string;
  mimeType: string;
}) {
  const tgCfg = getTelegramConfig();
  if (!tgCfg.botToken || !tgCfg.chatId || !tgCfg.autoRelayOnDriveUpload) return;
  const stage = store.uploads.get(params.uploadId);
  if (stage?.cancelled) return;
  if (Array.isArray(stage?.telegramParts) && stage.telegramParts.some((p) => Boolean(p?.telegramFileId))) {
    return;
  }
  try {
    const safeName = preserveFileName(params.fileName);
    const localChunks: Buffer[] = [];
    if (stage && stage.chunks.size === stage.totalChunks) {
      for (let i = 0; i < stage.totalChunks; i++) {
        const b = stage.chunks.get(i);
        if (b) localChunks.push(b);
      }
    }
    const localBuf = localChunks.length === stage?.totalChunks && localChunks.length > 0
      ? Buffer.concat(localChunks)
      : null;

    // 1. If file <= 20 MiB and Google Apps Script is configured, ask Drive folder script to relay directly to Telegram
    if (
      params.googleDriveFileId &&
      getValidatedDriveScriptUrl() &&
      (!stage?.fileSize || stage.fileSize <= 20 * 1024 * 1024)
    ) {
      try {
        const relay = await callDriveAppsScriptAction('relayToTelegram', {
          fileId: params.googleDriveFileId,
          botToken: tgCfg.botToken,
          chatId: tgCfg.chatId,
          fileName: safeName,
        });
        if (relay?.ok && relay.telegramFileId) {
          const partRecords: TelegramPartRecord[] = [{
            partIndex: 0,
            partLabel: safeName,
            partFilename: safeName,
            telegramFileId: String(relay.telegramFileId),
          }];
          attachTelegramFileIdToRecords(params.uploadId, 0, String(relay.telegramFileId), {
            messageId: relay.telegramMessageId != null ? Number(relay.telegramMessageId) : null,
            backedUpAt: relay.telegramBackedUpAt ? String(relay.telegramBackedUpAt) : now(),
          });
          if (stage) {
            stage.telegramParts = partRecords;
            if (stage.storageKey) {
              const stored = store.storedFiles.get(stage.storageKey);
              if (stored) stored.telegramParts = partRecords.slice();
            }
          }
          for (const collection of [store.resources, store.materials, store.reports]) {
            for (const row of collection.values()) {
              if (row.uploadId === params.uploadId || (stage?.storageKey && row.storageKey === stage.storageKey)) {
                row.telegramParts = partRecords.slice();
                row.telegramFileIds = partRecords.map((p) => p.telegramFileId);
                row.telegramMessageId = relay.telegramMessageId != null ? Number(relay.telegramMessageId) : row.telegramMessageId ?? null;
                row.telegramBackedUpAt = row.telegramBackedUpAt || now();
                row.backupStatus = computeBackupStatus(row, tgCfg);
              }
            }
          }
          return;
        }
      } catch (gasErr) {
        console.warn('Apps Script relayToTelegram fallback to server:', gasErr);
      }
    }

    // 2. Fetch from Google Drive (or use buffered upload bytes) and send chunked parts to Telegram
    const buf =
      localBuf ||
      (await fetchFromGoogleDrive(
        params.googleDriveFileId,
        isPdfMimeOrName(params.fileName, params.mimeType)
      ));
    const { parts } = await buildChunkedTelegramParts(buf, params.fileName, params.mimeType);
    const partRecords: TelegramPartRecord[] = [];
    for (const part of parts) {
      if (stage?.cancelled) return;
      const tgMeta = await uploadChunkToTelegramWithMeta(part.buffer, part.partFilename, part.mimeType);
      if (!tgMeta?.fileId) return;
      attachTelegramFileIdToRecords(params.uploadId, part.partIndex, tgMeta.fileId, {
        messageId: tgMeta.messageId,
        backedUpAt: tgMeta.backedUpAt,
      });
      partRecords.push({
        partIndex: part.partIndex,
        partLabel: part.partLabel,
        partFilename: part.partFilename,
        telegramFileId: tgMeta.fileId,
      });
    }
    if (stage) {
      stage.telegramParts = partRecords;
      if (stage.storageKey) {
        const stored = store.storedFiles.get(stage.storageKey);
        if (stored) stored.telegramParts = partRecords.slice();
      }
    }
    for (const collection of [store.resources, store.materials, store.reports]) {
      for (const row of collection.values()) {
        if (row.uploadId === params.uploadId || (stage?.storageKey && row.storageKey === stage.storageKey)) {
          row.telegramParts = partRecords.slice();
          row.telegramFileIds = partRecords.map((p) => p.telegramFileId);
          row.telegramBackedUpAt = row.telegramBackedUpAt || now();
          row.backupStatus = computeBackupStatus(row, tgCfg);
        }
      }
    }
  } catch (err) {
    console.warn('Background Drive -> Telegram chunk mirror failed:', err);
  }
}

function finalizeToStoredFile(uploadId: string, actorId: number) {
  const stage = store.uploads.get(uploadId);
  if (!stage || !stage.finalized || stage.userId !== actorId) return null;
  if (stage.storageKey && store.storedFiles.has(stage.storageKey)) {
    const existing = store.storedFiles.get(stage.storageKey)!;
    return {
      fileKey: stage.storageKey,
      uploadId,
      fileName: existing.fileName,
      mimeType: existing.mimeType,
      fileSize: existing.fileSize,
      googleDriveFileIds: existing.googleDriveFileIds,
      expectedDriveChunks: existing.expectedDriveChunks,
      telegramFileIds: existing.telegramFileIds,
      telegramMessageId: existing.telegramMessageId ?? null,
      telegramBackedUpAt: existing.telegramBackedUpAt ?? null,
      telecloudBucket: existing.telecloudBucket ?? null,
      telecloudObjectKey: existing.telecloudObjectKey ?? null,
      telecloudEtag: existing.telecloudEtag ?? null,
      telecloudSizeBytes: existing.telecloudSizeBytes ?? null,
      teledriveFileId: existing.teledriveFileId ?? null,
      providerId: existing.providerId ?? null,
      providerEdition: existing.providerEdition ?? null,
      storageMode: existing.storageMode ?? null,
      retentionPolicy: existing.retentionPolicy ?? 'TEMP_21_DAYS',
      remoteChannelId: existing.remoteChannelId ?? null,
      remoteMsgId: existing.remoteMsgId ?? null,
      previewMsgId: existing.previewMsgId ?? null,
      sha256Hash: existing.sha256Hash ?? null,
      backupStatus: existing.backupStatus,
      telegramParts: existing.telegramParts,
    };
  }
  const ordered: Buffer[] = [];
  for (let i = 0; i < stage.totalChunks; i++) {
    const chunk = stage.chunks.get(i) ?? null;
    if (chunk) ordered.push(chunk);
  }
  const googleDriveFileIds = Array.from(stage.googleDriveFileIds.entries())
    .sort((a, b) => a[0] - b[0])
    .map((entry) => entry[1])
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  const telegramFileIds = Array.from(stage.telegramFileIds.entries())
    .sort((a, b) => a[0] - b[0])
    .map((entry) => entry[1])
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  if (Array.isArray(stage.telegramParts) && stage.telegramParts.length > 0) {
    for (let i = 0; i < stage.telegramParts.length; i++) {
      const partTgId = stage.telegramParts[i]?.telegramFileId ?? stage.telegramFileIds.get(i) ?? null;
      if (partTgId) telegramFileIds[i] = partTgId;
    }
  }
  const buffer = !stage.tempFilePath && ordered.length === stage.totalChunks ? Buffer.concat(ordered) : null;
  if (!buffer && !stage.tempFilePath && googleDriveFileIds.length === 0 && telegramFileIds.length === 0 && !stage.telecloudObjectKey && !stage.teledriveFileId) {
    return null;
  }
  const fileKey = `file_${crypto.randomUUID()}`;
  const name = preserveFileName(stage.originalName);
  const mime = stage.mimeType || mimeFor(name);
  const backupStatus =
    stage.backupStatus ||
    computeBackupStatus({
      googleDriveFileIds,
      telegramFileIds,
      telecloudObjectKey: stage.telecloudObjectKey ?? null,
      teledriveFileId: stage.teledriveFileId ?? null,
      providerId: stage.providerId ?? null,
      storageMode: stage.storageMode ?? null,
    }, getTelegramConfig());
  const retentionPolicy: 'TEMP_21_DAYS' | 'UNTIL_UPLOADER_DELETED' =
    stage.retentionPolicy ||
    (stage.providerId === 'TELEDRIVE' ||
    stage.storageMode === 'teledrive' ||
    Boolean(stage.teledriveFileId) ||
    Boolean(stage.telecloudObjectKey) ||
    stage.storageMode === 'telecloud' ||
    stage.storageMode === 'both_redundant' ||
    stage.storageMode === 'telegram_perm'
      ? 'UNTIL_UPLOADER_DELETED'
      : 'TEMP_21_DAYS');
  stage.storageKey = fileKey;
  store.storedFiles.set(fileKey, {
    buffer,
    tempFilePath: stage.tempFilePath || null,
    fileSize: stage.fileSize,
    mimeType: mime,
    fileName: name,
    googleDriveFileIds,
    expectedDriveChunks: stage.expectedDriveChunks ?? (googleDriveFileIds.length > 0 ? googleDriveFileIds.length : undefined),
    telegramFileIds,
    telegramMessageId: stage.telegramMessageId ?? null,
    telegramBackedUpAt: stage.telegramBackedUpAt ?? (telegramFileIds.length > 0 ? now() : null),
    telecloudBucket: stage.telecloudBucket ?? null,
    telecloudObjectKey: stage.telecloudObjectKey ?? null,
    telecloudEtag: stage.telecloudEtag ?? null,
    telecloudSizeBytes: stage.telecloudSizeBytes ?? null,
    teledriveFileId: stage.teledriveFileId ?? null,
    providerId: stage.providerId ?? null,
    providerEdition: stage.providerEdition ?? null,
    storageMode: stage.storageMode ?? null,
    retentionPolicy,
    remoteChannelId: stage.remoteChannelId ?? null,
    remoteMsgId: stage.remoteMsgId ?? null,
    previewMsgId: stage.previewMsgId ?? null,
    sha256Hash: stage.sha256Hash ?? null,
    backupStatus,
    telegramParts: stage.telegramParts ? stage.telegramParts.slice() : undefined,
    telegramPartBuffers: stage.telegramPartBuffers ? new Map(stage.telegramPartBuffers) : undefined,
  });
  return {
    fileKey,
    uploadId,
    fileName: name,
    fileSize: stage.fileSize,
    mimeType: mime,
    googleDriveFileIds,
    expectedDriveChunks: stage.expectedDriveChunks ?? (googleDriveFileIds.length > 0 ? googleDriveFileIds.length : undefined),
    telegramFileIds,
    telegramMessageId: stage.telegramMessageId ?? null,
    telegramBackedUpAt: stage.telegramBackedUpAt ?? (telegramFileIds.length > 0 ? now() : null),
    telecloudBucket: stage.telecloudBucket ?? null,
    telecloudObjectKey: stage.telecloudObjectKey ?? null,
    telecloudEtag: stage.telecloudEtag ?? null,
    telecloudSizeBytes: stage.telecloudSizeBytes ?? null,
    teledriveFileId: stage.teledriveFileId ?? null,
    providerId: stage.providerId ?? null,
    providerEdition: stage.providerEdition ?? null,
    storageMode: stage.storageMode ?? null,
    retentionPolicy,
    remoteChannelId: stage.remoteChannelId ?? null,
    remoteMsgId: stage.remoteMsgId ?? null,
    previewMsgId: stage.previewMsgId ?? null,
    sha256Hash: stage.sha256Hash ?? null,
    backupStatus,
    telegramParts: stage.telegramParts ? stage.telegramParts.slice() : undefined,
  };
}

// ---------- Express App ----------
const app = express();
app.use((req, res, next) => {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers.range) {
    next();
    return;
  }
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(acceptEnc)) {
    next();
    return;
  }
  if (req.path.startsWith('/api/files/') || req.path.startsWith('/api/stream/')) {
    next();
    return;
  }

  const origWrite = res.write.bind(res) as any;
  const origEnd = res.end.bind(res) as any;
  let gzip: zlib.Gzip | null = null;
  let passthrough = false;
  let decided = false;

  const shouldCompress = () => {
    const sc = res.statusCode;
    if (sc === 204 || sc === 206 || sc === 304) return false;
    if (res.getHeader('Content-Encoding') || res.getHeader('Content-Range')) return false;
    const len = Number(res.getHeader('Content-Length') || 0);
    if (len > 0 && len < 1024) return false;
    const ct = String(res.getHeader('Content-Type') || '').toLowerCase();
    return (
      ct.startsWith('text/') ||
      ct.includes('javascript') ||
      ct.includes('application/json') ||
      ct.includes('application/xml') ||
      ct.includes('image/svg+xml')
    );
  };

  const initDecision = (firstLen?: number) => {
    if (decided) return;
    decided = true;
    if ((firstLen != null && firstLen < 1024 && !res.headersSent) || !shouldCompress()) {
      passthrough = true;
      return;
    }
    res.removeHeader('Content-Length');
    res.setHeader('Content-Encoding', 'gzip');
    const existingVary = String(res.getHeader('Vary') || '');
    if (!/\baccept-encoding\b/i.test(existingVary)) {
      res.setHeader('Vary', existingVary ? `${existingVary}, Accept-Encoding` : 'Accept-Encoding');
    }
    gzip = zlib.createGzip({ level: zlib.constants.Z_BEST_SPEED });
    gzip.on('data', (chunk: Buffer) => {
      origWrite(chunk);
    });
    gzip.on('end', () => {
      origEnd();
    });
    gzip.on('error', () => {
      if (!res.writableEnded) origEnd();
    });
  };

  (res as any).write = (chunk: any, encoding?: any, cb?: any) => {
    const enc = typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined;
    const callback = typeof encoding === 'function' ? encoding : cb;
    initDecision();
    if (passthrough || !gzip) {
      return enc ? origWrite(chunk, enc, callback) : origWrite(chunk, callback);
    }
    return enc ? gzip.write(chunk, enc, callback) : gzip.write(chunk, callback);
  };

  (res as any).end = (chunk?: any, encoding?: any, cb?: any) => {
    const enc = typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined;
    const callback = typeof encoding === 'function' ? encoding : cb;
    const byteLen =
      chunk == null
        ? 0
        : Buffer.isBuffer(chunk)
          ? chunk.length
          : typeof chunk === 'string'
            ? Buffer.byteLength(chunk, enc || 'utf8')
            : undefined;
    if (!decided) {
      initDecision(byteLen);
    }
    if (passthrough || !gzip) {
      return chunk !== undefined
        ? enc
          ? origEnd(chunk, enc, callback)
          : origEnd(chunk, callback)
        : origEnd(callback);
    }
    if (typeof callback === 'function') {
      res.once('finish', callback);
    }
    if (chunk !== undefined) {
      if (enc) gzip.end(chunk, enc);
      else gzip.end(chunk);
    } else {
      gzip.end();
    }
    return res;
  };

  next();
});
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UPLOAD_CHUNK_SIZE + 1024 * 1024 },
});

interface AuthedRequest extends Request {
  actor?: any;
  authToken?: string;
  sessionId?: string;
}

function asyncHandler(
  fn: (req: AuthedRequest, res: Response, next: NextFunction) => Promise<any>
) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ error: 'እባክዎ መጀመሪያ ወደ ስርዓቱ ይግቡ።' });
    return;
  }
  const session = store.sessions.get(token);
  const user = session ? store.users.get(session.userId) : null;
  if (!session || !user) {
    res.status(401).json({ error: 'የመግቢያ ጊዜዎ አብቅቷል፤ እባክዎ እንደገና ይግቡ።' });
    return;
  }
  if (!isUserActive(user)) {
    store.sessions.delete(token);
    if (session.sessionId) revokeUserSessionRowLocal(session.sessionId, user.id);
    res.status(403).json({ error: 'ይህ መለያ በአስተዳደር ታግዷል።' });
    return;
  }
  if (session?.tokenVersion && Number(user.tokenVersion || 1) !== Number(session.tokenVersion)) {
    store.sessions.delete(token);
    if (session.sessionId) revokeUserSessionRowLocal(session.sessionId, user.id);
    res.status(401).json({ error: 'የይለፍ ቃልዎ ስለተቀየረ እባክዎ እንደገና ይግቡ።' });
    return;
  }
  let sessionId = session.sessionId ? String(session.sessionId) : '';
  if (!sessionId) {
    // Gracefully bind legacy pre-upgrade token once
    sessionId = makeSessionId();
    const ts = session.createdAt || now();
    const meta = parseClientDeviceMeta(req);
    userSessionsStore.set(sessionId, {
      id: sessionId,
      user_id: String(user.id),
      ...meta,
      created_at: ts,
      last_active_at: now(),
      revoked_at: null,
    });
    session.sessionId = sessionId;
    store.sessions.set(token, session);
  }
  const sessionRow = userSessionsStore.get(sessionId);
  if (!sessionRow || String(sessionRow.user_id) !== String(user.id) || sessionRow.revoked_at) {
    store.sessions.delete(token);
    res.status(401).json({ error: 'ይህ የመግቢያ ክፍለ-ጊዜ ተዘግቷል፤ እባክዎ እንደገና ይግቡ።' });
    return;
  }
  const expireDays = sanitizeSessionExpireDays(user.sessionExpireDays);
  const lastActiveMs = new Date(sessionRow.last_active_at || sessionRow.created_at || 0).getTime();
  if (Number.isFinite(lastActiveMs) && Date.now() - lastActiveMs > expireDays * 86_400_000) {
    sessionRow.revoked_at = now();
    userSessionsStore.set(sessionId, sessionRow);
    store.sessions.delete(token);
    res.status(401).json({ error: 'የመግቢያ ጊዜዎ አብቅቷል፤ እባክዎ እንደገና ይግቡ።' });
    return;
  }
  if (!Number.isFinite(lastActiveMs) || Date.now() - lastActiveMs >= SESSION_LAST_ACTIVE_THROTTLE_MS) {
    sessionRow.last_active_at = now();
    userSessionsStore.set(sessionId, sessionRow);
  }
  req.actor = user;
  req.authToken = token;
  req.sessionId = sessionId;
  next();
}

async function verifyTurnstileToken(token: unknown, remoteIp: string): Promise<boolean> {
  const secret = String(process.env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) return true;
  if (!token || typeof token !== 'string') return false;
  try {
    const form = new FormData();
    form.append('secret', secret);
    form.append('response', token.trim());
    if (remoteIp) form.append('remoteip', remoteIp);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
    const data: any = await res.json().catch(() => null);
    return Boolean(data?.success);
  } catch {
    return false;
  }
}

async function sendOtpEmail(params: { to: string; fullName: string; otpCode: string; traceId: string }): Promise<{ ok: boolean; provider?: string; error?: string }> {
  const otpCfg = getOtpEmailConfig();
  const resendKey = otpCfg.resendApiKey;
  const fromEmail = otpCfg.resendFromEmail || 'SENBET Portal <onboarding@resend.dev>';
  const subject = 'የይለፍ ቃል መቀየሪያ ኮድ (SENBET OTP Verification)';
  const text = `ሰላም ${params.fullName}፣\n\nየሰንበት ትምህርት ቤት መድረክ የይለፍ ቃል መቀየሪያ ባለ 6-አሃዝ ኮድዎ: ${params.otpCode}\n\nይህ ኮድ ከ10 ደቂቃ በኋላ ጊዜው ያልፋል። ይህን ጥያቄ እርስዎ ካላቀረቡ እባክዎ ይህን መልእክት ችላ ይበሉት።`;

  if (resendKey) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${resendKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [params.to],
          subject,
          text,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return { ok: true, provider: 'Resend' };
      const errData: any = await res.json().catch(() => null);
      logHealthEvent({
        traceId: params.traceId,
        stage: 'EMAIL_OTP',
        targetNode: 'Resend API',
        message: errData?.message || `HTTP ${res.status}`,
        statusCode: res.status,
      });
    } catch (e: any) {
      logHealthEvent({
        traceId: params.traceId,
        stage: 'EMAIL_OTP',
        targetNode: 'Resend API',
        message: String(e?.message || e),
        statusCode: 502,
      });
    }
  }

  const gasOtpRaw = String(otpCfg.gasOtpUrl || store.telegramConfig.driveScriptUrl || process.env.GOOGLE_DRIVE_SCRIPT_URL || '').trim();
  if (gasOtpRaw) {
    try {
      const parsed = new URL(gasOtpRaw);
      if (parsed.protocol === 'https:' && (parsed.hostname === 'script.google.com' || parsed.hostname.endsWith('.googleusercontent.com'))) {
        const res = await fetch(parsed.toString(), {
          method: 'POST',
          headers: { 'content-type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(signGasPayload({
            action: 'sendOtp',
            to: params.to,
            subject,
            text,
            otpCode: params.otpCode,
            fullName: params.fullName,
          })),
          redirect: 'follow',
          signal: AbortSignal.timeout(20_000),
        });
        const data: any = await res.json().catch(() => null);
        if (res.ok && data?.ok) return { ok: true, provider: 'Gmail MailApp' };
        logHealthEvent({
          traceId: params.traceId,
          stage: 'EMAIL_OTP',
          targetNode: 'Gmail MailApp',
          message: String(data?.error || `HTTP ${res.status}`),
          statusCode: res.status,
        });
      }
    } catch (e: any) {
      logHealthEvent({
        traceId: params.traceId,
        stage: 'EMAIL_OTP',
        targetNode: 'Gmail MailApp',
        message: String(e?.message || e),
        statusCode: 502,
      });
    }
  }

  return {
    ok: false,
    error: 'የEmail OTP መላኪያ አልተሳካም፤ በAdmin Settings ውስጥ Google Apps Script URL ወይም Resend API Key ያስገቡ።',
  };
}

// Static SEO / Verification assets
app.get('/google8ff405c9549570c6.html', (_req, res) => {
  res
    .status(200)
    .type('text/html; charset=utf-8')
    .send('google-site-verification: google8ff405c9549570c6.html');
});

app.get('/googleba7f61ba454e7933.html', (_req, res) => {
  res
    .status(200)
    .type('text/html; charset=utf-8')
    .send('google-site-verification: googleba7f61ba454e7933.html');
});

app.get('/favicon.png', (_req, res) => {
  const pubFav = path.join(__dirname, 'public', 'favicon.png');
  const distFav = path.join(__dirname, 'dist', 'favicon.png');
  const favPath = fs.existsSync(pubFav) ? pubFav : distFav;
  if (fs.existsSync(favPath)) {
    res.sendFile(favPath);
  } else {
    res.status(404).send('Favicon not found.');
  }
});

// Public endpoints
app.get('/api/public/tidb-migration', (_req, res) => {
  res.json({ database: 'In-Memory Store', complete: true, processedCount: 0 });
});

app.get('/api/public/overview', asyncHandler(async (_req, res) => {
  await syncDeletedDriveRecords();
  const users = Array.from(store.users.values());
  const resources = Array.from(store.resources.values());
  res.json({
    stats: {
      studentCount: users.filter((x) => x.role === 'student' && x.status !== 'PENDING').length,
      teacherCount: users.filter((x) => isTeacherRole(x.role)).length,
      resourceCount: resources.length,
      memberCount: users.filter((x) => ['dept_head', 'dept_member'].includes(x.role)).length,
    },
    settings: store.systemSettings,
  });
}));

// Auth endpoints
app.post('/api/auth/register-student', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const ip = String(req.headers['cf-connecting-ip'] || req.ip || 'unknown');
  if (!(await verifyTurnstileToken(body.turnstileToken || body['cf-turnstile-response'], ip))) {
    res.status(403).json({ error: 'እባክዎ የሰውነት ማረጋገጫውን (Turnstile) ያጠናቅቁ።' });
    return;
  }
  const fullName = String(body.fullName || '').trim();
  const age = Number(body.age);
  const username = String(body.username || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');

  if (fullName.split(/\s+/).filter(Boolean).length < 3) {
    res.status(400).json({ error: 'እባክዎ ሙሉ ስምዎን እስከ አያት (3 ስሞች) ያስገቡ።' });
    return;
  }
  if (!Number.isInteger(age) || age < 5 || age > 100) {
    res.status(400).json({ error: 'እድሜ ከ5 ዓመት በላይ ትክክለኛ ቁጥር መሆን አለበት።' });
    return;
  }
  if (!String(body.educationLevel || '').trim()) {
    res.status(400).json({ error: 'እባክዎ አሁን ያሉበትን የትምህርት ደረጃ ያስገቡ።' });
    return;
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'እባክዎ ትክክለኛ የኢሜይል አድራሻ ያስገቡ።' });
    return;
  }
  if (username.length < 3) {
    res.status(400).json({ error: 'የመግቢያ ስም (Username) ቢያንስ 3 ፊደላት መሆን አለበት።' });
    return;
  }
  if (password.length < 10) {
    res.status(400).json({ error: 'ለደህንነት ሲባል የይለፍ ቃል ቢያንስ 10 ቁምፊ መሆን አለበት።' });
    return;
  }
  const users = Array.from(store.users.values());
  if (users.some((u) => u.username === username)) {
    res.status(409).json({ error: 'ይህ የመግቢያ ስም (Username) አስቀድሞ ተይዟል፤ ሌላ ይምረጡ።' });
    return;
  }
  if (users.some((u) => u.email && String(u.email).toLowerCase() === email)) {
    res.status(409).json({ error: 'ይህ ኢሜይል አድራሻ አስቀድሞ ተመዝግቧል።' });
    return;
  }

  const isPending = Boolean(store.systemSettings.registration_approval_queue);
  const id = nextId('users');
  const salt = crypto.randomBytes(16);
  const peppered = Boolean(process.env.PASSWORD_PEPPER);
  const calculatedGrade = gradeByAge(age);
  let regProfileImage: string | null = null;
  if (body.profileImage !== undefined) {
    const imgCheck = sanitizeProfileImage(body.profileImage);
    if (!imgCheck.ok) {
      res.status(400).json({ error: imgCheck.error });
      return;
    }
    regProfileImage = imgCheck.value;
  }
  const user = {
    id,
    username,
    email,
    passwordHash: await hashPassword(password, salt, peppered),
    passwordSalt: Array.from(salt),
    peppered,
    fullName,
    role: 'student',
    status: isPending ? 'PENDING' : 'ACTIVE',
    mustChangePassword: false,
    tokenVersion: 1,
    age,
    educationLevel: String(body.educationLevel).trim(),
    assignedGrade: calculatedGrade,
    department: null,
    subDeptId: null,
    subject: null,
    phone: body.phone ? String(body.phone).trim() : null,
    profileImage: regProfileImage,
    createdAt: now(),
  };
  store.users.set(id, user);

  if (isPending) {
    const reqId = nextId('registration_requests');
    const reqRow = {
      id: reqId,
      userId: id,
      fullName,
      username,
      email,
      age,
      educationLevel: user.educationLevel,
      calculatedGrade,
      division: division(calculatedGrade),
      phone: user.phone,
      assignedRegistrarId: null,
      status: 'PENDING',
      notes: '',
      verifiedFullName: true,
      verifiedGrade: false,
      verifiedEmail: false,
      createdAt: now(),
      updatedAt: now(),
    };
    store.registrationRequests.set(reqId, reqRow);
    recordAuditLog(user, 'STUDENT_REGISTER_PENDING', 'registration_request', reqId, `${fullName} (${email})`);
    res.status(201).json({
      pending: true,
      message: 'ምዝገባዎ በተሳካ ሁኔታ ተመዝግቧል! የአባላት አስተዳደር ክፍል መረጃዎን አረጋግጦ ሲያጸድቀው (ACTIVE) መግባት ይችላሉ።',
      request: reqRow,
    });
    return;
  }

  const token = makeToken(user, req);
  res.status(201).json({ token, user: safeUser(user) });
}));

app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (!body.username || !body.password) {
    res.status(400).json({ error: 'እባክዎ የመግቢያ ስም እና የይለፍ ቃል ያስገቡ።' });
    return;
  }
  const ident = String(body.username).trim().toLowerCase();
  const u = Array.from(store.users.values()).find(
    (x) => String(x.username || '').toLowerCase() === ident || (x.email && String(x.email).toLowerCase() === ident)
  );
  if (!u || !(await verifyPassword(u, String(body.password)))) {
    res.status(401).json({ error: 'የመግቢያ ስም ወይም የይለፍ ቃል ትክክል አይደለም።' });
    return;
  }
  if (u.status === 'PENDING') {
    res.status(403).json({ error: 'መለያዎ በመጠባበቅ ላይ (PENDING) ነው፤ እባክዎ የአባላት አስተዳደር ክፍል እስኪያጸድቀው ይጠብቁ።' });
    return;
  }
  if (!isUserActive(u)) {
    res.status(403).json({ error: 'ይህ መለያ በአስተዳደር ታግዷል።' });
    return;
  }
  touchUserPresenceServer(u, true);
  res.json({ token: makeToken(u, req), user: safeUser(u) });
}));

app.post('/api/auth/forgot-password', asyncHandler(async (req, res) => {
  const traceId = makeTraceId();
  const body = req.body || {};
  const ip = String(req.headers['cf-connecting-ip'] || req.ip || 'unknown');
  if (!(await verifyTurnstileToken(body.turnstileToken || body['cf-turnstile-response'], ip))) {
    res.status(403).json({ error: 'እባክዎ የሰውነት ማረጋገጫውን (Turnstile) ያጠናቅቁ።' });
    return;
  }
  const identifier = String(body.identifier || body.email || body.username || '').trim().toLowerCase();
  if (!identifier) {
    res.status(400).json({ error: 'እባክዎ የመግቢያ ስም ወይም ኢሜይል አድራሻ ያስገቡ።' });
    return;
  }

  const rateKey = `rl:otp:${ip}:${identifier}`;
  const existingRl = store.otpRateLimits.get(rateKey);
  const nowMs = Date.now();
  const activeCount = existingRl && existingRl.expiresAt > nowMs ? existingRl.count : 0;
  if (activeCount >= 5) {
    res.status(429).json({ error: 'በጣም ብዙ የOTP ጥያቄዎች ተልከዋል። እባክዎ ከ15 ደቂቃ በኋላ እንደገና ይሞክሩ።' });
    return;
  }
  store.otpRateLimits.set(rateKey, { count: activeCount + 1, expiresAt: nowMs + 15 * 60 * 1000 });

  const user = Array.from(store.users.values()).find(
    (u) => (u.email && String(u.email).toLowerCase() === identifier) || String(u.username || '').toLowerCase() === identifier
  );
  if (!user || !user.email) {
    res.status(404).json({ error: 'በዚህ መለያ የተመዘገበ ትክክለኛ የኢሜይል አድራሻ አልተገኘም፤ እባክዎ ዋና ሀላፊን ያነጋግሩ።' });
    return;
  }

  const otpCode = String(crypto.randomInt(100000, 1000000));
  const otpHash = sha256Hex(`${otpCode}:${String(process.env.PASSWORD_PEPPER || 'senbet-otp')}`);
  const otpId = crypto.randomUUID().replace(/-/g, '');
  store.passwordResetOtps.set(otpId, {
    id: otpId,
    userId: user.id,
    email: user.email,
    otpHash,
    expiresAt: nowMs + 10 * 60 * 1000,
    attempts: 0,
    usedAt: null,
    createdAt: nowMs,
  });

  const delivery = await sendOtpEmail({ to: user.email, fullName: user.fullName, otpCode, traceId });
  if (!delivery.ok) {
    res.status(502).json(buildFaultEnvelope(traceId, 'EMAIL_OTP', 'MailApp/Resend', delivery.error || 'የOTP ኢሜይል መላክ አልተቻለም።'));
    return;
  }

  recordAuditLog(user, 'AUTH_OTP_REQUEST', 'user', user.id, `OTP sent via ${delivery.provider}`, traceId);
  const maskedEmail = String(user.email).replace(/^(.{2})(.*)(@.*)$/, (_, a, b, c) => `${a}${'*'.repeat(Math.min(6, b.length))}${c}`);
  res.json({ ok: true, maskedEmail, expiresInMinutes: 10, message: `ባለ 6-አሃዝ የማረጋገጫ ኮድ (OTP) ወደ ${maskedEmail} ተልኳል።` });
}));

app.post('/api/auth/verify-otp-reset', asyncHandler(async (req, res) => {
  const traceId = makeTraceId();
  const body = req.body || {};
  const identifier = String(body.identifier || body.email || body.username || '').trim().toLowerCase();
  const otp = String(body.otp || '').trim();
  const newPassword = String(body.newPassword || '');
  if (!identifier || !/^\d{6}$/.test(otp)) {
    res.status(400).json({ error: 'እባክዎ ትክክለኛ ባለ 6-አሃዝ ኮድ ያስገቡ።' });
    return;
  }
  if (newPassword.length < 10) {
    res.status(400).json({ error: 'አዲሱ የይለፍ ቃል ቢያንስ 10 ቁምፊ መሆን አለበት።' });
    return;
  }

  const user = Array.from(store.users.values()).find(
    (u) => (u.email && String(u.email).toLowerCase() === identifier) || String(u.username || '').toLowerCase() === identifier
  );
  if (!user) {
    res.status(404).json({ error: 'ተጠቃሚው አልተገኘም።' });
    return;
  }

  const otpRows = Array.from(store.passwordResetOtps.values())
    .filter((o) => o.userId === user.id && o.usedAt === null)
    .sort((a, b) => b.createdAt - a.createdAt);
  const row = otpRows[0];
  if (!row) {
    res.status(404).json({ error: 'የOTP ኮድ አልተገኘም ወይም ቀድሞ ጥቅም ላይ ውሏል።' });
    return;
  }
  if (Date.now() > row.expiresAt) {
    res.status(410).json({ error: 'የOTP ኮዱ የ10 ደቂቃ ጊዜ አልፏል። እባክዎ አዲስ ኮድ ይጠይቁ።' });
    return;
  }
  if (row.attempts >= 5) {
    res.status(429).json({ error: 'ከ5 ጊዜ በላይ የተሳሳተ ሙከራ ስለተደረገ ይህ ኮድ ተዘግቷል።' });
    return;
  }

  const expectedHash = sha256Hex(`${otp}:${String(process.env.PASSWORD_PEPPER || 'senbet-otp')}`);
  if (!constantTimeHexEqual(expectedHash, row.otpHash)) {
    row.attempts += 1;
    store.passwordResetOtps.set(row.id, row);
    res.status(401).json({ error: 'ያስገቡት የOTP ኮድ ትክክል አይደለም።' });
    return;
  }

  row.usedAt = Date.now();
  store.passwordResetOtps.set(row.id, row);

  const salt = crypto.randomBytes(16);
  const peppered = Boolean(process.env.PASSWORD_PEPPER);
  user.passwordHash = await hashPassword(newPassword, salt, peppered);
  user.passwordSalt = Array.from(salt);
  user.peppered = peppered;
  user.mustChangePassword = false;
  user.tokenVersion = Number(user.tokenVersion || 1) + 1;
  delete user.password;
  store.users.set(user.id, user);
  invalidateUserSessions(user.id);
  recordAuditLog(user, 'AUTH_PASSWORD_RESET_OTP', 'user', user.id, 'Password reset completed via Email OTP', traceId);
  res.json({ ok: true, message: 'የይለፍ ቃልዎ በተሳካ ሁኔታ ተቀይሯል! አሁን በአዲሱ የይለፍ ቃል መግባት ይችላሉ።' });
}));

app.post('/api/auth/change-password', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const traceId = makeTraceId();
  const actor = req.actor;
  const body = req.body || {};
  const cur = String(body.currentPassword || '');
  const nextPw = String(body.newPassword || '');
  if (!cur || !nextPw) {
    res.status(400).json({ error: 'እባክዎ የአሁኑን እና አዲሱን የይለፍ ቃል ያስገቡ።' });
    return;
  }
  if (nextPw.length < 10) {
    res.status(400).json({ error: 'አዲሱ የይለፍ ቃል ቢያንስ 10 ቁምፊ መሆን አለበት።' });
    return;
  }
  if (!(await verifyPassword(actor, cur))) {
    res.status(401).json({ error: 'የአሁኑ የይለፍ ቃል ትክክል አይደለም።' });
    return;
  }

  const salt = crypto.randomBytes(16);
  const peppered = Boolean(process.env.PASSWORD_PEPPER);
  actor.passwordHash = await hashPassword(nextPw, salt, peppered);
  actor.passwordSalt = Array.from(salt);
  actor.peppered = peppered;
  actor.mustChangePassword = false;
  actor.tokenVersion = Number(actor.tokenVersion || 1) + 1;
  delete actor.password;
  store.users.set(actor.id, actor);
  invalidateUserSessions(actor.id);
  const newToken = makeToken(actor, req);
  recordAuditLog(actor, 'AUTH_PASSWORD_CHANGE', 'user', actor.id, 'Self password change', traceId);
  res.json({ ok: true, token: newToken, user: safeUser(actor) });
}));

app.post('/api/auth/logout', requireAuth, (req: AuthedRequest, res) => {
  if (req.sessionId) revokeUserSessionRowLocal(req.sessionId, req.actor.id);
  if (req.authToken) store.sessions.delete(req.authToken);
  res.json({ ok: true });
});

// Multi-Device Active Sessions Management
app.get('/api/sessions', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const expireDays = sanitizeSessionExpireDays(actor.sessionExpireDays);
  const cutoffMs = Date.now() - expireDays * 86_400_000;
  const sessions = Array.from(userSessionsStore.values())
    .filter((r) => {
      if (String(r.user_id) !== String(actor.id) || r.revoked_at) return false;
      const ms = new Date(r.last_active_at || r.created_at || 0).getTime();
      return !Number.isFinite(ms) || ms >= cutoffMs;
    })
    .map((r) => ({
      id: String(r.id),
      device_name: r.device_name || 'Unknown Device',
      device_type: r.device_type || 'desktop',
      browser_name: r.browser_name || 'Browser',
      ip_address: r.ip_address || 'Unknown',
      location: r.location || 'Unknown',
      created_at: r.created_at,
      last_active_at: r.last_active_at,
      is_current: Boolean(req.sessionId && String(r.id) === String(req.sessionId)),
    }))
    .sort((x, y) =>
      x.is_current === y.is_current
        ? new Date(y.last_active_at || 0).getTime() - new Date(x.last_active_at || 0).getTime()
        : x.is_current
          ? -1
          : 1
    );
  res.json({ sessions, expireDays, currentSessionId: req.sessionId || null });
});

const handleUpdateSessionSettings = (req: AuthedRequest, res: Response) => {
  const reqDays = Number(req.body?.expireDays);
  if (!SESSION_EXPIRE_OPTIONS.includes(reqDays)) {
    res.status(400).json({ error: 'ትክክለኛ የመግቢያ ጊዜ ገደብ ይምረጡ (30፣ 90 ወይም 180 ቀን)።' });
    return;
  }
  req.actor.sessionExpireDays = reqDays;
  store.users.set(req.actor.id, req.actor);
  res.json({ ok: true, expireDays: reqDays, user: safeUser(req.actor) });
};
app.patch('/api/sessions/settings', requireAuth, handleUpdateSessionSettings);
app.put('/api/sessions/settings', requireAuth, handleUpdateSessionSettings);

app.delete('/api/sessions/others', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const ts = now();
  let revokedCount = 0;
  for (const [sid, r] of userSessionsStore.entries()) {
    if (String(r.user_id) === String(actor.id) && !r.revoked_at && String(sid) !== String(req.sessionId || '')) {
      r.revoked_at = ts;
      userSessionsStore.set(sid, r);
      revokedCount++;
    }
  }
  for (const [token, s] of store.sessions.entries()) {
    if (String(s.userId) === String(actor.id) && token !== req.authToken && (!req.sessionId || s.sessionId !== req.sessionId)) {
      store.sessions.delete(token);
    }
  }
  recordAuditLog(actor, 'SESSION_REVOKE_OTHERS', 'user', actor.id, `Revoked ${revokedCount} other sessions`, makeTraceId());
  res.json({ ok: true, revokedCount });
});

app.delete('/api/sessions/:id', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const targetSessionId = String(req.params.id || '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(targetSessionId)) {
    res.status(400).json({ error: 'ትክክለኛ ያልሆነ የመግቢያ መለያ።' });
    return;
  }
  const targetRow = userSessionsStore.get(targetSessionId);
  if (!targetRow || String(targetRow.user_id) !== String(actor.id) || targetRow.revoked_at) {
    res.status(404).json({ error: 'የመግቢያ ክፍለ-ጊዜው አልተገኘም።' });
    return;
  }
  revokeUserSessionRowLocal(targetSessionId, actor.id);
  const currentRevoked = Boolean(req.sessionId && targetSessionId === String(req.sessionId));
  recordAuditLog(
    actor,
    'SESSION_REVOKE',
    'user_session',
    targetSessionId,
    currentRevoked ? 'Revoked current session' : 'Revoked other device session',
    makeTraceId()
  );
  res.json({ ok: true, revokedId: targetSessionId, currentRevoked });
});

app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
  touchUserPresenceServer(req.actor, false);
  res.json({ user: safeUser(req.actor), settings: store.systemSettings });
});

// System Settings & Feature Toggles
app.get('/api/system-settings', requireAuth, (_req, res) => {
  res.json({ settings: store.systemSettings });
});

function handleUpdateSystemSettings(req: AuthedRequest, res: Response) {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የስርዓት ማስተካከያዎችን መቀየር የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const body = req.body || {};
  const providerRaw = body.permanent_storage_provider !== undefined
    ? String(body.permanent_storage_provider).toUpperCase()
    : store.systemSettings.permanent_storage_provider;
  const permanent_storage_provider = ['TELEGRAM', 'TELECLOUD', 'TELEDRIVE', 'BOTH_REDUNDANT'].includes(providerRaw) ? providerRaw : 'TELEGRAM';
  const rateRaw = body.message_rate_limit_per_min !== undefined ? Number(body.message_rate_limit_per_min) : Number(store.systemSettings.message_rate_limit_per_min || 20);
  const message_rate_limit_per_min = Number.isFinite(rateRaw) ? Math.max(1, Math.min(120, Math.round(rateRaw))) : 20;
  const effectiveTdEnabled = body.teledrive_enabled !== undefined
    ? Boolean(body.teledrive_enabled)
    : (body.permanent_storage_provider !== undefined && permanent_storage_provider === 'TELEDRIVE' ? true : store.systemSettings.teledrive_enabled);
  const effectiveTcEnabled = body.telecloud_enabled !== undefined
    ? Boolean(body.telecloud_enabled)
    : (body.permanent_storage_provider !== undefined && (permanent_storage_provider === 'TELECLOUD' || permanent_storage_provider === 'BOTH_REDUNDANT') ? true : store.systemSettings.telecloud_enabled);
  store.systemSettings = {
    ...store.systemSettings,
    ...(body.ethiopian_calendar !== undefined ? { ethiopian_calendar: Boolean(body.ethiopian_calendar) } : {}),
    ...(body.absence_alerts !== undefined ? { absence_alerts: Boolean(body.absence_alerts) } : {}),
    ...(body.telegram_bridge_notifications !== undefined ? { telegram_bridge_notifications: Boolean(body.telegram_bridge_notifications) } : {}),
    ...(body.registration_approval_queue !== undefined ? { registration_approval_queue: Boolean(body.registration_approval_queue) } : {}),
    ...(body.universal_exports !== undefined ? { universal_exports: Boolean(body.universal_exports) } : {}),
    ...(body.student_can_message_head !== undefined ? { student_can_message_head: Boolean(body.student_can_message_head) } : {}),
    ...(body.student_can_message_members !== undefined ? { student_can_message_members: Boolean(body.student_can_message_members) } : {}),
    ...(body.restrict_order_to_leadership !== undefined ? { restrict_order_to_leadership: Boolean(body.restrict_order_to_leadership) } : {}),
    ...(effectiveTcEnabled !== undefined ? { telecloud_enabled: Boolean(effectiveTcEnabled) } : {}),
    ...(effectiveTdEnabled !== undefined ? { teledrive_enabled: Boolean(effectiveTdEnabled) } : {}),
    permanent_storage_provider,
    message_rate_limit_per_min,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  if (body.telecloud_enabled !== undefined || body.permanent_storage_provider !== undefined) {
    store.telecloudConfig = {
      ...store.telecloudConfig,
      enabled: effectiveTcEnabled !== undefined ? Boolean(effectiveTcEnabled) : Boolean(store.telecloudConfig?.enabled),
      permanentStorageProvider: permanent_storage_provider,
    };
  }
  if (body.teledrive_enabled !== undefined || body.permanent_storage_provider !== undefined) {
    store.teledriveConfig = {
      ...store.teledriveConfig,
      enabled: effectiveTdEnabled !== undefined ? Boolean(effectiveTdEnabled) : Boolean(store.teledriveConfig?.enabled),
      permanentStorageProvider: permanent_storage_provider,
    };
  }
  recordAuditLog(req.actor, 'SYSTEM_SETTINGS_UPDATE', 'system_settings', 'global', store.systemSettings);
  res.json({ settings: store.systemSettings });
}
app.put('/api/system-settings', requireAuth, handleUpdateSystemSettings);
app.patch('/api/system-settings', requireAuth, handleUpdateSystemSettings);

// Multi-TiDB (up to 50 Shards / 250 GiB) & Multi-Drive (D1..Dn) Pool Management
function getAllConfiguredTiDbShards() {
  const byId = new Map<string, any>();
  for (const s of parseEnvTiDbShardsOptional()) byId.set(s.shardId, s);
  for (const s of store.tidbShards.values()) byId.set(s.shardId, { ...s, source: 'admin' });
  return sortShards(Array.from(byId.values()));
}

function getAllDriveAccountEntries() {
  const tgCfg = getTelegramConfig();
  const byId = new Map<string, any>();
  const globalHmac = getOtpEmailConfig().gasHmacSecret;

  const rawJson = String(process.env.GAS_DRIVES_JSON || '').trim();
  if (rawJson) {
    try {
      const list = JSON.parse(rawJson);
      if (Array.isArray(list)) {
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          const driveId = String(item?.driveId || `D${i + 1}`).trim().toUpperCase();
          const url = String(item?.scriptUrl || item?.url || '').trim();
          if (!url || !getValidatedDriveScriptUrl(url)) continue;
          byId.set(driveId, {
            driveId,
            label: String(item?.label || `Drive #${i + 1}`).trim(),
            scriptUrl: url,
            folderId: String(item?.folderId || '').trim(),
            hmacSecret: String(item?.hmacSecret || '').trim() || globalHmac,
            hasOwnHmacSecret: Boolean(item?.hmacSecret),
            enabled: item?.enabled !== false,
            source: 'env',
            updatedAt: null,
          });
        }
      }
    } catch {}
  }

  for (let i = 1; i <= 10; i++) {
    const envUrl = String(process.env[`GAS_DRIVE_${i}_URL`] || (i === 1 ? process.env.GOOGLE_DRIVE_SCRIPT_URL : '') || '').trim();
    if (!envUrl || !getValidatedDriveScriptUrl(envUrl)) continue;
    const driveId = `D${i}`;
    if (!byId.has(driveId)) {
      byId.set(driveId, {
        driveId,
        label: `Drive #${i}`,
        scriptUrl: envUrl,
        folderId: '',
        hmacSecret: globalHmac,
        hasOwnHmacSecret: false,
        enabled: true,
        source: 'env',
        updatedAt: null,
      });
    }
  }

  for (const d of store.driveAccounts.values()) {
    const driveId = String(d?.driveId || '').trim().toUpperCase();
    const url = String(d?.scriptUrl || '').trim();
    if (!driveId || !url || !getValidatedDriveScriptUrl(url)) continue;
    const ownHmac = String(d?.hmacSecret || '').trim();
    byId.set(driveId, {
      driveId,
      accountIndex: Number(d?.accountIndex) || Number(driveId.replace(/^D/i, '')) || 1,
      label: String(d?.label || `Drive #${driveId.slice(1) || '1'}`).trim(),
      ownerEmail: String(d?.ownerEmail || '').trim(),
      scriptUrl: url,
      folderId: String(d?.folderId || '').trim(),
      hmacSecret: ownHmac || globalHmac,
      hasOwnHmacSecret: Boolean(ownHmac),
      enabled: d?.enabled !== false,
      source: 'admin',
      updatedAt: d?.updatedAt || null,
      updatedBy: d?.updatedBy || null,
    });
  }

  if (tgCfg.driveScriptUrl && getValidatedDriveScriptUrl(tgCfg.driveScriptUrl) && !byId.has('D1')) {
    byId.set('D1', {
      driveId: 'D1',
      accountIndex: 1,
      label: 'Drive #1',
      ownerEmail: '',
      scriptUrl: tgCfg.driveScriptUrl,
      folderId: tgCfg.folderId || '',
      hmacSecret: globalHmac,
      hasOwnHmacSecret: false,
      enabled: true,
      source: tgCfg.driveScriptSource === 'admin' ? 'admin' : 'env',
      updatedAt: tgCfg.updatedAt || null,
    });
  }

  return sortDriveConfigs(Array.from(byId.values()));
}

function resolveDriveConfigs() {
  return getAllDriveAccountEntries().filter((d) => d.enabled !== false);
}

async function callDriveScriptForEntry(driveCfg: { scriptUrl: string; hmacSecret?: string }, payload: Record<string, any>): Promise<any> {
  const parsed = getValidatedDriveScriptUrl(driveCfg.scriptUrl);
  if (!parsed) throw new Error('Google Apps Script URL is invalid.');
  const target = new URL(parsed.toString());
  target.searchParams.set('action', String(payload.action || ''));
  const res = await fetch(target.toString(), {
    method: 'POST',
    headers: { 'content-type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(signGasPayload(payload, driveCfg.hmacSecret)),
    redirect: 'follow',
    signal: AbortSignal.timeout(25_000),
  });
  const raw = await res.text();
  let data: any = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  if (!res.ok || !data || data.error) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

async function refreshDriveQuotaForEntry(driveCfg: any) {
  const data = await callDriveScriptForEntry(driveCfg, { action: 'quota' });
  const limitBytes = Number(data.limitBytes || 16106127360);
  const usageBytes = Number(data.usageBytes || 0);
  const availableBytes = Number(data.availableBytes ?? Math.max(0, limitBytes - usageBytes - 262144000));
  const mailRemainingQuota = Number(data.mailRemainingQuota ?? 100);
  const status = availableBytes < 100 * 1024 * 1024 ? 'LOW_SPACE' : 'ACTIVE';
  const rec = {
    driveId: driveCfg.driveId,
    limitBytes,
    usageBytes,
    availableBytes,
    pendingReservedBytes: 0,
    pendingReservedUntil: 0,
    mailRemainingQuota,
    status,
    error: null as string | null,
    updatedAt: Date.now(),
  };
  store.driveQuotas.set(driveCfg.driveId, rec);
  return rec;
}

function selectDriveForUploadServer(requiredBytes: number, preferredDriveId?: string, excludeDriveIds?: Set<string>) {
  const configs = resolveDriveConfigs().filter((c) => !excludeDriveIds?.has(c.driveId));
  if (!configs.length) return null;
  const nowMs = Date.now();
  const minMargin = Number(requiredBytes || 0) + 50 * 1024 * 1024;
  if (preferredDriveId) {
    const pref = configs.find((c) => c.driveId === preferredDriveId);
    const q = store.driveQuotas.get(preferredDriveId);
    if (pref && q?.status !== 'ERROR') {
      const reserved = q && q.pendingReservedUntil > nowMs ? Number(q.pendingReservedBytes || 0) : 0;
      const effAvail = q ? Math.max(0, Number(q.availableBytes || 0) - reserved) : 15 * 1024 * 1024 * 1024;
      if (effAvail >= minMargin) return pref;
    }
  }
  for (const cfg of configs) {
    const q = store.driveQuotas.get(cfg.driveId);
    if (q?.status === 'ERROR') continue;
    const reserved = q && q.pendingReservedUntil > nowMs ? Number(q.pendingReservedBytes || 0) : 0;
    const effAvail = q ? Math.max(0, Number(q.availableBytes || 0) - reserved) : 15 * 1024 * 1024 * 1024;
    if (effAvail >= minMargin) return cfg;
  }
  return configs.find((c) => store.driveQuotas.get(c.driveId)?.status !== 'ERROR') || configs[0];
}

async function collectInfrastructureSnapshot(runProbe = false, traceId?: string) {
  const activeTrace = traceId || makeTraceId();
  const allShards = getAllConfiguredTiDbShards();
  const shardResults: any[] = [];
  for (const s of allShards) {
    const cached = store.tidbShardStatus.get(s.shardId) || {};
    let status = s.enabled === false ? 'DISABLED' : (cached.status || 'ACTIVE');
    let usedBytes = Number(cached.usedBytes ?? 0);
    let latencyMs = Number(cached.latencyMs || 0);
    let lastCheckedAt = cached.lastCheckedAt || null;
    let errorMsg: string | null = cached.lastError || null;
    const maxBytes = Number(s.maxBytes || SHARD_SOFT_CAP_BYTES);

    if (runProbe && s.enabled !== false) {
      const t0 = Date.now();
      try {
        const rows: any[] = await execTiDbShardSql(
          s,
          'SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?',
          [s.database]
        );
        latencyMs = Date.now() - t0;
        usedBytes = Number(rows[0]?.used_bytes || 0);
        status = usedBytes >= maxBytes ? 'FULL' : 'ACTIVE';
        errorMsg = null;
        lastCheckedAt = now();
      } catch (e: any) {
        latencyMs = Date.now() - t0;
        status = 'ERROR';
        errorMsg = String(e?.message || e);
        lastCheckedAt = now();
        logHealthEvent({
          traceId: activeTrace,
          stage: 'TIDB_SHARD_EXEC',
          targetNode: s.shardId,
          message: `ችግሩ በ${s.shardId} TiDB instance ላይ ነው`,
          details: errorMsg,
          statusCode: 502,
        });
      }
      store.tidbShardStatus.set(s.shardId, { usedBytes, status, latencyMs, lastCheckedAt, lastError: errorMsg });
    }

    shardResults.push({
      shardId: s.shardId,
      shardIndex: s.shardIndex || shardNumericOrder(s),
      label: s.label || `TiDB Shard #${s.shardIndex || 1}`,
      orgEmailOrNote: s.orgEmailOrNote || '',
      orgIndex: s.orgIndex,
      starterIndex: s.starterIndex,
      host: s.host,
      port: s.port || 4000,
      username: s.username,
      database: s.database,
      usedBytes,
      maxBytes,
      physicalCapacityBytes: 5 * 1024 * 1024 * 1024,
      enabled: s.enabled !== false,
      source: s.source || 'admin',
      passwordConfigured: Boolean(s.password),
      passwordMask: maskBotToken(s.password),
      status,
      latencyMs,
      lastCheckedAt,
      error: errorMsg,
    });
  }

  const driveEntries = getAllDriveAccountEntries();
  const nowMs = Date.now();
  const driveResults: any[] = [];
  for (const d of driveEntries) {
    const q = store.driveQuotas.get(d.driveId);
    let status = d.enabled === false ? 'DISABLED' : (q?.status || 'ACTIVE');
    let limitBytes = Number(q?.limitBytes || 16106127360);
    let usageBytes = Number(q?.usageBytes || 0);
    let availableBytes = Number(q?.availableBytes ?? 15843983360);
    let pendingReservedBytes = q && q.pendingReservedUntil > nowMs ? Number(q.pendingReservedBytes || 0) : 0;
    let pendingReservedUntil = Number(q?.pendingReservedUntil || 0);
    let mailRemainingQuota = Number(q?.mailRemainingQuota ?? 100);
    let errorMsg: string | null = q?.error || null;

    if (runProbe && d.enabled !== false) {
      try {
        const fresh = await refreshDriveQuotaForEntry(d);
        limitBytes = fresh.limitBytes;
        usageBytes = fresh.usageBytes;
        availableBytes = fresh.availableBytes;
        mailRemainingQuota = fresh.mailRemainingQuota;
        status = fresh.status;
        pendingReservedBytes = 0;
        pendingReservedUntil = 0;
        errorMsg = null;
      } catch (e: any) {
        status = 'ERROR';
        errorMsg = String(e?.message || e);
        store.driveQuotas.set(d.driveId, {
          ...(q || {}),
          driveId: d.driveId,
          status: 'ERROR',
          error: errorMsg,
          updatedAt: Date.now(),
        });
        logHealthEvent({
          traceId: activeTrace,
          stage: 'GAS_DRIVE_QUOTA',
          targetNode: d.driveId,
          message: `ችግሩ በ${d.label} (${d.driveId}) ላይ ነው`,
          details: errorMsg,
          statusCode: 502,
        });
      }
    }

    driveResults.push({
      driveId: d.driveId,
      accountIndex: Number(d.accountIndex) || Number(String(d.driveId).replace(/^D/i, '')) || 1,
      label: d.label,
      ownerEmail: d.ownerEmail || '',
      scriptUrl: d.scriptUrl,
      folderId: d.folderId || '',
      enabled: d.enabled !== false,
      source: d.source || 'admin',
      hmacSecretConfigured: Boolean(d.hasOwnHmacSecret || d.hmacSecret),
      hmacSecretMask: d.hasOwnHmacSecret ? maskBotToken(d.hmacSecret) : '',
      limitBytes,
      usageBytes,
      availableBytes,
      pendingReservedBytes,
      pendingReservedUntil,
      mailRemainingQuota,
      status,
      lastCheckedAt: q?.updatedAt ? new Date(q.updatedAt).toISOString() : null,
      updatedAt: d.updatedAt || null,
      error: errorMsg,
    });
  }

  const enabledShards = shardResults.filter((s) => s.enabled);
  const activeWriteShard = enabledShards.find((s) => s.status === 'ACTIVE' && s.usedBytes < s.maxBytes) || enabledShards[0] || null;
  const enabledDrives = driveResults.filter((d) => d.enabled);
  const activeWriteDrive = enabledDrives.find((d) => d.status !== 'ERROR' && Math.max(0, d.availableBytes - d.pendingReservedBytes) > 50 * 1024 * 1024) || enabledDrives[0] || null;

  const pool = {
    tidb: {
      unlimited: true,
      configuredCount: shardResults.length,
      activeCount: enabledShards.length,
      maxShards: null,
      physicalCapacityBytes: enabledShards.length * 5 * 1024 * 1024 * 1024,
      maxPossibleBytes: null,
      softCapTotalBytes: enabledShards.reduce((sum, s) => sum + s.maxBytes, 0),
      totalUsedBytes: enabledShards.reduce((sum, s) => sum + s.usedBytes, 0),
      activeWriteShardId: activeWriteShard?.shardId || null,
    },
    drive: {
      unlimited: true,
      configuredCount: driveResults.length,
      activeCount: enabledDrives.length,
      totalLimitBytes: enabledDrives.reduce((sum, d) => sum + d.limitBytes, 0),
      totalUsageBytes: enabledDrives.reduce((sum, d) => sum + d.usageBytes, 0),
      totalAvailableBytes: enabledDrives.reduce((sum, d) => sum + Math.max(0, d.availableBytes - d.pendingReservedBytes), 0),
      totalMailRemainingQuota: enabledDrives.reduce((sum, d) => sum + d.mailRemainingQuota, 0),
      activeWriteDriveId: activeWriteDrive?.driveId || null,
    },
  };

  return { shards: shardResults, drives: driveResults, pool };
}

app.get('/api/admin/infrastructure', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የመሠረተ ልማት አስተዳደር ለዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const runProbe = req.query.probe === '1';
  const snap = await collectInfrastructureSnapshot(runProbe);
  res.json({ ...snap, checkedAt: now() });
}));

app.post('/api/admin/tidb-shards/test', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  if (body.connectionUrl) {
    const p: any = parseTiDbConnectionUrl(body.connectionUrl);
    if (p?.error) {
      res.status(400).json({ error: p.error });
      return;
    }
  }
  const slot = normalizeShardSlot(body, getAllConfiguredTiDbShards().length);
  let password = slot.password || (typeof body.password === 'string' ? body.password : '');
  if (!password) {
    const existing = getAllConfiguredTiDbShards().find((s) => s.shardId === slot.shardId);
    password = existing?.password || '';
  }
  if (!isValidTiDbHost(slot.host)) {
    res.status(400).json({ error: 'ትክክለኛ የTiDB Cloud Hostname ያስገቡ (ለምሳሌ gateway01.us-west-2.prod.aws.tidbcloud.com)።' });
    return;
  }
  if (!slot.username || !password || !slot.database) {
    res.status(400).json({ error: 'Username፣ Password እና Database Name መሙላት አለባቸው።' });
    return;
  }
  const t0 = Date.now();
  try {
    const rows: any[] = await execTiDbShardSql(
      { ...slot, password },
      'SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?',
      [slot.database]
    );
    const latencyMs = Date.now() - t0;
    const usedBytes = Number(rows[0]?.used_bytes || 0);
    res.json({ ok: true, shardId: slot.shardId, usedBytes, maxBytes: slot.maxBytes, status: usedBytes >= slot.maxBytes ? 'FULL' : 'ACTIVE', latencyMs });
  } catch (e: any) {
    res.status(502).json({ error: `የTiDB ግንኙነት (${slot.shardId}) አልተሳካም: ${String(e?.message || e)}` });
  }
}));

app.post('/api/admin/tidb-shards/rebalance', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const traceId = makeTraceId();
  const snap = await collectInfrastructureSnapshot(true, traceId);
  recordAuditLog(req.actor, 'TIDB_SHARDS_REBALANCE', 'tidb_pool', `${snap.shards.length}_shards`, `Refreshed ${snap.shards.length} shards; write target=${snap.pool.tidb.activeWriteShardId || 'none'}`, traceId);
  res.json({ ok: true, reclaimedRecords: 0, ...snap, checkedAt: now() });
}));

app.patch('/api/admin/tidb-shards/reorder', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const rawIds = Array.isArray(req.body?.shardIds) ? req.body.shardIds : Array.isArray(req.body?.orderedIds) ? req.body.orderedIds : [];
  const orderedIds = rawIds.map((x: any) => String(x || '').trim().toLowerCase()).filter(Boolean);
  if (!orderedIds.length) {
    res.status(400).json({ error: 'የShard ቅደም ተከተል ዝርዝር (orderedIds) ያስፈልጋል።' });
    return;
  }
  const rankMap = new Map(orderedIds.map((id: string, idx: number) => [id, idx + 1]));
  let nextIdx = orderedIds.length + 1;
  for (const s of getAllConfiguredTiDbShards()) {
    const newIndex = rankMap.get(s.shardId) ?? nextIdx++;
    store.tidbShards.set(s.shardId, { ...s, shardIndex: newIndex, updatedAt: now(), updatedBy: req.actor.fullName });
  }
  recordAuditLog(req.actor, 'TIDB_SHARD_REORDER', 'tidb_pool', orderedIds.join(','), 'Reordered TiDB shards');
  const snap = await collectInfrastructureSnapshot(false);
  res.json({ ok: true, ...snap });
}));

app.post('/api/admin/tidb-shards', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTiDB Shard ማከል ወይም መቀየር የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const body = req.body || {};
  if (body.connectionUrl) {
    const p: any = parseTiDbConnectionUrl(body.connectionUrl);
    if (p?.error) {
      res.status(400).json({ error: p.error });
      return;
    }
  }
  const existingAll = getAllConfiguredTiDbShards();
  let shardIdInput = String(body.shardId || '').trim().toLowerCase();
  if (!shardIdInput) {
    let idx = existingAll.length + 1;
    while (existingAll.some((s) => s.shardId === `shard_${String(idx).padStart(2, '0')}`)) idx++;
    shardIdInput = `shard_${String(idx).padStart(2, '0')}`;
  }
  const slot = normalizeShardSlot({ ...body, shardId: shardIdInput }, existingAll.length);
  const existingShard = existingAll.find((s) => s.shardId === slot.shardId);
  const password = slot.password || (typeof body.password === 'string' && body.password.trim() ? body.password.trim() : (existingShard?.password || ''));

  if (!isValidShardId(slot.shardId)) {
    res.status(400).json({ error: 'የShard ID ቅርጸት ትክክል አይደለም።' });
    return;
  }
  if (!isValidTiDbHost(slot.host)) {
    res.status(400).json({ error: 'ትክክለኛ የTiDB Cloud Hostname ያስገቡ (ለምሳሌ gateway01.us-west-2.prod.aws.tidbcloud.com)።' });
    return;
  }
  if (!slot.username || !password || !slot.database) {
    res.status(400).json({ error: 'Username፣ Password እና Database Name መሙላት አለባቸው።' });
    return;
  }

  const newShard = {
    ...slot,
    password,
    source: 'admin',
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };

  const t0 = Date.now();
  let usedBytes = 0;
  let latencyMs = 0;
  try {
    const rows: any[] = await execTiDbShardSql(
      newShard,
      'SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?',
      [newShard.database]
    );
    latencyMs = Date.now() - t0;
    usedBytes = Number(rows[0]?.used_bytes || 0);
  } catch (e: any) {
    res.status(502).json({ error: `ከ${newShard.shardId} ጋር መገናኘት አልተቻለም: ${String(e?.message || e)}` });
    return;
  }

  try {
    await initTiDbShardSchema(newShard);
  } catch (e: any) {
    res.status(502).json({ error: `የ${newShard.shardId} ሰንጠረዦችን ማዘጋጀት አልተቻለም: ${String(e?.message || e)}` });
    return;
  }

  store.tidbShards.set(newShard.shardId, newShard);
  const status = newShard.enabled === false ? 'DISABLED' : (usedBytes >= newShard.maxBytes ? 'FULL' : 'ACTIVE');
  store.tidbShardStatus.set(newShard.shardId, { usedBytes, status, latencyMs, lastCheckedAt: now(), lastError: null });

  recordAuditLog(req.actor, 'TIDB_SHARD_SAVE', 'tidb_shard', newShard.shardId, `Saved ${newShard.shardId} (${newShard.database})`);
  const snap = await collectInfrastructureSnapshot(false);
  res.status(201).json({ ok: true, shardId: newShard.shardId, latencyMs, ...snap });
}));

app.delete('/api/admin/tidb-shards/:shardId', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const shardId = String(req.params.shardId || '').trim().toLowerCase();
  if (!isValidShardId(shardId)) {
    res.status(400).json({ error: 'የShard ID ቅርጸት ትክክል አይደለም።' });
    return;
  }
  if (shardId === 'org01_s1') {
    res.status(409).json({ error: 'ዋናውን Primary Catalog Shard (org01_s1) መሰረዝ አይቻልም።' });
    return;
  }
  const hasLocated = Array.from(store.directMessages.values()).some((m: any) => String(m?.shardId || '') === shardId);
  if (hasLocated) {
    res.status(409).json({ error: `በ${shardId} ውስጥ የተቀመጡ መረጃዎች ስላሉ ዳታውን ሳያዛውሩ መሰረዝ አይቻልም። በመጀመሪያ Disable ያድርጉት።` });
    return;
  }
  store.tidbShards.delete(shardId);
  store.tidbShardStatus.delete(shardId);
  recordAuditLog(req.actor, 'TIDB_SHARD_DELETE', 'tidb_shard', shardId, `Removed TiDB shard ${shardId}`);
  const snap = await collectInfrastructureSnapshot(false);
  res.json({ ok: true, ...snap });
}));

app.patch('/api/admin/drive-accounts/reorder', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const rawIds = Array.isArray(req.body?.orderedDriveIds) ? req.body.orderedDriveIds : Array.isArray(req.body?.orderedIds) ? req.body.orderedIds : [];
  const orderedIds = rawIds.map((x: any) => String(x || '').trim().toUpperCase()).filter(Boolean);
  if (!orderedIds.length) {
    res.status(400).json({ error: 'የDrive ቅደም ተከተል ዝርዝር (orderedIds) ያስፈልጋል።' });
    return;
  }
  const rankMap = new Map(orderedIds.map((id: string, idx: number) => [id, idx + 1]));
  let nextIdx = orderedIds.length + 1;
  for (const d of getAllDriveAccountEntries()) {
    const newIndex = rankMap.get(d.driveId) ?? nextIdx++;
    store.driveAccounts.set(d.driveId, { ...d, accountIndex: newIndex, hmacSecret: d.hasOwnHmacSecret ? d.hmacSecret : '', updatedAt: now(), updatedBy: req.actor.fullName });
  }
  recordAuditLog(req.actor, 'DRIVE_ACCOUNT_REORDER', 'drive_pool', orderedIds.join(','), 'Reordered Drive accounts');
  const snap = await collectInfrastructureSnapshot(false);
  res.json({ ok: true, ...snap });
}));

app.post('/api/admin/drive-accounts/test', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const scriptUrl = String(body.scriptUrl || '').trim();
  const driveId = String(body.driveId || 'D_TEST').trim().toUpperCase();
  if (!getValidatedDriveScriptUrl(scriptUrl)) {
    res.status(400).json({ error: 'ትክክለኛ Google Apps Script Web App URL ያስገቡ (https://script.google.com/macros/s/.../exec)።' });
    return;
  }
  let hmacSecret = typeof body.hmacSecret === 'string' ? body.hmacSecret.trim() : '';
  if (!hmacSecret && body.driveId) {
    const existingDrive = getAllDriveAccountEntries().find((d) => d.driveId === driveId);
    hmacSecret = existingDrive?.hmacSecret || '';
  }
  try {
    const quota = await callDriveScriptForEntry({ scriptUrl, hmacSecret: hmacSecret || getOtpEmailConfig().gasHmacSecret }, { action: 'quota' });
    const limitBytes = Number(quota.limitBytes || 16106127360);
    const usageBytes = Number(quota.usageBytes || 0);
    const availableBytes = Number(quota.availableBytes ?? Math.max(0, limitBytes - usageBytes - 262144000));
    const mailRemainingQuota = Number(quota.mailRemainingQuota ?? 100);
    res.json({ ok: true, driveId, limitBytes, usageBytes, availableBytes, mailRemainingQuota });
  } catch (e: any) {
    res.status(502).json({ error: `የGoogle Drive (${driveId}) ሙከራ አልተሳካም: ${String(e?.message || e)}` });
  }
}));

app.post('/api/admin/drive-accounts', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የGoogle Drive አካውንት ማከል የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const body = req.body || {};
  const currentEntries = getAllDriveAccountEntries();
  let driveId = String(body.driveId || '').trim().toUpperCase();
  if (!driveId) {
    let idx = 1;
    while (currentEntries.some((d) => d.driveId === `D${idx}`)) idx++;
    driveId = `D${idx}`;
  }
  if (!/^D([1-9]\d{0,3})$/.test(driveId)) {
    res.status(400).json({ error: 'የDrive መለያ ቅርጸት ትክክል አይደለም (D1, D2, D3, ...)።' });
    return;
  }
  const scriptUrl = String(body.scriptUrl || '').trim();
  if (!getValidatedDriveScriptUrl(scriptUrl)) {
    res.status(400).json({ error: 'ትክክለኛ Google Apps Script Web App URL ያስገቡ (https://script.google.com/macros/s/.../exec)።' });
    return;
  }
  const folderId = typeof body.folderId === 'string' ? body.folderId.trim() : '';
  if (folderId && !/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
    res.status(400).json({ error: 'የGoogle Drive Folder ID ቅርጸት ትክክል አይደለም።' });
    return;
  }
  const existingEntry = currentEntries.find((d) => d.driveId === driveId);
  const hmacSecret = (typeof body.hmacSecret === 'string' && body.hmacSecret.trim())
    ? body.hmacSecret.trim()
    : (existingEntry?.hasOwnHmacSecret ? existingEntry.hmacSecret : '');
  const accountIndex = Number(body.accountIndex) > 0 ? Number(body.accountIndex) : (existingEntry?.accountIndex || Number(driveId.slice(1)) || currentEntries.length + 1);
  const label = String(body.label || existingEntry?.label || `Drive #${driveId.slice(1)}`).trim().slice(0, 64);
  const ownerEmail = String(body.ownerEmail ?? existingEntry?.ownerEmail ?? '').trim().slice(0, 255);
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;

  let quotaRes: any = null;
  try {
    quotaRes = await refreshDriveQuotaForEntry({
      driveId,
      label,
      scriptUrl,
      hmacSecret: hmacSecret || getOtpEmailConfig().gasHmacSecret,
    });
  } catch (e: any) {
    res.status(502).json({ error: `የGoogle Drive (${driveId}) ኮታ ማረጋገጫ አልተሳካም: ${String(e?.message || e)}` });
    return;
  }

  if (driveId !== 'D1' && !store.driveAccounts.has('D1')) {
    const curD1 = currentEntries.find((d) => d.driveId === 'D1');
    if (curD1 && curD1.source === 'admin') {
      store.driveAccounts.set('D1', {
        driveId: 'D1',
        accountIndex: curD1.accountIndex || 1,
        label: curD1.label,
        ownerEmail: curD1.ownerEmail || '',
        scriptUrl: curD1.scriptUrl,
        folderId: curD1.folderId || '',
        hmacSecret: curD1.hasOwnHmacSecret ? curD1.hmacSecret : '',
        enabled: curD1.enabled !== false,
        updatedAt: curD1.updatedAt || now(),
        updatedBy: curD1.updatedBy || req.actor.fullName,
      });
    }
  }

  store.driveAccounts.set(driveId, {
    driveId,
    accountIndex,
    label,
    ownerEmail,
    scriptUrl,
    folderId,
    hmacSecret,
    enabled,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  });

  if (driveId === 'D1') {
    store.telegramConfig = {
      ...store.telegramConfig,
      driveScriptUrl: scriptUrl,
      ...(folderId ? { folderId } : {}),
      updatedAt: now(),
      updatedBy: req.actor.fullName,
    };
  }

  const tgCfg = getTelegramConfig();
  let gasSynced = false;
  if (tgCfg.botToken && tgCfg.chatId && enabled) {
    const syncRes = await callDriveScriptForEntry(
      { scriptUrl, hmacSecret: hmacSecret || getOtpEmailConfig().gasHmacSecret },
      {
        action: 'configureTelegram',
        botToken: tgCfg.botToken,
        chatId: tgCfg.chatId,
        folderId: folderId || tgCfg.folderId || undefined,
        autoSyncEnabled: tgCfg.autoRelayOnDriveUpload,
      }
    ).catch(() => null);
    gasSynced = Boolean(syncRes?.ok);
  }

  recordAuditLog(req.actor, 'DRIVE_ACCOUNT_SAVE', 'drive_account', driveId, `Saved ${driveId} (${label})`);
  const snap = await collectInfrastructureSnapshot(false);
  res.status(201).json({ ok: true, driveId, quota: quotaRes, gasSynced, ...snap });
}));

app.delete('/api/admin/drive-accounts/:driveId', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const driveId = String(req.params.driveId || '').trim().toUpperCase();
  if (!/^D([1-9]\d{0,3})$/.test(driveId)) {
    res.status(400).json({ error: 'የDrive ID ቅርጸት ትክክል አይደለም።' });
    return;
  }
  const hasActiveFiles = [
    ...Array.from(store.resources.values()),
    ...Array.from(store.materials.values()),
    ...Array.from(store.reports.values()),
  ].some((r: any) => String(r?.driveId || '').toUpperCase() === driveId);
  if (hasActiveFiles) {
    res.status(409).json({ error: `በ${driveId} ውስጥ የተመዘገቡ ንቁ ፋይሎች ስላሉ በቀጥታ መሰረዝ አይቻልም። በመጀመሪያ Disable ያድርጉት።` });
    return;
  }
  store.driveAccounts.delete(driveId);
  store.driveQuotas.delete(driveId);
  if (driveId === 'D1') {
    store.telegramConfig = {
      ...store.telegramConfig,
      driveScriptUrl: '',
      updatedAt: now(),
      updatedBy: req.actor.fullName,
    };
  }
  recordAuditLog(req.actor, 'DRIVE_ACCOUNT_DELETE', 'drive_account', driveId, `Removed Drive account ${driveId}`);
  const snap = await collectInfrastructureSnapshot(false);
  res.json({ ok: true, ...snap });
}));

// Supreme Head Diagnostics & Fault Localization
async function handleAdminDiagnostics(req: AuthedRequest, res: Response) {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የስርዓት ጤና መመርመሪያን ለማየት የዋና ሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  const traceId = makeTraceId();
  const runProbe = req.method === 'POST' || req.query.probe === '1';
  const infraSnap = await collectInfrastructureSnapshot(runProbe, traceId);
  const driveConfigs = resolveDriveConfigs();

  const tgCfg = getTelegramConfig();
  const tgToken = tgCfg.botToken;
  const tgChatId = tgCfg.chatId;
  const telegram = {
    configured: Boolean(tgToken && tgChatId),
    ok: false,
    botUsername: tgCfg.botUsername || (null as string | null),
    error: null as string | null,
    source: tgCfg.source,
    chatId: tgChatId || null,
    autoRelayOnDriveUpload: tgCfg.autoRelayOnDriveUpload,
    backupEnabled: tgCfg.telegramBackupEnabled,
  };
  if (tgToken && runProbe) {
    try {
      const tgRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken)}/getMe`, { signal: AbortSignal.timeout(10_000) });
      const data: any = await tgRes.json().catch(() => null);
      telegram.ok = Boolean(tgRes.ok && data?.ok);
      telegram.botUsername = data?.result?.username || null;
      if (!telegram.ok) telegram.error = data?.description || `HTTP ${tgRes.status}`;
    } catch (e: any) {
      telegram.error = String(e?.message || e);
    }
  }

  const trackedRows = [
    ...Array.from(store.resources.values()),
    ...Array.from(store.materials.values()),
    ...Array.from(store.reports.values()).filter((r) => Boolean(r.pdfName || extractDriveFileIdFromRecord(r) || rowTelegramFileId(r) || r.telecloudObjectKey || isTeleDriveOwnedRecord(r))),
  ];
  const telegramBackedUpCount = trackedRows.filter((r) => Boolean(rowTelegramFileId(r))).length;
  const telecloudBackedUpCount = trackedRows.filter((r) => Boolean(r.telecloudObjectKey)).length;
  const teledriveBackedUpCount = trackedRows.filter((r) => isTeleDriveOwnedRecord(r)).length;

  const tcCfg = getTeleCloudConfig();
  const telecloud: any = {
    enabled: tcCfg.enabled,
    configured: tcCfg.configured,
    ok: false,
    status: tcCfg.configured ? (tcCfg.enabled ? 'CONFIGURED' : 'DISABLED') : 'NOT_CONFIGURED',
    endpointUrl: tcCfg.endpointUrl || null,
    region: tcCfg.region,
    bucketName: tcCfg.bucketName || null,
    permanentStorageProvider: tcCfg.permanentStorageProvider,
    backedUpCount: telecloudBackedUpCount,
    latencyMs: 0,
    error: null,
    source: tcCfg.source,
  };
  if (runProbe && tcCfg.configured) {
    const probe = await probeTeleCloudConnection(tcCfg);
    telecloud.ok = probe.ok;
    telecloud.status = probe.status;
    telecloud.latencyMs = probe.latencyMs;
    telecloud.error = probe.error;
  }

  const tdCfg = getTeleDriveConfig();
  const teledrive: any = {
    enabled: tdCfg.enabled,
    configured: tdCfg.configured,
    ok: false,
    status: tdCfg.configured ? (tdCfg.enabled ? 'CONFIGURED' : 'DISABLED') : 'NOT_CONFIGURED',
    edition: tdCfg.edition,
    endpointUrl: tdCfg.endpointUrl || null,
    channelId: tdCfg.channelId || null,
    mtprotoConnected: Boolean(tdCfg.hasMtproto),
    accountLabel: tdCfg.accountName ? `${tdCfg.accountName}${tdCfg.phoneNumber ? ` (${tdCfg.phoneNumber})` : ''}` : (tdCfg.phoneNumber || null),
    maxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
    backedUpCount: teledriveBackedUpCount,
    latencyMs: 0,
    error: null,
    source: tdCfg.source,
  };
  if (runProbe && tdCfg.configured) {
    const tdProbe = await probeTeleDriveConnection(tdCfg, getRequestOrigin(req));
    teledrive.ok = tdProbe.ok;
    teledrive.status = tdProbe.status;
    teledrive.latencyMs = tdProbe.latencyMs;
    teledrive.error = tdProbe.error;
  }

  const otpCfg = getOtpEmailConfig();
  res.json({
    shards: infraSnap.shards,
    drives: infraSnap.drives,
    pool: infraSnap.pool,
    telegram: {
      ...telegram,
      backedUpCount: telegramBackedUpCount,
      pendingCount: Math.max(0, trackedRows.length - telegramBackedUpCount),
    },
    telecloud,
    teledrive,
    resendConfigured: Boolean(otpCfg.resendApiKey),
    gasOtpConfigured: Boolean(otpCfg.gasOtpUrl || driveConfigs.length > 0),
    tidbConfigured: getAllConfiguredTiDbShards().some((s) => s.enabled),
    healthLogs: store.healthLogs.slice(0, 80),
    auditLogs: store.auditLogs.slice(0, 80),
    checkedAt: now(),
  });
}
app.get('/api/admin/diagnostics', requireAuth, asyncHandler(handleAdminDiagnostics));
app.post('/api/admin/diagnostics', requireAuth, asyncHandler(handleAdminDiagnostics));

function serializeTeleCloudConfigResponse() {
  const cfg = getTeleCloudConfig();
  return {
    enabled: cfg.enabled,
    configured: cfg.configured,
    endpointUrl: cfg.endpointUrl,
    region: cfg.region,
    bucketName: cfg.bucketName,
    accessKeyId: cfg.accessKeyId,
    accessKeyIdMask: maskBotToken(cfg.accessKeyId),
    secretAccessKeyConfigured: Boolean(cfg.secretAccessKey),
    secretAccessKeyMask: maskBotToken(cfg.secretAccessKey),
    keyPrefix: cfg.keyPrefix,
    permanentStorageProvider: cfg.permanentStorageProvider,
    source: cfg.source,
    updatedAt: cfg.updatedAt,
    updatedBy: cfg.updatedBy,
  };
}

app.get('/api/admin/telecloud-config', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTeleCloud ማስተካከያዎችን ማየት የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  res.json({ config: serializeTeleCloudConfigResponse() });
});

async function handleSaveTeleCloudConfig(req: AuthedRequest, res: Response) {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTeleCloud ማስተካከያዎችን ማስቀመጥ የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const body = req.body || {};
  const existing = getTeleCloudConfig();
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : existing.enabled;
  const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim().replace(/\/+$/, '') : existing.endpointUrl;
  const region = typeof body.region === 'string' && body.region.trim() ? body.region.trim() : existing.region;
  const bucketName = typeof body.bucketName === 'string' ? body.bucketName.trim() : existing.bucketName;
  const rawAk = typeof body.accessKeyId === 'string' ? body.accessKeyId.trim() : '';
  const accessKeyId = rawAk || existing.accessKeyId;
  const rawSk = typeof body.secretAccessKey === 'string' ? body.secretAccessKey.trim() : '';
  const secretAccessKey = rawSk || existing.secretAccessKey;
  const keyPrefix = normalizeTeleCloudPrefix(body.keyPrefix !== undefined ? body.keyPrefix : existing.keyPrefix);
  const providerRaw = String(body.permanentStorageProvider || existing.permanentStorageProvider || 'TELEGRAM').toUpperCase();
  const permanentStorageProvider = ['TELEGRAM', 'TELECLOUD', 'BOTH_REDUNDANT'].includes(providerRaw) ? providerRaw : 'TELEGRAM';

  if (endpointUrl && !isValidTeleCloudEndpoint(endpointUrl)) {
    res.status(400).json({ error: 'ትክክለኛ HTTPS TeleCloud S3 Endpoint URL ያስገቡ (ለምሳሌ https://obs.ethiotelecom.et)።' });
    return;
  }
  if (bucketName && !isValidTeleCloudBucketName(bucketName)) {
    res.status(400).json({ error: 'ትክክለኛ የS3 Bucket ስም ያስገቡ (3-63 ንዑስ ፊደላትና ቁጥሮች)።' });
    return;
  }
  if (enabled && (!endpointUrl || !bucketName || !accessKeyId || !secretAccessKey)) {
    res.status(400).json({ error: 'TeleCloudን ለማንቃት Endpoint URL፣ Bucket Name፣ Access Key ID እና Secret Access Key መሙላት አለባቸው።' });
    return;
  }

  store.telecloudConfig = {
    enabled,
    endpointUrl,
    region,
    bucketName,
    accessKeyId,
    secretAccessKey,
    keyPrefix,
    permanentStorageProvider,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  store.systemSettings = {
    ...store.systemSettings,
    telecloud_enabled: enabled,
    permanent_storage_provider: permanentStorageProvider,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  recordAuditLog(req.actor, 'TELECLOUD_CONFIG_UPDATE', 'telecloud_config', bucketName || 'telecloud', `Updated TeleCloud config (enabled=${enabled}, provider=${permanentStorageProvider})`);
  res.json({ ok: true, config: serializeTeleCloudConfigResponse(), settings: store.systemSettings });
}
app.post('/api/admin/telecloud-config', requireAuth, asyncHandler(handleSaveTeleCloudConfig));
app.put('/api/admin/telecloud-config', requireAuth, asyncHandler(handleSaveTeleCloudConfig));

app.delete('/api/admin/telecloud-config', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  store.telecloudConfig = {
    enabled: false,
    endpointUrl: '',
    region: 'af-east-1',
    bucketName: '',
    accessKeyId: '',
    secretAccessKey: '',
    keyPrefix: 'senbet/',
    permanentStorageProvider: 'TELEGRAM',
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  store.systemSettings = {
    ...store.systemSettings,
    telecloud_enabled: false,
    permanent_storage_provider: 'TELEGRAM',
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  recordAuditLog(req.actor, 'TELECLOUD_CONFIG_CLEAR', 'telecloud_config', 'global', 'Cleared TeleCloud config');
  res.json({ ok: true, config: serializeTeleCloudConfigResponse() });
});

app.post('/api/admin/telecloud-config/test', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const traceId = makeTraceId();
  const body = req.body || {};
  const existing = getTeleCloudConfig();
  const endpointUrl = typeof body.endpointUrl === 'string' && body.endpointUrl.trim() ? body.endpointUrl.trim().replace(/\/+$/, '') : existing.endpointUrl;
  const region = typeof body.region === 'string' && body.region.trim() ? body.region.trim() : existing.region;
  const bucketName = typeof body.bucketName === 'string' && body.bucketName.trim() ? body.bucketName.trim() : existing.bucketName;
  const accessKeyId = typeof body.accessKeyId === 'string' && body.accessKeyId.trim() ? body.accessKeyId.trim() : existing.accessKeyId;
  const secretAccessKey = typeof body.secretAccessKey === 'string' && body.secretAccessKey.trim() ? body.secretAccessKey.trim() : existing.secretAccessKey;
  const keyPrefix = normalizeTeleCloudPrefix(body.keyPrefix !== undefined ? body.keyPrefix : existing.keyPrefix);
  if (!isValidTeleCloudEndpoint(endpointUrl)) {
    res.status(400).json({ error: 'ትክክለኛ HTTPS TeleCloud S3 Endpoint URL ያስገቡ።' });
    return;
  }
  if (!isValidTeleCloudBucketName(bucketName)) {
    res.status(400).json({ error: 'ትክክለኛ የS3 Bucket ስም ያስገቡ።' });
    return;
  }
  if (!accessKeyId || !secretAccessKey) {
    res.status(400).json({ error: 'Access Key ID እና Secret Access Key ያስፈልጋሉ።' });
    return;
  }
  const probe = await probeTeleCloudConnection({
    ...existing,
    enabled: true,
    configured: true,
    endpointUrl,
    region,
    bucketName,
    accessKeyId,
    secretAccessKey,
    keyPrefix,
  });
  if (!probe.ok) {
    logHealthEvent({ traceId, stage: 'TELECLOUD_API', targetNode: 'telecloud', message: 'የTeleCloud ግንኙነት ሙከራ አልተሳካም', details: probe.error || probe.status, statusCode: 502 });
    res.status(502).json({ ...probe, ok: false, error: probe.error || 'የTeleCloud ሙከራ አልተሳካም።' });
    return;
  }
  res.json({ ...probe, ok: true });
}));

function serializeTeleDriveConfigResponse() {
  const cfg = getTeleDriveConfig();
  return {
    enabled: cfg.enabled,
    configured: cfg.configured,
    edition: cfg.edition,
    endpointUrl: cfg.endpointUrl,
    apiTokenConfigured: Boolean(cfg.apiToken),
    apiTokenMask: maskBotToken(cfg.apiToken),
    botTokenConfigured: Boolean(cfg.botToken),
    botTokenMask: maskBotToken(cfg.botToken),
    channelId: cfg.channelId,
    apiIdConfigured: Boolean(cfg.apiId),
    apiId: cfg.apiId,
    apiHashConfigured: Boolean(cfg.apiHash),
    apiHashMask: maskBotToken(cfg.apiHash),
    phoneNumber: cfg.phoneNumber,
    mtprotoConnected: Boolean(cfg.hasMtproto),
    accountName: cfg.accountName,
    accountUsername: cfg.accountUsername,
    isPremiumTelegram: cfg.isPremiumTelegram,
    maxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
    maxFileLabel: '2 GB',
    permanentStorageProvider: cfg.permanentStorageProvider,
    source: cfg.source,
    updatedAt: cfg.updatedAt,
    updatedBy: cfg.updatedBy,
  };
}

// Built-in TeleDrive Bearer API routes (/api/teledrive/...)
function requireTeleDriveBearer(req: Request, res: Response) {
  const tdCfg = getTeleDriveConfig();
  const authHdr = String(req.headers.authorization || '');
  const bearer = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
  if (!tdCfg.apiToken || !bearer || !constantTimeStringEqual(bearer, tdCfg.apiToken)) {
    res.status(401).json({ error: 'Invalid or missing TeleDrive Bearer Token.' });
    return null;
  }
  return tdCfg;
}

app.get(['/api/teledrive/api/v1/users/me', '/api/teledrive/v1/users/me', '/api/teledrive/api/auth/session'], asyncHandler(async (req, res) => {
  const tdCfg = requireTeleDriveBearer(req, res);
  if (!tdCfg) return;
  if (!tdCfg.hasMtproto) {
    res.status(503).json({ error: 'Telegram MTProto session is not connected yet.' });
    return;
  }
  try {
    const st = await mtprotoGetStatus({
      apiId: tdCfg.apiId,
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      channelId: tdCfg.channelId || 'me',
    });
    res.json({
      ok: true,
      id: st.account.id,
      phone: st.account.phone,
      username: st.account.username,
      name: st.account.name,
      channelId: st.channelId,
      maxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
      edition: tdCfg.edition,
    });
  } catch (e: any) {
    res.status(502).json({ error: String(e?.message || 'TeleDrive MTProto check failed.') });
  }
}));

app.post(['/api/teledrive/api/v1/files/upload', '/api/teledrive/v1/files/upload'], uploadMiddleware.single('file'), asyncHandler(async (req, res) => {
  const tdCfg = requireTeleDriveBearer(req, res);
  if (!tdCfg) return;
  if (!tdCfg.hasMtproto) {
    res.status(503).json({ error: 'Telegram MTProto session is not connected yet.' });
    return;
  }
  const buf = req.file?.buffer;
  if (!buf || buf.length === 0) {
    res.status(400).json({ error: 'File is required.' });
    return;
  }
  const fileName = preserveFileName(req.body?.name || req.body?.originalFileName || req.file?.originalname || 'file.bin');
  const mimeType = String(req.body?.mimeType || req.file?.mimetype || mimeFor(fileName) || 'application/octet-stream');
  try {
    const sha256Hash = crypto.createHash('sha256').update(buf).digest('hex');
    const mt = await mtprotoUploadSingleBuffer({
      apiId: tdCfg.apiId,
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      channelId: tdCfg.channelId || 'me',
      buffer: new Uint8Array(buf),
      fileName,
      mimeType,
      caption: `${fileName.slice(0, 900)} | sha256:${sha256Hash.slice(0, 16)}`,
    });
    res.status(201).json({
      id: mt.teledriveFileId,
      file: { id: mt.teledriveFileId, name: fileName, size: buf.length, mimeType },
    });
  } catch (e: any) {
    res.status(502).json({ error: String(e?.message || 'TeleDrive upload failed.') });
  }
}));

app.get(['/api/teledrive/api/v1/files/download/:fid', '/api/teledrive/v1/files/download/:fid'], asyncHandler(async (req, res) => {
  const tdCfg = requireTeleDriveBearer(req, res);
  if (!tdCfg) return;
  if (!tdCfg.hasMtproto) {
    res.status(503).json({ error: 'Telegram MTProto session is not connected yet.' });
    return;
  }
  const fid = decodeURIComponent(String(req.params.fid || ''));
  const mtRef = parseMtprotoFileRef(fid);
  if (!mtRef) {
    res.status(400).json({ error: 'Invalid TeleDrive file ID.' });
    return;
  }
  try {
    await streamMtprotoDownloadToExpress(req, res, tdCfg, mtRef, 'inline', 'file', 'application/octet-stream');
  } catch (e: any) {
    res.status(502).json({ error: String(e?.message || 'Download failed.') });
  }
}));

app.delete(['/api/teledrive/api/v1/files/:fid', '/api/teledrive/v1/files/:fid'], asyncHandler(async (req, res) => {
  const tdCfg = requireTeleDriveBearer(req, res);
  if (!tdCfg) return;
  if (!tdCfg.hasMtproto) {
    res.status(503).json({ error: 'Telegram MTProto session is not connected yet.' });
    return;
  }
  const fid = decodeURIComponent(String(req.params.fid || ''));
  const mtRef = parseMtprotoFileRef(fid);
  if (!mtRef) {
    res.status(400).json({ error: 'Invalid TeleDrive file ID.' });
    return;
  }
  await mtprotoDeleteMessage({
    apiId: tdCfg.apiId,
    apiHash: tdCfg.apiHash,
    sessionString: tdCfg.sessionString,
    channelId: mtRef.channelId,
    msgId: mtRef.msgId,
  }).catch(() => false);
  res.json({ ok: true, deleted: fid });
}));

app.post('/api/admin/teledrive/auth/send-code', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTeleDrive MTProto ማረጋገጫ የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const body = req.body || {};
  const existing = getTeleDriveConfig();
  const apiId = String(body.apiId ?? existing.apiId ?? '').trim();
  const apiHash = String(body.apiHash ?? '').trim() || existing.apiHash;
  const phoneNumber = String(body.phoneNumber ?? existing.phoneNumber ?? '').trim();
  const preferredChannelId = String(body.channelId ?? existing.channelId ?? '').trim();
  if (!apiId || !apiHash || !phoneNumber) {
    res.status(400).json({ error: 'እባክዎ Telegram API ID፣ API Hash እና የስልክ ቁጥር ያስገቡ።' });
    return;
  }
  try {
    const sent = await mtprotoSendLoginCode({ apiId, apiHash, phoneNumber });
    const authSessionId = crypto.randomUUID();
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of store.teledriveAuthPending.entries()) {
      if ((v?.createdAt || 0) < cutoff) store.teledriveAuthPending.delete(k);
    }
    store.teledriveAuthPending.set(authSessionId, {
      apiId,
      apiHash,
      phoneNumber: sent.phoneNumber,
      phoneCodeHash: sent.phoneCodeHash,
      tempSession: sent.tempSession,
      preferredChannelId,
      actorId: req.actor.id,
      createdAt: Date.now(),
    });
    res.json({
      ok: true,
      authSessionId,
      phoneNumber: sent.phoneNumber,
      message: 'የማረጋገጫ ኮድ ወደ Telegram መተግበሪያዎ ተልኳል። እባክዎ ኮዱን ያስገቡ።',
    });
  } catch (e: any) {
    res.status(502).json({ error: String(e?.message || 'ወደ Telegram የማረጋገጫ ኮድ መላክ አልተቻለም።') });
  }
}));

app.post('/api/admin/teledrive/auth/verify-code', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const authSessionId = String(body.authSessionId || '').trim();
  const pending = authSessionId ? store.teledriveAuthPending.get(authSessionId) : null;
  if (!pending || pending.actorId !== req.actor.id || Date.now() - pending.createdAt > 10 * 60 * 1000) {
    if (authSessionId) store.teledriveAuthPending.delete(authSessionId);
    res.status(400).json({ error: 'የማረጋገጫ ክፍለ-ጊዜው አልፏል ወይም አልተገኘም። እባክዎ ኮዱን እንደገና ይላኩ።' });
    return;
  }
  try {
    const result = await mtprotoVerifyLoginCode({
      apiId: pending.apiId,
      apiHash: pending.apiHash,
      phoneNumber: pending.phoneNumber,
      phoneCodeHash: pending.phoneCodeHash,
      phoneCode: String(body.phoneCode || '').trim(),
      password: String(body.password || ''),
      tempSession: pending.tempSession,
      preferredChannelId: String(body.channelId ?? pending.preferredChannelId ?? '').trim(),
    });
    if (result.needsPassword) {
      store.teledriveAuthPending.set(authSessionId, { ...pending, tempSession: result.tempSession, createdAt: Date.now() });
      res.json({ ok: false, needsPassword: true, authSessionId });
      return;
    }
    store.teledriveAuthPending.delete(authSessionId);
    const existing = getTeleDriveConfig();
    const requestOrigin = getRequestOrigin(req);
    const generatedApiToken = generateTeleDriveBearerToken();
    const autoEndpointUrl = `${requestOrigin}/api/teledrive`;
    const finalEndpointUrl =
      existing.endpointUrl && !isBuiltInTeleDriveEndpoint(existing.endpointUrl, requestOrigin)
        ? existing.endpointUrl
        : autoEndpointUrl;

    store.teledriveConfig = {
      enabled: true,
      edition: existing.edition || 'senapati484',
      endpointUrl: finalEndpointUrl,
      apiToken: generatedApiToken,
      botToken: existing.botToken || '',
      channelId: result.channelId || existing.channelId || 'me',
      apiId: String(pending.apiId),
      apiHash: String(pending.apiHash),
      phoneNumber: result.account?.phone || pending.phoneNumber,
      sessionString: result.sessionString,
      accountName: result.account?.name || null,
      accountUsername: result.account?.username || null,
      isPremiumTelegram: Boolean(result.account?.premium),
      permanentStorageProvider: 'TELEDRIVE',
      updatedAt: now(),
      updatedBy: req.actor.fullName,
    };
    store.systemSettings = {
      ...store.systemSettings,
      teledrive_enabled: true,
      permanent_storage_provider: 'TELEDRIVE',
      updatedAt: now(),
      updatedBy: req.actor.fullName,
    };
    if (existing.sessionString) clearServerMtprotoSessionInvalid(existing.sessionString);
    clearServerMtprotoSessionInvalid(result.sessionString);
    recordAuditLog(
      req.actor,
      'TELEDRIVE_MTPROTO_CONNECT',
      'teledrive_config',
      result.channelId || 'me',
      `Connected Telegram (${result.account?.phone || pending.phoneNumber}) and auto-generated TeleDrive Bearer token`
    );
    res.json({
      ok: true,
      needsPassword: false,
      generatedApiToken,
      endpointUrl: finalEndpointUrl,
      channelId: store.teledriveConfig.channelId,
      account: result.account,
      config: serializeTeleDriveConfigResponse(),
      settings: store.systemSettings,
    });
  } catch (e: any) {
    res.status(400).json({ error: String(e?.message || 'የTelegram ማረጋገጫ አልተሳካም።') });
  }
}));

app.post('/api/admin/teledrive/token/rotate', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const existing = getTeleDriveConfig();
  const generatedApiToken = generateTeleDriveBearerToken();
  const autoEndpointUrl = `${getRequestOrigin(req)}/api/teledrive`;
  const finalEndpointUrl = existing.endpointUrl || autoEndpointUrl;
  store.teledriveConfig = {
    enabled: existing.enabled,
    edition: existing.edition || 'senapati484',
    endpointUrl: finalEndpointUrl,
    apiToken: generatedApiToken,
    botToken: existing.botToken || '',
    channelId: existing.channelId || 'me',
    apiId: existing.apiId || '',
    apiHash: existing.apiHash || '',
    phoneNumber: existing.phoneNumber || '',
    sessionString: existing.sessionString || '',
    accountName: existing.accountName || null,
    accountUsername: existing.accountUsername || null,
    isPremiumTelegram: Boolean(existing.isPremiumTelegram),
    permanentStorageProvider: existing.permanentStorageProvider || 'TELEDRIVE',
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  recordAuditLog(req.actor, 'TELEDRIVE_TOKEN_ROTATE', 'teledrive_config', 'token', 'Generated new TeleDrive API Bearer Token');
  res.json({
    ok: true,
    generatedApiToken,
    endpointUrl: finalEndpointUrl,
    config: serializeTeleDriveConfigResponse(),
  });
});

app.get('/api/admin/teledrive-config', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTeleDrive ማስተካከያዎችን ማየት የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  res.json({ config: serializeTeleDriveConfigResponse() });
});

async function handleSaveTeleDriveConfig(req: AuthedRequest, res: Response) {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTeleDrive ማስተካከያዎችን ማስቀመጥ የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const body = req.body || {};
  const existing = getTeleDriveConfig();
  const requestOrigin = getRequestOrigin(req);
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : existing.enabled;
  const editionRaw = typeof body.edition === 'string' ? body.edition.trim().toLowerCase() : existing.edition;
  const edition: 'senapati484' | 'teldrive' = editionRaw === 'teldrive' ? 'teldrive' : 'senapati484';
  let endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim().replace(/\/+$/, '') : existing.endpointUrl;
  const rawToken = typeof body.apiToken === 'string' ? body.apiToken.trim() : '';
  let apiToken = rawToken || existing.apiToken;
  const rawBotToken = typeof body.botToken === 'string' ? body.botToken.trim() : '';
  const botToken = rawBotToken || existing.botToken;
  const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : existing.channelId;
  const apiId = typeof body.apiId === 'string' && body.apiId.trim() ? body.apiId.trim() : existing.apiId;
  const apiHash = typeof body.apiHash === 'string' && body.apiHash.trim() ? body.apiHash.trim() : existing.apiHash;
  const phoneNumber = typeof body.phoneNumber === 'string' && body.phoneNumber.trim() ? body.phoneNumber.trim() : existing.phoneNumber;
  const rawSession = typeof body.sessionString === 'string' ? body.sessionString.trim() : '';
  let nextSessionString = existing.sessionString || '';
  let nextAccountName = existing.accountName || null;
  let nextAccountUsername = existing.accountUsername || null;
  let nextIsPremium = Boolean(existing.isPremiumTelegram);
  let newlyConnectedSession = false;
  if (rawSession) {
    const sessCheck = validateMtprotoSessionString(rawSession);
    if (!sessCheck.ok) {
      res.status(400).json({
        error: String(sessCheck.error?.message || 'Invalid Telegram MTProto session string.'),
        code: 'MTPROTO_AUTH_UNREGISTERED',
        authExpired: true,
        retryable: false,
      });
      return;
    }
    nextSessionString = rawSession;
    nextAccountName = typeof body.accountName === 'string' && body.accountName.trim() ? body.accountName.trim().slice(0, 120) : nextAccountName;
    nextAccountUsername = typeof body.accountUsername === 'string' && body.accountUsername.trim() ? body.accountUsername.trim().slice(0, 80) : nextAccountUsername;
    if (body.isPremiumTelegram !== undefined) nextIsPremium = Boolean(body.isPremiumTelegram);
    newlyConnectedSession = true;
  }
  const nextHasMtproto = Boolean(apiId && apiHash && nextSessionString);
  const providerRaw = String(body.permanentStorageProvider || existing.permanentStorageProvider || 'TELEGRAM').toUpperCase();
  const permanentStorageProvider = ['TELEGRAM', 'TELECLOUD', 'TELEDRIVE', 'BOTH_REDUNDANT'].includes(providerRaw) ? providerRaw : 'TELEGRAM';

  let generatedApiToken = '';
  if (nextHasMtproto && !endpointUrl) {
    endpointUrl = `${requestOrigin}/api/teledrive`;
  }
  if (nextHasMtproto && !apiToken) {
    apiToken = generateTeleDriveBearerToken();
    generatedApiToken = apiToken;
  }
  if (!isValidTeleDriveEndpointOrBuiltIn(endpointUrl, requestOrigin)) {
    res.status(400).json({ error: 'ትክክለኛ HTTPS የTeleDrive Endpoint URL (ወይም የስርዓቱን /api/teledrive) ያስገቡ።' });
    return;
  }
  if (enabled && !nextHasMtproto && !(endpointUrl && apiToken) && !(botToken && channelId)) {
    res.status(400).json({ error: 'TeleDrive ለማንቃት Telegram MTProto (OTP) ወይም Endpoint + Token ወይም Bot Token + Channel ID መሞላት አለባቸው።' });
    return;
  }

  store.teledriveConfig = {
    enabled,
    edition,
    endpointUrl,
    apiToken,
    botToken,
    channelId,
    apiId,
    apiHash,
    phoneNumber,
    sessionString: nextSessionString,
    accountName: nextAccountName,
    accountUsername: nextAccountUsername,
    isPremiumTelegram: nextIsPremium,
    permanentStorageProvider,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  store.systemSettings = {
    ...store.systemSettings,
    teledrive_enabled: enabled,
    permanent_storage_provider: permanentStorageProvider,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  recordAuditLog(
    req.actor,
    newlyConnectedSession ? 'TELEDRIVE_MTPROTO_CONNECT' : 'TELEDRIVE_CONFIG_UPDATE',
    'teledrive_config',
    edition,
    `enabled=${enabled} provider=${permanentStorageProvider}${newlyConnectedSession ? ' browser_mtproto=1' : ''}`
  );
  res.json({
    ok: true,
    config: serializeTeleDriveConfigResponse(),
    settings: store.systemSettings,
    ...(endpointUrl ? { endpointUrl } : {}),
    ...(generatedApiToken ? { generatedApiToken } : {}),
  });
}
app.post('/api/admin/teledrive-config', requireAuth, asyncHandler(handleSaveTeleDriveConfig));
app.put('/api/admin/teledrive-config', requireAuth, asyncHandler(handleSaveTeleDriveConfig));

app.delete('/api/admin/teledrive-config', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  store.teledriveConfig = {
    enabled: false,
    edition: 'senapati484',
    endpointUrl: '',
    apiToken: '',
    botToken: '',
    channelId: '',
    apiId: '',
    apiHash: '',
    phoneNumber: '',
    sessionString: '',
    accountName: null,
    accountUsername: null,
    isPremiumTelegram: false,
    permanentStorageProvider: 'TELEGRAM',
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  const nextProvider = store.systemSettings.permanent_storage_provider === 'TELEDRIVE' ? 'TELEGRAM' : store.systemSettings.permanent_storage_provider;
  store.systemSettings = {
    ...store.systemSettings,
    teledrive_enabled: false,
    permanent_storage_provider: nextProvider,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  recordAuditLog(req.actor, 'TELEDRIVE_CONFIG_CLEAR', 'teledrive_config', 'global', 'Cleared TeleDrive config');
  res.json({ ok: true, config: serializeTeleDriveConfigResponse(), settings: store.systemSettings });
});

app.post('/api/admin/teledrive-config/test', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTeleDrive ግንኙነት መሞከር የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const existing = getTeleDriveConfig();
  const body = req.body || {};
  const requestOrigin = getRequestOrigin(req);
  const probeCfg = {
    ...existing,
    enabled: true,
    edition: (String(body.edition || existing.edition).toLowerCase() === 'teldrive' ? 'teldrive' : 'senapati484') as 'senapati484' | 'teldrive',
    endpointUrl: typeof body.endpointUrl === 'string' && body.endpointUrl.trim() ? body.endpointUrl.trim().replace(/\/+$/, '') : existing.endpointUrl,
    apiToken: typeof body.apiToken === 'string' && body.apiToken.trim() ? body.apiToken.trim() : existing.apiToken,
    botToken: typeof body.botToken === 'string' && body.botToken.trim() ? body.botToken.trim() : existing.botToken,
    channelId: typeof body.channelId === 'string' && body.channelId.trim() ? body.channelId.trim() : existing.channelId,
    configured: false,
  };
  probeCfg.configured = Boolean(existing.hasMtproto || (probeCfg.endpointUrl && probeCfg.apiToken) || (probeCfg.botToken && probeCfg.channelId));
  const probe = await probeTeleDriveConnection(probeCfg, requestOrigin);
  if (!probe.ok) {
    res.status(502).json({ ...probe, ok: false, mtprotoConnected: Boolean(existing.hasMtproto), maxFileBytes: TELEDRIVE_MAX_FILE_BYTES, error: probe.error || 'የTeleDrive ሙከራ አልተሳካም።' });
    return;
  }
  res.json({ ...probe, ok: true, mtprotoConnected: Boolean(existing.hasMtproto), maxFileBytes: TELEDRIVE_MAX_FILE_BYTES, checkedAt: now() });
}));

function serializeTelegramConfigResponse() {
  const cfg = getTelegramConfig();
  const otpCfg = getOtpEmailConfig();
  const tdCfg = getTeleDriveConfig();
  const mtInvalid = tdCfg.hasMtproto ? checkServerMtprotoSession(tdCfg.sessionString).invalid : false;
  return {
    configured: Boolean(cfg.botToken && cfg.chatId),
    driveScriptConfigured: Boolean(getValidatedDriveScriptUrl()),
    driveScriptUrl: cfg.driveScriptSource === 'admin' ? cfg.driveScriptUrl : '',
    driveScriptSource: cfg.driveScriptSource,
    botTokenConfigured: Boolean(cfg.botToken),
    botTokenMask: maskBotToken(cfg.botToken),
    chatId: cfg.chatId,
    folderId: cfg.folderId,
    autoRelayOnDriveUpload: cfg.autoRelayOnDriveUpload,
    telegramBackupEnabled: cfg.telegramBackupEnabled,
    botUsername: cfg.botUsername,
    source: cfg.source,
    apiId: tdCfg.apiId || '',
    apiIdConfigured: Boolean(tdCfg.apiId),
    apiHashConfigured: Boolean(tdCfg.apiHash),
    apiHashMask: maskBotToken(tdCfg.apiHash),
    phoneNumber: tdCfg.phoneNumber || '',
    mtprotoConnected: Boolean(tdCfg.hasMtproto && !mtInvalid),
    mtprotoExpired: Boolean(tdCfg.hasMtproto && mtInvalid),
    resendConfigured: Boolean(otpCfg.resendApiKey),
    resendApiKeyMask: maskBotToken(otpCfg.resendApiKey),
    resendFromEmail: otpCfg.resendFromEmail,
    gasOtpUrl: otpCfg.gasOtpUrl,
    gasHmacSecretConfigured: Boolean(otpCfg.gasHmacSecret),
    gasHmacSecretMask: maskBotToken(otpCfg.gasHmacSecret),
    updatedAt: cfg.updatedAt,
    updatedBy: cfg.updatedBy,
  };
}

app.get('/api/admin/telegram-config', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTelegram ማስተካከያዎችን ማየት የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  res.json({ config: serializeTelegramConfigResponse() });
});

async function handleSaveTelegramConfig(req: AuthedRequest, res: Response) {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የTelegram እና Drive ማስተካከያዎችን ማስቀመጥ የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const body = req.body || {};
  const existing = getTelegramConfig();
  const existingOtp = getOtpEmailConfig();
  const rawScriptUrl = body.driveScriptUrl ?? body.google_drive_script_url;
  const driveScriptUrl =
    typeof rawScriptUrl === 'string'
      ? rawScriptUrl.trim()
      : existing.driveScriptSource === 'admin'
      ? existing.driveScriptUrl
      : '';
  const rawToken = typeof (body.botToken ?? body.telegram_bot_token) === 'string' ? String(body.botToken ?? body.telegram_bot_token).trim() : '';
  const botToken = rawToken || (existing.source === 'admin' ? existing.botToken : '');
  const rawChatId = body.chatId ?? body.telegram_chat_id;
  const chatId =
    typeof rawChatId === 'string'
      ? rawChatId.trim()
      : existing.source === 'admin'
      ? existing.chatId
      : '';
  const rawFolderId = body.folderId ?? body.google_drive_folder_id;
  const folderId = typeof rawFolderId === 'string' ? rawFolderId.trim() : existing.folderId;
  const rawTgEnabled = body.telegramBackupEnabled ?? body.telegram_backup_enabled ?? body.autoRelayOnDriveUpload;
  const telegramBackupEnabled =
    rawTgEnabled !== undefined ? Boolean(rawTgEnabled) : existing.telegramBackupEnabled;
  const autoRelayOnDriveUpload = telegramBackupEnabled;

  const rawResendKey = typeof body.resendApiKey === 'string' ? body.resendApiKey.trim() : '';
  const resendApiKey = rawResendKey || existingOtp.resendApiKey;
  const resendFromEmail =
    typeof body.resendFromEmail === 'string' ? body.resendFromEmail.trim() : existingOtp.resendFromEmail;
  const gasOtpUrl = typeof body.gasOtpUrl === 'string' ? body.gasOtpUrl.trim() : existingOtp.gasOtpUrl;
  const rawHmac = typeof body.gasHmacSecret === 'string' ? body.gasHmacSecret.trim() : '';
  const gasHmacSecret = rawHmac || existingOtp.gasHmacSecret;

  if (driveScriptUrl && !getValidatedDriveScriptUrl(driveScriptUrl)) {
    res.status(400).json({ error: 'ትክክለኛ Google Apps Script Web App URL ያስገቡ (https://script.google.com/macros/s/.../exec)።' });
    return;
  }
  if (gasOtpUrl && !getValidatedDriveScriptUrl(gasOtpUrl)) {
    res.status(400).json({ error: 'ትክክለኛ Dedicated OTP Google Apps Script URL ያስገቡ (https://script.google.com/macros/s/.../exec)።' });
    return;
  }
  if (folderId && !/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
    res.status(400).json({ error: 'የGoogle Drive Folder ID ቅርጸት ትክክል አይደለም።' });
    return;
  }
  if ((botToken && !chatId) || (!botToken && chatId)) {
    res.status(400).json({ error: 'Telegram Bot Token እና Telegram Chat ID ሁለቱንም ያስገቡ።' });
    return;
  }
  if (botToken && !/^\d{5,15}:[A-Za-z0-9_-]{20,80}$/.test(botToken)) {
    res.status(400).json({ error: 'ትክክለኛ Telegram Bot Token ያስገቡ (ለምሳሌ 123456789:AA...)።' });
    return;
  }
  if (chatId && !/^(-?\d{5,20}|@[A-Za-z0-9_]{5,32})$/.test(chatId)) {
    res.status(400).json({ error: 'ትክክለኛ Telegram Chat ID ያስገቡ (ለምሳሌ -1001234567890 ወይም @channel)።' });
    return;
  }

  let botUsername: string | null = null;
  let chatTitle: string | null = null;
  if (botToken && chatId) {
    const check = await verifyTelegramBotAndChat(botToken, chatId);
    if (!check.ok) {
      res.status(400).json({ error: check.error || 'የTelegram Bot ወይም Chat ID ማረጋገጫ አልተሳካም።' });
      return;
    }
    botUsername = check.botUsername;
    chatTitle = check.chatTitle || null;
  }

  const rawApiId = typeof body.apiId === 'string' ? body.apiId.trim() : body.apiId != null ? String(body.apiId).trim() : '';
  const rawApiHash = typeof body.apiHash === 'string' ? body.apiHash.trim() : '';
  const rawPhoneNumber = typeof body.phoneNumber === 'string' ? body.phoneNumber.trim() : '';
  if (rawApiId && !/^\d{4,15}$/.test(rawApiId)) {
    res.status(400).json({ error: 'ትክክለኛ Telegram API ID ያስገቡ (ቁጥር ብቻ)።' });
    return;
  }
  if (rawApiHash && !/^[a-fA-F0-9]{16,64}$/.test(rawApiHash)) {
    res.status(400).json({ error: 'ትክክለኛ Telegram API Hash ያስገቡ (32-character hex)።' });
    return;
  }
  if (rawPhoneNumber && !/^\+?\d{7,20}$/.test(rawPhoneNumber.replace(/[\s()-]/g, ''))) {
    res.status(400).json({ error: 'ትክክለኛ የስልክ ቁጥር ያስገቡ (ለምሳሌ +251911223344)።' });
    return;
  }

  store.telegramConfig = {
    driveScriptUrl,
    botToken,
    chatId,
    folderId,
    autoRelayOnDriveUpload,
    telegramBackupEnabled,
    botUsername,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  store.otpConfig = {
    resendApiKey,
    resendFromEmail,
    gasOtpUrl,
    gasHmacSecret,
  };
  if (rawApiId || rawApiHash || rawPhoneNumber || chatId) {
    const curTd = getTeleDriveConfig();
    const credsChanged = (rawApiId && rawApiId !== String(curTd.apiId || '')) || (rawApiHash && rawApiHash !== String(curTd.apiHash || ''));
    store.teledriveConfig = {
      enabled: curTd.enabled,
      edition: curTd.edition || 'senapati484',
      endpointUrl: curTd.endpointUrl || '',
      apiToken: curTd.apiToken || '',
      botToken: botToken || curTd.botToken || '',
      channelId: curTd.channelId && curTd.channelId !== 'me' ? curTd.channelId : (chatId || curTd.channelId || ''),
      apiId: rawApiId || curTd.apiId || '',
      apiHash: rawApiHash || curTd.apiHash || '',
      phoneNumber: rawPhoneNumber || curTd.phoneNumber || '',
      sessionString: credsChanged ? '' : (curTd.sessionString || ''),
      accountName: credsChanged ? null : (curTd.accountName || null),
      accountUsername: credsChanged ? null : (curTd.accountUsername || null),
      isPremiumTelegram: credsChanged ? false : Boolean(curTd.isPremiumTelegram),
      permanentStorageProvider: curTd.permanentStorageProvider || 'TELEGRAM',
      updatedAt: now(),
      updatedBy: req.actor.fullName,
    };
  }

  // Bidirectional D1 sync with multi-Drive registry
  if (driveScriptUrl) {
    const curD1 = store.driveAccounts.get('D1');
    store.driveAccounts.set('D1', {
      driveId: 'D1',
      label: curD1?.label || 'Drive #1',
      scriptUrl: driveScriptUrl,
      folderId: folderId || curD1?.folderId || '',
      hmacSecret: curD1?.hmacSecret || '',
      enabled: curD1?.enabled !== false,
      updatedAt: now(),
      updatedBy: req.actor.fullName,
    });
  } else if (store.driveAccounts.has('D1')) {
    store.driveAccounts.delete('D1');
  }

  let gasSynced = false;
  let gasError: string | null = null;
  const activeCfg = getTelegramConfig();
  const activeDrives = resolveDriveConfigs();
  for (const d of activeDrives) {
    try {
      const gasRes = await callDriveScriptForEntry(d, {
        action: 'configureTelegram',
        botToken: activeCfg.botToken,
        chatId: activeCfg.chatId,
        folderId: d.folderId || folderId,
        autoSyncEnabled: telegramBackupEnabled,
      });
      if (gasRes?.ok) gasSynced = true;
      else if (!gasError) gasError = String(gasRes?.error || 'Google Apps Script configureTelegram failed.');
    } catch (err: any) {
      if (!gasError) gasError = String(err?.message || err);
    }
  }

  recordAuditLog(
    req.actor,
    'TELEGRAM_CONFIG_UPDATE',
    'telegram_config',
    chatId || folderId || 'drive',
    `Updated Drive/Telegram/OTP config (bot=@${botUsername || 'none'}, gasSynced=${gasSynced})`
  );

  res.json({
    ok: true,
    config: serializeTelegramConfigResponse(),
    botUsername,
    chatTitle,
    gasSynced,
    gasError,
  });
}

app.post('/api/admin/telegram-config', requireAuth, asyncHandler(handleSaveTelegramConfig));
app.put('/api/admin/telegram-config', requireAuth, asyncHandler(handleSaveTelegramConfig));

app.delete('/api/admin/telegram-config', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const activeDrives = resolveDriveConfigs();
  if (activeDrives.length > 0) {
    await callDriveScriptForEntry(activeDrives[0], { action: 'configureTelegram', clear: true }).catch(() => null);
  }
  store.driveAccounts.delete('D1');
  store.telegramConfig = {
    driveScriptUrl: '',
    botToken: '',
    chatId: '',
    folderId: '',
    autoRelayOnDriveUpload: true,
    telegramBackupEnabled: true,
    botUsername: null,
    updatedAt: now(),
    updatedBy: req.actor.fullName,
  };
  store.otpConfig = {
    resendApiKey: '',
    resendFromEmail: '',
    gasOtpUrl: '',
    gasHmacSecret: '',
  };
  recordAuditLog(req.actor, 'TELEGRAM_CONFIG_CLEAR', 'telegram_config', 'global', 'Cleared admin Drive/Telegram/OTP config');
  res.json({ ok: true, config: serializeTelegramConfigResponse() });
}));

app.post('/api/admin/drive-to-telegram/sync', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የDrive ፋይሎችን ወደ Telegram ማመሳሰል የሚችለው ዋና ሀላፊ ብቻ ነው።' });
    return;
  }
  const tgCfg = getTelegramConfig();
  if (!tgCfg.botToken || !tgCfg.chatId) {
    res.status(400).json({ error: 'መጀመሪያ Telegram Bot Token እና Telegram Chat ID ያስገቡ።' });
    return;
  }

  const force = Boolean(req.body?.force);
  const folderId = typeof req.body?.folderId === 'string' && req.body.folderId.trim()
    ? req.body.folderId.trim()
    : tgCfg.folderId;
  if (folderId && !/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
    res.status(400).json({ error: 'የGoogle Drive Folder ID ቅርጸት ትክክል አይደለም።' });
    return;
  }

  const uploaded: Array<{ source: string; fileName: string; fileId?: string; telegramFileId: string; telegramMessageId?: number | null }> = [];
  const skipped: Array<{ source: string; fileName: string; reason: string }> = [];
  const failed: Array<{ source: string; fileName: string; error: string }> = [];
  let driveFolderSync: any = null;

  // 1. Scan Google Drive folder directly via Code.gs when Apps Script URL is configured
  if (getValidatedDriveScriptUrl()) {
    try {
      driveFolderSync = await callDriveAppsScriptAction('syncDriveFolderToTelegram', {
        botToken: tgCfg.botToken,
        chatId: tgCfg.chatId,
        folderId,
        force,
        limit: 25,
      });
      if (Array.isArray(driveFolderSync?.uploaded)) {
        for (const item of driveFolderSync.uploaded) {
          const itemDriveId = item.fileId ? String(item.fileId) : '';
          const itemTgId = String(item.telegramFileId || '');
          const itemMsgId = item.telegramMessageId != null ? Number(item.telegramMessageId) : null;
          const itemBackedAt = item.telegramBackedUpAt ? String(item.telegramBackedUpAt) : now();
          if (itemDriveId && itemTgId) {
            for (const collection of [store.resources, store.materials, store.reports]) {
              for (const row of collection.values()) {
                if (extractDriveFileIdFromRecord(row) === itemDriveId || (Array.isArray(row.googleDriveFileIds) && row.googleDriveFileIds.includes(itemDriveId))) {
                  row.telegramFileIds = [itemTgId];
                  row.telegramMessageId = itemMsgId;
                  row.telegramBackedUpAt = row.telegramBackedUpAt || itemBackedAt;
                  row.backupStatus = computeBackupStatus(row, tgCfg);
                }
              }
            }
          }
          uploaded.push({
            source: 'google_drive_folder',
            fileName: String(item.fileName || 'file'),
            fileId: itemDriveId || undefined,
            telegramFileId: itemTgId,
            telegramMessageId: itemMsgId,
          });
        }
      }
      if (Array.isArray(driveFolderSync?.skipped)) {
        for (const item of driveFolderSync.skipped) {
          if (item.fileId && item.telegramFileId) {
            for (const collection of [store.resources, store.materials, store.reports]) {
              for (const row of collection.values()) {
                if ((extractDriveFileIdFromRecord(row) === String(item.fileId) || (Array.isArray(row.googleDriveFileIds) && row.googleDriveFileIds.includes(String(item.fileId)))) && !rowTelegramFileId(row)) {
                  row.telegramFileIds = [String(item.telegramFileId)];
                  row.telegramMessageId = item.telegramMessageId != null ? Number(item.telegramMessageId) : null;
                  row.telegramBackedUpAt = row.telegramBackedUpAt || now();
                  row.backupStatus = computeBackupStatus(row, tgCfg);
                }
              }
            }
          }
          skipped.push({
            source: 'google_drive_folder',
            fileName: String(item.fileName || 'file'),
            reason: String(item.reason || 'skipped'),
          });
        }
      }
      if (Array.isArray(driveFolderSync?.failed)) {
        for (const item of driveFolderSync.failed) {
          failed.push({
            source: 'google_drive_folder',
            fileName: String(item.fileName || 'file'),
            error: String(item.error || 'Sync failed'),
          });
        }
      }
    } catch (err: any) {
      failed.push({
        source: 'google_drive_folder',
        fileName: folderId || 'Drive Folder',
        error: String(err?.message || err),
      });
    }
  }

  // 2. Also relay any server-tracked resources/materials/reports missing Telegram IDs
  for (const [kind, collection] of [
    ['resource', store.resources] as const,
    ['material', store.materials] as const,
    ['report', store.reports] as const,
  ]) {
    for (const row of collection.values()) {
      const existingTgIds = Array.isArray(row.telegramFileIds)
        ? row.telegramFileIds.filter((x: unknown) => typeof x === 'string' && x.trim().length > 0)
        : [];
      if (!force && existingTgIds.length > 0) continue;

      const fileName = preserveFileName(row.fileName || row.pdfName || row.title || `${kind}-${row.id}`);
      const mimeType = mimeFor(fileName);
      const driveId = extractDriveFileIdFromRecord(row);
      const storedFile = row.storageKey ? store.storedFiles.get(row.storageKey) : null;

      try {
        let buf: Buffer | null = storedFile?.buffer || null;
        if (!buf && driveId) {
          buf = await fetchFromGoogleDrive(driveId, isPdfMimeOrName(fileName, mimeType));
        }
        if (!buf || buf.length === 0) continue;

        const { parts } = await buildChunkedTelegramParts(buf, fileName, mimeType);
        const partRecords: TelegramPartRecord[] = [];
        let firstMessageId: number | null = null;
        let firstBackedAt: string | null = null;
        for (const part of parts) {
          const tgMeta = await uploadChunkToTelegramWithMeta(part.buffer, part.partFilename, part.mimeType);
          if (!tgMeta?.fileId) throw new Error('Telegram did not return a file_id.');
          if (firstMessageId === null) firstMessageId = tgMeta.messageId;
          if (firstBackedAt === null) firstBackedAt = tgMeta.backedUpAt;
          partRecords.push({
            partIndex: part.partIndex,
            partLabel: part.partLabel,
            partFilename: part.partFilename,
            telegramFileId: tgMeta.fileId,
          });
        }
        row.telegramParts = partRecords;
        row.telegramFileIds = partRecords.map((p) => p.telegramFileId);
        row.telegramMessageId = firstMessageId;
        row.telegramBackedUpAt = firstBackedAt || now();
        row.backupStatus = computeBackupStatus(row, tgCfg);
        if (storedFile) {
          storedFile.telegramParts = partRecords.slice();
          storedFile.telegramFileIds = partRecords.map((p) => p.telegramFileId);
          storedFile.telegramMessageId = firstMessageId;
          storedFile.telegramBackedUpAt = row.telegramBackedUpAt;
          storedFile.backupStatus = row.backupStatus;
        }
        uploaded.push({
          source: `server_${kind}`,
          fileName,
          fileId: driveId || String(row.id),
          telegramFileId: partRecords[0]?.telegramFileId || '',
          telegramMessageId: firstMessageId,
        });
      } catch (err: any) {
        failed.push({
          source: `server_${kind}`,
          fileName,
          error: String(err?.message || err),
        });
      }
    }
  }

  recordAuditLog(
    req.actor,
    'DRIVE_FOLDER_TELEGRAM_SYNC',
    'telegram_sync',
    folderId || 'default',
    `Uploaded ${uploaded.length}, skipped ${skipped.length}, failed ${failed.length}`
  );

  res.json({
    ok: true,
    driveScriptConfigured: Boolean(getValidatedDriveScriptUrl()),
    driveFolderSync,
    uploadedCount: uploaded.length,
    skippedCount: skipped.length,
    failedCount: failed.length,
    uploaded,
    skipped,
    failed,
  });
}));

app.get('/api/admin/backup-queue', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const tgCfg = getTelegramConfig();
  const items: any[] = [];
  let driveBackedUpCount = 0;
  let telegramBackedUpCount = 0;
  let telecloudBackedUpCount = 0;
  for (const [kind, collection] of [
    ['resource', store.resources] as const,
    ['material', store.materials] as const,
    ['report', store.reports] as const,
  ]) {
    for (const r of collection.values()) {
      const fileName = preserveFileName(r.partFilename || r.fileName || r.pdfName || r.title || `${kind}-${r.id}`);
      if (kind === 'report' && !r.pdfName && !extractDriveFileIdFromRecord(r) && !rowTelegramFileId(r) && !r.telecloudObjectKey) continue;
      const pub = publicFileRecord(r, kind);
      const backupStatus = computeBackupStatus(r, tgCfg);
      if (pub.driveBackedUp) driveBackedUpCount++;
      if (pub.telegramBackedUp) telegramBackedUpCount++;
      if (pub.telecloudBackedUp) telecloudBackedUpCount++;
      items.push({
        kind,
        id: r.id,
        title: r.title || fileName,
        fileName,
        createdAt: r.createdAt || '',
        downloadUrl: `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(r.id)}`,
        ...pub,
        backupStatus,
      });
    }
  }
  items.sort(sortNewest);
  res.json({
    summary: {
      totalFiles: items.length,
      driveBackedUpCount,
      telegramBackedUpCount,
      telegramPendingCount: Math.max(0, items.length - telegramBackedUpCount),
      telecloudBackedUpCount,
    },
    items,
  });
});

app.get('/api/files/telegram-restore', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const entityKind = String(req.query.kind || '').trim();
  const id = Number(req.query.id);
  const shouldRehydrate = req.query.rehydrate === '1';
  const target =
    entityKind === 'resource'
      ? store.resources.get(id)
      : entityKind === 'material'
      ? store.materials.get(id)
      : entityKind === 'report'
      ? store.reports.get(id)
      : null;
  if (!entityKind || !Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: 'የፋይል መለያ አልተሰጠም።' });
    return;
  }
  if (!target) {
    res.status(404).json({ error: 'ፋይሉ አልተገኘም።' });
    return;
  }
  if (entityKind === 'resource' && req.actor.role === 'student' && req.actor.assignedGrade) {
    const d = division(req.actor.assignedGrade);
    if (!((target.targetGrade == null && ['all', d].includes(target.targetDivision)) || target.targetGrade === req.actor.assignedGrade)) {
      res.status(403).json({ error: 'ይህን ፋይል ለማውረድ ፈቃድ የለዎትም።' });
      return;
    }
  } else if ((entityKind === 'material' || entityKind === 'report') && !ADMIN_STAFF_ROLES.includes(req.actor.role) && target.department !== req.actor.department) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }

  const fname = preserveFileName(target.partFilename || target.fileName || target.pdfName || 'restored-file');
  const contentType = target.mimeType || mimeFor(fname);
  const expectPdf = isPdfMimeOrName(fname, contentType);
  const tgParts = Array.isArray(target.telegramParts) ? target.telegramParts : [];
  let tgIds: string[] = tgParts.length > 0
    ? tgParts.map((p: any) => p.telegramFileId).filter(Boolean)
    : Array.isArray(target.telegramFileIds)
    ? target.telegramFileIds.filter(Boolean)
    : [];
  if (!tgIds.length && target.telegramFileId) tgIds = [String(target.telegramFileId)];
  if (!tgIds.length) {
    res.status(404).json({ error: 'ለዚህ ፋይል የተቀመጠ የTelegram ቅጂ አልተገኘም።' });
    return;
  }

  try {
    const buffers: Buffer[] = [];
    for (let i = 0; i < tgIds.length; i++) {
      buffers.push(await fetchFromTelegram(tgIds[i], expectPdf && i === 0));
    }
    const combined = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
    if (shouldRehydrate && (ADMIN_STAFF_ROLES.includes(req.actor.role) || target.uploadedBy === req.actor.id || target.submittedBy === req.actor.id)) {
      try {
        const reup = await uploadOriginalFileToGoogleDrive(combined, fname, contentType, {
          deptId: target.department || '',
          grade: target.targetGrade ? String(target.targetGrade) : '',
          skipTelegram: true,
        });
        if (reup.fileId) {
          target.googleDriveFileIds = [reup.fileId];
          target.expiresAt = Date.now() + FILE_TTL_MS;
          target.backupStatus = computeBackupStatus(target, getTelegramConfig());
        }
      } catch {}
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition('attachment', fname));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(combined.length));
    res.send(combined);
  } catch (err: any) {
    res.status(502).json({ error: `ከTelegram ፋይሉን መመለስ አልተቻለም: ${String(err?.message || err)}` });
  }
}));

app.get('/api/audit-logs', requireAuth, (req: AuthedRequest, res) => {
  if (!['admin', 'head', 'deputy', 'accountant'].includes(req.actor.role)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  res.json({ auditLogs: store.auditLogs.slice(0, 200) });
});

// File download / preview:
// - Full non-chunked original file downloads ONLY from Google Drive (never silently falls back to Telegram chunks)
// - Auto-deleted or trashed Google Drive files automatically delete the record for both sender and receiver
// - ?tgPart=N serves the < 14.5 MB Telegram segment while the file remains valid
async function serveStoredFile(req: Request, res: Response, mode: 'inline' | 'attachment') {
  const kind = String(req.query.kind || '');
  const id = String(req.query.id || '');
  if (!kind || !id) {
    res.status(400).json({ error: 'የፋይል መለያ አልተሰጠም።' });
    return;
  }

  let row: any = null;
  let storageKey: string | null = null;
  let fallbackName = String(req.query.name || 'download');
  if (kind === 'finance') {
    row = store.financeTransactions.get(id) || null;
    storageKey = row?.receiptStorageKey || null;
    fallbackName = row?.receiptFileName || 'receipt';
  } else if (kind === 'resource') {
    row = store.resources.get(Number(id)) || null;
    storageKey = row?.storageKey || null;
    fallbackName = row?.partFilename || row?.fileName || fallbackName;
  } else if (kind === 'material') {
    row = store.materials.get(Number(id)) || null;
    storageKey = row?.storageKey || null;
    fallbackName = row?.partFilename || row?.fileName || fallbackName;
  } else if (kind === 'report') {
    row = store.reports.get(Number(id)) || null;
    storageKey = row?.storageKey || null;
    fallbackName = row?.pdfName || 'report.pdf';
  } else if (kind === 'message') {
    const authHdr = String(req.headers.authorization || '');
    const token = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
    const sess = token ? store.sessions.get(token) : null;
    const actor = sess ? store.users.get(sess.userId) : null;
    if (!actor || actor.status === 'PENDING' || actor.status === 'DISABLED') {
      res.status(401).json({ error: 'እባክዎ መጀመሪያ ወደ ስርዓቱ ይግቡ።' });
      return;
    }
    const msg = store.directMessages.get(String(id));
    if (!msg || !msg.attachment) {
      res.status(404).json({ error: 'ፋይሉ አልተገኘም።' });
      return;
    }
    const isSender = String(msg.senderId) === String(actor.id);
    const isRecip = (msg.recipients || []).some((r: any) => String(r.recipientId) === String(actor.id) && !r.recipientDeletedAt);
    if (!isSender && !isRecip && !ADMIN_STAFF_ROLES.includes(actor.role)) {
      res.status(403).json({ error: 'ይህን አባሪ ለማየት ፈቃድ የለዎትም።' });
      return;
    }
    row = msg.attachment;
    storageKey = row?.storageKey || null;
    fallbackName = row?.fileName || 'attachment';
  } else {
    res.status(400).json({ error: 'የፋይል አይነቱ ትክክል አይደለም።' });
    return;
  }

  const storedFile = storageKey ? store.storedFiles.get(storageKey) : null;
  let fileName = storedFile?.fileName || fallbackName;
  let contentType = storedFile?.mimeType || mimeFor(fileName);
  const expectPdf = isPdfMimeOrName(fileName, contentType);

  const driveIds: string[] = Array.isArray(row?.googleDriveFileIds)
    ? row.googleDriveFileIds.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
    : Array.isArray(storedFile?.googleDriveFileIds)
    ? storedFile.googleDriveFileIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  if (driveIds.length === 0) {
    const singleDriveId = extractDriveFileIdFromRecord(row);
    if (singleDriveId) driveIds.push(singleDriveId);
  }

  if (row && isRecordExpired(row)) {
    if (driveIds.length > 0) void trashGoogleDriveFiles(driveIds);
    deleteRecordByKindAndId(kind, id);
    res.status(404).json({ error: 'የዚህ ፋይል የ21 ቀን የማቆያ ጊዜ ስላለፈ ከGoogle Drive እና ከስርዓቱ ተሰርዟል።' });
    return;
  }

  const rawTgPart = req.query.tgPart;
  const tgPartIdx = rawTgPart !== undefined && rawTgPart !== '' ? Number(rawTgPart) : null;
  if (tgPartIdx !== null && (!Number.isInteger(tgPartIdx) || tgPartIdx < 0)) {
    res.status(400).json({ error: 'የTelegram ክፍል መለያ ትክክል አይደለም።' });
    return;
  }

  const tgPartsMeta: TelegramPartRecord[] | undefined = Array.isArray(row?.telegramParts)
    ? row.telegramParts
    : storedFile?.telegramParts;

  const tgIds: string[] = Array.isArray(row?.telegramFileIds)
    ? row.telegramFileIds.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
    : Array.isArray(storedFile?.telegramFileIds)
    ? storedFile.telegramFileIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  const tcObjectKey = String(row?.telecloudObjectKey || storedFile?.telecloudObjectKey || '').trim();
  const tcBucket = String(row?.telecloudBucket || storedFile?.telecloudBucket || '').trim();
  const tdRecord = isTeleDriveOwnedRecord(row) ? row : isTeleDriveOwnedRecord(storedFile) ? storedFile : null;
  if (!row && !storedFile && driveIds.length === 0 && tgIds.length === 0 && !tcObjectKey && !tdRecord) {
    res.status(404).json({ error: 'ፋይሉ አልተገኘም።' });
    return;
  }

  if (req.query.companion === '1' && row?.previewMsgId) {
    const tdCfg = getTeleDriveConfig();
    const chId = String(row.remoteChannelId || tdCfg.channelId || 'me');
    const isMediaCompanion = fileClass(fileName, contentType) === 'video' || fileClass(fileName, contentType) === 'audio';
    const companionName = isMediaCompanion ? `${fileName}.preview.mp4` : `${fileName}.preview.pdf`;
    const companionMime = isMediaCompanion ? 'video/mp4' : 'application/pdf';
    if (tdCfg.hasMtproto) {
      try {
        await streamMtprotoDownloadToExpress(
          req,
          res,
          tdCfg,
          { channelId: chId, msgId: Number(row.previewMsgId) },
          mode,
          companionName,
          companionMime
        );
        return;
      } catch {}
    }
  }

  if (tgPartIdx === null && tdRecord) {
    const tdFileId = String(tdRecord.teledriveFileId || '').trim();
    const tdCfg = getTeleDriveConfig();
    const requestOrigin = getRequestOrigin(req);
    const mtRef = parseMtprotoFileRef(tdFileId) ||
      (tdCfg.hasMtproto && tdRecord.remoteMsgId && (tdRecord.remoteChannelId || tdCfg.channelId)
        ? { channelId: String(tdRecord.remoteChannelId || tdCfg.channelId), msgId: Number(tdRecord.remoteMsgId) }
        : null);
    if (mtRef && tdCfg.hasMtproto) {
      try {
        await streamMtprotoDownloadToExpress(req, res, tdCfg, mtRef, mode, fileName, contentType);
        return;
      } catch {}
    }
    if (tdFileId && !tdFileId.startsWith('tgmsg:') && !tdFileId.startsWith('mtproto:') && tdCfg.endpointUrl && tdCfg.apiToken && !isBuiltInTeleDriveEndpoint(tdCfg.endpointUrl, requestOrigin) && isValidTeleCloudEndpoint(tdCfg.endpointUrl)) {
      const dlUrl = tdCfg.edition === 'teldrive'
        ? `${tdCfg.endpointUrl}/api/files/${encodeURIComponent(tdFileId)}/stream/${encodeURIComponent(fileName)}`
        : `${tdCfg.endpointUrl}/api/v1/files/download/${encodeURIComponent(tdFileId)}`;
      try {
        const upHeaders: Record<string, string> = { Authorization: `Bearer ${tdCfg.apiToken}` };
        if (req.headers.range) upHeaders['Range'] = String(req.headers.range);
        const tdRes = await fetch(dlUrl, { headers: upHeaders, signal: AbortSignal.timeout(120_000) });
        if ((tdRes.ok || tdRes.status === 206) && tdRes.body) {
          res.status(tdRes.status);
          res.setHeader('Content-Type', tdRes.headers.get('content-type') || contentType);
          res.setHeader('Content-Disposition', disposition(mode, fileName));
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
          res.setHeader('Accept-Ranges', tdRes.headers.get('accept-ranges') || 'bytes');
          const cr = tdRes.headers.get('content-range');
          if (cr) res.setHeader('Content-Range', cr);
          const cl = tdRes.headers.get('content-length');
          if (cl) res.setHeader('Content-Length', cl);
          const reader = tdRes.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.length > 0) res.write(Buffer.from(value));
          }
          res.end();
          return;
        }
      } catch {}
    }
    if (tgIds.length > 0) {
      try {
        const tgChunks: Buffer[] = [];
        for (let i = 0; i < tgIds.length; i++) {
          tgChunks.push(await fetchFromTelegram(tgIds[i], expectPdf && i === 0));
        }
        const tgBuf = tgChunks.length === 1 ? tgChunks[0] : Buffer.concat(tgChunks);
        const total = tgBuf.length;
        const range = req.headers.range;
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', disposition(mode, fileName));
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
        res.setHeader('Accept-Ranges', 'bytes');
        if (range) {
          const match = range.match(/bytes=(\d*)-(\d*)/);
          if (match) {
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
            if (start >= 0 && start <= end && end < total) {
              const chunk = tgBuf.subarray(start, end + 1);
              res.status(206);
              res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
              res.setHeader('Content-Length', String(chunk.length));
              res.send(chunk);
              return;
            }
          }
        }
        res.setHeader('Content-Length', String(total));
        res.send(tgBuf);
        return;
      } catch {}
    }
  }

  if (tgPartIdx === null && tcObjectKey && (req.query.source === 'telecloud' || driveIds.length === 0)) {
    const tcCfg = getTeleCloudConfig();
    if (tcCfg.configured) {
      try {
        const effCfg = tcBucket && tcBucket !== tcCfg.bucketName ? { ...tcCfg, bucketName: tcBucket } : tcCfg;
        const presigned = presignTeleCloudS3Url(effCfg, { method: 'GET', objectKey: tcObjectKey, expiresSeconds: 300 });
        const upHeaders: Record<string, string> = {};
        if (req.headers.range) upHeaders['Range'] = String(req.headers.range);
        const tcRes = await fetch(presigned, { headers: upHeaders, signal: AbortSignal.timeout(120_000) });
        if ((tcRes.ok || tcRes.status === 206) && tcRes.body) {
          res.status(tcRes.status);
          res.setHeader('Content-Type', contentType);
          res.setHeader('Content-Disposition', disposition(mode, fileName));
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
          res.setHeader('Accept-Ranges', tcRes.headers.get('accept-ranges') || 'bytes');
          const cr = tcRes.headers.get('content-range');
          if (cr) res.setHeader('Content-Range', cr);
          const cl = tcRes.headers.get('content-length');
          if (cl) res.setHeader('Content-Length', cl);
          const reader = tcRes.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.length > 0) res.write(Buffer.from(value));
          }
          res.end();
          return;
        }
      } catch {}
    }
  }

  // 0. Optional <14.5 MB Telegram segmented download (?tgPart=N)
  if (tgPartIdx !== null) {
    const partMeta = tgPartsMeta?.find((p) => p.partIndex === tgPartIdx) || tgPartsMeta?.[tgPartIdx];
    const partTgId = partMeta?.telegramFileId || tgIds[tgPartIdx] || null;
    if (partMeta?.partFilename) {
      fileName = partMeta.partFilename;
      contentType = mimeFor(fileName) || contentType;
    }
    let partBuf: Buffer | null = null;
    let hadTgSource = false;
    if (partTgId) {
      hadTgSource = true;
      try {
        partBuf = await fetchFromTelegram(partTgId, expectPdf);
      } catch (err) {
        console.warn('Telegram part fetch failed:', err);
      }
    } else if (storedFile?.telegramPartBuffers?.has(tgPartIdx)) {
      partBuf = storedFile.telegramPartBuffers.get(tgPartIdx) || null;
    }
    if (!partBuf) {
      res.status(hadTgSource ? 502 : 404).json({
        error: hadTgSource ? 'የTelegram ክፍሉን ማውረድ አልተቻለም።' : 'የTelegram ክፍሉ አልተገኘም።',
      });
      return;
    }
    const total = partBuf.length;
    const range = req.headers.range;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition(mode, fileName));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
    res.setHeader('Accept-Ranges', 'bytes');
    if (range) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
        if (start >= 0 && start <= end && end < total) {
          const chunk = partBuf.subarray(start, end + 1);
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
          res.setHeader('Content-Length', String(chunk.length));
          res.send(chunk);
          return;
        }
      }
    }
    res.setHeader('Content-Length', String(total));
    res.send(partBuf);
    return;
  }

  // 1. Full non-chunked file MUST come from Google Drive whenever Drive is configured or a Drive ID exists
  const hasDrive = Boolean(getValidatedDriveScriptUrl());
  let buf: Buffer | null = null;
  if (driveIds.length > 0) {
    try {
      if (driveIds.length === 1) {
        const source = await resolveGoogleDriveDownloadSource(driveIds[0]);
        if (source.buffer) {
          if (expectPdf && !hasPdfSignature(source.buffer)) {
            throw new Error('Google Drive PDF missing %PDF- header.');
          }
          buf = source.buffer;
        } else if (source.directUrl) {
          const upstreamHeaders: Record<string, string> = {};
          if (source.authHeader) upstreamHeaders['Authorization'] = source.authHeader;
          if (req.headers.range) upstreamHeaders['Range'] = String(req.headers.range);

          let upstream = await fetch(source.directUrl, {
            headers: upstreamHeaders,
            redirect: 'follow',
            signal: AbortSignal.timeout(120_000),
          });
          if (!upstream.ok && !source.authHeader) {
            upstream = await fetch(`https://drive.google.com/uc?export=download&confirm=t&id=${encodeURIComponent(driveIds[0])}`, {
              headers: upstreamHeaders,
              redirect: 'follow',
              signal: AbortSignal.timeout(120_000),
            });
          }
          if (upstream.status === 404 || upstream.status === 410) {
            throw new DriveFileDeletedError(`Google Drive returned HTTP ${upstream.status}.`);
          }
          const ct = (upstream.headers.get('content-type') || '').toLowerCase();
          if (upstream.ok && !ct.includes('text/html') && !ct.includes('application/json') && upstream.body) {
            res.status(upstream.status);
            res.setHeader('Content-Type', contentType || ct || 'application/octet-stream');
            res.setHeader('Content-Disposition', disposition(mode, fileName));
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
            const acceptRanges = upstream.headers.get('accept-ranges');
            res.setHeader('Accept-Ranges', acceptRanges || 'bytes');
            const contentRange = upstream.headers.get('content-range');
            if (contentRange) res.setHeader('Content-Range', contentRange);
            const contentLength = upstream.headers.get('content-length');
            if (contentLength) res.setHeader('Content-Length', contentLength);
            const reader = upstream.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.length > 0) res.write(Buffer.from(value));
            }
            res.end();
            return;
          }
        }
      }
      if (!buf) {
        const chunks: Buffer[] = [];
        for (let i = 0; i < driveIds.length; i++) {
          chunks.push(await fetchFromGoogleDrive(driveIds[i], expectPdf && i === 0));
        }
        buf = Buffer.concat(chunks);
      }
    } catch (err) {
      if (err instanceof DriveFileDeletedError && tgIds.length === 0) {
        deleteRecordByKindAndId(kind, id);
        res.status(404).json({ error: 'ፋይሉ ከGoogle Drive ስለተሰረዘ ከስርዓቱም ተሰርዟል።' });
        return;
      }
      if (tgIds.length > 0) {
        try {
          const tgChunks: Buffer[] = [];
          for (let i = 0; i < tgIds.length; i++) {
            tgChunks.push(await fetchFromTelegram(tgIds[i], expectPdf && i === 0));
          }
          buf = tgChunks.length === 1 ? tgChunks[0] : Buffer.concat(tgChunks);
        } catch (tgErr) {
          console.error('Telegram fallback download failed:', tgErr);
        }
      }
      if (!buf) {
        console.error('Google Drive download failed:', err);
        res.status(502).json({ error: 'ፋይሉን ከGoogle Drive ማውረድ አልተቻለም።' });
        return;
      }
    }
  } else if (storedFile?.tempFilePath && fs.existsSync(storedFile.tempFilePath)) {
    const stat = fs.statSync(storedFile.tempFilePath);
    const total = stat.size;
    if (expectPdf) {
      const head = Buffer.alloc(Math.min(1024, total));
      const fd = fs.openSync(storedFile.tempFilePath, 'r');
      try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
      if (!hasPdfSignature(head)) {
        res.status(502).json({ error: 'ፋይሉ ትክክለኛ የPDF ቅርጸት የለውም።' });
        return;
      }
    }
    const range = req.headers.range;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition(mode, fileName));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
    res.setHeader('Accept-Ranges', 'bytes');
    if (range) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
        if (start >= 0 && start <= end && end < total) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
          res.setHeader('Content-Length', String(end - start + 1));
          fs.createReadStream(storedFile.tempFilePath, { start, end }).pipe(res);
          return;
        }
      }
    }
    res.setHeader('Content-Length', String(total));
    fs.createReadStream(storedFile.tempFilePath).pipe(res);
    return;
  } else if (storedFile?.buffer) {
    if (expectPdf && !hasPdfSignature(storedFile.buffer)) {
      res.status(502).json({ error: 'ፋይሉ ትክክለኛ የPDF ቅርጸት የለውም።' });
      return;
    }
    buf = storedFile.buffer;
  } else if (hasDrive && kind !== 'finance') {
    res.status(502).json({ error: 'ይህ ፋይል በGoogle Drive ላይ አልተገኘም።' });
    return;
  }

  if (!buf) {
    res.status(404).json({ error: 'ፋይሉ አልተገኘም።' });
    return;
  }

  const total = buf.length;
  const range = req.headers.range;

  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', disposition(mode, fileName));
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
  res.setHeader('Accept-Ranges', 'bytes');

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
      if (start >= 0 && start <= end && end < total) {
        const chunk = buf.subarray(start, end + 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(chunk.length));
        res.send(chunk);
        return;
      }
    }
  }

  res.setHeader('Content-Length', String(total));
  res.send(buf);
}

app.get('/api/files/download', asyncHandler(async (req, res) => {
  await serveStoredFile(req, res, 'attachment');
}));
app.get('/api/files/preview', asyncHandler(async (req, res) => {
  await serveStoredFile(req, res, 'inline');
}));

let cachedFfmpegAvailable: boolean | null = null;
async function checkFfmpegAvailable(): Promise<boolean> {
  if (cachedFfmpegAvailable !== null) return cachedFfmpegAvailable;
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    await execFileAsync('ffprobe', ['-version'], { timeout: 5000 });
    cachedFfmpegAvailable = true;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

function formatServerTimeForFile(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}h${pad(mins)}m${pad(secs)}s` : `${pad(mins)}m${pad(secs)}s`;
}

function formatServerTimeLabel(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

app.get('/api/teledrive/status', requireAuth, (req: AuthedRequest, res) => {
  const tdCfg = getTeleDriveConfig();
  res.json({
    enabled: Boolean(tdCfg.enabled),
    configured: Boolean(tdCfg.configured),
    mtprotoConnected: Boolean(tdCfg.hasMtproto),
    edition: tdCfg.edition,
    channelId: tdCfg.channelId || null,
    accountName: tdCfg.accountName || null,
    accountUsername: tdCfg.accountUsername || null,
    docLimitBytes: DOC_LIMIT_BYTES,
    mediaLimitBytes: MEDIA_LIMIT_BYTES,
    batchMaxBytes: BATCH_MAX_BYTES,
    retentionPolicy: 'UNTIL_UPLOADER_DELETED',
  });
});

app.post('/api/files/dedup-check', requireAuth, (req: AuthedRequest, res) => {
  const body = req.body || {};
  const allowedCaller = canActorUpload(req.actor) || (req.actor.status === 'ACTIVE' && body.forMessage);
  if (!allowedCaller) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const reqList = Array.isArray(body.hashes) ? body.hashes : [];
  const wanted = new Set(
    reqList
      .map((x: any) => String(typeof x === 'string' ? x : x?.sha256Hash || '').trim().toLowerCase())
      .filter((h: string) => /^[a-f0-9]{64}$/.test(h))
  );
  const matches: Record<string, any> = {};
  if (wanted.size > 0) {
    for (const mapSource of [store.resources.values(), store.materials.values()]) {
      for (const r of mapSource) {
        const h = String(r?.sha256Hash || '').trim().toLowerCase();
        if (h && wanted.has(h) && isTeleDriveOwnedRecord(r) && !matches[h] && Number(r.fileSize || r.telecloudSizeBytes || 0) <= BATCH_MAX_BYTES) {
          matches[h] = {
            teledriveFileId: r.teledriveFileId || null,
            remoteChannelId: r.remoteChannelId || null,
            remoteMsgId: r.remoteMsgId != null ? Number(r.remoteMsgId) : null,
            previewMsgId: r.previewMsgId != null ? Number(r.previewMsgId) : null,
            providerEdition: r.providerEdition || 'senapati484',
            fileName: r.fileName || r.partFilename || null,
          };
        }
      }
    }
  }
  res.json({ ok: true, matches });
});

app.post('/api/files/teledrive/register-direct', requireAuth, (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && body.forMessage)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) {
    res.status(400).json({ error: 'የመጫኛ መለያ ትክክል አይደለም።' });
    return;
  }
  const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName);
  const mimeType = String(body.mimeType || mimeFor(originalName)).trim();
  const fileSize = Number(body.fileSize || 0);
  if (!originalName || !Number.isFinite(fileSize) || fileSize <= 0) {
    res.status(400).json({ error: 'የፋይሉ መረጃ እና መጠን ከ 0 በላይ መሆን አለበት።' });
    return;
  }
  const validation = validateUpload(originalName, mimeType, fileSize, { allowLargeTeledrive: true });
  if (validation.error) {
    res.status((validation as any).status || 413).json({ error: validation.error });
    return;
  }
  const targetDeptId = String(body.deptId || (req.actor.role === 'dept_head' ? req.actor.department : '') || '').trim();
  if (targetDeptId) {
    const perms = getDeptPermission(targetDeptId);
    const cat = filePermissionCategory(originalName, mimeType);
    const allowed =
      cat === 'pdf'
        ? perms.allowPdf
        : cat === 'excel'
        ? perms.allowExcel
        : cat === 'ppt'
        ? perms.allowPpt
        : cat === 'audio'
        ? perms.allowAudio
        : cat === 'video'
        ? perms.allowVideo
        : perms.allowDoc;
    if (!allowed) {
      res.status(403).json({ error: `ለዚህ ክፍል (${targetDeptId}) ይህ የፋይል ዓይነት (${cat}) በአስተዳደር አልተፈቀደም።` });
      return;
    }
  }
  const remoteChannelId = String(body.remoteChannelId || 'me').trim() || 'me';
  const remoteMsgId = body.remoteMsgId != null && Number(body.remoteMsgId) > 0 ? Number(body.remoteMsgId) : null;
  const previewMsgId = body.previewMsgId != null && Number(body.previewMsgId) > 0 ? Number(body.previewMsgId) : null;
  const teledriveFileId = String(body.teledriveFileId || (remoteMsgId ? `mtproto:${remoteChannelId}:${remoteMsgId}` : '')).trim();
  if (!teledriveFileId) {
    res.status(400).json({ error: 'የTeleDrive ፋይል መለያ (teledriveFileId / remoteMsgId) ያስፈልጋል።' });
    return;
  }
  const sha256Hash = body.sha256Hash ? String(body.sha256Hash).trim().toLowerCase().slice(0, 64) : null;
  const totalTgParts = Math.max(1, Math.ceil(fileSize / TELEDRIVE_TG_PART_BYTES));

  const stage: UploadStage = {
    uploadId,
    userId: req.actor.id,
    originalName,
    mimeType,
    fileSize,
    totalChunks: 1,
    chunks: new Map(),
    googleDriveFileIds: new Map(),
    telegramFileIds: new Map(),
    totalTgParts,
    providerId: 'TELEDRIVE',
    providerEdition: 'senapati484',
    storageMode: 'teledrive',
    retentionPolicy: 'UNTIL_UPLOADER_DELETED',
    remoteChannelId,
    remoteMsgId,
    previewMsgId,
    teledriveFileId,
    sha256Hash,
    backupStatus: 'teledrive_backed_up',
    finalized: true,
    createdAt: Date.now(),
  };
  store.uploads.set(uploadId, stage);
  res.status(201).json({
    ok: true,
    uploadId,
    originalFileName: originalName,
    mimeType,
    fileSize,
    providerId: 'TELEDRIVE',
    providerEdition: 'senapati484',
    retentionPolicy: 'UNTIL_UPLOADER_DELETED',
    teledriveFileId,
    remoteChannelId,
    remoteMsgId,
    previewMsgId,
    sha256Hash,
    backupStatus: 'teledrive_backed_up',
  });
});

app.get('/api/files/teledrive/browser-session', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const allowedCaller = canActorUpload(req.actor) || (req.actor.status === 'ACTIVE' && req.query.forMessage === '1');
  if (!allowedCaller) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const tdCfg = getTeleDriveConfig();
  if (!tdCfg.hasMtproto) {
    const missing: string[] = [];
    if (!tdCfg.apiId) missing.push('API ID');
    if (!tdCfg.apiHash) missing.push('API Hash');
    if (!tdCfg.sessionString) missing.push('OTP Session');
    const reason = !tdCfg.apiId
      ? 'MISSING_API_ID'
      : !tdCfg.apiHash
      ? 'MISSING_API_HASH'
      : 'MISSING_SESSION';
    res.json({
      ok: true,
      connected: false,
      authExpired: false,
      reason,
      message: `የTelegram Vault መረጃ በአገልጋዩ ላይ አልተሟላም (${missing.join('፣ ')})። እባክዎ በAdmin Settings → Telegram Vault OTP አረጋግጠው ያስቀምጡ።`,
    });
    return;
  }
  const mtInvalid = checkServerMtprotoSession(tdCfg.sessionString).invalid;
  if (mtInvalid) {
    res.json({
      ok: true,
      connected: false,
      authExpired: true,
      reason: 'SESSION_INVALID',
      message: 'የTelegram Vault (OTP) ክፍለ-ጊዜ ጊዜው አልፏል ወይም ተሰርዟል። እባክዎ በAdmin Settings → Telegram Vault እንደገና በOTP ይግቡ።',
    });
    return;
  }
  res.json({
    ok: true,
    connected: true,
    authExpired: false,
    reason: 'OK',
    apiId: Number(tdCfg.apiId),
    apiHash: tdCfg.apiHash,
    sessionString: tdCfg.sessionString,
    channelId: tdCfg.channelId || 'me',
    phoneNumber: tdCfg.phoneNumber || '',
    accountName: tdCfg.accountName || null,
    accountUsername: tdCfg.accountUsername || null,
    isPremium: Boolean(tdCfg.isPremiumTelegram),
    savedAt: tdCfg.updatedAt || Date.now(),
  });
}));

// File upload endpoints
app.get('/api/files/upload-config', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const allowedCaller = canActorUpload(req.actor) || (req.actor.status === 'ACTIVE' && req.query.purpose === 'message');
  if (!allowedCaller) {
    res.json({ enabled: false, directUpload: false, driveEnabled: false, telegramEnabled: false, telecloudEnabled: false, teledriveEnabled: false, teledriveMtprotoConnected: false, teledriveMaxFileBytes: BATCH_MAX_BYTES, docLimitBytes: DOC_LIMIT_BYTES, mediaLimitBytes: MEDIA_LIMIT_BYTES, batchMaxBytes: BATCH_MAX_BYTES, permanentStorageProvider: 'TELEGRAM', telecloudMaxFileBytes: TELECLOUD_MAX_FILE_BYTES, serverMediaSplit: false, driveCount: 0, scriptUrl: null });
    return;
  }
  const driveConfigs = resolveDriveConfigs();
  const hasDrive = driveConfigs.length > 0;
  const tcCfg = getTeleCloudConfig();
  const tdCfg = getTeleDriveConfig();
  const permanentStorageProvider = store.systemSettings.permanent_storage_provider || tdCfg.permanentStorageProvider || tcCfg.permanentStorageProvider || 'TELEGRAM';
  const telecloudEnabled = Boolean(tcCfg.enabled && tcCfg.configured);
  const teledriveEnabled = Boolean((tdCfg.enabled || permanentStorageProvider === 'TELEDRIVE') && tdCfg.configured);
  const mtInvalid = tdCfg.hasMtproto ? checkServerMtprotoSession(tdCfg.sessionString).invalid : false;
  const serverMediaSplit = await checkFfmpegAvailable();
  res.json({
    enabled: hasDrive || telecloudEnabled || teledriveEnabled,
    directUpload: hasDrive,
    driveEnabled: hasDrive,
    telegramEnabled: isTelegramConfigured(),
    telecloudEnabled,
    teledriveEnabled,
    teledriveMtprotoConnected: Boolean(tdCfg.hasMtproto && !mtInvalid),
    teledriveMtprotoExpired: Boolean(tdCfg.hasMtproto && mtInvalid),
    teledriveMaxFileBytes: BATCH_MAX_BYTES,
    docLimitBytes: DOC_LIMIT_BYTES,
    mediaLimitBytes: MEDIA_LIMIT_BYTES,
    batchMaxBytes: BATCH_MAX_BYTES,
    teledriveEdition: tdCfg.edition,
    permanentStorageProvider,
    telecloudMaxFileBytes: TELECLOUD_MAX_FILE_BYTES,
    serverMediaSplit,
    driveCount: driveConfigs.length,
    runtime: 'node',
    workerSafeChunkBytes: TELEDRIVE_HTTP_CHUNK_BYTES,
    recommendedChunkConcurrency: 3,
    scriptUrl: null,
  });
}));

app.post('/api/files/teledrive/upload-init', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && body.forMessage)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const tdCfg = getTeleDriveConfig();
  if (!tdCfg.enabled || !tdCfg.configured) {
    res.status(503).json({ error: 'የTeleDrive ማከማቻ አልነቃም ወይም አልተዋቀረም።' });
    return;
  }
  if (!tdCfg.hasMtproto) {
    res.status(503).json({ error: 'እስከ 2 GB ፋይል ለመጫን መጀመሪያ በTeleDrive ክፍል ውስጥ በTelegram API ID + Hash + ስልክ (OTP) ይግቡ።' });
    return;
  }
  const sessCheck = checkServerMtprotoSession(tdCfg.sessionString);
  if (sessCheck.invalid) {
    res.status(401).json({
      error: sessCheck.reason,
      code: 'MTPROTO_AUTH_UNREGISTERED',
      authExpired: true,
      retryable: false,
    });
    return;
  }
  const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) {
    res.status(400).json({ error: 'የመጫኛ መለያ ትክክል አይደለም።' });
    return;
  }
  const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName);
  const mimeType = String(body.mimeType || mimeFor(originalName)).trim();
  const fileSize = Number(body.fileSize || 0);
  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    res.status(400).json({ error: 'የፋይሉ መጠን ከ 0 በላይ መሆን አለበት።' });
    return;
  }
  const validation = validateUpload(originalName, mimeType, fileSize, { allowLargeTeledrive: true });
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }

  const httpChunkSize = TELEDRIVE_HTTP_CHUNK_BYTES; // 4 MiB = 8 * 512 KiB MTProto parts
  const totalHttpChunks = Math.max(1, Math.ceil(fileSize / httpChunkSize));
  const totalTgParts = Math.max(1, Math.ceil(fileSize / TELEDRIVE_TG_PART_BYTES));
  const isBig = fileSize > TELEDRIVE_BIG_FILE_THRESHOLD;
  const tgFileId = randomTelegramFileIdString();

  const stage: UploadStage = {
    uploadId,
    userId: req.actor.id,
    originalName,
    mimeType,
    fileSize,
    totalChunks: totalHttpChunks,
    chunks: new Map(),
    googleDriveFileIds: new Map(),
    telegramFileIds: new Map(),
    tgFileId,
    httpChunkSize,
    totalTgParts,
    isBig,
    uploadedChunkIndices: [],
    providerId: 'TELEDRIVE',
    providerEdition: tdCfg.edition,
    storageMode: 'teledrive',
    retentionPolicy: 'UNTIL_UPLOADER_DELETED',
    remoteChannelId: tdCfg.channelId || 'me',
    backupStatus: 'uploading_teledrive',
    finalized: false,
    createdAt: Date.now(),
  };
  store.uploads.set(uploadId, stage);
  res.status(201).json({
    ok: true,
    uploadId,
    chunkSize: httpChunkSize,
    totalChunks: totalHttpChunks,
    totalTgParts,
    maxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
    recommendedConcurrency: 3,
    runtime: 'node',
  });
}));

app.post('/api/files/teledrive/upload-chunk', requireAuth, uploadMiddleware.single('file'), asyncHandler(async (req: AuthedRequest, res) => {
  const tdCfg = getTeleDriveConfig();
  if (!tdCfg.enabled || !tdCfg.hasMtproto) {
    res.status(503).json({ error: 'የTeleDrive MTProto ክፍለ-ጊዜ አልነቃም።' });
    return;
  }
  const body = req.body || {};
  const uploadId = String(body.uploadId || req.query.uploadId || '').trim();
  const chunkIndex = Number(body.chunkIndex ?? req.query.chunkIndex);
  const stage = uploadId ? store.uploads.get(uploadId) : null;
  if (!stage || stage.userId !== req.actor.id || stage.storageMode !== 'teledrive') {
    res.status(404).json({ error: 'የመጫኛ ክፍለ-ጊዜው አልተገኘም።' });
    return;
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= Number(stage.totalChunks || 1)) {
    res.status(400).json({ error: 'የክፍል ቁጥር (chunkIndex) ትክክል አይደለም።' });
    return;
  }
  let buf: Buffer | null = req.file?.buffer || null;
  if (!buf && typeof body.base64 === 'string') {
    buf = Buffer.from(body.base64, 'base64');
  }
  if (!buf || buf.length === 0) {
    res.status(400).json({ error: 'ባዶ የፋይል ክፍል መጫን አይቻልም።' });
    return;
  }
  const maxChunkBytes = Number(stage.httpChunkSize || TELEDRIVE_HTTP_CHUNK_BYTES) + 1024;
  if (buf.length > maxChunkBytes) {
    res.status(413).json({ error: 'የፋይል ክፍሉ መጠን ከተፈቀደው ገደብ በላይ ነው።' });
    return;
  }
  if (chunkIndex === 0) {
    const magicErr = verifyUploadMagicBytes(stage.originalName, stage.mimeType, buf);
    if (magicErr) {
      res.status(400).json({ error: magicErr });
      return;
    }
  }
  try {
    const saved = await mtprotoSaveFileChunkParts({
      apiId: tdCfg.apiId,
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      tgFileId: String(stage.tgFileId || ''),
      chunkIndex,
      httpChunkSize: Number(stage.httpChunkSize || TELEDRIVE_HTTP_CHUNK_BYTES),
      totalTgParts: Number(stage.totalTgParts || 1),
      isBig: Boolean(stage.isBig),
      bytes: new Uint8Array(buf),
    });
    const setIdx = new Set(Array.isArray(stage.uploadedChunkIndices) ? stage.uploadedChunkIndices : []);
    setIdx.add(chunkIndex);
    stage.uploadedChunkIndices = [...setIdx].sort((a, b) => a - b);
    res.json({
      ok: true,
      chunkIndex,
      uploadedChunks: stage.uploadedChunkIndices.length,
      totalChunks: stage.totalChunks,
      savedParts: saved.savedParts,
    });
  } catch (e: any) {
    const emsg = String(e?.message || 'የTeleDrive ክፍል መጫን አልተሳካም።');
    if (isMtprotoAuthError(e)) {
      markServerMtprotoSessionInvalid(tdCfg.sessionString, emsg);
      res.status(401).json({
        error: emsg,
        code: 'MTPROTO_AUTH_UNREGISTERED',
        authExpired: true,
        retryable: false,
        chunkIndex,
      });
      return;
    }
    res.status(502).json({ error: emsg, retryable: true, chunkIndex });
  }
}));

app.post('/api/files/teledrive/upload-complete', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const tdCfg = getTeleDriveConfig();
  if (!tdCfg.enabled || !tdCfg.hasMtproto) {
    res.status(503).json({ error: 'የTeleDrive MTProto ክፍለ-ጊዜ አልነቃም።' });
    return;
  }
  const body = req.body || {};
  const uploadId = String(body.uploadId || '').trim();
  const stage = uploadId ? store.uploads.get(uploadId) : null;
  if (!stage || stage.userId !== req.actor.id || stage.storageMode !== 'teledrive') {
    res.status(404).json({ error: 'የመጫኛ ክፍለ-ጊዜው አልተገኘም።' });
    return;
  }
  const uploadedCount = Array.isArray(stage.uploadedChunkIndices) ? stage.uploadedChunkIndices.length : 0;
  if (uploadedCount < Number(stage.totalChunks || 1)) {
    res.status(400).json({ error: `ሁሉም የፋይሉ ክፍሎች አልተጫኑም (${uploadedCount}/${stage.totalChunks})።` });
    return;
  }
  const sha256Hash = String(body.sha256Hash || '').trim() || '';
  try {
    const completed = await mtprotoCompleteFileUpload({
      apiId: tdCfg.apiId,
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      channelId: stage.remoteChannelId || tdCfg.channelId || 'me',
      tgFileId: String(stage.tgFileId || ''),
      totalTgParts: Number(stage.totalTgParts || 1),
      isBig: Boolean(stage.isBig),
      fileName: stage.originalName,
      mimeType: stage.mimeType,
      caption: `${String(stage.originalName || '').slice(0, 900)}${sha256Hash ? ` | sha256:${sha256Hash.slice(0, 16)}` : ''}`,
    });
    stage.teledriveFileId = completed.teledriveFileId;
    stage.remoteChannelId = completed.remoteChannelId;
    stage.remoteMsgId = completed.remoteMsgId;
    stage.sha256Hash = sha256Hash || null;
    stage.finalized = true;
    stage.backupStatus = 'teledrive_backed_up';
    res.json({
      ok: true,
      uploadId,
      originalFileName: stage.originalName,
      mimeType: stage.mimeType,
      fileSize: stage.fileSize,
      providerId: 'TELEDRIVE',
      providerEdition: tdCfg.edition,
      retentionPolicy: 'UNTIL_UPLOADER_DELETED',
      teledriveFileId: completed.teledriveFileId,
      telegramFileId: null,
      remoteChannelId: completed.remoteChannelId,
      remoteMsgId: completed.remoteMsgId,
      sha256Hash: stage.sha256Hash,
      backupStatus: 'teledrive_backed_up',
    });
  } catch (e: any) {
    const emsg = String(e?.message || 'TeleDrive ፋይሉን ማጠናቀቅ አልተቻለም።');
    if (isMtprotoAuthError(e)) {
      markServerMtprotoSessionInvalid(tdCfg.sessionString, emsg);
      res.status(401).json({
        error: emsg,
        code: 'MTPROTO_AUTH_UNREGISTERED',
        authExpired: true,
        retryable: false,
      });
      return;
    }
    res.status(502).json({ error: emsg, retryable: true });
  }
}));

app.post('/api/files/teledrive/upload', requireAuth, uploadMiddleware.single('file'), asyncHandler(async (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && (body.forMessage || req.query.forMessage === '1'))) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const tdCfg = getTeleDriveConfig();
  let buffer: Buffer | null = req.file?.buffer || null;
  if (!buffer && typeof body.base64 === 'string') {
    buffer = Buffer.from(body.base64, 'base64');
  }
  if (!buffer || buffer.length === 0) {
    res.status(400).json({ error: 'እባክዎ ባዶ ያልሆነ ፋይል ያስገቡ።' });
    return;
  }
  const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
  const originalName = preserveFileName(body.originalFileName || body.originalName || req.file?.originalname);
  const mimeType = String(body.mimeType || req.file?.mimetype || mimeFor(originalName)).trim();
  const allowLargeTd = Boolean(tdCfg.hasMtproto || (tdCfg.endpointUrl && tdCfg.apiToken));
  const validation = validateUpload(originalName, mimeType, buffer.length, { allowLargeTeledrive: allowLargeTd });
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  const magicErr = verifyUploadMagicBytes(originalName, mimeType, buffer);
  if (magicErr) {
    res.status(400).json({ error: magicErr });
    return;
  }
  const sha256Hash = crypto.createHash('sha256').update(buffer).digest('hex');
  let storedTd: Awaited<ReturnType<typeof uploadToTeleDriveStorageServer>> | null = null;
  if (tdCfg.enabled && tdCfg.configured) {
    try {
      storedTd = await uploadToTeleDriveStorageServer(tdCfg, { buffer, fileName: originalName, mimeType, sha256Hash }, getRequestOrigin(req));
    } catch (e) {
      if (isMtprotoAuthError(e)) {
        markServerMtprotoSessionInvalid(tdCfg.sessionString, String((e as Error)?.message || e));
      }
      storedTd = null;
    }
  }
  if (!storedTd) {
    if (buffer.length <= UPLOAD_CHUNK_SIZE) {
      const stage: UploadStage = {
        uploadId,
        userId: req.actor.id,
        originalName,
        mimeType,
        fileSize: buffer.length,
        totalChunks: 1,
        chunks: new Map([[0, buffer]]),
        googleDriveFileIds: new Map(),
        telegramFileIds: new Map(),
        providerId: 'PORTAL_KV',
        storageMode: 'kv_local',
        retentionPolicy: 'UNTIL_UPLOADER_DELETED',
        sha256Hash,
        backupStatus: 'pending',
        finalized: true,
        createdAt: Date.now(),
      };
      store.uploads.set(uploadId, stage);
      res.status(201).json({
        ok: true,
        uploadId,
        originalFileName: originalName,
        mimeType,
        fileSize: buffer.length,
        providerId: 'PORTAL_KV',
        providerEdition: null,
        retentionPolicy: 'UNTIL_UPLOADER_DELETED',
        teledriveFileId: null,
        telegramFileId: null,
        remoteChannelId: null,
        remoteMsgId: null,
        sha256Hash,
        backupStatus: stage.backupStatus,
        fallbackUsed: true,
      });
      return;
    }
    res.status(503).json({ error: 'የTeleDrive ማከማቻ አልነቃም ወይም አልተዋቀረም።' });
    return;
  }
  const stage: UploadStage = {
    uploadId,
    userId: req.actor.id,
    originalName,
    mimeType,
    fileSize: buffer.length,
    totalChunks: 1,
    chunks: new Map([[0, buffer]]),
    googleDriveFileIds: new Map(),
    telegramFileIds: storedTd.telegramFileId ? new Map([[0, storedTd.telegramFileId]]) : new Map(),
    telegramMessageId: storedTd.remoteMsgId,
    telegramBackedUpAt: storedTd.telegramFileId ? now() : null,
    teledriveFileId: storedTd.teledriveFileId,
    providerId: 'TELEDRIVE',
    providerEdition: tdCfg.edition,
    storageMode: 'teledrive',
    retentionPolicy: 'UNTIL_UPLOADER_DELETED',
    remoteChannelId: storedTd.remoteChannelId,
    remoteMsgId: storedTd.remoteMsgId,
    sha256Hash,
    backupStatus: 'teledrive_backed_up',
    telegramParts: storedTd.telegramFileId
      ? [{ partIndex: 0, partLabel: originalName, partFilename: originalName, telegramFileId: storedTd.telegramFileId }]
      : undefined,
    finalized: true,
    createdAt: Date.now(),
  };
  store.uploads.set(uploadId, stage);
  res.status(201).json({
    ok: true,
    uploadId,
    originalFileName: originalName,
    mimeType,
    fileSize: buffer.length,
    providerId: 'TELEDRIVE',
    providerEdition: tdCfg.edition,
    retentionPolicy: 'UNTIL_UPLOADER_DELETED',
    teledriveFileId: storedTd.teledriveFileId,
    telegramFileId: storedTd.telegramFileId,
    remoteChannelId: storedTd.remoteChannelId,
    remoteMsgId: storedTd.remoteMsgId,
    sha256Hash,
    backupStatus: 'teledrive_backed_up',
  });
}));

app.post('/api/files/telecloud/upload-init', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && body.forMessage)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const tcCfg = getTeleCloudConfig();
  if (!tcCfg.enabled || !tcCfg.configured) {
    res.status(503).json({ error: 'የEthio telecom TeleCloud ማከማቻ አልነቃም ወይም አልተዋቀረም።' });
    return;
  }
  const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) {
    res.status(400).json({ error: 'የመጫኛ መለያ ትክክል አይደለም።' });
    return;
  }
  const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName);
  const mimeType = String(body.mimeType || mimeFor(originalName) || 'application/octet-stream').trim();
  const fileSize = Number(body.fileSize);
  if (!originalName || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
    res.status(400).json({ error: 'የፋይል መረጃው ትክክል አይደለም።' });
    return;
  }
  const validation = validateUpload(originalName, mimeType, fileSize, { allowLargeTelecloud: true });
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  const targetDeptId = String(body.deptId || (req.actor.role === 'dept_head' ? req.actor.department : '') || '').trim();
  if (targetDeptId) {
    const perms = getDeptPermission(targetDeptId);
    const cat = filePermissionCategory(originalName, mimeType);
    const allowed = cat === 'pdf' ? perms.allowPdf : cat === 'excel' ? perms.allowExcel : cat === 'ppt' ? perms.allowPpt : cat === 'audio' ? perms.allowAudio : cat === 'video' ? perms.allowVideo : perms.allowDoc;
    if (!allowed) {
      res.status(403).json({ error: `ለዚህ ክፍል (${targetDeptId}) ይህ የፋይል ዓይነት (${cat}) በአስተዳደር አልተፈቀደም።` });
      return;
    }
  }
  const safeFilePart = originalName.replace(/[^A-Za-z0-9._-]/g, '_').slice(-100) || 'file';
  const ym = new Date().toISOString().slice(0, 7);
  const objectKey = `${tcCfg.keyPrefix}${ym}/${uploadId}_${safeFilePart}`;
  const MULTIPART_THRESHOLD = 256 * 1024 * 1024;
  const PART_SIZE = 64 * 1024 * 1024;
  const stage: UploadStage = {
    uploadId,
    userId: req.actor.id,
    originalName,
    mimeType,
    fileSize,
    totalChunks: 1,
    chunks: new Map(),
    googleDriveFileIds: new Map(),
    telegramFileIds: new Map(),
    telecloudBucket: tcCfg.bucketName,
    telecloudObjectKey: objectKey,
    finalized: false,
    createdAt: Date.now(),
  };

  if (fileSize <= MULTIPART_THRESHOLD) {
    const presignedUrl = presignTeleCloudS3Url(tcCfg, { method: 'PUT', objectKey, expiresSeconds: 3600 });
    store.uploads.set(uploadId, stage);
    res.json({ ok: true, mode: 'single', uploadId, bucketName: tcCfg.bucketName, objectKey, presignedUrl, contentType: mimeType, expiresIn: 3600 });
    return;
  }

  const initRes = await teleCloudSignedFetch(tcCfg, { method: 'POST', objectKey, queryParams: { uploads: '' }, contentType: mimeType });
  if (!initRes.ok) {
    res.status(502).json({ error: `የTeleCloud Multipart Upload ማስጀመር አልተቻለም (HTTP ${initRes.status})።` });
    return;
  }
  const xml = await initRes.text().catch(() => '');
  const uidMatch = xml.match(/<UploadId>([^<]+)<\/UploadId>/i);
  if (!uidMatch || !uidMatch[1]) {
    res.status(502).json({ error: 'TeleCloud UploadId አልመለሰም።' });
    return;
  }
  stage.s3UploadId = uidMatch[1].trim();
  stage.partSize = PART_SIZE;
  stage.totalParts = Math.ceil(fileSize / PART_SIZE);
  store.uploads.set(uploadId, stage);
  res.json({ ok: true, mode: 'multipart', uploadId, s3UploadId: stage.s3UploadId, bucketName: tcCfg.bucketName, objectKey, partSize: PART_SIZE, totalParts: stage.totalParts, contentType: mimeType });
}));

app.post('/api/files/telecloud/sign-part', requireAuth, (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && body.forMessage)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const uploadId = String(body.uploadId || '').trim();
  const partNumber = Number(body.partNumber);
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    res.status(400).json({ error: 'የክፍል መረጃ ትክክል አይደለም።' });
    return;
  }
  const stage = store.uploads.get(uploadId);
  if (!stage || stage.userId !== req.actor.id || !stage.s3UploadId || !stage.telecloudObjectKey) {
    res.status(404).json({ error: 'የMultipart መጫኛ ክፍለ ጊዜ አልተገኘም።' });
    return;
  }
  const tcCfg = getTeleCloudConfig();
  if (!tcCfg.enabled || !tcCfg.configured) {
    res.status(503).json({ error: 'TeleCloud አልተዋቀረም።' });
    return;
  }
  const presignedUrl = presignTeleCloudS3Url(tcCfg, { method: 'PUT', objectKey: stage.telecloudObjectKey, queryParams: { partNumber: String(partNumber), uploadId: stage.s3UploadId }, expiresSeconds: 3600 });
  res.json({ ok: true, uploadId, partNumber, presignedUrl });
});

app.post('/api/files/telecloud/complete', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && body.forMessage)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const uploadId = String(body.uploadId || '').trim();
  const stage = store.uploads.get(uploadId);
  if (!stage || stage.userId !== req.actor.id || !stage.telecloudObjectKey) {
    res.status(404).json({ error: 'የTeleCloud መጫኛ ክፍለ ጊዜ አልተገኘም።' });
    return;
  }
  const tcCfg = getTeleCloudConfig();
  if (!tcCfg.configured) {
    res.status(503).json({ error: 'TeleCloud አልተዋቀረም።' });
    return;
  }
  let etag = body.etag ? String(body.etag).replace(/^"+|"+$/g, '').trim() : null;
  if (stage.s3UploadId) {
    const rawParts = Array.isArray(body.parts) ? body.parts : [];
    const sortedParts = rawParts
      .map((p: any) => ({ partNumber: Number(p.partNumber), etag: String(p.etag || '').replace(/^"+|"+$/g, '').trim() }))
      .filter((p: any) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.etag)
      .sort((a: any, b: any) => a.partNumber - b.partNumber);
    if (!sortedParts.length) {
      res.status(400).json({ error: 'የMultipart ክፍሎች ETag ዝርዝር አልተሰጠም።' });
      return;
    }
    const xmlBody = `<CompleteMultipartUpload>${sortedParts.map((p: any) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag.replace(/[<>&"]/g, '')}"</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    const compRes = await teleCloudSignedFetch(tcCfg, { method: 'POST', objectKey: stage.telecloudObjectKey, queryParams: { uploadId: stage.s3UploadId }, bodyBytes: Buffer.from(xmlBody, 'utf8'), contentType: 'application/xml' });
    if (!compRes.ok) {
      res.status(502).json({ error: `የTeleCloud Multipart ማጠናቀቅ አልተቻለም (HTTP ${compRes.status})።` });
      return;
    }
    const compXml = await compRes.text().catch(() => '');
    const m = compXml.match(/<ETag>([^<]+)<\/ETag>/i);
    if (m && m[1]) etag = m[1].replace(/^"+|"+$/g, '').trim();
  }
  const headRes = await teleCloudSignedFetch(tcCfg, { method: 'HEAD', objectKey: stage.telecloudObjectKey }).catch(() => null);
  if (!headRes || !headRes.ok) {
    res.status(502).json({ error: 'ፋይሉ በTeleCloud Bucket ውስጥ መኖሩን ማረጋገጥ አልተቻለም።' });
    return;
  }
  const headEtag = headRes.headers.get('etag');
  if (headEtag) etag = headEtag.replace(/^"+|"+$/g, '').trim();
  const headLen = Number(headRes.headers.get('content-length') || stage.fileSize || 0);
  stage.telecloudBucket = tcCfg.bucketName;
  stage.telecloudEtag = etag;
  stage.telecloudSizeBytes = headLen > 0 ? headLen : stage.fileSize;
  stage.finalized = true;
  stage.backupStatus = computeBackupStatus({ telecloudObjectKey: stage.telecloudObjectKey });
  res.status(201).json({
    ok: true,
    uploadId,
    originalFileName: stage.originalName,
    mimeType: stage.mimeType,
    fileSize: stage.telecloudSizeBytes,
    telecloudBucket: stage.telecloudBucket,
    telecloudObjectKey: stage.telecloudObjectKey,
    telecloudEtag: stage.telecloudEtag,
    telecloudSizeBytes: stage.telecloudSizeBytes,
    backupStatus: stage.backupStatus,
  });
}));

async function handleCreateUploadSession(req: AuthedRequest, res: Response) {
  const traceId = makeTraceId();
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && body.forMessage)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const fileName = preserveFileName(body.fileName || body.originalFileName || body.originalName);
  const mimeType = String(body.mimeType || mimeFor(fileName) || 'application/octet-stream').trim();
  const fileSize = Number(body.fileSize);
  if (!fileName || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
    res.status(400).json({ error: 'የፋይል መረጃው ትክክል አይደለም።' });
    return;
  }
  const validation = validateUpload(fileName, mimeType, fileSize);
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  const targetDeptId = String(body.deptId || (req.actor.role === 'dept_head' ? req.actor.department : '') || '').trim();
  if (targetDeptId) {
    const perms = getDeptPermission(targetDeptId);
    const cat = filePermissionCategory(fileName, mimeType);
    const allowed =
      cat === 'pdf'
        ? perms.allowPdf
        : cat === 'excel'
        ? perms.allowExcel
        : cat === 'ppt'
        ? perms.allowPpt
        : cat === 'audio'
        ? perms.allowAudio
        : cat === 'video'
        ? perms.allowVideo
        : perms.allowDoc;
    if (!allowed) {
      res.status(403).json({ error: `ለዚህ ክፍል (${targetDeptId}) ይህ የፋይል ዓይነት (${cat}) በአስተዳደር አልተፈቀደም።` });
      return;
    }
  }
  const excludedDrives = new Set<string>();
  const allActiveDrives = resolveDriveConfigs();
  if (!allActiveDrives.length) {
    logHealthEvent({
      traceId,
      stage: 'GAS_DRIVE_UPLOAD',
      targetNode: 'D1',
      message: 'የGoogle Drive ማገናኛ አልተዋቀረም።',
      statusCode: 503,
    });
    res.status(503).json(buildFaultEnvelope(traceId, 'GAS_DRIVE_UPLOAD', 'D1', 'የGoogle Drive ማገናኛ አልተዋቀረም።'));
    return;
  }

  let lastResult: { uploadUrl?: string; error?: string; status?: number } | null = null;
  let lastDriveId = allActiveDrives[0]?.driveId || 'D1';
  for (let i = 0; i < allActiveDrives.length; i++) {
    const selectedDrive = selectDriveForUploadServer(fileSize, body.preferredDriveId ? String(body.preferredDriveId).toUpperCase() : undefined, excludedDrives);
    if (!selectedDrive) break;
    lastDriveId = selectedDrive.driveId;
    const result = await createGoogleDriveUploadSession(fileName, mimeType, fileSize, { deptId: targetDeptId, grade: body.grade, driveCfg: selectedDrive });
    if (!result.error && result.uploadUrl) {
      const prevQ = store.driveQuotas.get(selectedDrive.driveId) || {
        driveId: selectedDrive.driveId,
        limitBytes: 16106127360,
        usageBytes: 0,
        availableBytes: 15843983360,
        mailRemainingQuota: 100,
        status: 'ACTIVE',
      };
      const curReserved = prevQ.pendingReservedUntil > Date.now() ? Number(prevQ.pendingReservedBytes || 0) : 0;
      store.driveQuotas.set(selectedDrive.driveId, {
        ...prevQ,
        pendingReservedBytes: curReserved + Number(fileSize || 0),
        pendingReservedUntil: Date.now() + RESERVATION_LOCK_MS,
      });
      res.json({ uploadUrl: result.uploadUrl, driveId: selectedDrive.driveId });
      return;
    }
    excludedDrives.add(selectedDrive.driveId);
    lastResult = result;
    const prevQ = store.driveQuotas.get(selectedDrive.driveId) || { driveId: selectedDrive.driveId };
    store.driveQuotas.set(selectedDrive.driveId, { ...prevQ, status: 'ERROR', error: result.error || 'Upload session creation failed', updatedAt: Date.now() });
  }

  logHealthEvent({
    traceId,
    stage: 'GAS_DRIVE_UPLOAD',
    targetNode: lastDriveId,
    message: lastResult?.error || 'Google Drive upload session creation failed',
    statusCode: lastResult?.status || 502,
  });
  res.status(lastResult?.status || 502).json(buildFaultEnvelope(traceId, 'GAS_DRIVE_UPLOAD', lastDriveId, lastResult?.error || 'Google Drive የመጫኛ ክፍለ ጊዜ መፍጠር አልቻለም።'));
}

app.post('/api/files/create-upload-session', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  await handleCreateUploadSession(req, res);
}));
app.post('/api/files/upload-session', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  await handleCreateUploadSession(req, res);
}));

app.post('/api/files/register-drive-upload', requireAuth, (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && body.forMessage)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
  const googleDriveFileId = String(body.googleDriveFileId || '').trim();
  const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName);
  const mimeType = String(body.mimeType || mimeFor(originalName)).trim();
  const fileSize = Number(body.fileSize);
  const storageMode = String(body.storageMode || 'dual');

  if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) || !/^[A-Za-z0-9_-]{10,191}$/.test(googleDriveFileId)) {
    res.status(400).json({ error: 'የGoogle Drive ፋይል መለያ ትክክል አይደለም።' });
    return;
  }
  if (!originalName || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
    res.status(400).json({ error: 'የፋይል መረጃው ትክክል አይደለም።' });
    return;
  }
  const validation = validateUpload(originalName, mimeType, fileSize);
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }

  const stage: UploadStage = {
    uploadId,
    userId: req.actor.id,
    originalName,
    mimeType,
    fileSize,
    totalChunks: 1,
    chunks: new Map([[0, null]]),
    googleDriveFileIds: new Map([[0, googleDriveFileId]]),
    expectedDriveChunks: 1,
    telegramFileIds: new Map([[0, null]]),
    finalized: true,
    createdAt: Date.now(),
  };
  store.uploads.set(uploadId, stage);

  if (storageMode !== 'gdrive_temp' && !body.telegramSegmented) {
    void mirrorDriveFileToTelegramBackground({
      uploadId,
      googleDriveFileId,
      fileName: originalName,
      mimeType,
    });
  }

  res.status(201).json({
    ok: true,
    uploadId,
    originalFileName: originalName,
    mimeType,
    fileSize,
    totalChunks: 1,
    fileId: `${uploadId}:0`,
    driveId: String(body.driveId || 'D1'),
    googleDriveFileId,
    telegramFileId: null,
  });
});

app.post('/api/files/relay', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && body.forMessage)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const uploadId = String(body.uploadId || '').trim();
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) {
    res.status(400).json({ error: 'የመጫኛ መለያ ትክክል አይደለም።' });
    return;
  }
  const stage = store.uploads.get(uploadId);
  if (!stage || stage.userId !== req.actor.id) {
    res.status(404).json({ error: 'የመጫኛ መለያ አልተገኘም።' });
    return;
  }
  const tgCfg = getTelegramConfig();
  const googleDriveFileId = stage.googleDriveFileIds.get(0) || null;
  const safeName = preserveFileName(stage.originalName);

  const ensureStageBytes = async (): Promise<Buffer | null> => {
    const ordered: Buffer[] = [];
    for (let i = 0; i < stage.totalChunks; i++) {
      const c = stage.chunks.get(i);
      if (c) ordered.push(c);
    }
    if (ordered.length === stage.totalChunks && ordered.length > 0) {
      return Buffer.concat(ordered);
    }
    if (googleDriveFileId) {
      return await fetchFromGoogleDrive(googleDriveFileId, isPdfMimeOrName(safeName, stage.mimeType));
    }
    if (stage.telecloudObjectKey) {
      const tcCfg = getTeleCloudConfig();
      if (tcCfg.configured) {
        const tcRes = await teleCloudSignedFetch(tcCfg, { method: 'GET', objectKey: stage.telecloudObjectKey });
        if (tcRes.ok) return Buffer.from(await tcRes.arrayBuffer());
      }
    }
    return null;
  };

  let telegramFileId: string | null =
    stage.telegramParts?.find((p) => Boolean(p?.telegramFileId))?.telegramFileId || null;
  let telegramMessageId: number | null = stage.telegramMessageId ?? null;
  let telegramBackedUpAt: string | null = stage.telegramBackedUpAt ?? null;
  let telegramWarning: string | null = null;

  if (
    !telegramFileId &&
    tgCfg.telegramBackupEnabled &&
    tgCfg.botToken &&
    tgCfg.chatId &&
    stage.fileSize <= 20 * 1024 * 1024 &&
    !body.skipTelegram &&
    !stage.cancelled
  ) {
    try {
      if (googleDriveFileId && getValidatedDriveScriptUrl()) {
        try {
          const relay = await callDriveAppsScriptAction('relayToTelegram', {
            fileId: googleDriveFileId,
            botToken: tgCfg.botToken,
            chatId: tgCfg.chatId,
            fileName: safeName,
          });
          if (relay?.ok && relay.telegramFileId) {
            telegramFileId = String(relay.telegramFileId);
            telegramMessageId = relay.telegramMessageId != null ? Number(relay.telegramMessageId) : null;
            telegramBackedUpAt = relay.telegramBackedUpAt ? String(relay.telegramBackedUpAt) : now();
          }
        } catch (err) {
          console.warn('Apps Script relayToTelegram failed, falling back to server relay:', err);
        }
      }

      if (!telegramFileId) {
        const buf = await ensureStageBytes();
        if (buf && buf.length > 0) {
          const tgMeta = await uploadChunkToTelegramWithMeta(buf, safeName, stage.mimeType);
          if (tgMeta?.fileId) {
            telegramFileId = tgMeta.fileId;
            telegramMessageId = tgMeta.messageId;
            telegramBackedUpAt = tgMeta.backedUpAt;
          }
        }
      }

      if (telegramFileId) {
        const partRecords: TelegramPartRecord[] = [{
          partIndex: 0,
          partLabel: safeName,
          partFilename: safeName,
          telegramFileId,
        }];
        attachTelegramFileIdToRecords(uploadId, 0, telegramFileId, {
          messageId: telegramMessageId,
          backedUpAt: telegramBackedUpAt,
        });
        stage.telegramParts = partRecords;
        if (stage.storageKey) {
          const stored = store.storedFiles.get(stage.storageKey);
          if (stored) stored.telegramParts = partRecords.slice();
        }
        for (const collection of [store.resources, store.materials, store.reports]) {
          for (const row of collection.values()) {
            if (row.uploadId === uploadId || (stage.storageKey && row.storageKey === stage.storageKey)) {
              row.telegramParts = partRecords.slice();
              row.telegramFileIds = [telegramFileId];
            }
          }
        }
      } else {
        telegramWarning = 'Source upload succeeded, but Telegram relay did not return a file ID.';
      }
    } catch (err: any) {
      telegramWarning = String(err?.message || err);
    }
  }

  const backupStatus = computeBackupStatus({
    googleDriveFileIds: Array.from(stage.googleDriveFileIds.values()).filter(Boolean),
    telegramFileIds: telegramFileId ? [telegramFileId] : Array.from(stage.telegramFileIds.values()).filter(Boolean),
    telecloudObjectKey: stage.telecloudObjectKey ?? null,
  }, tgCfg);
  stage.backupStatus = backupStatus;

  if (stage.storageKey) {
    const stored = store.storedFiles.get(stage.storageKey);
    if (stored) {
      stored.backupStatus = backupStatus;
    }
  }
  for (const collection of [store.resources, store.materials, store.reports]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage.storageKey && row.storageKey === stage.storageKey)) {
        row.backupStatus = backupStatus;
      }
    }
  }

  res.json({
    ok: true,
    telegramFileId,
    telegramMessageId,
    telegramBackedUpAt,
    backupStatus,
    warning: telegramWarning || undefined,
  });
}));

app.post('/api/files/upload-telegram-part', requireAuth, uploadMiddleware.single('file'), asyncHandler(async (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && (body.forMessage || req.query.forMessage === '1'))) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const file = req.file;
  const uploadId = String(body.uploadId || '').trim();
  const partIndex = Number(body.partIndex);
  const totalParts = Number(body.totalParts);
  const partFilename = preserveFileName(body.partFilename || body.originalName || file?.originalname);
  const partLabel = String(body.partLabel || partFilename).trim().slice(0, 127);
  const mimeType = String(body.mimeType || file?.mimetype || mimeFor(partFilename)).trim();

  if (
    !file ||
    !file.buffer ||
    file.buffer.length === 0 ||
    !uploadId ||
    !/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) ||
    !Number.isInteger(partIndex) ||
    !Number.isInteger(totalParts) ||
    totalParts < 1 ||
    totalParts > 64 ||
    partIndex < 0 ||
    partIndex >= totalParts
  ) {
    res.status(400).json({ error: 'የTelegram ቪዲዮ ክፍሉ መረጃ ትክክል አይደለም።' });
    return;
  }
  if (file.buffer.length > UPLOAD_CHUNK_SIZE) {
    res.status(413).json({ error: 'እያንዳንዱ የTelegram ክፍል ≤18 MB መሆን አለበት።' });
    return;
  }

  const stage = store.uploads.get(uploadId);
  if (!stage) {
    res.status(404).json({ error: 'የመጫኛ ክፍለ ጊዜ አልተገኘም።' });
    return;
  }
  if (stage.userId !== req.actor.id) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }

  const tgFileId = isTelegramConfigured()
    ? await uploadChunkToTelegram(file.buffer, partFilename, mimeType)
    : null;

  if (isTelegramConfigured() && !tgFileId) {
    res.status(502).json({ error: 'የ15 MB የቪዲዮ ክፍሉን ወደ Telegram ማስቀመጥ አልተቻለም።' });
    return;
  }

  if (!stage.telegramParts) stage.telegramParts = [];
  if (!stage.telegramPartBuffers) stage.telegramPartBuffers = new Map();

  stage.telegramFileIds.set(partIndex, tgFileId);
  const partRecord: TelegramPartRecord = {
    partIndex,
    partLabel,
    partFilename,
    telegramFileId: tgFileId,
  };
  const existingIdx = stage.telegramParts.findIndex((p) => p.partIndex === partIndex);
  if (existingIdx >= 0) stage.telegramParts[existingIdx] = partRecord;
  else stage.telegramParts.push(partRecord);
  stage.telegramParts.sort((a, b) => a.partIndex - b.partIndex);

  if (!tgFileId) {
    stage.telegramPartBuffers.set(partIndex, file.buffer);
  }

  if (stage.storageKey) {
    const stored = store.storedFiles.get(stage.storageKey);
    if (stored) {
      stored.telegramFileIds[partIndex] = tgFileId;
      stored.telegramParts = stage.telegramParts.slice();
      if (!tgFileId) {
        if (!stored.telegramPartBuffers) stored.telegramPartBuffers = new Map();
        stored.telegramPartBuffers.set(partIndex, file.buffer);
      }
    }
  }
  for (const collection of [store.resources, store.materials]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage.storageKey && row.storageKey === stage.storageKey)) {
        if (!Array.isArray(row.telegramFileIds)) row.telegramFileIds = [];
        row.telegramFileIds[partIndex] = tgFileId;
        row.telegramParts = stage.telegramParts.slice();
      }
    }
  }

  res.status(201).json({
    ok: true,
    partIndex,
    telegramFileId: tgFileId,
    partFilename,
    partLabel,
  });
}));

app.post('/api/files/prepare-telegram-parts', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (!canActorUpload(req.actor)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const uploadId = String(req.body?.uploadId || '').trim();
  const stage = store.uploads.get(uploadId);
  if (!stage) {
    res.status(404).json({ error: 'የመጫኛ ክፍለ ጊዜ አልተገኘም።' });
    return;
  }
  if (stage.userId !== req.actor.id) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  if (!(await checkFfmpegAvailable())) {
    res.status(501).json({ error: 'Server ffmpeg segmentation is not available.' });
    return;
  }

  let sourceBuffer: Buffer | null = null;
  const ordered: Buffer[] = [];
  for (let i = 0; i < stage.totalChunks; i++) {
    const b = stage.chunks.get(i);
    if (b) ordered.push(b);
  }
  if (ordered.length === stage.totalChunks && ordered.length > 0) {
    sourceBuffer = ordered.length === 1 ? ordered[0] : Buffer.concat(ordered);
  } else if (stage.googleDriveFileIds.get(0)) {
    try {
      sourceBuffer = await fetchFromGoogleDrive(stage.googleDriveFileIds.get(0)!, false);
    } catch (err) {
      console.warn('Could not fetch source file from Drive for ffmpeg segmentation:', err);
    }
  }
  if (!sourceBuffer || sourceBuffer.length === 0) {
    res.status(409).json({ error: 'ሙሉው ፋይል በአገልጋዩ ላይ ገና አልተገኘም።' });
    return;
  }

  const MAX_PART_BYTES = 14_500_000;
  const safeName = preserveFileName(stage.originalName);
  const dotIdx = safeName.lastIndexOf('.');
  const baseName = dotIdx > 0 ? safeName.slice(0, dotIdx) : safeName;
  const srcExt = dotIdx > 0 ? safeName.slice(dotIdx + 1).toLowerCase() : 'mp4';
  const rType = resourceType(safeName, stage.mimeType);
  const isAudioOnly = rType === 'audio';
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'senbet-seg-'));

  try {
    const inputPath = path.join(workDir, `input.${srcExt || 'bin'}`);
    await fs.promises.writeFile(inputPath, sourceBuffer);

    const { stdout: probeOut } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', inputPath],
      { timeout: 15_000 }
    );
    const probeData: any = JSON.parse(probeOut || '{}');
    const totalDurSec = Math.max(1, Number(probeData?.format?.duration || 0));
    const hasVideoStream = Array.isArray(probeData?.streams)
      ? probeData.streams.some((s: any) => s.codec_type === 'video')
      : !isAudioOnly;
    const outExt = hasVideoStream ? 'mp4' : srcExt === 'mp3' ? 'mp3' : 'm4a';
    const outMime = hasVideoStream ? 'video/mp4' : outExt === 'mp3' ? 'audio/mpeg' : 'audio/mp4';

    const readSegments = async (patternPrefix: string) => {
      const files = (await fs.promises.readdir(workDir))
        .filter((f) => f.startsWith(patternPrefix))
        .sort();
      const list: Array<{ path: string; size: number; durSec: number }> = [];
      for (const f of files) {
        const fp = path.join(workDir, f);
        const st = await fs.promises.stat(fp);
        let segDur = 0;
        try {
          const { stdout: dOut } = await execFileAsync(
            'ffprobe',
            ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', fp],
            { timeout: 10_000 }
          );
          segDur = Number(String(dOut || '').trim()) || 0;
        } catch {
          segDur = 0;
        }
        list.push({ path: fp, size: st.size, durSec: segDur });
      }
      return list;
    };

    let segTimeSec = Math.max(4, Math.min(300, Math.floor((totalDurSec * 10_500_000) / Math.max(1, sourceBuffer.length))));
    let segments: Array<{ path: string; size: number; durSec: number }> = [];

    if (hasVideoStream) {
      // 1. Try lossless stream copy first if keyframes happen to fit under 14.5 MB
      const copyPrefix = 'copy_';
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-v',
            'error',
            '-i',
            inputPath,
            '-c',
            'copy',
            '-f',
            'segment',
            '-segment_time',
            String(segTimeSec),
            '-reset_timestamps',
            '1',
            '-movflags',
            '+faststart',
            path.join(workDir, `${copyPrefix}%03d.mp4`),
          ],
          { timeout: 60_000 }
        );
        segments = await readSegments(copyPrefix);
      } catch {
        segments = [];
      }

      if (segments.length === 0 || segments.some((s) => s.size <= 0 || s.size > MAX_PART_BYTES)) {
        // 2. Re-encode cleanly with forced 2s keyframes so every segment is <14.5 MB and independently playable
        for (let attempt = 0; attempt < 2; attempt++) {
          const encPrefix = `enc${attempt}_`;
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-v',
              'error',
              '-i',
              inputPath,
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              attempt === 0 ? '23' : '27',
              '-pix_fmt',
              'yuv420p',
              '-g',
              '48',
              '-keyint_min',
              '48',
              '-sc_threshold',
              '0',
              '-force_key_frames',
              'expr:gte(t,n_forced*2)',
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-f',
              'segment',
              '-segment_time',
              String(segTimeSec),
              '-reset_timestamps',
              '1',
              '-movflags',
              '+faststart',
              path.join(workDir, `${encPrefix}%03d.mp4`),
            ],
            { timeout: 240_000 }
          );
          segments = await readSegments(encPrefix);
          const maxSegSize = Math.max(0, ...segments.map((s) => s.size));
          if (segments.length > 0 && maxSegSize <= MAX_PART_BYTES && segments.every((s) => s.size > 0)) {
            break;
          }
          if (maxSegSize > MAX_PART_BYTES) {
            segTimeSec = Math.max(2, Math.floor((segTimeSec * 10_000_000) / maxSegSize));
          }
        }
      }
    } else {
      const audioPrefix = 'aud_';
      const audioArgs =
        outExt === 'mp3'
          ? ['-c:a', 'libmp3lame', '-b:a', '192k']
          : ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-i',
          inputPath,
          '-vn',
          ...audioArgs,
          '-f',
          'segment',
          '-segment_time',
          String(segTimeSec),
          '-reset_timestamps',
          '1',
          path.join(workDir, `${audioPrefix}%03d.${outExt}`),
        ],
        { timeout: 180_000 }
      );
      segments = await readSegments(audioPrefix);
    }

    if (segments.length === 0 || segments.some((s) => s.size <= 0 || s.size > MAX_PART_BYTES)) {
      res.status(502).json({ error: 'ፋይሉን ወደ <15 MB ክፍሎች መከፋፈል አልተቻለም።' });
      return;
    }

    if (!stage.telegramParts) stage.telegramParts = [];
    if (!stage.telegramPartBuffers) stage.telegramPartBuffers = new Map();

    let elapsed = 0;
    const partRecords: TelegramPartRecord[] = [];
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      const segBuf = await fs.promises.readFile(seg.path);
      const startSec = elapsed;
      const endSec = elapsed + Math.max(0.5, seg.durSec || totalDurSec / segments.length);
      elapsed = endSec;
      const partFilename = `${baseName}_${formatServerTimeForFile(startSec)}-${formatServerTimeForFile(endSec)}.${outExt}`;
      const partLabel = `${formatServerTimeLabel(startSec)} – ${formatServerTimeLabel(endSec)}`;

      const tgFileId = isTelegramConfigured()
        ? await uploadChunkToTelegram(segBuf, partFilename, outMime)
        : null;
      if (isTelegramConfigured() && !tgFileId) {
        res.status(502).json({ error: 'የተከፈለውን ክፍል ወደ Telegram ማስቀመጥ አልተቻለም።' });
        return;
      }

      stage.telegramFileIds.set(idx, tgFileId);
      if (!tgFileId) {
        stage.telegramPartBuffers.set(idx, segBuf);
      }
      partRecords.push({
        partIndex: idx,
        partLabel,
        partFilename,
        telegramFileId: tgFileId,
      });
    }

    stage.telegramParts = partRecords;
    if (stage.storageKey) {
      const stored = store.storedFiles.get(stage.storageKey);
      if (stored) {
        stored.telegramParts = partRecords.slice();
        stored.telegramFileIds = partRecords.map((p) => p.telegramFileId);
        stored.telegramPartBuffers = new Map(stage.telegramPartBuffers);
      }
    }
    for (const collection of [store.resources, store.materials]) {
      for (const row of collection.values()) {
        if (row.uploadId === uploadId || (stage.storageKey && row.storageKey === stage.storageKey)) {
          row.telegramParts = partRecords.slice();
          row.telegramFileIds = partRecords.map((p) => p.telegramFileId);
        }
      }
    }

    res.status(201).json({ ok: true, partsCount: partRecords.length });
  } catch (err) {
    console.error('Server ffmpeg segmentation failed:', err);
    res.status(502).json({ error: 'ፋይሉን በአገልጋዩ ላይ ወደ ትክክለኛ ክፍሎች መከፋፈል አልተቻለም።' });
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}));

app.post('/api/files/upload-chunk', requireAuth, uploadMiddleware.single('file'), asyncHandler(async (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && (body.forMessage || req.query.forMessage === '1'))) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const file = req.file;
  const uploadId = String(body.uploadId || '').trim();
  const chunkIndex = Number(body.chunkIndex);
  const totalChunks = Number(body.totalChunks);
  const fileSize = Number(body.fileSize);
  const requestedChunkSize = body.chunkSize != null && body.chunkSize !== '' ? Number(body.chunkSize) : UPLOAD_CHUNK_SIZE;
  const originalName = preserveFileName(body.originalName || body.originalFileName || file?.originalname);
  const mimeType = String(body.mimeType || file?.mimetype || mimeFor(originalName)).trim();

  const allowLargeTd = Boolean(
    body.allowLargeTeledrive === '1' ||
      body.allowLargeTeledrive === true ||
      req.query.fallback === 'portal' ||
      body.fallback === 'portal' ||
      body.storageMode === 'teledrive'
  );
  const validation = validateUpload(originalName, mimeType, fileSize, { allowLargeTeledrive: allowLargeTd });
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  if (
    !file ||
    !uploadId ||
    !/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) ||
    !Number.isInteger(chunkIndex) ||
    !Number.isInteger(totalChunks) ||
    !Number.isSafeInteger(fileSize) ||
    !Number.isInteger(requestedChunkSize) ||
    requestedChunkSize < 65_536 ||
    requestedChunkSize > UPLOAD_CHUNK_SIZE ||
    fileSize <= 0 ||
    totalChunks !== Math.ceil(fileSize / requestedChunkSize) ||
    chunkIndex < 0 ||
    chunkIndex >= totalChunks
  ) {
    res.status(400).json({ error: 'የፋይል ክፍሉ መረጃ ትክክል አይደለም።' });
    return;
  }
  const effectiveChunkSize = requestedChunkSize;
  if (file.buffer.length > effectiveChunkSize) {
    res.status(413).json({ error: 'Upload chunk exceeds negotiated chunk size limit.' });
    return;
  }
  const expectedChunkSize = Math.min(effectiveChunkSize, fileSize - chunkIndex * effectiveChunkSize);
  if (file.buffer.length !== expectedChunkSize) {
    res.status(400).json({ error: 'የፋይል ክፍሉ መጠን ከተጠበቀው ጋር አይዛመድም።' });
    return;
  }
  if (chunkIndex === 0) {
    const magicErr = verifyUploadMagicBytes(originalName, mimeType, file.buffer);
    if (magicErr) {
      res.status(400).json({ error: magicErr });
      return;
    }
  }

  let stage = store.uploads.get(uploadId);
  if (
    stage &&
    (stage.userId !== req.actor.id ||
      stage.fileSize !== fileSize ||
      stage.totalChunks !== totalChunks ||
      (stage.chunkSizeBytes || UPLOAD_CHUNK_SIZE) !== effectiveChunkSize ||
      stage.originalName !== originalName)
  ) {
    res.status(409).json({ error: 'ይህ የመጫኛ መለያ ከዚህ ፋይል ጋር አይዛመድም።' });
    return;
  }
  const forcePortalFallback = req.query.fallback === 'portal' || body.fallback === 'portal';
  const useTempDisk = (!getValidatedDriveScriptUrl() || forcePortalFallback) && fileSize > 16 * 1024 * 1024;
  if (!stage) {
    const tempFilePath = useTempDisk ? path.join(os.tmpdir(), `senbet-upload-${uploadId}.bin`) : null;
    stage = {
      uploadId,
      userId: req.actor.id,
      originalName,
      mimeType,
      fileSize,
      totalChunks,
      chunkSizeBytes: effectiveChunkSize,
      chunks: new Map(),
      googleDriveFileIds: new Map(),
      telegramFileIds: new Map(),
      ...(forcePortalFallback ? { providerId: 'PORTAL_KV', storageMode: 'kv_local', retentionPolicy: 'UNTIL_UPLOADER_DELETED' as const } : {}),
      tempFilePath,
      tempFileReadyPromise: tempFilePath ? fs.promises.writeFile(tempFilePath, Buffer.alloc(0)) : undefined,
      uploadedTempChunks: tempFilePath ? new Set<number>() : undefined,
      finalized: false,
      createdAt: Date.now(),
    };
    store.uploads.set(uploadId, stage);
  }
  if (stage.tempFilePath) {
    if (stage.tempFileReadyPromise) {
      await stage.tempFileReadyPromise;
    } else if (!fs.existsSync(stage.tempFilePath)) {
      stage.tempFileReadyPromise = fs.promises.writeFile(stage.tempFilePath, Buffer.alloc(0));
      await stage.tempFileReadyPromise;
    }
    const handle = await fs.promises.open(stage.tempFilePath, 'r+');
    try {
      await handle.write(file.buffer, 0, file.buffer.length, chunkIndex * effectiveChunkSize);
    } finally {
      await handle.close();
    }
    if (!stage.uploadedTempChunks) stage.uploadedTempChunks = new Set<number>();
    stage.uploadedTempChunks.add(chunkIndex);
  } else {
    stage.chunks.set(chunkIndex, file.buffer);
  }
  res.json({ ok: true, chunkIndex, fileId: `${uploadId}:${chunkIndex}`, driveId: forcePortalFallback ? 'PORTAL_KV' : 'D1', fallbackUsed: forcePortalFallback });
}));

app.post('/api/files/finalize', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && (req.body?.forMessage || req.query.forMessage === '1'))) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const uploadId = String(req.body?.uploadId || '').trim();
  const stage = store.uploads.get(uploadId);
  if (!stage) {
    res.status(404).json({ error: 'የመጫኛ ክፍለ ጊዜ አልተገኘም።' });
    return;
  }
  if (stage.userId !== req.actor.id) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }

  let fullBuffer: Buffer | null = null;
  if (stage.tempFilePath) {
    if (!stage.uploadedTempChunks || stage.uploadedTempChunks.size !== stage.totalChunks || !fs.existsSync(stage.tempFilePath)) {
      res.status(409).json({ error: 'ሁሉም የፋይል ክፍሎች ገና አልተጫኑም።' });
      return;
    }
    const head = Buffer.alloc(Math.min(1024, stage.fileSize));
    const handle = await fs.promises.open(stage.tempFilePath, 'r');
    try {
      await handle.read(head, 0, head.length, 0);
    } finally {
      await handle.close();
    }
    const magicErr = verifyUploadMagicBytes(stage.originalName, stage.mimeType, head);
    if (magicErr) {
      res.status(400).json({ error: magicErr });
      return;
    }
  } else {
    if (stage.chunks.size !== stage.totalChunks) {
      res.status(409).json({ error: 'ሁሉም የፋይል ክፍሎች ገና አልተጫኑም።' });
      return;
    }
    const ordered: Buffer[] = [];
    for (let i = 0; i < stage.totalChunks; i++) {
      const b = stage.chunks.get(i);
      if (!b) {
        res.status(409).json({ error: 'ሁሉም የፋይል ክፍሎች ገና አልተጫኑም።' });
        return;
      }
      ordered.push(b);
    }
    fullBuffer = ordered.length === 1 ? ordered[0] : Buffer.concat(ordered);
    const magicErr = verifyUploadMagicBytes(stage.originalName, stage.mimeType, fullBuffer);
    if (magicErr) {
      res.status(400).json({ error: magicErr });
      return;
    }
  }

  const forcePortalFallback = req.query.fallback === 'portal' || req.body?.fallback === 'portal' || stage.providerId === 'PORTAL_KV';
  const hasDrive = !forcePortalFallback && Boolean(getValidatedDriveScriptUrl());
  let googleDriveFileId: string | null = stage.googleDriveFileIds.get(0) || null;
  let immediateTelegramFileId: string | null = stage.telegramFileIds.get(0) || null;
  if (hasDrive && !googleDriveFileId && fullBuffer) {
    try {
      const driveUpload = await uploadOriginalFileToGoogleDrive(fullBuffer, stage.originalName, stage.mimeType, {
        skipTelegram: req.body?.storageMode === 'gdrive_temp' || Boolean(req.body?.skipTelegram),
      });
      if (driveUpload.fileId) {
        googleDriveFileId = driveUpload.fileId;
        stage.googleDriveFileIds.set(0, googleDriveFileId);
        stage.expectedDriveChunks = 1;
        attachGoogleDriveFileIdToRecords(stage.uploadId, 0, googleDriveFileId);
        setExpectedDriveChunksOnRecords(stage.uploadId, 1);
        if (driveUpload.telegramFileId) {
          immediateTelegramFileId = driveUpload.telegramFileId;
          stage.telegramMessageId = driveUpload.telegramMessageId ?? null;
          stage.telegramBackedUpAt = driveUpload.telegramBackedUpAt ?? now();
          stage.telegramParts = [{
            partIndex: 0,
            partLabel: stage.originalName,
            partFilename: stage.originalName,
            telegramFileId: driveUpload.telegramFileId,
          }];
          attachTelegramFileIdToRecords(stage.uploadId, 0, driveUpload.telegramFileId, {
            messageId: driveUpload.telegramMessageId,
            backedUpAt: driveUpload.telegramBackedUpAt,
          });
        }
      }
    } catch {
      googleDriveFileId = null;
    }
  }
  if (!googleDriveFileId) {
    stage.providerId = stage.providerId || 'PORTAL_KV';
    stage.storageMode = stage.storageMode || 'kv_local';
    stage.retentionPolicy = 'UNTIL_UPLOADER_DELETED';
  }

  stage.finalized = true;
  stage.backupStatus = stage.backupStatus || computeBackupStatus({
    googleDriveFileIds: googleDriveFileId ? [googleDriveFileId] : [],
    telegramFileIds: immediateTelegramFileId ? [immediateTelegramFileId] : [],
  }, getTelegramConfig());

  if (googleDriveFileId && !immediateTelegramFileId && req.body?.storageMode !== 'gdrive_temp' && !req.body?.skipTelegram) {
    void mirrorDriveFileToTelegramBackground({
      uploadId: stage.uploadId,
      googleDriveFileId,
      fileName: stage.originalName,
      mimeType: stage.mimeType,
    });
  }

  res.json({
    uploadId: stage.uploadId,
    originalFileName: stage.originalName,
    mimeType: stage.mimeType,
    fileSize: stage.fileSize,
    totalChunks: stage.totalChunks,
    driveId: 'D1',
    googleDriveFileId,
    telegramFileId: immediateTelegramFileId,
    telegramMessageId: stage.telegramMessageId ?? null,
    backupStatus: stage.backupStatus,
  });
}));

app.post('/api/files/upload', requireAuth, uploadMiddleware.single('file'), asyncHandler(async (req: AuthedRequest, res) => {
  const body = req.body || {};
  if (!canActorUpload(req.actor) && !(req.actor.status === 'ACTIVE' && (body.forMessage || req.query.forMessage === '1'))) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  let buffer: Buffer | null = req.file?.buffer || null;
  if (!buffer && typeof body.base64 === 'string') {
    buffer = Buffer.from(body.base64, 'base64');
  }
  if (!buffer || buffer.length === 0) {
    res.status(400).json({ error: 'ፋይል አልተሰጠም።' });
    return;
  }

  const originalName = preserveFileName(body.originalName || body.originalFileName || req.file?.originalname);
  const mimeType = String(body.mimeType || req.file?.mimetype || mimeFor(originalName)).trim();
  const validation = validateUpload(originalName, mimeType, buffer.length);
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  if (buffer.length > UPLOAD_CHUNK_SIZE) {
    res.status(413).json({ error: 'Files larger than 18 MiB must be uploaded in chunks.' });
    return;
  }
  const magicErr = verifyUploadMagicBytes(originalName, mimeType, buffer);
  if (magicErr) {
    res.status(400).json({ error: magicErr });
    return;
  }

  const uploadId = String(body.uploadId || crypto.randomUUID());
  const forcePortalFallback = req.query.fallback === 'portal' || body.fallback === 'portal';
  const hasDrive = !forcePortalFallback && Boolean(getValidatedDriveScriptUrl());
  let driveFileId: string | null = null;
  let immediateTelegramFileId: string | null = null;
  let immediateTelegramMessageId: number | null = null;
  let immediateTelegramBackedAt: string | null = null;
  if (hasDrive) {
    try {
      const driveUpload = await uploadOriginalFileToGoogleDrive(buffer, originalName, mimeType, {
        deptId: body.deptId ? String(body.deptId) : undefined,
        grade: body.grade != null ? String(body.grade) : undefined,
        skipTelegram: body.storageMode === 'gdrive_temp' || Boolean(body.skipTelegram),
      });
      if (driveUpload.fileId) {
        driveFileId = driveUpload.fileId;
        immediateTelegramFileId = driveUpload.telegramFileId || null;
        immediateTelegramMessageId = driveUpload.telegramMessageId ?? null;
        immediateTelegramBackedAt = driveUpload.telegramBackedUpAt ?? (immediateTelegramFileId ? now() : null);
      }
    } catch {
      driveFileId = null;
    }
  }

  const tgCfg = getTelegramConfig();
  const backupStatus = computeBackupStatus({
    googleDriveFileIds: driveFileId ? [driveFileId] : [],
    telegramFileIds: immediateTelegramFileId ? [immediateTelegramFileId] : [],
  }, tgCfg);

  const stage: UploadStage = {
    uploadId,
    userId: req.actor.id,
    originalName,
    mimeType,
    fileSize: buffer.length,
    totalChunks: 1,
    chunks: new Map([[0, buffer]]),
    googleDriveFileIds: new Map([[0, driveFileId]]),
    expectedDriveChunks: driveFileId ? 1 : undefined,
    telegramFileIds: new Map([[0, immediateTelegramFileId]]),
    telegramMessageId: immediateTelegramMessageId,
    telegramBackedUpAt: immediateTelegramBackedAt,
    ...(!driveFileId ? { providerId: 'PORTAL_KV', storageMode: 'kv_local', retentionPolicy: 'UNTIL_UPLOADER_DELETED' as const } : {}),
    backupStatus,
    telegramParts: immediateTelegramFileId
      ? [{ partIndex: 0, partLabel: originalName, partFilename: originalName, telegramFileId: immediateTelegramFileId }]
      : undefined,
    finalized: true,
    createdAt: Date.now(),
  };
  store.uploads.set(uploadId, stage);

  if (driveFileId && !immediateTelegramFileId && body.storageMode !== 'gdrive_temp' && !body.skipTelegram) {
    void mirrorDriveFileToTelegramBackground({
      uploadId,
      googleDriveFileId: driveFileId,
      fileName: originalName,
      mimeType,
    });
  }

  res.status(201).json({
    ok: true,
    uploadId,
    originalFileName: originalName,
    mimeType,
    fileSize: buffer.length,
    totalChunks: 1,
    fileId: `${uploadId}:0`,
    driveId: driveFileId ? 'D1' : 'PORTAL_KV',
    providerId: driveFileId ? 'DRIVE' : 'PORTAL_KV',
    googleDriveFileId: driveFileId,
    telegramFileId: immediateTelegramFileId,
    telegramMessageId: immediateTelegramMessageId,
    backupStatus,
    fallbackUsed: !driveFileId && (forcePortalFallback || Boolean(getValidatedDriveScriptUrl())),
  });
}));

// Admin migration status
app.get('/api/admin/tidb-migration', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የዋና ሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  res.json({ database: 'In-Memory Store', migration: 'None', complete: true, processedCount: 0 });
});

app.post('/api/admin/tidb-migration', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የዋና ሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  res.json({ database: 'In-Memory Store', migration: 'None', complete: true, processedCount: 0 });
});

// Departments, Sub-Departments & Per-Dept Permissions
app.get('/api/departments', requireAuth, (_req, res) => {
  const rows = Array.from(store.departments.values()).sort((x, y) =>
    String(x.createdAt).localeCompare(String(y.createdAt))
  );
  const permissions: Record<string, any> = {};
  for (const d of rows) {
    permissions[d.id] = getDeptPermission(d.id);
  }
  res.json({
    departments: rows.map((d) => ({ ...d, allowsMedia: Boolean(d.allowsMedia), permissions: permissions[d.id] })),
    permissions,
    subDepartments: Array.from(store.subDepartments.values()),
  });
});

app.post('/api/departments', requireAuth, (req: AuthedRequest, res) => {
  if (!['admin', 'head', 'deputy'].includes(req.actor.role)) {
    res.status(403).json({ error: 'አዲስ የስራ ክፍል ለመፍጠር የሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  if (!label) {
    res.status(400).json({ error: 'እባክዎ የአዲሱን የስራ ክፍል ስም ያስገቡ።' });
    return;
  }
  const existing = Array.from(store.departments.values()).find((d) => d.label.toLowerCase() === label.toLowerCase());
  if (existing) {
    res.json({ department: { ...existing, allowsMedia: Boolean(existing.allowsMedia), permissions: getDeptPermission(existing.id) } });
    return;
  }
  const d = {
    id: `dept_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 4)}`,
    label,
    description: String(req.body?.description || '').trim(),
    allowsMedia: req.body?.allowsMedia !== undefined ? Boolean(req.body.allowsMedia) : true,
    createdAt: now(),
  };
  store.departments.set(d.id, d);
  const p = {
    ...defaultDeptPermission(d.id),
    allowVideo: Boolean(d.allowsMedia),
    allowAudio: Boolean(d.allowsMedia),
  };
  store.deptPermissions.set(d.id, p);
  recordAuditLog(req.actor, 'DEPT_CREATE', 'department', d.id, label);
  res.status(201).json({ department: { ...d, permissions: p } });
});

app.get('/api/sub-departments', requireAuth, (_req, res) => {
  res.json({ subDepartments: Array.from(store.subDepartments.values()) });
});

app.post('/api/sub-departments', requireAuth, (req: AuthedRequest, res) => {
  if (!ADMIN_STAFF_ROLES.includes(req.actor.role) && req.actor.role !== 'dept_head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const parentDeptId = req.actor.role === 'dept_head' ? req.actor.department : String(body.parentDeptId || '');
  const name = String(body.name || '').trim();
  if (!parentDeptId || !name) {
    res.status(400).json({ error: 'ዋና ክፍል እና የንዑስ ክፍል ስም ያስገቡ።' });
    return;
  }
  const sub = {
    id: `sub_${crypto.randomUUID().slice(0, 8)}`,
    parentDeptId,
    name,
    description: String(body.description || '').trim(),
    leaderUserId: body.leaderUserId ? Number(body.leaderUserId) : null,
    createdAt: now(),
  };
  store.subDepartments.set(sub.id, sub);
  recordAuditLog(req.actor, 'SUBDEPT_CREATE', 'sub_department', sub.id, `${parentDeptId}: ${name}`);
  res.status(201).json({ subDepartment: sub });
});

app.delete('/api/sub-departments/:id', requireAuth, (req: AuthedRequest, res) => {
  if (!ADMIN_STAFF_ROLES.includes(req.actor.role) && req.actor.role !== 'dept_head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  store.subDepartments.delete(String(req.params.id));
  res.json({ ok: true });
});

app.get('/api/dept-permissions/:deptId', requireAuth, (req: AuthedRequest, res) => {
  res.json({ permission: getDeptPermission(String(req.params.deptId)) });
});

function handleUpdateDeptPermissions(req: AuthedRequest, res: Response) {
  if (!['admin', 'head', 'deputy'].includes(req.actor.role)) {
    res.status(403).json({ error: 'የክፍል ፈቃዶችን መቀየር የሚችለው ዋና ሀላፊ ወይም ምክትል ሀላፊ ብቻ ነው።' });
    return;
  }
  const deptId = String(req.params.deptId);
  const body = req.body || {};
  const current = getDeptPermission(deptId);
  const next = {
    ...current,
    deptId,
    allowPdf: body.allowPdf !== undefined ? Boolean(body.allowPdf) : current.allowPdf,
    allowExcel: body.allowExcel !== undefined ? Boolean(body.allowExcel) : current.allowExcel,
    allowDoc: body.allowDoc !== undefined ? Boolean(body.allowDoc) : current.allowDoc,
    allowPpt: body.allowPpt !== undefined ? Boolean(body.allowPpt) : current.allowPpt,
    allowVideo: body.allowVideo !== undefined ? Boolean(body.allowVideo) : current.allowVideo,
    allowAudio: body.allowAudio !== undefined ? Boolean(body.allowAudio) : current.allowAudio,
    allowTelegram: body.allowTelegram !== undefined ? Boolean(body.allowTelegram) : current.allowTelegram,
    allowGdriveTemp: body.allowGdriveTemp !== undefined ? Boolean(body.allowGdriveTemp) : current.allowGdriveTemp,
    updatedAt: now(),
  };
  store.deptPermissions.set(deptId, next);
  const dept = store.departments.get(deptId);
  if (dept) {
    dept.allowsMedia = Boolean(next.allowVideo || next.allowAudio);
    store.departments.set(deptId, dept);
  }
  recordAuditLog(req.actor, 'DEPT_PERM_UPDATE', 'dept_permissions', deptId, next);
  res.json({ permission: next });
}
app.put('/api/dept-permissions/:deptId', requireAuth, handleUpdateDeptPermissions);
app.patch('/api/dept-permissions/:deptId', requireAuth, handleUpdateDeptPermissions);

// Registration Vetting Queue & Registrar Assignment
app.get('/api/registrations', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const isRegistrarAccess = hasActorPerm(actor, 'accounts') || (actor.role === 'dept_head' && actor.department === 'member_admin');
  let rows = Array.from(store.registrationRequests.values()).sort(sortNewest);
  if (!isRegistrarAccess) {
    rows = rows.filter((r) => Number(r.assignedRegistrarId) === Number(actor.id));
  }
  const users = Array.from(store.users.values());
  const enriched = rows.map((r) => ({
    ...r,
    assignedRegistrarName: users.find((u) => Number(u.id) === Number(r.assignedRegistrarId))?.fullName || null,
  }));
  res.json({ registrations: enriched });
});

app.patch('/api/registrations/:id/assign', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  if (!hasActorPerm(actor, 'accounts') && !(actor.role === 'dept_head' && actor.department === 'member_admin')) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const reqRow = store.registrationRequests.get(Number(req.params.id));
  if (!reqRow) {
    res.status(404).json({ error: 'የምዝገባ ጥያቄው አልተገኘም።' });
    return;
  }
  reqRow.assignedRegistrarId = req.body?.registrarId ? Number(req.body.registrarId) : null;
  reqRow.updatedAt = now();
  store.registrationRequests.set(reqRow.id, reqRow);
  recordAuditLog(actor, 'REGISTRATION_ASSIGN', 'registration_request', reqRow.id, `Assigned to user ${reqRow.assignedRegistrarId}`);
  res.json({ request: reqRow });
});

app.post('/api/registrations/:id/approve', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const reqRow = store.registrationRequests.get(Number(req.params.id));
  if (!reqRow) {
    res.status(404).json({ error: 'የምዝገባ ጥያቄው አልተገኘም።' });
    return;
  }
  const isAuthorized =
    hasActorPerm(actor, 'accounts') ||
    (actor.role === 'dept_head' && actor.department === 'member_admin') ||
    Number(reqRow.assignedRegistrarId) === Number(actor.id);
  if (!isAuthorized) {
    res.status(403).json({ error: 'ይህን ምዝገባ ለማጽደቅ ፈቃድ የለዎትም።' });
    return;
  }
  if (String(reqRow.fullName || '').split(/\s+/).filter(Boolean).length < 3) {
    res.status(400).json({ error: 'ሙሉ ስም እስከ አያት (3 ስሞች) አልተሟላም።' });
    return;
  }
  const body = req.body || {};
  const finalGrade = body.assignedGrade ? Number(body.assignedGrade) : reqRow.calculatedGrade;
  const student = store.users.get(Number(reqRow.userId));
  if (student) {
    student.status = 'ACTIVE';
    student.assignedGrade = finalGrade;
    store.users.set(student.id, student);
  }
  reqRow.status = 'APPROVED';
  reqRow.calculatedGrade = finalGrade;
  reqRow.division = division(finalGrade);
  reqRow.verifiedFullName = Boolean(body.verifiedFullName ?? true);
  reqRow.verifiedGrade = Boolean(body.verifiedGrade ?? true);
  reqRow.verifiedEmail = Boolean(body.verifiedEmail ?? true);
  reqRow.notes = String(body.notes || '').trim();
  reqRow.updatedAt = now();
  store.registrationRequests.set(reqRow.id, reqRow);
  recordAuditLog(actor, 'REGISTRATION_APPROVE', 'registration_request', reqRow.id, `${reqRow.fullName} -> Grade ${finalGrade}`);
  res.json({ ok: true, request: reqRow });
});

app.post('/api/registrations/:id/reject', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const reqRow = store.registrationRequests.get(Number(req.params.id));
  if (!reqRow) {
    res.status(404).json({ error: 'የምዝገባ ጥያቄው አልተገኘም።' });
    return;
  }
  const isAuthorized =
    hasActorPerm(actor, 'accounts') ||
    (actor.role === 'dept_head' && actor.department === 'member_admin') ||
    Number(reqRow.assignedRegistrarId) === Number(actor.id);
  if (!isAuthorized) {
    res.status(403).json({ error: 'ይህን ምዝገባ ለመሰረዝ ፈቃድ የለዎትም።' });
    return;
  }
  store.users.delete(Number(reqRow.userId));
  reqRow.status = 'REJECTED';
  reqRow.notes = String(req.body?.notes || '').trim();
  reqRow.updatedAt = now();
  store.registrationRequests.set(reqRow.id, reqRow);
  recordAuditLog(actor, 'REGISTRATION_REJECT', 'registration_request', reqRow.id, `${reqRow.fullName}: ${reqRow.notes}`);
  res.json({ ok: true, request: reqRow });
});

// Teacher Assignments & Student Transfers
app.get('/api/teacher-assignments', requireAuth, (_req, res) => {
  const rows = Array.from(store.teacherAssignments.values()).sort(sortNewest);
  const users = Array.from(store.users.values());
  res.json({
    assignments: rows.map((r) => ({
      ...r,
      teacherName: users.find((u) => Number(u.id) === Number(r.teacherId))?.fullName || '',
    })),
  });
});

app.post('/api/teacher-assignments', requireAuth, (req: AuthedRequest, res) => {
  if (!hasActorPerm(req.actor, 'accounts')) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const teacherId = Number(body.teacherId);
  const grade = Number(body.grade);
  const subject = String(body.subject || '').trim();
  if (!teacherId || !grade || !subject) {
    res.status(400).json({ error: 'መምህር፣ ክፍል እና የትምህርት ዓይነት ያስገቡ።' });
    return;
  }
  const teacher = store.users.get(teacherId);
  if (!teacher || teacher.role !== 'teacher') {
    res.status(404).json({ error: 'መምህሩ አልተገኘም።' });
    return;
  }
  const id = nextId('teacher_assignments');
  const row = {
    id,
    teacherId,
    grade,
    subject,
    term: String(body.term || '2018 ዓ.ም').trim(),
    division: division(grade),
    assignedBy: req.actor.id,
    createdAt: now(),
  };
  store.teacherAssignments.set(id, row);
  teacher.assignedGrade = grade;
  teacher.subject = subject;
  store.users.set(teacher.id, teacher);
  recordAuditLog(req.actor, 'TEACHER_ASSIGN', 'teacher_assignment', id, `${teacher.fullName} -> ${grade}ኛ ክፍል (${subject})`);
  res.status(201).json({ assignment: { ...row, teacherName: teacher.fullName } });
});

app.delete('/api/teacher-assignments/:id', requireAuth, (req: AuthedRequest, res) => {
  if (!hasActorPerm(req.actor, 'accounts')) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  store.teacherAssignments.delete(Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/student-transfers', requireAuth, (_req, res) => {
  const rows = Array.from(store.studentTransfers.values()).sort(sortNewest);
  const users = Array.from(store.users.values());
  res.json({
    transfers: rows.map((r) => ({
      ...r,
      studentName: users.find((u) => Number(u.id) === Number(r.studentId))?.fullName || '',
      transferredByName: users.find((u) => Number(u.id) === Number(r.transferredBy))?.fullName || '',
    })),
  });
});

app.post('/api/student-transfers', requireAuth, (req: AuthedRequest, res) => {
  if (!hasActorPerm(req.actor, 'accounts') && req.actor.role !== 'dept_head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const studentId = Number(body.studentId);
  const toGrade = Number(body.toGrade);
  if (!studentId || toGrade < 1 || toGrade > 12) {
    res.status(400).json({ error: 'ትክክለኛ ተማሪና አዲስ ክፍል (1-12) ይምረጡ።' });
    return;
  }
  const student = store.users.get(studentId);
  if (!student || student.role !== 'student') {
    res.status(404).json({ error: 'ተማሪው አልተገኘም።' });
    return;
  }
  const fromGrade = Number(student.assignedGrade || 1);
  const id = nextId('student_transfers');
  const row = {
    id,
    studentId,
    fromGrade,
    toGrade,
    reason: String(body.reason || 'ዓመታዊ ዝውውር').trim(),
    transferredBy: req.actor.id,
    createdAt: now(),
  };
  store.studentTransfers.set(id, row);
  student.assignedGrade = toGrade;
  store.users.set(student.id, student);
  recordAuditLog(req.actor, 'STUDENT_TRANSFER', 'student_transfer', id, `${student.fullName}: ${fromGrade}ኛ -> ${toGrade}ኛ`);
  res.status(201).json({ transfer: { ...row, studentName: student.fullName, transferredByName: req.actor.fullName } });
});

// Admin stats
app.get('/api/admin/stats', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  if (!hasActorPerm(req.actor, 'stats')) {
    res.status(403).json({ error: 'የአስተዳደር ስታቲስቲክስን ለማየት ፈቃድ ያስፈልጋል።' });
    return;
  }
  await syncDeletedDriveRecords();
  const users = Array.from(store.users.values());
  const resources = Array.from(store.resources.values());
  const reports = Array.from(store.reports.values());
  const atts = Array.from(store.attendance.values());
  const students = users.filter((u) => u.role === 'student' && u.status !== 'PENDING');

  const studentsPerGrade = Array.from({ length: 12 }, (_, i) => {
    const g = i + 1;
    return {
      grade: g,
      label: `${g}ኛ ክፍል`,
      division: division(g),
      count: students.filter((s) => s.assignedGrade === g).length,
    };
  });

  const divisionTotals = (
    [
      ['wetani', 'ወጣኒ (1ኛ - 4ኛ)'],
      ['maekelawi', 'ማእከላዊ (5ኛ - 6ኛ)'],
      ['wetat', 'ወጣት (7ኛ - 12ኛ)'],
    ] as const
  ).map(([d, label]) => ({
    division: d,
    label,
    count: studentsPerGrade.filter((x) => x.division === d).reduce((n, x) => n + x.count, 0),
  }));

  const dates = [...new Set(atts.map((x) => x.date))].sort().slice(-30);
  const attendanceTrends = dates.map((date) => {
    const rows = atts.filter((x) => x.date === date);
    const present = rows.filter((x) => x.status === 'present').length;
    const absent = rows.filter((x) => x.status === 'absent').length;
    const late = rows.filter((x) => x.status === 'late').length;
    const excused = rows.filter((x) => x.status === 'excused').length;
    const total = rows.length;
    return { date, present, absent, late, excused, total, rate: total ? Math.round(((present + late) / total) * 100) : 0 };
  });

  const total = atts.length;
  const attended = atts.filter((x) => ['present', 'late'].includes(x.status)).length;
  res.json({
    summary: {
      totalStudents: students.length,
      totalTeachers: users.filter((x) => isTeacherRole(x.role)).length,
      totalDeptMembers: users.filter((x) => ['dept_head', 'dept_member'].includes(x.role)).length,
      attendanceRate: total ? Math.round((attended / total) * 100) : 0,
      pendingReports: reports.filter((x) => x.status === 'pending').length,
      totalResources: resources.length,
    },
    studentsPerGrade,
    divisionTotals,
    attendanceTrends,
  });
}));

// Users & Delegated Permissions
function handleUpdateUserPermissions(req: AuthedRequest, res: Response) {
  const actor = req.actor;
  const targetId = Number(req.params.id);
  const target = store.users.get(targetId);
  if (!target) {
    res.status(404).json({ error: 'ተጠቃሚው አልተገኘም።' });
    return;
  }
  const requested = sanitizeDelegatedPermissions(req.body?.delegatedPermissions ?? req.body?.permissions);
  if (ADMIN_STAFF_ROLES.includes(actor.role)) {
    if (target.role !== 'dept_head' && target.role !== 'dept_member') {
      res.status(400).json({ error: 'የውክልና ፈቃድ መስጠት የሚቻለው ለየክፍል ሀላፊ (ተመዳቢ) ወይም የክፍል አባል ብቻ ነው።' });
      return;
    }
    if (target.role === 'dept_member') {
      const headAllowed = new Set<string>();
      for (const h of store.users.values()) {
        if (h.role === 'dept_head' && h.status !== 'DISABLED' && h.department === target.department) {
          for (const p of sanitizeDelegatedPermissions(h.delegatedPermissions)) headAllowed.add(p);
        }
      }
      if (requested.some((p) => !headAllowed.has(p))) {
        res.status(400).json({ error: 'ለክፍል አባል የሚሰጥ ፈቃድ መጀመሪያ ለክፍሉ ሀላፊ (ተመዳቢ) መሰጠት አለበት።' });
        return;
      }
    }
    target.delegatedPermissions = requested;
    store.users.set(targetId, target);
    if (target.role === 'dept_head' && target.department) {
      reconcileDeptMemberPermissionsServer(target.department);
    }
    recordAuditLog(actor, 'USER_DELEGATED_PERMS_UPDATE', 'user', targetId, `${target.fullName} (${target.role}): [${requested.join(', ')}]`);
    res.json({ user: safeUser(target), delegatedPermissions: computeEffectiveDelegatedPermissions(target) });
    return;
  }

  if (actor.role === 'dept_head') {
    if (!actor.department || target.department !== actor.department || target.role !== 'dept_member') {
      res.status(403).json({ error: 'ፈቃድ ማስተላለፍ የሚችሉት በራስዎ የስራ ክፍል ላሉ የክፍል አባላት ብቻ ነው።' });
      return;
    }
    const actorAllowed = new Set(computeEffectiveDelegatedPermissions(actor));
    if (requested.some((p) => !actorAllowed.has(p))) {
      res.status(403).json({ error: 'ለእርስዎ ያልተሰጠዎትን ፈቃድ ለክፍል አባል መስጠት አይችሉም።' });
      return;
    }
    target.delegatedPermissions = requested;
    store.users.set(targetId, target);
    recordAuditLog(actor, 'USER_DELEGATED_PERMS_UPDATE', 'user', targetId, `DeptHead ${actor.fullName} -> ${target.fullName}: [${requested.join(', ')}]`);
    res.json({ user: safeUser(target), delegatedPermissions: computeEffectiveDelegatedPermissions(target) });
    return;
  }
  res.status(403).json({ error: 'የውክልና ፈቃድ የመቀየር ፈቃድ የለዎትም።' });
}

app.put('/api/users/:id/permissions', requireAuth, handleUpdateUserPermissions);
app.patch('/api/users/:id/permissions', requireAuth, handleUpdateUserPermissions);

app.get('/api/users', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  touchUserPresenceServer(actor, false);
  const users = Array.from(store.users.values());
  const actorPerms = computeEffectiveDelegatedPermissions(actor);
  const deptFilter = String(req.query.department || '').trim().toLowerCase();
  const roleFilter = String(req.query.role || '').trim();
  if (hasActorPerm(actor, 'accounts')) {
    let list = users;
    if (deptFilter && deptFilter !== 'all') {
      list = list.filter((u) => {
        const d = normalizeRbacDepartment(u.department, u.role);
        return d === deptFilter || String(u.department || '').toLowerCase() === deptFilter;
      });
    }
    if (roleFilter && roleFilter !== 'all') {
      list = list.filter((u) => u.role === roleFilter);
    }
    res.json({
      users: list
        .sort((x, y) => String(x.role).localeCompare(String(y.role)) || (x.assignedGrade || 0) - (y.assignedGrade || 0) || y.id - x.id)
        .map(safeUser),
    });
    return;
  }
  if (isTeacherRole(actor.role)) {
    const teacherClassId = getUserClassId(actor);
    const allowAllForMemberAdmin = hasMemberAdminAttendanceAccess(actor);
    res.json({
      users: allowAllForMemberAdmin
        ? users
            .filter((u) => u.role === 'student' && isUserActive(u) && u.status !== 'PENDING')
            .sort(sortName)
            .map(safeUser)
        : teacherClassId
        ? users
            .filter((u) => u.role === 'student' && isUserActive(u) && u.status !== 'PENDING' && getUserClassId(u) === teacherClassId)
            .sort(sortName)
            .map(safeUser)
        : [],
    });
    return;
  }
  if (actor.role === 'dept_head') {
    if (actor.department === 'member_admin') {
      res.json({ users: users.slice().sort(sortName).map(safeUser) });
      return;
    }
    const allowMemberAdminStudents = hasMemberAdminAttendanceAccess(actor);
    res.json({
      users: users
        .filter((u) => {
          if (actor.department && u.department === actor.department && ['dept_head', 'dept_member'].includes(u.role)) return true;
          if ((actorPerms.includes('exams') || allowMemberAdminStudents) && u.role === 'student' && isUserActive(u) && u.status !== 'PENDING') return true;
          return false;
        })
        .sort((x, y) => String(x.role).localeCompare(String(y.role)) || sortName(x, y))
        .map(safeUser),
    });
    return;
  }
  if (actorPerms.includes('exams') || hasMemberAdminAttendanceAccess(actor)) {
    res.json({
      users: users.filter((u) => u.role === 'student' && isUserActive(u) && u.status !== 'PENDING').sort(sortName).map(safeUser),
    });
    return;
  }
  res.status(403).json({ error: 'ይህን መረጃ ለማየት ፈቃድ የለዎትም።' });
});

app.post('/api/users', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!body.username || !body.password || !body.fullName) {
    res.status(400).json({ error: 'ሙሉ ስም፣ የመግቢያ ስም እና የይለፍ ቃል ያስፈልጋሉ።' });
    return;
  }
  const users = Array.from(store.users.values());
  const username = String(body.username).trim();
  const email = body.email ? String(body.email).trim().toLowerCase() : null;
  if (users.some((u) => u.username === username)) {
    res.status(409).json({ error: 'ይህ የመግቢያ ስም (Username) አስቀድሞ አለ።' });
    return;
  }
  if (email && users.some((u) => u.email && String(u.email).toLowerCase() === email)) {
    res.status(409).json({ error: 'ይህ ኢሜይል አድራሻ አስቀድሞ አለ።' });
    return;
  }

  let role: string;
  let dept: string | null = body.department || null;
  let classNorm = normalizeClassFields(body.assigned_class_id, body.assignedGrade);
  let grade = classNorm.assignedGrade;
  let assignedClassId = classNorm.assigned_class_id;
  let delegatedPermissions: string[] = [];
  const actorPerms = computeEffectiveDelegatedPermissions(actor);

  if (ADMIN_STAFF_ROLES.includes(actor.role)) {
    if (!ALL_ROLES.includes(body.role)) {
      res.status(400).json({ error: 'ትክክለኛ የስራ ድርሻ (Role) ይምረጡ።' });
      return;
    }
    if (body.role === 'head' && actor.role !== 'head') {
      res.status(403).json({ error: 'ዋና ሀላፊ መፍጠር የሚችለው ዋና ሀላፊ ብቻ ነው።' });
      return;
    }
    role = body.role;
    if (isAdminRole(role)) {
      dept = 'all';
    } else if (role === 'timihirt_teacher') {
      dept = 'timihirt';
    } else if (role === 'mezmur_teacher') {
      dept = 'mezmur';
    } else if (role === 'teacher') {
      dept = normalizeRbacDepartment(body.department, role);
    }
    if (role === 'student' && !grade && body.age) {
      grade = gradeByAge(Number(body.age));
      assignedClassId = String(grade);
    }
    if (role === 'dept_head' && body.delegatedPermissions !== undefined) {
      delegatedPermissions = sanitizeDelegatedPermissions(body.delegatedPermissions);
    }
  } else if (actorPerms.includes('accounts') && body.role && body.role !== 'dept_member') {
    if (!['student', 'teacher', 'timihirt_teacher', 'mezmur_teacher', 'accountant'].includes(body.role)) {
      res.status(403).json({ error: 'የአስተዳደር ወይም የክፍል ሀላፊ መለያ መፍጠር የሚችለው አስተዳደር ብቻ ነው።' });
      return;
    }
    role = body.role;
    if (role === 'student' && !grade && body.age) {
      grade = gradeByAge(Number(body.age));
      assignedClassId = String(grade);
    }
    dept = isTeacherRole(role) ? normalizeRbacDepartment(body.department, role) : null;
  } else if (actor.role === 'dept_head' && actor.department) {
    role = 'dept_member';
    dept = actor.department;
    grade = null;
    assignedClassId = null;
    if (body.delegatedPermissions !== undefined) {
      const reqPerms = sanitizeDelegatedPermissions(body.delegatedPermissions);
      if (reqPerms.some((p) => !actorPerms.includes(p))) {
        res.status(403).json({ error: 'ለእርስዎ ያልተሰጠዎትን ፈቃድ ለክፍል አባል መስጠት አይችሉም።' });
        return;
      }
      delegatedPermissions = reqPerms;
    }
  } else if (actorPerms.includes('accounts') && body.role === 'dept_member') {
    role = 'dept_member';
    dept = body.department || actor.department || null;
    grade = null;
    assignedClassId = null;
  } else {
    res.status(403).json({ error: 'አዲስ አባል ወይም መምህር ለመመዝገብ ፈቃድ የለዎትም።' });
    return;
  }

  const salt = crypto.randomBytes(16);
  const peppered = Boolean(process.env.PASSWORD_PEPPER);
  const id = nextId('users');
  let newProfileImage: string | null = null;
  if (body.profileImage !== undefined) {
    const imgCheck = sanitizeProfileImage(body.profileImage);
    if (!imgCheck.ok) {
      res.status(400).json({ error: imgCheck.error });
      return;
    }
    newProfileImage = imgCheck.value;
  }
  const activeFlag = body.is_active !== undefined ? Boolean(body.is_active) : (body.status || 'ACTIVE') !== 'DISABLED';
  const resolvedStatus = activeFlag ? (body.status === 'PENDING' ? 'PENDING' : 'ACTIVE') : 'DISABLED';
  const u = {
    id,
    username,
    email,
    passwordHash: await hashPassword(String(body.password), salt, peppered),
    passwordSalt: Array.from(salt),
    peppered,
    fullName: String(body.fullName).trim(),
    role,
    status: resolvedStatus,
    is_active: activeFlag,
    mustChangePassword: Boolean(body.mustChangePassword),
    tokenVersion: 1,
    age: body.age ? Number(body.age) : null,
    educationLevel: body.educationLevel ? String(body.educationLevel).trim() : null,
    assignedGrade: grade,
    assigned_class_id: assignedClassId,
    department: dept,
    subDeptId: body.subDeptId || null,
    subject: isTeacherRole(role) && body.subject ? String(body.subject).trim() : null,
    phone: body.phone ? String(body.phone).trim() : null,
    delegatedPermissions,
    member_admin_attendance_access: ADMIN_STAFF_ROLES.includes(actor.role)
      ? Boolean(body.member_admin_attendance_access)
      : false,
    profileImage: newProfileImage,
    createdAt: now(),
  };
  store.users.set(id, u);
  recordAuditLog(actor, 'USER_CREATE', 'user', id, `${u.fullName} (${u.role}, dept=${u.department || 'none'}, class=${u.assigned_class_id || 'none'})`);
  res.status(201).json({ user: safeUser(u) });
}));

app.patch('/api/users/:id', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const actor = req.actor;
  const targetId = Number(req.params.id);
  const u = store.users.get(targetId);
  if (!u) {
    res.status(404).json({ error: 'ተጠቃሚው አልተገኘም።' });
    return;
  }
  const isAdminActor = ADMIN_STAFF_ROLES.includes(actor.role);
  const isDelegatedAccountsActor = !isAdminActor && hasActorPerm(actor, 'accounts');
  if (!isAdminActor && !isDelegatedAccountsActor && actor.id !== targetId) {
    res.status(403).json({ error: 'የሌላ ተጠቃሚ መረጃ ለማስተካከል ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const users = Array.from(store.users.values());
  if (body.username && body.username.trim() !== u.username && users.some((x) => x.id !== targetId && x.username === String(body.username).trim())) {
    res.status(409).json({ error: 'ይህ የመግቢያ ስም (Username) በሌላ ሰው ተይዟል።' });
    return;
  }
  const prevRole = u.role;
  const prevDept = u.department;
  const prevActive = isUserActive(u);

  if (isAdminActor) {
    if (body.role !== undefined && !ALL_ROLES.includes(body.role)) {
      res.status(400).json({ error: 'ትክክለኛ የስራ ድርሻ (Role) ይምረጡ።' });
      return;
    }
    if (body.role === 'head' && actor.role !== 'head') {
      res.status(403).json({ error: 'ዋና ሀላፊ ማድረግ የሚችለው ዋና ሀላፊ ብቻ ነው።' });
      return;
    }
    for (const k of ['fullName', 'username', 'email', 'age', 'educationLevel', 'assignedGrade', 'department', 'subDeptId', 'role', 'status', 'phone']) {
      if (body[k] !== undefined) {
        if (['age', 'assignedGrade'].includes(k)) {
          u[k] = body[k] === '' || body[k] === null ? null : Number(body[k]);
        } else if (k === 'email') {
          u[k] = body[k] ? String(body[k]).trim().toLowerCase() : null;
        } else {
          u[k] = body[k] ? String(body[k]).trim() : null;
        }
      }
    }
    if (body.assigned_class_id !== undefined || body.assignedGrade !== undefined) {
      const cls = normalizeClassFields(
        body.assigned_class_id !== undefined ? body.assigned_class_id : u.assigned_class_id,
        body.assignedGrade !== undefined ? body.assignedGrade : u.assignedGrade
      );
      u.assigned_class_id = cls.assigned_class_id;
      u.assignedGrade = cls.assignedGrade;
    }
    if (isAdminRole(u.role)) {
      u.department = 'all';
    } else if (u.role === 'timihirt_teacher') {
      u.department = 'timihirt';
    } else if (u.role === 'mezmur_teacher') {
      u.department = 'mezmur';
    } else if (u.role === 'teacher') {
      u.department = normalizeRbacDepartment(u.department, u.role);
    }
    if (body.is_active !== undefined) {
      u.is_active = Boolean(body.is_active);
      u.status = u.is_active ? (u.status === 'PENDING' ? 'PENDING' : 'ACTIVE') : 'DISABLED';
    } else if (body.status !== undefined) {
      u.is_active = body.status !== 'DISABLED';
    }
    if (body.mustChangePassword !== undefined) u.mustChangePassword = Boolean(body.mustChangePassword);
    if (body.member_admin_attendance_access !== undefined) {
      u.member_admin_attendance_access = Boolean(body.member_admin_attendance_access);
    }
    if (isTeacherRole(u.role) && body.subject !== undefined) u.subject = body.subject ? String(body.subject).trim() : null;
    else if (!isTeacherRole(u.role)) u.subject = null;
    if (u.role !== 'dept_head' && u.role !== 'dept_member') {
      u.delegatedPermissions = [];
    } else if (body.delegatedPermissions !== undefined && u.role === 'dept_head') {
      u.delegatedPermissions = sanitizeDelegatedPermissions(body.delegatedPermissions);
    } else if (u.role === 'dept_member' && body.delegatedPermissions !== undefined) {
      const reqPerms = sanitizeDelegatedPermissions(body.delegatedPermissions);
      const headAllowed = new Set<string>();
      for (const h of users) {
        if (h.role === 'dept_head' && isUserActive(h) && h.department === u.department) {
          for (const p of sanitizeDelegatedPermissions(h.delegatedPermissions)) headAllowed.add(p);
        }
      }
      u.delegatedPermissions = reqPerms.filter((p) => headAllowed.has(p));
    }
  } else if (isDelegatedAccountsActor && actor.id !== targetId) {
    if (ADMIN_STAFF_ROLES.includes(u.role) || u.role === 'dept_head') {
      res.status(403).json({ error: 'የአስተዳደር ወይም የክፍል ሀላፊ መለያ ማስተካከል የሚችለው አስተዳደር ብቻ ነው።' });
      return;
    }
    if (body.role !== undefined && !['student', 'teacher', 'timihirt_teacher', 'mezmur_teacher', 'dept_member', 'accountant'].includes(body.role)) {
      res.status(403).json({ error: 'ወደ አስተዳደር ወይም የክፍል ሀላፊ ድርሻ መቀየር አይችሉም።' });
      return;
    }
    for (const k of ['fullName', 'username', 'email', 'age', 'educationLevel', 'assignedGrade', 'department', 'subDeptId', 'role', 'status', 'phone']) {
      if (body[k] !== undefined) {
        if (['age', 'assignedGrade'].includes(k)) {
          u[k] = body[k] === '' || body[k] === null ? null : Number(body[k]);
        } else if (k === 'email') {
          u[k] = body[k] ? String(body[k]).trim().toLowerCase() : null;
        } else {
          u[k] = body[k] ? String(body[k]).trim() : null;
        }
      }
    }
    if (body.assigned_class_id !== undefined || body.assignedGrade !== undefined) {
      const cls = normalizeClassFields(
        body.assigned_class_id !== undefined ? body.assigned_class_id : u.assigned_class_id,
        body.assignedGrade !== undefined ? body.assignedGrade : u.assignedGrade
      );
      u.assigned_class_id = cls.assigned_class_id;
      u.assignedGrade = cls.assignedGrade;
    }
    if (u.role === 'timihirt_teacher') u.department = 'timihirt';
    else if (u.role === 'mezmur_teacher') u.department = 'mezmur';
    else if (u.role === 'teacher') u.department = normalizeRbacDepartment(u.department, u.role);
    if (body.is_active !== undefined) {
      u.is_active = Boolean(body.is_active);
      u.status = u.is_active ? (u.status === 'PENDING' ? 'PENDING' : 'ACTIVE') : 'DISABLED';
    } else if (body.status !== undefined) {
      u.is_active = body.status !== 'DISABLED';
    }
    if (isTeacherRole(u.role) && body.subject !== undefined) u.subject = body.subject ? String(body.subject).trim() : null;
    else if (!isTeacherRole(u.role)) u.subject = null;
    if (u.role !== 'dept_head' && u.role !== 'dept_member') u.delegatedPermissions = [];
  } else {
    for (const k of ['fullName', 'educationLevel', 'phone', 'email']) {
      if (body[k] !== undefined) u[k] = body[k] ? String(body[k]).trim() : null;
    }
  }

  if (body.profileImage !== undefined) {
    const imgCheck = sanitizeProfileImage(body.profileImage);
    if (!imgCheck.ok) {
      res.status(400).json({ error: imgCheck.error });
      return;
    }
    u.profileImage = imgCheck.value;
  }
  if (body.password) {
    const salt = crypto.randomBytes(16);
    const peppered = Boolean(process.env.PASSWORD_PEPPER);
    u.passwordHash = await hashPassword(String(body.password), salt, peppered);
    u.passwordSalt = Array.from(salt);
    u.peppered = peppered;
    u.tokenVersion = Number(u.tokenVersion || 1) + 1;
    delete u.password;
    invalidateUserSessions(targetId);
  }
  if (prevActive && !isUserActive(u)) {
    u.tokenVersion = Number(u.tokenVersion || 1) + 1;
    invalidateUserSessions(targetId);
  }
  store.users.set(targetId, u);
  if (prevRole === 'dept_head' && prevDept) reconcileDeptMemberPermissionsServer(prevDept);
  if (u.role === 'dept_head' && u.department && u.department !== prevDept) reconcileDeptMemberPermissionsServer(u.department);
  recordAuditLog(actor, 'USER_UPDATE', 'user', targetId, `${u.fullName} (role=${u.role}, dept=${u.department || 'none'}, class=${u.assigned_class_id || 'none'}, active=${isUserActive(u)})`);
  res.json({ user: safeUser(u) });
}));

app.delete('/api/users/:id', requireAuth, (req: AuthedRequest, res) => {
  const targetId = Number(req.params.id);
  if (!['admin', 'head', 'deputy'].includes(req.actor.role)) {
    res.status(403).json({ error: 'መለያ ለመሰረዝ የሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  if (req.actor.id === targetId) {
    res.status(400).json({ error: 'የራስዎን መለያ መሰረዝ አይችሉም።' });
    return;
  }
  const target = store.users.get(targetId);
  store.users.delete(targetId);
  invalidateUserSessions(targetId);
  if (target?.role === 'dept_head' && target.department) reconcileDeptMemberPermissionsServer(target.department);
  recordAuditLog(req.actor, 'USER_DELETE', 'user', targetId, 'User deleted');
  res.json({ ok: true });
});

// Resources
app.get('/api/resources', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  const actor = req.actor;
  if (['dept_head', 'dept_member'].includes(actor.role) && !hasActorPerm(actor, 'resources')) {
    res.status(403).json({ error: 'የትምህርት ግብአቶችን ለማየት ፈቃድ የለዎትም።' });
    return;
  }
  await syncDeletedDriveRecords();
  let rows = Array.from(store.resources.values())
    .map((r) => {
      const u = store.users.get(r.uploadedBy);
      return { ...r, uploaderName: u?.fullName || '', uploaderRole: u?.role || '' };
    })
    .sort(sortNewest);

  if (actor.role === 'student' && actor.assignedGrade) {
    const d = division(actor.assignedGrade);
    rows = rows.filter((r) => (r.targetGrade == null && ['all', d].includes(r.targetDivision)) || r.targetGrade === actor.assignedGrade);
  }
  res.json({ resources: rows.map((r) => publicFileRecord(r, 'resource')) });
}));

app.post('/api/resources', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!ADMIN_STAFF_ROLES.includes(actor.role) && !isTeacherRole(actor.role) && !hasActorPerm(actor, 'resources')) {
    res.status(403).json({ error: 'የትምህርት ግብአት ለመጫን ፈቃድ የለዎትም።' });
    return;
  }
  if (!String(body.title || '').trim()) {
    res.status(400).json({ error: 'እባክዎ የትምህርት ግብአቱን ርዕስ ያስገቡ።' });
    return;
  }
  const stored = finalizeToStoredFile(String(body.uploadId || '').trim(), actor.id);
  if (!stored) {
    res.status(400).json({ error: 'እባክዎ ፋይሉን በትክክል ይጫኑና ይጨርሱ።' });
    return;
  }
  const rType = resourceType(stored.fileName, stored.mimeType, body.resourceType || body.fileType);
  if (!rType) {
    res.status(400).json({ error: 'የተፈቀዱት የፋይል አይነቶች PDF፣ Word/Excel/PPT፣ Audio እና Video ናቸው።' });
    return;
  }

  let grade = body.targetGrade ? Number(body.targetGrade) : null;
  let div = body.targetDivision || 'all';
  if (isTeacherRole(actor.role) && actor.assignedGrade && !grade && div === 'all') grade = actor.assignedGrade;
  if (grade) div = division(grade);

  const rawGroupId = body.groupId ?? body.group_id;
  const groupId = rawGroupId ? String(rawGroupId).trim().slice(0, 80) : null;
  const rawPartIndex = body.partIndex ?? body.part_index;
  const parsedPartIndex = rawPartIndex !== undefined && rawPartIndex !== null && rawPartIndex !== '' ? Number(rawPartIndex) : null;
  const partIndex = parsedPartIndex !== null && Number.isInteger(parsedPartIndex) ? parsedPartIndex : null;
  const rawPartLabel = body.partLabel ?? body.part_label;
  const partLabel = rawPartLabel ? String(rawPartLabel).trim().slice(0, 127) : null;
  const rawPartFilename = body.partFilename ?? body.part_filename;
  const partFilename = rawPartFilename ? preserveFileName(rawPartFilename) : (groupId ? stored.fileName : null);

  const id = nextId('resources');
  const isPermanentResource =
    stored.retentionPolicy === 'UNTIL_UPLOADER_DELETED' ||
    stored.providerId === 'TELEDRIVE' ||
    stored.storageMode === 'teledrive' ||
    Boolean(stored.teledriveFileId) ||
    Boolean(stored.telecloudObjectKey);
  const r = {
    id,
    title: String(body.title).trim(),
    description: String(body.description || '').trim(),
    resourceType: rType,
    fileUrl: '',
    fileName: stored.fileName,
    uploadId: stored.uploadId,
    storageKey: stored.fileKey,
    googleDriveFileIds: stored.googleDriveFileIds,
    expectedDriveChunks: stored.expectedDriveChunks,
    telegramFileIds: stored.telegramFileIds,
    telegramMessageId: stored.telegramMessageId ?? null,
    telegramBackedUpAt: stored.telegramBackedUpAt ?? null,
    telecloudBucket: stored.telecloudBucket ?? null,
    telecloudObjectKey: stored.telecloudObjectKey ?? null,
    telecloudEtag: stored.telecloudEtag ?? null,
    telecloudSizeBytes: stored.telecloudSizeBytes ?? null,
    teledriveFileId: stored.teledriveFileId ?? null,
    providerId: stored.providerId ?? null,
    providerEdition: stored.providerEdition ?? null,
    storageMode: stored.storageMode ?? null,
    retentionPolicy: isPermanentResource ? 'UNTIL_UPLOADER_DELETED' : 'TEMP_21_DAYS',
    remoteChannelId: stored.remoteChannelId ?? null,
    remoteMsgId: stored.remoteMsgId ?? null,
    previewMsgId: stored.previewMsgId ?? null,
    sha256Hash: stored.sha256Hash ?? null,
    backupStatus: stored.backupStatus || computeBackupStatus(stored, getTelegramConfig()),
    telegramParts: stored.telegramParts,
    targetGrade: grade,
    targetDivision: div,
    uploadedBy: actor.id,
    groupId,
    partIndex,
    partLabel,
    partFilename,
    expiresAt: isPermanentResource ? null : Date.now() + FILE_TTL_MS,
    createdAt: now(),
  };
  store.resources.set(id, r);
  res.status(201).json({
    resource: { ...publicFileRecord(r, 'resource'), uploaderName: actor.fullName, uploaderRole: actor.role },
  });
});

app.post('/api/resources/batch', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!ADMIN_STAFF_ROLES.includes(actor.role) && !isTeacherRole(actor.role) && !hasActorPerm(actor, 'resources')) {
    res.status(403).json({ error: 'የትምህርት ግብአት ለመጫን ፈቃድ የለዎትም።' });
    return;
  }
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) {
    res.status(400).json({ error: 'ቢያንስ አንድ ፋይል በBatch ውስጥ መካተት አለበት።' });
    return;
  }
  const batchTitle = String(body.title || '').trim();
  const sharedDesc = String(body.description || '').trim();
  let grade = body.targetGrade ? Number(body.targetGrade) : null;
  let div = body.targetDivision || 'all';
  if (isTeacherRole(actor.role) && actor.assignedGrade && !grade && div === 'all') grade = actor.assignedGrade;
  if (grade) div = division(grade);
  const groupId = body.groupId ? String(body.groupId).trim().slice(0, 80) : (items.length > 1 ? `batch_${crypto.randomUUID().slice(0, 12)}` : null);

  let cumulativeBytes = 0;
  const created: any[] = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx] || {};
    let stored: any = it.uploadId ? finalizeToStoredFile(String(it.uploadId).trim(), actor.id) : null;
    if (!stored && (it.teledriveFileId || it.remoteMsgId)) {
      const fname = preserveFileName(it.originalFileName || it.fileName || `file_${idx + 1}`);
      const mime = String(it.mimeType || mimeFor(fname));
      const fsize = Number(it.fileSize || 0);
      const remoteChannelId = String(it.remoteChannelId || 'me').trim() || 'me';
      const remoteMsgId = it.remoteMsgId != null ? Number(it.remoteMsgId) : null;
      const previewMsgId = it.previewMsgId != null ? Number(it.previewMsgId) : null;
      const teledriveFileId = String(it.teledriveFileId || `mtproto:${remoteChannelId}:${remoteMsgId}`).trim();
      stored = {
        fileKey: null,
        uploadId: it.uploadId || null,
        fileName: fname,
        fileSize: fsize,
        mimeType: mime,
        googleDriveFileIds: [],
        telegramFileIds: [],
        telegramMessageId: null,
        telegramBackedUpAt: null,
        telecloudBucket: null,
        telecloudObjectKey: null,
        telecloudEtag: null,
        telecloudSizeBytes: null,
        teledriveFileId,
        providerId: 'TELEDRIVE',
        providerEdition: it.providerEdition || 'senapati484',
        storageMode: 'teledrive',
        retentionPolicy: 'UNTIL_UPLOADER_DELETED',
        remoteChannelId,
        remoteMsgId,
        previewMsgId,
        sha256Hash: it.sha256Hash ? String(it.sha256Hash).trim().toLowerCase().slice(0, 64) : null,
        backupStatus: 'teledrive_backed_up',
        telegramParts: [],
      };
    }
    if (!stored || !stored.fileName) {
      res.status(400).json({ error: `በረድፍ #${idx + 1} ላይ ያለው ፋይል በትክክል አልተጠናቀቀም።` });
      return;
    }
    const fSize = Number(it.fileSize || stored.fileSize || 1);
    const val = validateUpload(stored.fileName, stored.mimeType || mimeFor(stored.fileName), fSize, { allowLargeTeledrive: true });
    if (val.error) {
      res.status((val as any).status || 413).json({ error: val.error });
      return;
    }
    cumulativeBytes += fSize;
    if (cumulativeBytes > BATCH_MAX_BYTES) {
      res.status(413).json({ error: 'የተመረጡት ፋይሎች ድምር ከ 2 GB (2,000 MiB) Batch ገደብ በላይ ነው።' });
      return;
    }
    const rType = resourceType(stored.fileName, stored.mimeType || mimeFor(stored.fileName), it.resourceType || it.fileType);
    const hasTeleDrive =
      stored.providerId === 'TELEDRIVE' ||
      stored.storageMode === 'teledrive' ||
      Boolean(stored.teledriveFileId);
    const inferredProviderId = hasTeleDrive
      ? 'TELEDRIVE'
      : stored.providerId ||
        (stored.telecloudObjectKey
          ? 'TELECLOUD'
          : Array.isArray(stored.googleDriveFileIds) && stored.googleDriveFileIds.length > 0
          ? 'DRIVE'
          : Array.isArray(stored.telegramFileIds) && stored.telegramFileIds.length > 0
          ? 'TELEGRAM_BOT'
          : 'PORTAL');
    const inferredStorageMode =
      stored.storageMode ||
      (inferredProviderId === 'TELEDRIVE'
        ? 'teledrive'
        : inferredProviderId === 'TELECLOUD'
        ? 'telecloud'
        : inferredProviderId === 'DRIVE'
        ? 'drive_temp'
        : inferredProviderId === 'TELEGRAM_BOT'
        ? 'telegram_perm'
        : 'portal');
    const isPerm =
      stored.retentionPolicy === 'UNTIL_UPLOADER_DELETED' ||
      hasTeleDrive ||
      Boolean(stored.telecloudObjectKey) ||
      inferredStorageMode === 'telegram_perm' ||
      inferredStorageMode === 'both_redundant';
    const id = nextId('resources');
    const itemTitle = String(it.title || (batchTitle ? (items.length > 1 ? `${batchTitle} — ${stored.fileName}` : batchTitle) : stored.fileName)).trim();
    const r = {
      id,
      title: itemTitle,
      description: String(it.description || sharedDesc || '').trim(),
      resourceType: rType,
      fileUrl: '',
      fileName: stored.fileName,
      fileSize: fSize,
      uploadId: stored.uploadId,
      storageKey: stored.fileKey,
      googleDriveFileIds: stored.googleDriveFileIds || [],
      expectedDriveChunks: stored.expectedDriveChunks,
      telegramFileIds: stored.telegramFileIds || [],
      telegramMessageId: stored.telegramMessageId ?? null,
      telegramBackedUpAt: stored.telegramBackedUpAt ?? null,
      telecloudBucket: stored.telecloudBucket ?? null,
      telecloudObjectKey: stored.telecloudObjectKey ?? null,
      telecloudEtag: stored.telecloudEtag ?? null,
      telecloudSizeBytes: stored.telecloudSizeBytes ?? null,
      teledriveFileId: stored.teledriveFileId ?? null,
      providerId: inferredProviderId,
      providerEdition: stored.providerEdition ?? (hasTeleDrive ? 'senapati484' : null),
      storageMode: inferredStorageMode,
      retentionPolicy: isPerm ? 'UNTIL_UPLOADER_DELETED' : 'TEMP_21_DAYS',
      remoteChannelId: stored.remoteChannelId ?? null,
      remoteMsgId: stored.remoteMsgId ?? null,
      previewMsgId: stored.previewMsgId ?? null,
      sha256Hash: stored.sha256Hash ?? null,
      backupStatus: stored.backupStatus || computeBackupStatus(stored, getTelegramConfig()),
      telegramParts: stored.telegramParts,
      targetGrade: grade,
      targetDivision: div,
      uploadedBy: actor.id,
      groupId,
      partIndex: groupId ? idx : null,
      partLabel: it.partLabel ? String(it.partLabel).trim().slice(0, 127) : (groupId ? `Part ${idx + 1}` : null),
      partFilename: groupId ? stored.fileName : null,
      expiresAt: isPerm ? null : Date.now() + FILE_TTL_MS,
      createdAt: now(),
    };
    created.push(r);
  }
  for (const r of created) store.resources.set(r.id, r);
  res.status(201).json({
    ok: true,
    groupId,
    resources: created.map((r) => ({ ...publicFileRecord(r, 'resource'), uploaderName: actor.fullName, uploaderRole: actor.role })),
  });
});

app.delete('/api/resources/:id', requireAuth, (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const r = store.resources.get(id);
  if (!r) {
    res.status(404).json({ error: 'ግብአቱ አልተገኘም።' });
    return;
  }
  if (isTeleDriveOwnedRecord(r)) {
    if (Number(r.uploadedBy) !== Number(req.actor.id)) {
      res.status(403).json({ error: 'ይህ TeleDrive ፋይል እስኪሰረዝ ድረስ የሚቆይ ሲሆን መሰረዝ የሚችለው የጫነው ተጠቃሚ ብቻ ነው።' });
      return;
    }
    void deleteTeleDriveRemoteObjectServer(r);
  } else if (!['admin', 'head', 'deputy'].includes(req.actor.role) && r.uploadedBy !== req.actor.id) {
    res.status(403).json({ error: 'ይህን ግብአት ለመሰረዝ ፈቃድ የለዎትም።' });
    return;
  }
  if (r.uploadId) {
    const stage = store.uploads.get(r.uploadId);
    if (stage) {
      stage.cancelled = true;
      store.uploads.delete(r.uploadId);
    }
  }
  if (Array.isArray(r.googleDriveFileIds)) void trashGoogleDriveFiles(r.googleDriveFileIds);
  if (r.telecloudObjectKey) void deleteTeleCloudObjectServer(r);
  if (r.storageKey) {
    const sf = store.storedFiles.get(r.storageKey);
    if (sf?.tempFilePath) void fs.promises.unlink(sf.tempFilePath).catch(() => {});
    store.storedFiles.delete(r.storageKey);
  }
  store.resources.delete(id);
  res.json({ ok: true });
});

// Exams
app.get('/api/exams', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const grade = req.query.grade ? Number(req.query.grade) : null;
  const classIdFilter = req.query.class_id ? String(req.query.class_id).trim() : null;
  const deptFilter = parseRecordDepartment(req.query.department);
  let rows = Array.from(store.exams.values());

  if (hasActorPerm(actor, 'exams')) {
    if (deptFilter) rows = rows.filter((e) => getRecordDepartment(e) === deptFilter);
    if (classIdFilter) rows = rows.filter((e) => getRecordClassId(e) === classIdFilter);
    else if (grade) rows = rows.filter((e) => Number(e.grade) === grade);
  } else if (isTeacherRole(actor.role)) {
    rows = rows.filter((e) => canTeacherAccessRecord(actor, e));
  } else if (actor.role === 'student') {
    rows = rows.filter((e) => e.studentId === actor.id);
  } else {
    rows = [];
  }

  rows = rows.map((e) => {
    const ownerId = getRecordOwnerId(e);
    return {
      ...e,
      department: getRecordDepartment(e),
      class_id: getRecordClassId(e),
      created_by: ownerId,
      recordedBy: ownerId,
      studentName: store.users.get(e.studentId)?.fullName || '',
      recordedByName: store.users.get(ownerId)?.fullName || '',
    };
  });

  rows.sort((x, y) =>
    hasActorPerm(actor, 'exams') || isTeacherRole(actor.role)
      ? x.grade - y.grade || String(x.studentName).localeCompare(String(y.studentName)) || y.id - x.id
      : y.id - x.id
  );
  res.json({ exams: rows });
});

app.post('/api/exams', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  const actorIsAdmin = isAdminRole(actor.role);
  const actorIsTeacher = isTeacherRole(actor.role);
  const actorCanExams = actorIsAdmin || hasActorPerm(actor, 'exams');
  if (!actorCanExams && !actorIsTeacher) {
    res.status(403).json({ error: 'የፈተና ውጤት ለመመዝገብ ፈቃድ የለዎትም።' });
    return;
  }
  const student = store.users.get(Number(body.studentId));
  if (!student || student.role !== 'student' || !getUserClassId(student)) {
    res.status(404).json({ error: 'ተማሪው አልተገኘም።' });
    return;
  }
  const studentClassId = getUserClassId(student)!;
  let recordDept: 'timihirt' | 'mezmur';
  if (actorIsTeacher && !actorCanExams) {
    const teacherDept = normalizeRbacDepartment(actor.department, actor.role);
    const teacherClassId = getUserClassId(actor);
    if (!teacherDept || (teacherDept !== 'timihirt' && teacherDept !== 'mezmur') || !teacherClassId) {
      res.status(403).json({ error: 'የተመደቡበት ክፍል ወይም የስራ ክፍል አልተወቀም። እባክዎ አስተዳዳሪን ያነጋግሩ።' });
      return;
    }
    if (teacherClassId !== studentClassId) {
      res.status(403).json({ error: 'እርስዎ ከተመደቡበት ክፍል ውጪ ላሉ ተማሪዎች ውጤት ማስገባት አይችሉም።' });
      return;
    }
    // Always enforce authenticated teacher's department & ownership
    recordDept = teacherDept;
  } else {
    if (body.department !== undefined && body.department !== null && String(body.department).trim() !== '') {
      const parsed = parseRecordDepartment(body.department);
      if (parsed !== 'timihirt' && parsed !== 'mezmur') {
        res.status(400).json({ error: 'ትክክለኛ የክፍል አይነት (timihirt ወይም mezmur) ይምረጡ።' });
        return;
      }
      recordDept = parsed;
    } else {
      recordDept = 'timihirt';
    }
  }
  const score = Number(body.score);
  const max = Number(body.maxScore || 100);
  if (Number.isNaN(score) || score < 0 || score > max) {
    res.status(400).json({ error: `ውጤቱ ከ0 እስከ ${max} መካከል መሆን አለበት።` });
    return;
  }
  const id = nextId('exams');
  const e = {
    id,
    studentId: student.id,
    grade: Number(student.assignedGrade || studentClassId) || 1,
    class_id: studentClassId,
    department: recordDept,
    subject: String(body.subject || (recordDept === 'mezmur' ? 'መዝሙር' : 'አጠቃላይ ትምህርት')).trim(),
    examTitle: String(body.examTitle || 'ፈተና').trim(),
    score,
    maxScore: max,
    term: String(body.term || '1ኛ መንፈቅ ዓመት').trim(),
    remarks: String(body.remarks || '').trim(),
    recordedBy: actor.id,
    created_by: actor.id,
    updatedAt: now(),
  };
  store.exams.set(id, e);
  res.status(201).json({ exam: { ...e, studentName: student.fullName, recordedByName: actor.fullName } });
});

app.patch('/api/exams/:id', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const id = Number(req.params.id);
  const e = store.exams.get(id);
  if (!e) {
    res.status(404).json({ error: 'የፈተና ውጤቱ አልተገኘም።' });
    return;
  }
  const actorCanExams = isAdminRole(actor.role) || hasActorPerm(actor, 'exams');
  if (!actorCanExams && !canTeacherAccessRecord(actor, e)) {
    res.status(403).json({ error: 'ይህን ውጤት ለማስተካከል ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const max = body.maxScore !== undefined ? Number(body.maxScore) : e.maxScore;
  const score = body.score !== undefined ? Number(body.score) : e.score;
  if (Number.isNaN(score) || score < 0 || score > max) {
    res.status(400).json({ error: `ውጤቱ ከ0 እስከ ${max} መካከል መሆን አለበት።` });
    return;
  }
  for (const k of ['subject', 'examTitle', 'term', 'remarks']) {
    if (body[k] !== undefined) e[k] = String(body[k]).trim();
  }
  if (actorCanExams && body.department !== undefined) {
    const parsed = parseRecordDepartment(body.department);
    if (parsed !== 'timihirt' && parsed !== 'mezmur') {
      res.status(400).json({ error: 'ትክክለኛ የክፍል አይነት (timihirt ወይም mezmur) ይምረጡ።' });
      return;
    }
    e.department = parsed;
  }
  e.department = getRecordDepartment(e);
  e.class_id = getRecordClassId(e);
  e.created_by = getRecordOwnerId(e);
  e.recordedBy = e.created_by;
  e.score = score;
  e.maxScore = max;
  e.updatedAt = now();
  store.exams.set(id, e);
  res.json({
    exam: {
      ...e,
      studentName: store.users.get(e.studentId)?.fullName || '',
      recordedByName: store.users.get(e.recordedBy)?.fullName || '',
    },
  });
});

app.delete('/api/exams/:id', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const id = Number(req.params.id);
  const e = store.exams.get(id);
  if (!e) {
    res.status(404).json({ error: 'የፈተና ውጤቱ አልተገኘም።' });
    return;
  }
  const actorCanExams = isAdminRole(actor.role) || hasActorPerm(actor, 'exams');
  if (!actorCanExams && !canTeacherAccessRecord(actor, e)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  store.exams.delete(id);
  res.json({ ok: true });
});

// Attendance (Excel-like Batch Grid + 3 Consecutive Absences Alert)
function computeAbsenceAlerts(attendanceRows: any[], users: any[]) {
  const byStudent = new Map<string, any[]>();
  for (const row of attendanceRows) {
    const dept = getRecordDepartment(row);
    const key = `${row.studentId}|${dept}`;
    if (!byStudent.has(key)) byStudent.set(key, []);
    byStudent.get(key)!.push(row);
  }
  const alerts: any[] = [];
  for (const list of byStudent.values()) {
    const sorted = list.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    let streak = 0;
    const recentDates: string[] = [];
    for (const item of sorted) {
      if (item.status === 'absent') {
        streak++;
        recentDates.push(item.date);
      } else {
        break;
      }
    }
    if (streak >= 3) {
      const studentId = sorted[0]?.studentId;
      const stu = users.find((u) => Number(u.id) === Number(studentId));
      alerts.push({
        studentId,
        studentName: stu?.fullName || '',
        grade: stu?.assignedGrade || sorted[0]?.grade || 1,
        department: getRecordDepartment(sorted[0]),
        consecutiveAbsences: streak,
        recentDates: recentDates.slice(0, 5),
      });
    }
  }
  return alerts.sort((a, b) => b.consecutiveAbsences - a.consecutiveAbsences);
}

app.get('/api/attendance', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const date = req.query.date ? String(req.query.date) : null;
  const grade = req.query.grade ? Number(req.query.grade) : null;
  const classIdFilter = req.query.class_id ? String(req.query.class_id).trim() : null;
  const deptFilter = parseRecordDepartment(req.query.department);
  const allAtt = Array.from(store.attendance.values());
  let scopedAtt: any[] = [];

  const canMemberAdminAtt = hasMemberAdminAttendanceAccess(actor);
  if (hasActorPerm(actor, 'exams')) {
    scopedAtt = allAtt.slice();
    if (deptFilter) scopedAtt = scopedAtt.filter((x) => getRecordDepartment(x) === deptFilter);
    if (classIdFilter) scopedAtt = scopedAtt.filter((x) => getRecordClassId(x) === classIdFilter);
    else if (grade) scopedAtt = scopedAtt.filter((x) => Number(x.grade) === grade);
  } else {
    scopedAtt = allAtt.filter((x) => {
      const recDept = getRecordDepartment(x);
      if (canMemberAdminAtt && recDept === 'member_admin' && getRecordOwnerId(x) === Number(actor.id)) return true;
      if (isTeacherRole(actor.role) && canTeacherAccessRecord(actor, x)) return true;
      if (actor.role === 'student' && x.studentId === actor.id && recDept !== 'member_admin') return true;
      return false;
    });
    if (deptFilter) scopedAtt = scopedAtt.filter((x) => getRecordDepartment(x) === deptFilter);
    if (classIdFilter) scopedAtt = scopedAtt.filter((x) => getRecordClassId(x) === classIdFilter);
    else if (grade) scopedAtt = scopedAtt.filter((x) => Number(x.grade) === grade);
  }

  let rows = date ? scopedAtt.filter((x) => x.date === date) : scopedAtt.slice();
  rows = rows
    .map((x) => {
      const ownerId = getRecordOwnerId(x);
      return {
        ...x,
        department: getRecordDepartment(x),
        class_id: getRecordClassId(x),
        created_by: ownerId,
        recordedBy: ownerId,
        studentName: store.users.get(x.studentId)?.fullName || '',
        recordedByName: store.users.get(ownerId)?.fullName || '',
      };
    })
    .sort((x, y) => String(y.date).localeCompare(String(x.date)) || x.grade - y.grade || String(x.studentName).localeCompare(String(y.studentName)));

  const users = Array.from(store.users.values());
  const absenceAlerts =
    store.systemSettings.absence_alerts && (hasActorPerm(actor, 'exams') || isTeacherRole(actor.role) || canMemberAdminAtt)
      ? computeAbsenceAlerts(scopedAtt, users)
      : [];

  const columnOrders: Record<string, string[]> = {};
  const actorIsAdminRole = isAdminRole(actor.role);
  const teacherDeptForOrders = isTeacherRole(actor.role) ? normalizeRbacDepartment(actor.department, actor.role) : null;
  const teacherClassForOrders = isTeacherRole(actor.role) ? getUserClassId(actor) : null;
  for (const [k, v] of store.attendanceColumnOrders.entries()) {
    if (actorIsAdminRole) {
      columnOrders[k] = v;
    } else if (hasActorPerm(actor, 'exams')) {
      if (!k.startsWith('member_admin:')) columnOrders[k] = v;
      else if (canMemberAdminAtt && k.endsWith(`:u${Number(actor.id)}`)) columnOrders[k] = v;
    } else {
      if (canMemberAdminAtt && k.startsWith('member_admin:') && k.endsWith(`:u${Number(actor.id)}`)) {
        columnOrders[k] = v;
      } else if (teacherDeptForOrders && teacherClassForOrders && k === `${teacherDeptForOrders}:${teacherClassForOrders}`) {
        columnOrders[k] = v;
      }
    }
  }

  res.json({ attendance: rows, absenceAlerts, columnOrders });
});

const VALID_ATT_STATUSES = new Set(['present', 'absent', 'late', 'excused']);
function isValidIsoAttDate(val: string): boolean {
  const s = String(val || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === mo && dt.getUTCDate() === d;
}
function sanitizeAttDateOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const d = String(item || '').trim();
    if (isValidIsoAttDate(d) && !seen.has(d)) {
      seen.add(d);
      out.push(d);
      if (out.length >= 400) break;
    }
  }
  return out;
}
function getAttColOrderKey(department: 'timihirt' | 'mezmur' | 'member_admin', classId: string, ownerId: number, isAdmin: boolean): string {
  if (department === 'member_admin') {
    return isAdmin ? `member_admin:${classId}:admin` : `member_admin:${classId}:u${Number(ownerId)}`;
  }
  return `${department}:${classId}`;
}

function resolveAttendanceWriteScope(
  actor: any,
  bodyOrQuery: any,
  res: Response
): { isAdmin: boolean; department: 'timihirt' | 'mezmur' | 'member_admin'; classId: string; grade: number } | null {
  const rawDept = bodyOrQuery?.department;
  const hasExplicitDept = rawDept !== undefined && rawDept !== null && String(rawDept).trim() !== '';
  const requestedDept = hasExplicitDept ? parseRecordDepartment(rawDept) : null;

  if (isAdminRole(actor.role)) {
    const dept = hasExplicitDept ? requestedDept : 'timihirt';
    if (!dept) {
      res.status(400).json({ error: 'ትክክለኛ የክፍል አይነት (timihirt፣ mezmur ወይም member_admin) ይምረጡ።' });
      return null;
    }
    const rawCls = bodyOrQuery?.class_id ?? bodyOrQuery?.grade;
    const g = Number(rawCls || 0);
    if (!rawCls || !Number.isInteger(g) || g <= 0) {
      res.status(400).json({ error: 'እባክዎ ትክክለኛ ክፍል ይምረጡ።' });
      return null;
    }
    return { isAdmin: true, department: dept, classId: String(g), grade: g };
  }

  // Admin-selected user access for አባላት አስተዳደር ክፍል (member_admin) attendance
  const canMemberAdmin = hasMemberAdminAttendanceAccess(actor);
  if (requestedDept === 'member_admin' || (!isTeacherRole(actor.role) && canMemberAdmin && !hasExplicitDept)) {
    if (!canMemberAdmin) {
      res.status(403).json({ error: 'የአባላት አስተዳደር ክፍል አቴንዳንስ ለመመዝገብ የአስተዳዳሪ ፈቃድ ያስፈልጋል።' });
      return null;
    }
    const rawCls = bodyOrQuery?.class_id ?? bodyOrQuery?.grade;
    const g = Number(rawCls || 0);
    if (!rawCls || !Number.isInteger(g) || g <= 0) {
      res.status(400).json({ error: 'እባክዎ ትክክለኛ ክፍል ይምረጡ።' });
      return null;
    }
    return { isAdmin: false, department: 'member_admin', classId: String(g), grade: g };
  }

  if (!isTeacherRole(actor.role)) {
    res.status(403).json({ error: 'አቴንዳንስ መጨመር፣ ማስተካከል እና መሰረዝ የሚችለው የክፍሉ መምህር፣ አስተዳዳሪ ወይም በአስተዳዳሪ የተመረጠ ተጠቃሚ ብቻ ነው።' });
    return null;
  }
  const teacherDept = normalizeRbacDepartment(actor.department, actor.role);
  const teacherClassId = getUserClassId(actor);
  if (!teacherDept || teacherDept === 'all' || !teacherClassId) {
    res.status(403).json({ error: 'የተመደቡበት ክፍል ወይም የስራ ክፍል አልተወቀም። እባክዎ አስተዳዳሪን ያነጋግሩ።' });
    return null;
  }
  const reqGrade = bodyOrQuery?.class_id ?? bodyOrQuery?.grade;
  if (reqGrade !== undefined && reqGrade !== null && String(reqGrade).trim() !== '' && String(reqGrade).trim() !== teacherClassId) {
    res.status(403).json({ error: 'ከተመደቡበት ክፍል ውጪ አቴንዳንስ መቀየር አይችሉም።' });
    return null;
  }
  if (hasExplicitDept && requestedDept !== teacherDept) {
    res.status(403).json({ error: 'ከተመደቡበት የስራ ክፍል ውጪ አቴንዳንስ መቀየር አይችሉም።' });
    return null;
  }
  const g = Number(actor.assignedGrade || teacherClassId) || 1;
  return { isAdmin: false, department: teacherDept, classId: teacherClassId, grade: g };
}

app.post('/api/attendance/date', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  const scope = resolveAttendanceWriteScope(actor, body, res);
  if (!scope) return;
  const targetDate = String(body.date || '').trim();
  if (!isValidIsoAttDate(targetDate)) {
    res.status(400).json({ error: 'እባክዎ ትክክለኛ ቀን (YYYY-MM-DD) ያስገቡ።' });
    return;
  }
  const existingAtt = Array.from(store.attendance.values());
  const exists = existingAtt.some((x) => {
    if (String(x.date) !== targetDate) return false;
    if (getRecordDepartment(x) !== scope.department) return false;
    if (getRecordClassId(x) !== scope.classId) return false;
    return scope.isAdmin ? true : getRecordOwnerId(x) === Number(actor.id);
  });
  if (exists) {
    res.status(409).json({ error: 'ይህ ቀን በዚህ ክፍል ውስጥ አስቀድሞ ተመዝግቧል። ለማስተካከል ቀኑን ጠቅ ያድርጉ።' });
    return;
  }
  const classStudents = Array.from(store.users.values()).filter(
    (u) => u.role === 'student' && u.status !== 'PENDING' && getUserClassId(u) === scope.classId
  );
  if (!classStudents.length) {
    res.status(400).json({ error: 'በዚህ ክፍል ውስጥ የተመዘገበ ተማሪ የለም።' });
    return;
  }
  const defaultStatus = String(body.defaultStatus || 'present').trim().toLowerCase();
  if (!VALID_ATT_STATUSES.has(defaultStatus)) {
    res.status(400).json({ error: 'የአቴንዳንስ ሁኔታ ትክክል አይደለም።' });
    return;
  }

  let entriesToSave: Array<{ studentId: number; status: string; note: string }> = [];
  if (Array.isArray(body.entries) && body.entries.length > 0) {
    const dedup = new Map<number, { studentId: number; status: string; note: string }>();
    for (const item of body.entries) {
      const s = store.users.get(Number(item.studentId));
      if (!s || s.role !== 'student' || getUserClassId(s) !== scope.classId) {
        res.status(403).json({ error: 'ከተመደቡበት ክፍል ውጪ አቴንዳንስ መመዝገብ አይችሉም።' });
        return;
      }
      const st = String(item.status || defaultStatus).trim().toLowerCase();
      if (!VALID_ATT_STATUSES.has(st)) {
        res.status(400).json({ error: 'የአቴንዳንስ ሁኔታ ትክክል አይደለም።' });
        return;
      }
      dedup.set(s.id, { studentId: s.id, status: st, note: String(item.note || '').trim().slice(0, 250) });
    }
    entriesToSave = Array.from(dedup.values());
  } else {
    entriesToSave = classStudents.map((s) => ({ studentId: s.id, status: defaultStatus, note: '' }));
  }

  for (const entry of entriesToSave) {
    const id = nextId('attendance');
    store.attendance.set(id, {
      id,
      studentId: entry.studentId,
      grade: scope.grade,
      class_id: scope.classId,
      department: scope.department,
      date: targetDate,
      status: entry.status,
      note: entry.note,
      recordedBy: actor.id,
      created_by: actor.id,
      createdAt: now(),
    });
  }
  const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
  if (Array.isArray(body.columnOrder)) {
    const sanitized = sanitizeAttDateOrder(body.columnOrder);
    if (!sanitized.includes(targetDate)) sanitized.push(targetDate);
    store.attendanceColumnOrders.set(orderKey, sanitized);
  } else {
    const curOrder = store.attendanceColumnOrders.get(orderKey);
    if (curOrder && !curOrder.includes(targetDate)) {
      store.attendanceColumnOrders.set(orderKey, [...curOrder, targetDate].slice(0, 400));
    }
  }
  recordAuditLog(actor, 'ATTENDANCE_DATE_ADD', 'attendance', `${scope.department}:${scope.classId}:${targetDate}`, `Added attendance date ${targetDate} (${entriesToSave.length} students)`);
  res.status(201).json({ ok: true, date: targetDate, grade: scope.grade, class_id: scope.classId, department: scope.department, createdCount: entriesToSave.length });
});

function handleUpdateAttendanceDate(req: AuthedRequest, res: Response) {
  const actor = req.actor;
  const body = req.body || {};
  const scope = resolveAttendanceWriteScope(actor, body, res);
  if (!scope) return;
  const targetDate = String(req.params.date || body.date || '').trim();
  if (!isValidIsoAttDate(targetDate)) {
    res.status(400).json({ error: 'ትክክለኛ ቀን (YYYY-MM-DD) አይደለም።' });
    return;
  }
  if (!Array.isArray(body.entries) || !body.entries.length) {
    res.status(400).json({ error: 'እባክዎ የተማሪዎችን አቴንዳንስ ያስገቡ።' });
    return;
  }
  const dedup = new Map<number, { studentId: number; status: string; note: string }>();
  for (const item of body.entries) {
    const s = store.users.get(Number(item.studentId));
    if (!s || s.role !== 'student' || getUserClassId(s) !== scope.classId) {
      res.status(403).json({ error: 'ከተመደቡበት ክፍል ውጪ አቴንዳንስ ማስተካከል አይችሉም።' });
      return;
    }
    const st = String(item.status || '').trim().toLowerCase();
    if (!VALID_ATT_STATUSES.has(st)) {
      res.status(400).json({ error: 'የአቴንዳንስ ሁኔታ ትክክል አይደለም።' });
      return;
    }
    dedup.set(s.id, { studentId: s.id, status: st, note: String(item.note || '').trim().slice(0, 250) });
  }
  const allRows = Array.from(store.attendance.values());
  let saved = 0;
  for (const entry of dedup.values()) {
    const old = allRows.find((x) => {
      if (Number(x.studentId) !== entry.studentId || String(x.date) !== targetDate) return false;
      if (getRecordDepartment(x) !== scope.department) return false;
      if (getRecordClassId(x) !== scope.classId) return false;
      return scope.isAdmin ? true : getRecordOwnerId(x) === Number(actor.id);
    });
    const id = old?.id || nextId('attendance');
    const ownerId = old ? getRecordOwnerId(old) : actor.id;
    store.attendance.set(id, {
      ...(old || {}),
      id,
      studentId: entry.studentId,
      grade: scope.grade,
      class_id: scope.classId,
      department: scope.department,
      date: targetDate,
      status: entry.status,
      note: entry.note,
      recordedBy: ownerId,
      created_by: ownerId,
      createdAt: old?.createdAt || now(),
      updatedAt: now(),
    });
    saved++;
  }
  if (Array.isArray(body.columnOrder)) {
    const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
    store.attendanceColumnOrders.set(orderKey, sanitizeAttDateOrder(body.columnOrder));
  }
  recordAuditLog(actor, 'ATTENDANCE_DATE_UPDATE', 'attendance', `${scope.department}:${scope.classId}:${targetDate}`, `Updated ${saved} attendance cells for ${targetDate}`);
  res.json({ ok: true, date: targetDate, grade: scope.grade, class_id: scope.classId, department: scope.department, saved });
}

app.put('/api/attendance/date/:date', requireAuth, handleUpdateAttendanceDate);
app.patch('/api/attendance/date/:date', requireAuth, handleUpdateAttendanceDate);

function handleDeleteAttendanceDate(req: AuthedRequest, res: Response) {
  const actor = req.actor;
  const scope = resolveAttendanceWriteScope(actor, { ...(req.body || {}), ...(req.query || {}) }, res);
  if (!scope) return;
  const targetDate = String(req.params.date || req.query.date || req.body?.date || '').trim();
  if (!isValidIsoAttDate(targetDate)) {
    res.status(400).json({ error: 'ትክክለኛ ቀን (YYYY-MM-DD) አይደለም።' });
    return;
  }
  const matches = Array.from(store.attendance.values()).filter((x) => {
    if (String(x.date) !== targetDate) return false;
    if (getRecordDepartment(x) !== scope.department) return false;
    if (getRecordClassId(x) !== scope.classId) return false;
    return scope.isAdmin ? true : getRecordOwnerId(x) === Number(actor.id);
  });
  if (!matches.length) {
    res.status(404).json({ error: 'ለዚህ ቀን የተመዘገበ የአቴንዳንስ መዝገብ አልተገኘም።' });
    return;
  }
  for (const r of matches) {
    store.attendance.delete(r.id);
  }
  const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
  const curOrder = store.attendanceColumnOrders.get(orderKey);
  if (curOrder) {
    store.attendanceColumnOrders.set(orderKey, curOrder.filter((d) => d !== targetDate));
  }
  recordAuditLog(actor, 'ATTENDANCE_DATE_DELETE', 'attendance', `${scope.department}:${scope.classId}:${targetDate}`, `Deleted ${matches.length} attendance records for ${targetDate}`);
  res.json({ ok: true, date: targetDate, grade: scope.grade, class_id: scope.classId, department: scope.department, deletedCount: matches.length });
}

app.delete('/api/attendance/date/:date', requireAuth, handleDeleteAttendanceDate);
app.delete('/api/attendance/date', requireAuth, handleDeleteAttendanceDate);

app.post('/api/attendance/bulk', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  const scope = resolveAttendanceWriteScope(actor, body, res);
  if (!scope) return;

  const hasEntries = Array.isArray(body.entries) && body.entries.length > 0;
  const hasOrder = Array.isArray(body.columnOrder);
  if (!hasEntries && !hasOrder) {
    res.status(400).json({ error: 'እባክዎ የተማሪዎችን አቴንዳንስ ወይም የቀን ቅደም ተከተል ያስገቡ።' });
    return;
  }

  const dedup = new Map<string, { studentId: number; date: string; status: string; note: string }>();
  if (hasEntries) {
    if (body.entries.length > 5000) {
      res.status(400).json({ error: 'በአንድ ጊዜ ከ5000 በላይ መዝገቦችን ማስቀመጥ አይቻልም።' });
      return;
    }
    for (const item of body.entries) {
      const targetDate = String(item.date || body.date || '').trim();
      if (!isValidIsoAttDate(targetDate)) {
        res.status(400).json({ error: 'እባክዎ ትክክለኛ ቀን (YYYY-MM-DD) ያስገቡ።' });
        return;
      }
      const s = store.users.get(Number(item.studentId));
      if (!s || s.role !== 'student' || getUserClassId(s) !== scope.classId) {
        res.status(403).json({ error: 'ከተመደቡበት ክፍል ውጪ አቴንዳንስ መመዝገብ አይችሉም።' });
        return;
      }
      const st = String(item.status || '').trim().toLowerCase();
      if (!VALID_ATT_STATUSES.has(st)) {
        res.status(400).json({ error: 'የአቴንዳንስ ሁኔታ ትክክል አይደለም።' });
        return;
      }
      dedup.set(`${s.id}|${targetDate}`, {
        studentId: s.id,
        date: targetDate,
        status: st,
        note: String(item.note || '').trim().slice(0, 250),
      });
    }
  }

  const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
  const sanitizedOrder = hasOrder ? sanitizeAttDateOrder(body.columnOrder) : null;
  if (sanitizedOrder) {
    const seenDates = new Set(sanitizedOrder);
    for (const entry of dedup.values()) {
      if (!seenDates.has(entry.date) && sanitizedOrder.length < 400) {
        sanitizedOrder.push(entry.date);
        seenDates.add(entry.date);
      }
    }
  }

  // Prepare complete mutation plan + rollback snapshot before writing anything
  const plannedWrites: Array<{ id: number; row: any; prev: any | undefined }> = [];
  const prevOrder = store.attendanceColumnOrders.has(orderKey)
    ? [...(store.attendanceColumnOrders.get(orderKey) || [])]
    : undefined;
  const stamp = now();

  for (const entry of dedup.values()) {
    const existing = Array.from(store.attendance.values()).find((x) => {
      if (Number(x.studentId) !== entry.studentId || String(x.date) !== entry.date) return false;
      if (getRecordDepartment(x) !== scope.department) return false;
      if (getRecordClassId(x) !== scope.classId) return false;
      return scope.isAdmin ? true : getRecordOwnerId(x) === Number(actor.id);
    });
    const id = existing?.id || nextId('attendance');
    const ownerId = existing ? getRecordOwnerId(existing) : actor.id;
    const row = {
      ...(existing || {}),
      id,
      studentId: entry.studentId,
      grade: scope.grade,
      class_id: scope.classId,
      department: scope.department,
      date: entry.date,
      status: entry.status,
      note: entry.note,
      recordedBy: ownerId,
      created_by: ownerId,
      createdAt: existing?.createdAt || stamp,
      ...(existing ? { updatedAt: stamp } : {}),
    };
    plannedWrites.push({ id, row, prev: existing ? { ...existing } : undefined });
  }

  try {
    for (const w of plannedWrites) {
      store.attendance.set(w.id, w.row);
    }
    if (sanitizedOrder !== null) {
      store.attendanceColumnOrders.set(orderKey, sanitizedOrder);
    }
  } catch (err) {
    for (const w of plannedWrites) {
      if (w.prev) store.attendance.set(w.id, w.prev);
      else store.attendance.delete(w.id);
    }
    if (prevOrder !== undefined) store.attendanceColumnOrders.set(orderKey, prevOrder);
    else store.attendanceColumnOrders.delete(orderKey);
    throw err;
  }

  const saved = plannedWrites.length;
  const finalOrder = store.attendanceColumnOrders.get(orderKey) || [];
  recordAuditLog(
    actor,
    'ATTENDANCE_BATCH_SAVE',
    'attendance',
    `${scope.department}:${scope.classId}:${saved}_cells`,
    `Atomic batch saved ${saved} attendance cells${sanitizedOrder !== null ? ` and ${finalOrder.length} ordered date columns` : ''}`
  );
  res.json({
    ok: true,
    saved,
    key: orderKey,
    columnOrder: finalOrder,
  });
});

app.put('/api/attendance/column-order', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  const scope = resolveAttendanceWriteScope(actor, body, res);
  if (!scope) return;
  if (!Array.isArray(body.dates)) {
    res.status(400).json({ error: 'እባክዎ ትክክለኛ የቀናት ዝርዝር ያስገቡ።' });
    return;
  }
  const dates = sanitizeAttDateOrder(body.dates);
  const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
  store.attendanceColumnOrders.set(orderKey, dates);
  res.json({ ok: true, key: orderKey, department: scope.department, class_id: scope.classId, dates });
});

// Reports
app.get('/api/reports', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  await syncDeletedDriveRecords();
  const actor = req.actor;
  const deptFilter = parseRecordDepartment(req.query.department);
  let rows = Array.from(store.reports.values()).map((r) => ({
    ...r,
    submitterName: store.users.get(r.submittedBy)?.fullName || '',
  }));
  if (ADMIN_STAFF_ROLES.includes(actor.role)) {
    if (deptFilter) {
      rows = rows.filter((x) => parseRecordDepartment(x.department) === deptFilter);
    }
  } else if (actor.role === 'dept_head' && actor.department) {
    rows = rows.filter((x) => x.department === actor.department);
  } else {
    rows = [];
  }
  rows.sort(sortNewest);
  res.json({ reports: rows.map((r) => publicFileRecord(r, 'report')) });
}));

app.post('/api/reports', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (actor.role !== 'dept_head' || !actor.department) {
    res.status(403).json({ error: 'ሪፖርት ማቅረብ የሚችሉት የክፍል ተመዳቢ ሀላፊዎች ብቻ ናቸው።' });
    return;
  }
  if (!body.title || !body.content) {
    res.status(400).json({ error: 'እባክዎ የሪፖርቱን ርዕስና የፅሁፍ ዝርዝር ያስገቡ።' });
    return;
  }

  let pdfName: string | null = null;
  let storageKey: string | null = null;
  let uploadId: string | null = null;
  let googleDriveFileIds: Array<string | null> = [];
  let expectedDriveChunks: number | undefined;
  let telegramFileIds: Array<string | null> = [];
  let telegramMessageId: number | null = null;
  let telegramBackedUpAt: string | null = null;
  let telecloudBucket: string | null = null;
  let telecloudObjectKey: string | null = null;
  let telecloudEtag: string | null = null;
  let telecloudSizeBytes: number | null = null;
  let teledriveFileId: string | null = null;
  let providerId: string | null = null;
  let providerEdition: 'senapati484' | 'teldrive' | null = null;
  let storageMode: string | null = null;
  let retentionPolicy: 'TEMP_21_DAYS' | 'UNTIL_UPLOADER_DELETED' = 'TEMP_21_DAYS';
  let remoteChannelId: string | null = null;
  let remoteMsgId: number | null = null;
  let sha256Hash: string | null = null;
  let isPermanentReport = false;
  let backupStatus: string = 'pending';
  let reportResourceType: string | null = null;
  let reportFileSize: number | null = null;
  let reportMimeType: string | null = null;
  let previewMsgId: number | null = null;
  if (body.uploadId) {
    const stored = finalizeToStoredFile(String(body.uploadId).trim(), actor.id);
    if (!stored) {
      res.status(400).json({ error: 'የሪፖርት ማያያዣ ፋይሉን መመዝገብ አልተቻለም።' });
      return;
    }
    pdfName = stored.fileName;
    reportResourceType = resourceType(stored.fileName, stored.mimeType) || 'pdf';
    reportFileSize = (stored as any).fileSize ?? null;
    reportMimeType = stored.mimeType || null;
    storageKey = stored.fileKey;
    uploadId = stored.uploadId;
    googleDriveFileIds = stored.googleDriveFileIds;
    expectedDriveChunks = stored.expectedDriveChunks;
    telegramFileIds = stored.telegramFileIds;
    telegramMessageId = stored.telegramMessageId ?? null;
    telegramBackedUpAt = stored.telegramBackedUpAt ?? null;
    telecloudBucket = stored.telecloudBucket ?? null;
    telecloudObjectKey = stored.telecloudObjectKey ?? null;
    telecloudEtag = stored.telecloudEtag ?? null;
    telecloudSizeBytes = stored.telecloudSizeBytes ?? null;
    teledriveFileId = stored.teledriveFileId ?? null;
    providerId = stored.providerId ?? null;
    providerEdition = stored.providerEdition ?? null;
    storageMode = stored.storageMode ?? null;
    isPermanentReport =
      stored.retentionPolicy === 'UNTIL_UPLOADER_DELETED' ||
      stored.providerId === 'TELEDRIVE' ||
      stored.storageMode === 'teledrive' ||
      Boolean(stored.teledriveFileId) ||
      Boolean(stored.telecloudObjectKey);
    retentionPolicy = isPermanentReport ? 'UNTIL_UPLOADER_DELETED' : 'TEMP_21_DAYS';
    remoteChannelId = stored.remoteChannelId ?? null;
    remoteMsgId = stored.remoteMsgId ?? null;
    previewMsgId = (stored as any).previewMsgId ?? null;
    sha256Hash = stored.sha256Hash ?? null;
    backupStatus = stored.backupStatus || computeBackupStatus(stored, getTelegramConfig());
  }

  const id = nextId('reports');
  const r = {
    id,
    department: actor.department,
    submittedBy: actor.id,
    title: String(body.title).trim(),
    content: String(body.content).trim(),
    pdfUrl: null,
    pdfName,
    resourceType: reportResourceType,
    fileSize: reportFileSize,
    mimeType: reportMimeType,
    uploadId,
    storageKey,
    googleDriveFileIds,
    expectedDriveChunks,
    telegramFileIds,
    telegramMessageId,
    telegramBackedUpAt,
    telecloudBucket,
    telecloudObjectKey,
    telecloudEtag,
    telecloudSizeBytes,
    teledriveFileId,
    providerId,
    providerEdition,
    storageMode,
    retentionPolicy,
    remoteChannelId,
    remoteMsgId,
    previewMsgId,
    sha256Hash,
    backupStatus,
    expiresAt: storageKey && !isPermanentReport ? Date.now() + FILE_TTL_MS : null,
    status: 'pending',
    createdAt: now(),
  };
  store.reports.set(id, r);
  res.status(201).json({ report: { ...publicFileRecord(r, 'report'), submitterName: actor.fullName } });
});

function handleReviewReport(req: AuthedRequest, res: Response) {
  if (!ADMIN_STAFF_ROLES.includes(req.actor.role)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const r = store.reports.get(Number(req.params.id));
  if (r) {
    r.status = req.body?.status === 'reviewed' ? 'reviewed' : 'pending';
    store.reports.set(r.id, r);
  }
  res.json({ ok: true });
}

function handleDeleteReport(req: AuthedRequest, res: Response) {
  const id = Number(req.params.id);
  const r = store.reports.get(id);
  if (!r) {
    res.status(404).json({ error: 'ሪፖርቱ አልተገኘም።' });
    return;
  }
  if (isTeleDriveOwnedRecord(r)) {
    if (Number(r.submittedBy) !== Number(req.actor.id)) {
      res.status(403).json({ error: 'ይህ TeleDrive ፋይል እስኪሰረዝ ድረስ የሚቆይ ሲሆን መሰረዝ የሚችለው የጫነው ተጠቃሚ ብቻ ነው።' });
      return;
    }
    void deleteTeleDriveRemoteObjectServer(r);
  } else if (!['admin', 'head', 'deputy'].includes(req.actor.role) && !(req.actor.role === 'dept_head' && r.submittedBy === req.actor.id)) {
    res.status(403).json({ error: 'ይህን ሪፖርት ለመሰረዝ ፈቃድ የለዎትም።' });
    return;
  }
  if (Array.isArray(r.googleDriveFileIds)) void trashGoogleDriveFiles(r.googleDriveFileIds);
  if (r.telecloudObjectKey) void deleteTeleCloudObjectServer(r);
  if (r.storageKey) {
    const sf = store.storedFiles.get(r.storageKey);
    if (sf?.tempFilePath) void fs.promises.unlink(sf.tempFilePath).catch(() => {});
    store.storedFiles.delete(r.storageKey);
  }
  store.reports.delete(id);
  res.json({ ok: true });
}

app.patch('/api/reports/:id', requireAuth, handleReviewReport);
app.patch('/api/departments/reports/:id', requireAuth, handleReviewReport);
app.delete('/api/reports/:id', requireAuth, handleDeleteReport);
app.delete('/api/departments/reports/:id', requireAuth, handleDeleteReport);

// Directives
app.get('/api/directives', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  let rows = Array.from(store.directives.values()).map((d) => {
    const u = store.users.get(d.senderId);
    return { ...d, senderName: u?.fullName || '', senderRole: u?.role || '' };
  });
  if (ADMIN_STAFF_ROLES.includes(actor.role)) {
    // all
  } else if (actor.role === 'dept_head' && actor.department) {
    rows = rows.filter((d) => d.targetDepartment === actor.department);
  } else if (actor.role === 'dept_member' && actor.department) {
    rows = rows.filter((d) => d.targetDepartment === actor.department && d.targetScope === 'dept_members');
  } else {
    rows = [];
  }
  rows.sort(sortNewest);
  res.json({ directives: rows });
});

app.post('/api/directives', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!body.title || !body.body) {
    res.status(400).json({ error: 'እባክዎ የትዕዛዙን ርዕስና ዝርዝር መልእክት ያስገቡ።' });
    return;
  }
  let target: string;
  let scope: 'dept_head' | 'dept_members';
  if (ADMIN_STAFF_ROLES.includes(actor.role)) {
    if (!body.targetDepartment) {
      res.status(400).json({ error: 'እባክዎ ትዕዛዙ የሚላክለትን ክፍል ይምረጡ።' });
      return;
    }
    target = body.targetDepartment;
    scope = 'dept_head';
  } else if (actor.role === 'dept_head' && actor.department) {
    target = actor.department;
    scope = 'dept_members';
  } else {
    res.status(403).json({ error: 'ትዕዛዝ ለማስተላለፍ ፈቃድ የለዎትም።' });
    return;
  }
  const id = nextId('directives');
  const d = {
    id,
    senderId: actor.id,
    targetDepartment: target,
    targetScope: scope,
    title: String(body.title).trim(),
    body: String(body.body).trim(),
    status: 'active',
    createdAt: now(),
  };
  store.directives.set(id, d);
  res.status(201).json({ directive: { ...d, senderName: actor.fullName, senderRole: actor.role } });
});

app.patch('/api/directives/:id', requireAuth, (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const d = store.directives.get(id);
  if (!d) {
    res.status(404).json({ error: 'ትዕዛዙ አልተገኘም።' });
    return;
  }
  if (!ADMIN_STAFF_ROLES.includes(req.actor.role) && req.actor.department !== d.targetDepartment) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  d.status = 'acknowledged';
  store.directives.set(id, d);
  res.json({ ok: true });
});

// Department materials
app.get('/api/dept-materials', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
  await syncDeletedDriveRecords();
  const actor = req.actor;
  let rows = Array.from(store.materials.values()).map((m) => ({
    ...m,
    uploaderName: store.users.get(m.uploadedBy)?.fullName || '',
  }));
  if (ADMIN_STAFF_ROLES.includes(actor.role)) {
    // all
  } else if (['dept_head', 'dept_member'].includes(actor.role) && actor.department) {
    rows = rows.filter((m) => m.department === actor.department);
  } else {
    rows = [];
  }
  rows.sort(sortNewest);
  res.json({ materials: rows.map((m) => publicFileRecord(m, 'material')) });
}));

app.post('/api/dept-materials', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (actor.role !== 'dept_head' || !actor.department) {
    res.status(403).json({ error: 'ለክፍል አባላት ፋይል መስጠት የሚችሉት የክፍሉ ተመዳቢ ሀላፊዎች ብቻ ናቸው።' });
    return;
  }
  if (!body.title || !body.uploadId) {
    res.status(400).json({ error: 'እባክዎ ርዕስና ፋይል ያስገቡ።' });
    return;
  }
  const stored = finalizeToStoredFile(String(body.uploadId).trim(), actor.id);
  const rType = stored ? resourceType(stored.fileName, stored.mimeType, body.fileType || body.resourceType) : null;
  if (!stored || !rType) {
    res.status(400).json({ error: 'የማይታወቅ የፋይል አይነት ነው።' });
    return;
  }
  const perms = getDeptPermission(actor.department);
  const cat = filePermissionCategory(stored.fileName, stored.mimeType);
  const allowed =
    cat === 'pdf'
      ? perms.allowPdf
      : cat === 'excel'
      ? perms.allowExcel
      : cat === 'ppt'
      ? perms.allowPpt
      : cat === 'audio'
      ? perms.allowAudio
      : cat === 'video'
      ? perms.allowVideo
      : perms.allowDoc;
  if (!allowed) {
    res.status(403).json({ error: `ለዚህ ክፍል (${cat}) አይነት ፋይል መጫን አልተፈቀደም።` });
    return;
  }

  const rawGroupId = body.groupId ?? body.group_id;
  const groupId = rawGroupId ? String(rawGroupId).trim().slice(0, 80) : null;
  const rawPartIndex = body.partIndex ?? body.part_index;
  const parsedPartIndex = rawPartIndex !== undefined && rawPartIndex !== null && rawPartIndex !== '' ? Number(rawPartIndex) : null;
  const partIndex = parsedPartIndex !== null && Number.isInteger(parsedPartIndex) ? parsedPartIndex : null;
  const rawPartLabel = body.partLabel ?? body.part_label;
  const partLabel = rawPartLabel ? String(rawPartLabel).trim().slice(0, 127) : null;
  const rawPartFilename = body.partFilename ?? body.part_filename;
  const partFilename = rawPartFilename ? preserveFileName(rawPartFilename) : (groupId ? stored.fileName : null);

  const id = nextId('materials');
  const isPermanentMaterial =
    stored.retentionPolicy === 'UNTIL_UPLOADER_DELETED' ||
    stored.providerId === 'TELEDRIVE' ||
    stored.storageMode === 'teledrive' ||
    Boolean(stored.teledriveFileId) ||
    Boolean(stored.telecloudObjectKey);
  const m = {
    id,
    department: actor.department,
    title: String(body.title).trim(),
    description: String(body.description || '').trim(),
    fileType: rType,
    fileUrl: '',
    fileName: stored.fileName,
    uploadId: stored.uploadId,
    storageKey: stored.fileKey,
    googleDriveFileIds: stored.googleDriveFileIds,
    expectedDriveChunks: stored.expectedDriveChunks,
    telegramFileIds: stored.telegramFileIds,
    telegramMessageId: stored.telegramMessageId ?? null,
    telegramBackedUpAt: stored.telegramBackedUpAt ?? null,
    telecloudBucket: stored.telecloudBucket ?? null,
    telecloudObjectKey: stored.telecloudObjectKey ?? null,
    telecloudEtag: stored.telecloudEtag ?? null,
    telecloudSizeBytes: stored.telecloudSizeBytes ?? null,
    teledriveFileId: stored.teledriveFileId ?? null,
    providerId: stored.providerId ?? null,
    providerEdition: stored.providerEdition ?? null,
    storageMode: stored.storageMode ?? null,
    retentionPolicy: isPermanentMaterial ? 'UNTIL_UPLOADER_DELETED' : 'TEMP_21_DAYS',
    remoteChannelId: stored.remoteChannelId ?? null,
    remoteMsgId: stored.remoteMsgId ?? null,
    previewMsgId: stored.previewMsgId ?? null,
    sha256Hash: stored.sha256Hash ?? null,
    backupStatus: stored.backupStatus || computeBackupStatus(stored, getTelegramConfig()),
    telegramParts: stored.telegramParts,
    uploadedBy: actor.id,
    groupId,
    partIndex,
    partLabel,
    partFilename,
    expiresAt: isPermanentMaterial ? null : Date.now() + FILE_TTL_MS,
    createdAt: now(),
  };
  store.materials.set(id, m);
  res.status(201).json({ material: { ...publicFileRecord(m, 'material'), uploaderName: actor.fullName } });
});

function handleGetMaterials(req: AuthedRequest, res: Response) {
  const actor = req.actor;
  let rows = Array.from(store.materials.values()).map((m) => ({
    ...m,
    uploaderName: store.users.get(m.uploadedBy)?.fullName || '',
  }));
  if (ADMIN_STAFF_ROLES.includes(actor.role)) {
    // Full visibility
  } else if (['dept_head', 'dept_member'].includes(actor.role) && actor.department) {
    rows = rows.filter((m) => m.department === actor.department);
  } else {
    rows = [];
  }
  rows.sort(sortNewest);
  res.json({ materials: rows.map((m) => publicFileRecord(m, 'material')) });
}

app.get('/api/materials', requireAuth, handleGetMaterials);

function handleBatchCreateMaterials(req: AuthedRequest, res: Response) {
  const actor = req.actor;
  const body = req.body || {};
  const targetDept = String(body.department || body.deptId || actor.department || '').trim();
  if ((actor.role !== 'dept_head' && !['admin', 'head', 'deputy'].includes(actor.role)) || !targetDept) {
    res.status(403).json({ error: 'ለክፍል አባላት ፋይል መስጠት የሚችሉት የክፍሉ ተመዳቢ ሀላፊዎች ብቻ ናቸው።' });
    return;
  }
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) {
    res.status(400).json({ error: 'ቢያንስ አንድ ፋይል በBatch ውስጥ መካተት አለበት።' });
    return;
  }
  const batchTitle = String(body.title || '').trim();
  const sharedDesc = String(body.description || '').trim();
  const groupId = body.groupId ? String(body.groupId).trim().slice(0, 80) : (items.length > 1 ? `batch_${crypto.randomUUID().slice(0, 12)}` : null);
  const perms = getDeptPermission(targetDept);

  let cumulativeBytes = 0;
  const created: any[] = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx] || {};
    let stored: any = it.uploadId ? finalizeToStoredFile(String(it.uploadId).trim(), actor.id) : null;
    if (!stored && (it.teledriveFileId || it.remoteMsgId)) {
      const fname = preserveFileName(it.originalFileName || it.fileName || `file_${idx + 1}`);
      const mime = String(it.mimeType || mimeFor(fname));
      const fsize = Number(it.fileSize || 0);
      const remoteChannelId = String(it.remoteChannelId || 'me').trim() || 'me';
      const remoteMsgId = it.remoteMsgId != null ? Number(it.remoteMsgId) : null;
      const previewMsgId = it.previewMsgId != null ? Number(it.previewMsgId) : null;
      const teledriveFileId = String(it.teledriveFileId || `mtproto:${remoteChannelId}:${remoteMsgId}`).trim();
      stored = {
        fileKey: null,
        uploadId: it.uploadId || null,
        fileName: fname,
        fileSize: fsize,
        mimeType: mime,
        googleDriveFileIds: [],
        telegramFileIds: [],
        telegramMessageId: null,
        telegramBackedUpAt: null,
        telecloudBucket: null,
        telecloudObjectKey: null,
        telecloudEtag: null,
        telecloudSizeBytes: null,
        teledriveFileId,
        providerId: 'TELEDRIVE',
        providerEdition: it.providerEdition || 'senapati484',
        storageMode: 'teledrive',
        retentionPolicy: 'UNTIL_UPLOADER_DELETED',
        remoteChannelId,
        remoteMsgId,
        previewMsgId,
        sha256Hash: it.sha256Hash ? String(it.sha256Hash).trim().toLowerCase().slice(0, 64) : null,
        backupStatus: 'teledrive_backed_up',
        telegramParts: [],
      };
    }
    if (!stored || !stored.fileName) {
      res.status(400).json({ error: `በረድፍ #${idx + 1} ላይ ያለው ፋይል በትክክል አልተጠናቀቀም።` });
      return;
    }
    const fSize = Number(it.fileSize || stored.fileSize || 1);
    const val = validateUpload(stored.fileName, stored.mimeType || mimeFor(stored.fileName), fSize, { allowLargeTeledrive: true });
    if (val.error) {
      res.status((val as any).status || 413).json({ error: val.error });
      return;
    }
    const cat = filePermissionCategory(stored.fileName, stored.mimeType || '');
    const allowed =
      cat === 'pdf'
        ? perms.allowPdf
        : cat === 'excel'
        ? perms.allowExcel
        : cat === 'ppt'
        ? perms.allowPpt
        : cat === 'audio'
        ? perms.allowAudio
        : cat === 'video'
        ? perms.allowVideo
        : perms.allowDoc;
    if (!allowed) {
      res.status(403).json({ error: `ለዚህ ክፍል (${cat}) አይነት ፋይል መጫን አልተፈቀደም።` });
      return;
    }
    cumulativeBytes += fSize;
    if (cumulativeBytes > BATCH_MAX_BYTES) {
      res.status(413).json({ error: 'የተመረጡት ፋይሎች ድምር ከ 2 GB (2,000 MiB) Batch ገደብ በላይ ነው።' });
      return;
    }
    const rType = resourceType(stored.fileName, stored.mimeType || mimeFor(stored.fileName), it.fileType || it.resourceType);
    const hasTeleDrive =
      stored.providerId === 'TELEDRIVE' ||
      stored.storageMode === 'teledrive' ||
      Boolean(stored.teledriveFileId);
    const inferredProviderId = hasTeleDrive
      ? 'TELEDRIVE'
      : stored.providerId ||
        (stored.telecloudObjectKey
          ? 'TELECLOUD'
          : Array.isArray(stored.googleDriveFileIds) && stored.googleDriveFileIds.length > 0
          ? 'DRIVE'
          : Array.isArray(stored.telegramFileIds) && stored.telegramFileIds.length > 0
          ? 'TELEGRAM_BOT'
          : 'PORTAL');
    const inferredStorageMode =
      stored.storageMode ||
      (inferredProviderId === 'TELEDRIVE'
        ? 'teledrive'
        : inferredProviderId === 'TELECLOUD'
        ? 'telecloud'
        : inferredProviderId === 'DRIVE'
        ? 'drive_temp'
        : inferredProviderId === 'TELEGRAM_BOT'
        ? 'telegram_perm'
        : 'portal');
    const isPerm =
      stored.retentionPolicy === 'UNTIL_UPLOADER_DELETED' ||
      hasTeleDrive ||
      Boolean(stored.telecloudObjectKey) ||
      inferredStorageMode === 'telegram_perm' ||
      inferredStorageMode === 'both_redundant';
    const id = nextId('materials');
    const itemTitle = String(it.title || (batchTitle ? (items.length > 1 ? `${batchTitle} — ${stored.fileName}` : batchTitle) : stored.fileName)).trim();
    const m = {
      id,
      department: targetDept,
      title: itemTitle,
      description: String(it.description || sharedDesc || '').trim(),
      fileType: rType,
      fileUrl: '',
      fileName: stored.fileName,
      fileSize: fSize,
      uploadId: stored.uploadId,
      storageKey: stored.fileKey,
      googleDriveFileIds: stored.googleDriveFileIds || [],
      expectedDriveChunks: stored.expectedDriveChunks,
      telegramFileIds: stored.telegramFileIds || [],
      telegramMessageId: stored.telegramMessageId ?? null,
      telegramBackedUpAt: stored.telegramBackedUpAt ?? null,
      telecloudBucket: stored.telecloudBucket ?? null,
      telecloudObjectKey: stored.telecloudObjectKey ?? null,
      telecloudEtag: stored.telecloudEtag ?? null,
      telecloudSizeBytes: stored.telecloudSizeBytes ?? null,
      teledriveFileId: stored.teledriveFileId ?? null,
      providerId: inferredProviderId,
      providerEdition: stored.providerEdition ?? (hasTeleDrive ? 'senapati484' : null),
      storageMode: inferredStorageMode,
      retentionPolicy: isPerm ? 'UNTIL_UPLOADER_DELETED' : 'TEMP_21_DAYS',
      remoteChannelId: stored.remoteChannelId ?? null,
      remoteMsgId: stored.remoteMsgId ?? null,
      previewMsgId: stored.previewMsgId ?? null,
      sha256Hash: stored.sha256Hash ?? null,
      backupStatus: stored.backupStatus || computeBackupStatus(stored, getTelegramConfig()),
      telegramParts: stored.telegramParts,
      uploadedBy: actor.id,
      groupId,
      partIndex: groupId ? idx : null,
      partLabel: it.partLabel ? String(it.partLabel).trim().slice(0, 127) : (groupId ? `Part ${idx + 1}` : null),
      partFilename: groupId ? stored.fileName : null,
      expiresAt: isPerm ? null : Date.now() + FILE_TTL_MS,
      createdAt: now(),
    };
    created.push(m);
  }
  for (const m of created) store.materials.set(m.id, m);
  res.status(201).json({
    ok: true,
    groupId,
    materials: created.map((m) => ({ ...publicFileRecord(m, 'material'), uploaderName: actor.fullName })),
  });
}

app.post('/api/materials/batch', requireAuth, handleBatchCreateMaterials);
app.post('/api/dept-materials/batch', requireAuth, handleBatchCreateMaterials);
app.post('/api/departments/materials/batch', requireAuth, handleBatchCreateMaterials);

function handleDeleteMaterial(req: AuthedRequest, res: Response) {
  const id = Number(req.params.id);
  const m = store.materials.get(id);
  if (!m) {
    res.status(404).json({ error: 'ፋይሉ አልተገኘም።' });
    return;
  }
  if (isTeleDriveOwnedRecord(m)) {
    if (Number(m.uploadedBy) !== Number(req.actor.id)) {
      res.status(403).json({ error: 'ይህ TeleDrive ፋይል እስኪሰረዝ ድረስ የሚቆይ ሲሆን መሰረዝ የሚችለው የጫነው ተጠቃሚ ብቻ ነው።' });
      return;
    }
    void deleteTeleDriveRemoteObjectServer(m);
  } else if (!['admin', 'head', 'deputy'].includes(req.actor.role) && m.uploadedBy !== req.actor.id) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  if (m.uploadId) {
    const stage = store.uploads.get(m.uploadId);
    if (stage) {
      stage.cancelled = true;
      store.uploads.delete(m.uploadId);
    }
  }
  if (Array.isArray(m.googleDriveFileIds)) void trashGoogleDriveFiles(m.googleDriveFileIds);
  if (m.telecloudObjectKey) void deleteTeleCloudObjectServer(m);
  if (m.storageKey) {
    const sf = store.storedFiles.get(m.storageKey);
    if (sf?.tempFilePath) void fs.promises.unlink(sf.tempFilePath).catch(() => {});
    store.storedFiles.delete(m.storageKey);
  }
  store.materials.delete(id);
  res.json({ ok: true });
}

app.delete('/api/dept-materials/:id', requireAuth, handleDeleteMaterial);
app.delete('/api/materials/:id', requireAuth, handleDeleteMaterial);
app.delete('/api/departments/materials/:id', requireAuth, handleDeleteMaterial);

// Unified Named-Recipient Messaging & Orders
function canMessageTargetServer(actor: any, recipientRows: any[], settings: any, msgKind = 'MESSAGE', targetMode = 'DIRECT_USERS') {
  if (!actor || actor.status === 'PENDING' || actor.status === 'DISABLED') {
    return { ok: false, status: 403, error: 'ንቁ (ACTIVE) መለያ ያላቸው ተጠቃሚዎች ብቻ መልእክት መላክ ይችላሉ።' };
  }
  if (msgKind === 'ORDER' && settings?.restrict_order_to_leadership) {
    if (!['head', 'deputy', 'secretary', 'dept_head'].includes(actor.role)) {
      return { ok: false, status: 403, error: 'ትእዛዝ (ORDER) መላክ የተፈቀደው ለአመራሮችና ለክፍል ሀላፊዎች ብቻ ነው።' };
    }
  }
  if (actor.role === 'student') {
    if (targetMode !== 'DIRECT_USERS') {
      return { ok: false, status: 403, error: 'ተማሪዎች ለቡድን ወይም ለሁሉም መልእክት መላክ አይችሉም።' };
    }
    for (const r of recipientRows) {
      if (!r || r.status === 'PENDING' || r.status === 'DISABLED') {
        return { ok: false, status: 403, error: 'ንቁ (ACTIVE) ያልሆነ ተቀባይ መምረጥ አይቻልም።' };
      }
      if (r.role === 'student') {
        return { ok: false, status: 403, error: 'ተማሪ ለተማሪ መልእክት መላክ በጥብቅ የተከለከለ ነው (403 Forbidden)።' };
      }
      if (r.role === 'head' && !settings?.student_can_message_head) {
        return { ok: false, status: 403, error: 'ተማሪዎች ለዋና ሀላፊ መልእክት መላክ አሁን በSystem Settings ተዘግቷል።' };
      }
      if (['deputy', 'secretary', 'dept_member', 'accountant'].includes(r.role) && !settings?.student_can_message_members) {
        return { ok: false, status: 403, error: 'ተማሪዎች ለመምህራን እና ለየትኛውም የስራ ክፍል ሀላፊ ብቻ መላክ ይችላሉ።' };
      }
    }
    return { ok: true };
  }
  if (['dept_member', 'accountant'].includes(actor.role) && !['DIRECT_USERS', 'DEPARTMENT'].includes(targetMode)) {
    return { ok: false, status: 403, error: 'በስም ተቀባይ መርጠው ብቻ መላክ ይችላሉ።' };
  }
  if (isTeacherRole(actor.role) && !['DIRECT_USERS', 'GRADE', 'DIVISION'].includes(targetMode)) {
    return { ok: false, status: 403, error: 'ለተመረጡ ሰዎች ወይም ለክፍል ብቻ መላክ ይችላሉ።' };
  }
  if (actor.role === 'dept_head' && !['DIRECT_USERS', 'DEPARTMENT', 'GRADE', 'DIVISION'].includes(targetMode)) {
    return { ok: false, status: 403, error: 'ይህን የቡድን መላኪያ ዘዴ ለመጠቀም ፈቃድ የለዎትም።' };
  }
  return { ok: true };
}

function serializeAttachmentSummaryServer(msgId: string, att: any) {
  if (!att || !att.fileName) return null;
  return {
    fileName: att.fileName,
    resourceType: att.resourceType || att.fileType || 'doc',
    fileSize: att.fileSize ?? null,
    mimeType: att.mimeType || null,
    downloadUrl: `/api/files/download?kind=message&id=${encodeURIComponent(msgId)}`,
    previewUrl: `/api/files/preview?kind=message&id=${encodeURIComponent(msgId)}`,
    backupStatus: att.backupStatus || computeBackupStatus(att, getTelegramConfig()),
    driveBackedUp: Boolean(Array.isArray(att.googleDriveFileIds) && att.googleDriveFileIds.some(Boolean)),
    telegramBackedUp: Boolean(att.telegramFileId || (Array.isArray(att.telegramFileIds) && att.telegramFileIds.some(Boolean)) || (Array.isArray(att.telegramParts) && att.telegramParts.some((p: any) => Boolean(p?.telegramFileId)))),
    telecloudBackedUp: Boolean(att.telecloudObjectKey),
    teledriveBackedUp: Boolean(att.teledriveFileId || att.providerId === 'TELEDRIVE' || att.storageMode === 'teledrive'),
    teledriveFileId: att.teledriveFileId || null,
    providerId: att.providerId || null,
    providerEdition: att.providerEdition || null,
    storageMode: att.storageMode || null,
    retentionPolicy: att.retentionPolicy || null,
    remoteChannelId: att.remoteChannelId || null,
    remoteMsgId: att.remoteMsgId ?? null,
    previewMsgId: att.previewMsgId ?? null,
    sha256Hash: att.sha256Hash || null,
  };
}

app.get('/api/messaging/recipients', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  if (actor.status === 'PENDING') {
    res.status(403).json({ error: 'መለያዎ ገና አልጸደቀም።' });
    return;
  }
  touchUserPresenceServer(actor, false);
  const settings = store.systemSettings;
  const q = String(req.query.q || '').trim().toLowerCase();
  const activeUsers = Array.from(store.users.values()).filter((u) => u && u.status !== 'PENDING' && u.status !== 'DISABLED' && String(u.id) !== String(actor.id));
  const slim = (u: any) => ({ id: String(u.id), fullName: String(u.fullName || ''), role: u.role, department: u.department || null, assignedGrade: u.assignedGrade ?? null, lastSeenAt: u.lastSeenAt || null });

  if (actor.role === 'student') {
    const allowedRoles = new Set(['teacher', 'dept_head']);
    if (settings.student_can_message_head) allowedRoles.add('head');
    if (settings.student_can_message_members) {
      allowedRoles.add('dept_member');
      allowedRoles.add('accountant');
      allowedRoles.add('deputy');
      allowedRoles.add('secretary');
    }
    let list = activeUsers.filter((u) => allowedRoles.has(u.role)).map(slim);
    if (q) list = list.filter((u) => u.fullName.toLowerCase().includes(q));
    list.sort((a, b) => a.fullName.localeCompare(b.fullName));
    res.json({ recipients: list, restrictedToStaff: true, canMessageHead: Boolean(settings.student_can_message_head), canMessageMembers: Boolean(settings.student_can_message_members) });
    return;
  }

  let list = activeUsers.map(slim);
  if (q) list = list.filter((u) => u.fullName.toLowerCase().includes(q));
  list.sort((a, b) => a.fullName.localeCompare(b.fullName));
  res.json({ recipients: list, restrictedToStaff: false });
});

function buildServerInboxResponse(actor: any, kindFilter = '') {
  touchUserPresenceServer(actor, false);
  const items: any[] = [];
  let totalUnreadAll = 0;
  for (const m of store.directMessages.values()) {
    const rec = (m.recipients || []).find((r: any) => String(r.recipientId) === String(actor.id) && !r.recipientDeletedAt);
    if (!rec) continue;
    const matchesFilter = !kindFilter || kindFilter === 'ALL' || m.msgKind === kindFilter;
    if ((rec.deliveryStatus || 'UNREAD') === 'UNREAD') totalUnreadAll++;
    if (!matchesFilter) continue;
    const sender = store.users.get(Number(m.senderId));
    items.push({
      id: m.id,
      shardId: m.shardId || 'org01_s1',
      msgKind: m.msgKind,
      targetMode: m.targetMode,
      targetValue: m.targetValue,
      senderId: String(m.senderId),
      senderName: sender?.fullName || m.senderName || '',
      senderRole: sender?.role || m.senderRole || '',
      senderDepartment: sender?.department || null,
      senderLastSeenAt: sender?.lastSeenAt || null,
      title: m.title,
      body: m.body,
      attachmentMaterialId: m.attachmentMaterialId ?? null,
      attachment: serializeAttachmentSummaryServer(m.id, m.attachment),
      deliveryStatus: rec.deliveryStatus || 'UNREAD',
      readAt: rec.readAt || null,
      acknowledgedAt: rec.acknowledgedAt || null,
      createdAt: m.createdAt,
    });
  }
  items.sort(sortNewest);
  return { messages: items, unreadCount: totalUnreadAll, total: items.length };
}

app.get('/api/messages/inbox', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.status === 'PENDING') { res.status(403).json({ error: 'መለያዎ ገና አልጸደቀም።' }); return; }
  const kindFilter = String(req.query.kind || '').toUpperCase();
  res.json(buildServerInboxResponse(req.actor, kindFilter));
});

app.get('/api/messages/sent', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.status === 'PENDING') { res.status(403).json({ error: 'መለያዎ ገና አልጸደቀም።' }); return; }
  touchUserPresenceServer(req.actor, false);
  const sent: any[] = [];
  for (const m of store.directMessages.values()) {
    if (m.senderDeletedAt || String(m.senderId) !== String(req.actor.id)) continue;
    const recipients = (m.recipients || []).map((r: any) => {
      const recUser = store.users.get(Number(r.recipientId));
      return {
        recipientId: String(r.recipientId),
        recipientName: recUser?.fullName || r.recipientName || '',
        recipientRoleSnapshot: r.recipientRoleSnapshot || '',
        recipientLastSeenAt: recUser?.lastSeenAt || null,
        deliveryStatus: r.deliveryStatus || 'UNREAD',
        readAt: r.readAt || null,
        acknowledgedAt: r.acknowledgedAt || null,
      };
    });
    sent.push({
      id: m.id,
      shardId: m.shardId || 'org01_s1',
      msgKind: m.msgKind,
      targetMode: m.targetMode,
      targetValue: m.targetValue,
      senderId: String(m.senderId),
      senderName: req.actor.fullName,
      senderRole: req.actor.role,
      senderDepartment: req.actor.department || null,
      title: m.title,
      body: m.body,
      attachmentMaterialId: m.attachmentMaterialId ?? null,
      attachment: serializeAttachmentSummaryServer(m.id, m.attachment),
      createdAt: m.createdAt,
      recipients,
      recipientCount: recipients.length,
      readCount: recipients.filter((x: any) => x.deliveryStatus === 'READ' || x.deliveryStatus === 'ACKNOWLEDGED').length,
      acknowledgedCount: recipients.filter((x: any) => x.deliveryStatus === 'ACKNOWLEDGED').length,
    });
  }
  sent.sort(sortNewest);
  res.json({ messages: sent, total: sent.length });
});

app.get('/api/messages', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.status === 'PENDING') { res.status(403).json({ error: 'መለያዎ ገና አልጸደቀም።' }); return; }
  res.json(buildServerInboxResponse(req.actor));
});

app.post('/api/messages', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  if (actor.status === 'PENDING' || actor.status === 'DISABLED') {
    res.status(403).json({ error: 'ንቁ (ACTIVE) መለያ ያላቸው ተጠቃሚዎች ብቻ መልእክት መላክ ይችላሉ።' });
    return;
  }
  const settings = store.systemSettings;
  const rateLimit = Math.max(1, Math.min(120, Number(settings.message_rate_limit_per_min || 20)));
  const curMinute = Math.floor(Date.now() / 60000);
  const rl = store.msgRateLimits.get(actor.id);
  if (rl && rl.minute === curMinute && rl.count >= rateLimit) {
    res.status(429).json({ error: 'በደቂቃ ከተፈቀደው የመልእክት መላኪያ ገደብ በላይ ደርሰዋል።' });
    return;
  }
  const body = req.body || {};
  const msgKind = String(body.msgKind || 'MESSAGE').toUpperCase() === 'ORDER' ? 'ORDER' : 'MESSAGE';
  let targetMode = String(body.targetMode || '').toUpperCase();
  let targetValue: string | null = body.targetValue != null ? String(body.targetValue).trim() : null;
  if (!targetMode && body.targetType) {
    const legacyMap: Record<string, string> = { all: 'ALL', division: 'DIVISION', grade: 'GRADE', department: 'DEPARTMENT', teachers: 'TEACHERS', direct: 'DIRECT_USERS' };
    targetMode = legacyMap[String(body.targetType).toLowerCase()] || 'DIRECT_USERS';
  }
  if (!['DIRECT_USERS', 'ALL', 'DIVISION', 'GRADE', 'DEPARTMENT', 'TEACHERS'].includes(targetMode)) {
    targetMode = Array.isArray(body.recipientIds) && body.recipientIds.length > 0 ? 'DIRECT_USERS' : 'ALL';
  }
  const title = String(body.title || '').trim();
  const msgBody = String(body.body || '').trim();
  if (!title || !msgBody) {
    res.status(400).json({ error: 'እባክዎ የመልእክቱን ርዕስ እና ዝርዝር ይዘት ያስገቡ።' });
    return;
  }
  const allUsers = Array.from(store.users.values());
  const activeUsers = allUsers.filter((u) => u && u.status !== 'PENDING' && u.status !== 'DISABLED');
  let resolvedRecipients: any[] = [];
  if (targetMode === 'DIRECT_USERS') {
    const ids = [...new Set((Array.isArray(body.recipientIds) ? body.recipientIds : []).map((x: any) => String(x).trim()).filter(Boolean))];
    if (!ids.length) { res.status(400).json({ error: 'እባክዎ ቢያንስ አንድ ተቀባይ ይምረጡ።' }); return; }
    for (const rid of ids) {
      if (rid === String(actor.id)) continue;
      const u = allUsers.find((x) => String(x.id) === rid);
      if (!u) { res.status(404).json({ error: 'ከተመረጡት ተቀባዮች መካከል ያልተገኘ ተጠቃሚ አለ።' }); return; }
      if (u.status === 'PENDING' || u.status === 'DISABLED') { res.status(403).json({ error: 'ንቁ (ACTIVE) ያልሆነ ተቀባይ መምረጥ አይቻልም።' }); return; }
      resolvedRecipients.push(u);
    }
    if (!resolvedRecipients.length) { res.status(400).json({ error: 'እባክዎ ቢያንስ አንድ ሌላ ተቀባይ ይምረጡ።' }); return; }
    targetValue = resolvedRecipients.map((u) => u.fullName).slice(0, 3).join('፣ ') + (resolvedRecipients.length > 3 ? ` (+${resolvedRecipients.length - 3})` : '');
  } else if (targetMode === 'ALL') {
    resolvedRecipients = activeUsers.filter((u) => String(u.id) !== String(actor.id));
    targetValue = targetValue || 'all';
  } else if (targetMode === 'TEACHERS') {
    resolvedRecipients = activeUsers.filter((u) => isTeacherRole(u.role) && String(u.id) !== String(actor.id));
    targetValue = targetValue || 'teachers';
  } else if (targetMode === 'DIVISION') {
    resolvedRecipients = activeUsers.filter((u) => u.assignedGrade && division(u.assignedGrade) === targetValue && String(u.id) !== String(actor.id));
  } else if (targetMode === 'GRADE') {
    resolvedRecipients = activeUsers.filter((u) => Number(u.assignedGrade) === Number(targetValue) && String(u.id) !== String(actor.id));
  } else if (targetMode === 'DEPARTMENT') {
    resolvedRecipients = activeUsers.filter((u) => u.department === targetValue && String(u.id) !== String(actor.id));
  }
  const rbac = canMessageTargetServer(actor, resolvedRecipients, settings, msgKind, targetMode);
  if (!rbac.ok) { res.status(rbac.status || 403).json({ error: rbac.error }); return; }

  let attachmentMaterialId = body.attachmentMaterialId ? Number(body.attachmentMaterialId) : null;
  let attachment: any = null;
  if (body.uploadId) {
    const stored = finalizeToStoredFile(String(body.uploadId).trim(), actor.id);
    if (stored) {
      attachment = {
        fileName: stored.fileName,
        resourceType: resourceType(stored.fileName, stored.mimeType) || 'doc',
        fileSize: (stored as any).fileSize ?? null,
        mimeType: stored.mimeType || null,
        storageKey: stored.fileKey,
        googleDriveFileIds: stored.googleDriveFileIds,
        telegramFileId: (stored as any).telegramFileId ?? null,
        telegramMessageId: stored.telegramMessageId ?? null,
        telegramBackedUpAt: stored.telegramBackedUpAt ?? null,
        telegramFileIds: stored.telegramFileIds,
        telegramParts: stored.telegramParts,
        telecloudBucket: stored.telecloudBucket,
        telecloudObjectKey: stored.telecloudObjectKey,
        telecloudEtag: stored.telecloudEtag,
        telecloudSizeBytes: stored.telecloudSizeBytes,
        teledriveFileId: stored.teledriveFileId,
        providerId: stored.providerId,
        providerEdition: stored.providerEdition,
        storageMode: stored.storageMode,
        retentionPolicy: stored.retentionPolicy,
        remoteChannelId: stored.remoteChannelId,
        remoteMsgId: stored.remoteMsgId,
        previewMsgId: (stored as any).previewMsgId ?? null,
        sha256Hash: stored.sha256Hash,
        backupStatus: stored.backupStatus,
      };
    }
  } else if (attachmentMaterialId) {
    const mat = store.materials.get(attachmentMaterialId) || store.resources.get(attachmentMaterialId);
    if (mat) attachment = mat;
  }

  const messageId = 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 18);
  const createdAt = now();
  const msgObj = {
    id: messageId,
    shardId: 'org01_s1',
    msgKind,
    targetMode,
    targetValue,
    senderId: String(actor.id),
    senderName: actor.fullName,
    senderRole: actor.role,
    title,
    body: msgBody,
    attachmentMaterialId,
    attachment,
    senderDeletedAt: null as string | null,
    createdAt,
    recipients: resolvedRecipients.map((r) => ({
      recipientId: String(r.id),
      recipientName: r.fullName,
      recipientRoleSnapshot: r.role,
      deliveryStatus: 'UNREAD',
      readAt: null as string | null,
      acknowledgedAt: null as string | null,
      recipientDeletedAt: null as string | null,
    })),
  };
  store.directMessages.set(messageId, msgObj);
  store.msgRateLimits.set(actor.id, { minute: curMinute, count: (rl && rl.minute === curMinute ? rl.count : 0) + 1 });
  if (msgKind === 'ORDER') {
    recordAuditLog(actor, 'ORDER_SEND', 'message', messageId, `${title} -> ${resolvedRecipients.length} recipients`);
  }
  res.status(201).json({
    message: {
      id: messageId,
      shardId: 'org01_s1',
      msgKind,
      targetMode,
      targetValue,
      senderId: String(actor.id),
      senderName: actor.fullName,
      senderRole: actor.role,
      senderDepartment: actor.department || null,
      title,
      body: msgBody,
      attachmentMaterialId,
      attachment: serializeAttachmentSummaryServer(messageId, attachment),
      recipientCount: resolvedRecipients.length,
      createdAt,
    },
  });
});

app.patch('/api/messages/:id/ack', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const msgId = String(req.params.id || '');
  const m = store.directMessages.get(msgId);
  if (!m) { res.status(404).json({ error: 'መልእክቱ አልተገኘም።' }); return; }
  const rec = (m.recipients || []).find((r: any) => String(r.recipientId) === String(actor.id) && !r.recipientDeletedAt);
  if (!rec) { res.status(403).json({ error: 'የዚህ መልእክት ተቀባይ ስላልሆኑ ሁኔታውን መቀየር አይችሉም።' }); return; }
  const action = String(req.body?.action || 'ACKNOWLEDGED').toUpperCase() === 'READ' ? 'READ' : 'ACKNOWLEDGED';
  const nextStatus = action === 'READ' && rec.deliveryStatus === 'ACKNOWLEDGED' ? 'ACKNOWLEDGED' : action;
  const ts = now();
  rec.deliveryStatus = nextStatus;
  if (!rec.readAt) rec.readAt = ts;
  if (nextStatus === 'ACKNOWLEDGED' && !rec.acknowledgedAt) rec.acknowledgedAt = ts;
  if (m.msgKind === 'ORDER' && nextStatus === 'ACKNOWLEDGED') {
    recordAuditLog(actor, 'ORDER_ACKNOWLEDGE', 'message', msgId, `Acknowledged order: ${m.title}`);
  }
  res.json({
    ok: true,
    messageId: msgId,
    deliveryStatus: nextStatus,
    readAt: rec.readAt || null,
    acknowledgedAt: rec.acknowledgedAt || null,
  });
});

app.delete('/api/messages/:id', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const msgId = String(req.params.id || '');
  const m = store.directMessages.get(msgId);
  if (!m) { res.status(404).json({ error: 'መልእክቱ አልተገኘም።' }); return; }
  const ts = now();
  let updated = false;
  if (String(m.senderId) === String(actor.id)) { m.senderDeletedAt = m.senderDeletedAt || ts; updated = true; }
  const rec = (m.recipients || []).find((r: any) => String(r.recipientId) === String(actor.id));
  if (rec) { rec.recipientDeletedAt = rec.recipientDeletedAt || ts; updated = true; }
  if (!updated) { res.status(403).json({ error: 'መልእክቱን ለማጥፋት ፈቃድ የለዎትም።' }); return; }
  res.json({ ok: true, softDeleted: true });
});

// Finance Double-Entry & Immutable Ledger
function financeAccess(actor: any, write = false): string | null {
  const hasFinance = hasActorPerm(actor, 'finance');
  if (!['admin', 'head', 'deputy', 'accountant'].includes(actor?.role) && !hasFinance) return 'የፋይናንስ መረጃን ለማየት ፈቃድ የለዎትም።';
  if (write && !['accountant', 'head'].includes(actor.role) && !hasFinance) return 'የሂሳብ መዝገብ ለመቀየር የሂሳብ ሹም ወይም የዋና ሀላፊ ፈቃድ ያስፈልጋል።';
  return null;
}

function publicTransaction(tx: any) {
  const { receiptStorageKey: _rsk, ...rest } = tx;
  return rest;
}

app.get('/api/finance', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, false);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const month = String(req.query.month || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) {
    res.status(400).json({ error: 'የወሩ ቅርጽ ትክክል አይደለም።' });
    return;
  }
  const from = String(req.query.from || '');
  const to = String(req.query.to || '');
  const type = String(req.query.type || '');
  const category = String(req.query.category || '');

  const allTx = Array.from(store.financeTransactions.values());
  let totalIncomeCents = 0;
  let totalExpenseCents = 0;
  for (const t of allTx) {
    if (t.status === 'voided') continue;
    const cents = Number(t.amountCents ?? Math.round(Number(t.amount || 0) * 100));
    if (t.type === 'income') totalIncomeCents += cents;
    else if (t.type === 'expense') totalExpenseCents += cents;
  }

  let filtered = allTx.slice();
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) filtered = filtered.filter((t) => t.transactionDate >= from);
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) filtered = filtered.filter((t) => t.transactionDate <= to);
  if (['income', 'expense'].includes(type)) filtered = filtered.filter((t) => t.type === type);
  if (category) filtered = filtered.filter((t) => t.category === category || t.categoryId === category);

  filtered.sort((a, b) => String(b.transactionDate).localeCompare(String(a.transactionDate)) || String(b.createdAt).localeCompare(String(a.createdAt)));

  const members = Array.from(store.users.values()).filter((u) => ['student', 'dept_member'].includes(u.role) && u.status !== 'PENDING');
  const contributions = members
    .map((u) => {
      const c = store.memberContributions.get(`${u.id}:${month}`);
      return {
        memberId: u.id,
        memberName: u.fullName,
        role: u.role,
        grade: u.assignedGrade || null,
        status: c?.status || 'unpaid',
        amount: Number(c?.amount || 0),
        expectedCents: Number(c?.expectedCents || 0),
        paidCents: Number(c?.paidCents || 0),
        transactionId: c?.transactionId || null,
        paidAt: c?.paidAt || null,
      };
    })
    .sort((a, b) => a.memberName.localeCompare(b.memberName));

  res.json({
    accounts: Array.from(store.financeAccounts.values()),
    categories: Array.from(store.financeCategories.values()),
    transactions: filtered.map(publicTransaction),
    summary: {
      totalIncome: totalIncomeCents / 100,
      totalExpenses: totalExpenseCents / 100,
      balance: (totalIncomeCents - totalExpenseCents) / 100,
    },
    contributions,
    auditLogs: store.auditLogs.filter((l) => String(l.entity_type || '').startsWith('finance')).slice(0, 100),
    month,
    canWrite: ['accountant', 'head'].includes(req.actor.role) || hasActorPerm(req.actor, 'finance'),
  });
});

app.post('/api/finance/accounts', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const accountType = ['cash', 'bank', 'mobile'].includes(body.accountType) ? body.accountType : 'cash';
  if (!name) {
    res.status(400).json({ error: 'የሂሳብ መዝገብ ስም ያስገቡ።' });
    return;
  }
  const id = `acc_${crypto.randomUUID().slice(0, 8)}`;
  const account = { id, name, accountType, currentBalanceCents: 0, isActive: true, createdAt: now() };
  store.financeAccounts.set(id, account);
  recordAuditLog(req.actor, 'FINANCE_ACCOUNT_CREATE', 'finance_account', id, name);
  res.status(201).json({ account });
});

app.post('/api/finance/transactions', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const body = req.body || {};
  const type = body.type;
  const category = String(body.category || body.categoryId || 'other');
  const accountId = String(body.accountId || 'acc_cash');
  const amountCents = body.amountCents != null ? Math.round(Number(body.amountCents)) : Math.round(Number(body.amount || 0) * 100);
  const date = String(body.transactionDate || new Date().toISOString().slice(0, 10));

  if (!['income', 'expense'].includes(type) || !Number.isInteger(amountCents) || amountCents <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'የገቢ/ወጪ መረጃውን በትክክል ያስገቡ።' });
    return;
  }

  let receiptStorageKey: string | null = null;
  let receiptFileName: string | null = null;
  if (body.receiptUploadId) {
    const stored = finalizeToStoredFile(String(body.receiptUploadId).trim(), req.actor.id);
    if (!stored) {
      res.status(400).json({ error: 'የደረሰኙ ፋይል አልተገኘም፤ እባክዎ እንደገና ይጫኑ።' });
      return;
    }
    receiptStorageKey = stored.fileKey;
    receiptFileName = stored.fileName;
  }

  const status = body.requireApproval ? 'pending' : 'approved';
  const id = crypto.randomUUID().replace(/-/g, '');
  const txCode = `TX-${date.slice(0, 4)}-${id.slice(0, 5).toUpperCase()}`;
  const tx = {
    id,
    txCode,
    type,
    category,
    accountId,
    categoryId: category,
    amount: amountCents / 100,
    amountCents,
    description: String(body.description || '').trim(),
    partyName: String(body.partyName || '').trim(),
    memberId: body.memberId ? Number(body.memberId) : null,
    dateEt: String(body.dateEt || ''),
    transactionDate: date,
    status,
    reversalOfId: null,
    recordedBy: String(req.actor.id),
    approvedBy: status === 'approved' ? String(req.actor.id) : null,
    receiptFileName,
    receiptStorageKey,
    createdAt: now(),
  };
  store.financeTransactions.set(id, tx);
  if (status === 'approved') {
    const acc = store.financeAccounts.get(accountId);
    if (acc) {
      acc.currentBalanceCents += type === 'income' ? amountCents : -amountCents;
      store.financeAccounts.set(accountId, acc);
    }
  }
  recordAuditLog(req.actor, 'FINANCE_TX_CREATE', 'finance_transaction', id, `${txCode} ${type} ${(amountCents / 100).toFixed(2)} (${status})`);
  res.status(201).json({ ok: true, id, txCode, transaction: publicTransaction(tx) });
});

app.post('/api/finance/transactions/:id/approve', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const id = String(req.params.id);
  const tx = store.financeTransactions.get(id);
  if (!tx) {
    res.status(404).json({ error: 'ግብይቱ አልተገኘም።' });
    return;
  }
  if (tx.status !== 'pending') {
    res.status(409).json({ error: 'ይህ ግብይት ቀድሞ ተወስኗል።' });
    return;
  }
  tx.status = 'approved';
  tx.approvedBy = String(req.actor.id);
  store.financeTransactions.set(id, tx);
  const acc = store.financeAccounts.get(tx.accountId || 'acc_cash');
  if (acc) {
    acc.currentBalanceCents += tx.type === 'income' ? Number(tx.amountCents || 0) : -Number(tx.amountCents || 0);
    store.financeAccounts.set(acc.id, acc);
  }
  recordAuditLog(req.actor, 'FINANCE_TX_APPROVE', 'finance_transaction', id, `Approved ${tx.txCode || id}`);
  res.json({ ok: true });
});

app.post('/api/finance/transactions/:id/reverse', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const id = String(req.params.id);
  const tx = store.financeTransactions.get(id);
  if (!tx) {
    res.status(404).json({ error: 'ግብይቱ አልተገኘም።' });
    return;
  }
  if (tx.status === 'voided') {
    res.status(409).json({ error: 'ይህ ግብይት ቀድሞ ተሰርዟል (Voided)።' });
    return;
  }
  const reason = String(req.body?.reason || 'ማስተካከያ (Reversal)').trim();
  const revId = crypto.randomUUID().replace(/-/g, '');
  const revCode = `REV-${tx.txCode || id.slice(0, 6)}`;
  const origCents = Number(tx.amountCents ?? Math.round(Number(tx.amount || 0) * 100));
  const oppType = tx.type === 'income' ? 'expense' : 'income';

  const wasApproved = tx.status === 'approved';
  tx.status = 'voided';
  store.financeTransactions.set(id, tx);

  const revTx = {
    id: revId,
    txCode: revCode,
    type: oppType,
    category: tx.category,
    accountId: tx.accountId || 'acc_cash',
    categoryId: tx.categoryId || tx.category,
    amount: origCents / 100,
    amountCents: origCents,
    description: `Reversal of ${tx.txCode || id}: ${reason}`,
    partyName: tx.partyName || '',
    memberId: tx.memberId || null,
    dateEt: tx.dateEt || '',
    transactionDate: now().slice(0, 10),
    status: 'approved',
    reversalOfId: id,
    recordedBy: String(req.actor.id),
    approvedBy: String(req.actor.id),
    receiptFileName: null,
    receiptStorageKey: null,
    createdAt: now(),
  };
  store.financeTransactions.set(revId, revTx);

  if (wasApproved) {
    const acc = store.financeAccounts.get(tx.accountId || 'acc_cash');
    if (acc) {
      acc.currentBalanceCents += tx.type === 'income' ? -origCents : origCents;
      store.financeAccounts.set(acc.id, acc);
    }
  }
  recordAuditLog(req.actor, 'FINANCE_TX_REVERSE', 'finance_transaction', id, `Reversed ${tx.txCode || id} -> ${revCode}: ${reason}`);
  res.json({ ok: true, reversalId: revId, reversalCode: revCode });
});

app.delete('/api/finance/transactions/:id', requireAuth, (_req, res) => {
  res.status(405).json({ error: 'ግብይት በቀጥታ አይሰረዝም (Immutable Ledger)፤ እባክዎ በተቃራኒ ማስተካከያ (Reversal) ይጠቀሙ።' });
});

app.post('/api/finance/contributions', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const body = req.body || {};
  const memberId = String(body.memberId || '');
  const month = String(body.month || '');
  const status = body.status === 'paid' ? 'paid' : 'unpaid';
  const amount = Number(body.amount || 0);

  if (!/^\d+$/.test(memberId) || !/^\d{4}-\d{2}$/.test(month) || !Number.isFinite(amount) || amount < 0) {
    res.status(400).json({ error: 'የወርሃዊ መዋጮ መረጃው ትክክል አይደለም።' });
    return;
  }
  const user = store.users.get(Number(memberId));
  if (!user || !['student', 'dept_member'].includes(user.role)) {
    res.status(404).json({ error: 'አባሉ አልተገኘም።' });
    return;
  }

  const amountCents = Math.round(amount * 100);
  const key = `${memberId}:${month}`;
  const old = store.memberContributions.get(key);
  let transactionId: string | null = old?.transactionId || null;

  if (status === 'paid' && !transactionId && amountCents > 0) {
    transactionId = crypto.randomUUID().replace(/-/g, '');
    const txCode = `DUE-${month.replace('-', '')}-${memberId}`;
    store.financeTransactions.set(transactionId, {
      id: transactionId,
      txCode,
      type: 'income',
      category: 'monthly_contribution',
      accountId: 'acc_cash',
      categoryId: 'cat_monthly',
      amount,
      amountCents,
      description: `ወርሃዊ መዋጮ (${month})`,
      partyName: user.fullName,
      memberId: Number(memberId),
      dateEt: '',
      transactionDate: `${month}-01`,
      status: 'approved',
      reversalOfId: null,
      recordedBy: String(req.actor.id),
      approvedBy: String(req.actor.id),
      receiptFileName: null,
      receiptStorageKey: null,
      createdAt: now(),
    });
    const cash = store.financeAccounts.get('acc_cash');
    if (cash) {
      cash.currentBalanceCents += amountCents;
      store.financeAccounts.set('acc_cash', cash);
    }
  }

  store.memberContributions.set(key, {
    memberId: Number(memberId),
    month,
    status,
    amount,
    expectedCents: amountCents,
    paidCents: status === 'paid' ? amountCents : 0,
    transactionId,
    recordedBy: String(req.actor.id),
    paidAt: status === 'paid' ? now().slice(0, 10) : null,
  });

  recordAuditLog(req.actor, 'FINANCE_DUES_UPDATE', 'finance_dues', `${memberId}:${month}`, `${user.fullName}: ${status} ${amount}`);
  res.json({ ok: true, memberId: Number(memberId), month, status, amount, transactionId });
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

app.use('/api', (err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) return;
  if (err?.type === 'entity.too.large' || err?.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ error: 'የፋይሉ ወይም የመረጃው መጠን ከተፈቀደው ገደብ በልጧል።' });
    return;
  }
  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({ error: 'የተላከው JSON መረጃ ትክክል አይደለም።' });
    return;
  }
  console.error('Unhandled API error:', err);
  res.status(Number(err?.status) || 500).json({
    error: typeof err?.message === 'string' && err.message.trim() ? err.message : 'የአገልጋይ ስህተት ተከስቷል።',
  });
});

async function startServer() {
  await seedDatabase();

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      appType: 'spa',
    });
    app.get('/@vite/client', asyncHandler(async (_req, res, next) => {
      const transformed = await vite.transformRequest('/@vite/client');
      if (!transformed?.code) {
        next();
        return;
      }
      const patched = transformed.code
        .replace(/transport\.connect\(createHMRHandler\(handleMessage\)\);?/g, 'void 0;')
        .replace(/setupForwardConsoleHandler\(transport,\s*forwardConsole\);?/g, 'void 0;');
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(patched);
    }));
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(
      express.static(distDir, {
        etag: true,
        setHeaders: (res, filePath) => {
          const rel = path.relative(distDir, filePath).replace(/\\/g, '/');
          if (rel.startsWith('assets/') || rel.startsWith('fonts/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (rel === 'index.html' || rel === 'sw-stream.js') {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`SENBET server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start SENBET server:', err);
  process.exit(1);
});
