import { Buffer } from 'buffer';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { ConnectionTCPObfuscated } from 'telegram/network/connection';
import { returnBigInt, readBigIntFromBuffer, generateRandomBytes } from 'telegram/Helpers';
import type { RemoteUploadRef, TeleDriveEdition } from '../types';
import {
  TELEDRIVE_TG_PART_BYTES,
  TELEDRIVE_BIG_FILE_THRESHOLD,
  MAX_PENDING_WRITE_BYTES,
  MIN_MTPROTO_WORKERS,
  GLOBAL_MTPROTO_WORKERS,
  MAX_MTPROTO_WORKERS,
  TELEDRIVE_CATALOG_MARKER,
  TELEDRIVE_CHANNEL_TITLE,
  type BrowserTeleDriveState,
  type StoredVaultPayload,
  type UploadCheckpoint,
} from './teledriveConstants';

export {
  TELEDRIVE_TG_PART_BYTES,
  TELEDRIVE_BIG_FILE_THRESHOLD,
  MAX_PENDING_WRITE_BYTES,
  MIN_MTPROTO_WORKERS,
  GLOBAL_MTPROTO_WORKERS,
  MAX_MTPROTO_WORKERS,
  TELEDRIVE_CATALOG_MARKER,
  TELEDRIVE_CHANNEL_TITLE,
  type BrowserTeleDriveState,
  type StoredVaultPayload,
  type UploadCheckpoint,
};

const WEB_DC_HOSTS: Record<number, string> = {
  1: 'pluto.web.telegram.org',
  2: 'venus.web.telegram.org',
  3: 'aurora.web.telegram.org',
  4: 'vesta.web.telegram.org',
  5: 'flora.web.telegram.org',
};

const IDB_NAME = 'senbet_teledrive_vault';
const IDB_VERSION = 1;
const STORE_SESSIONS = 'sessions';
const STORE_CHECKPOINTS = 'checkpoints';
const VAULT_SECRET_LS_KEY = 'senbet_td_vault_salt_v1';

// ---------------- Bounded 4 MB Async FIFO WebSocket Transport ----------------
class BoundedPromisedWebSocket {
  private client: WebSocket | undefined = undefined;
  private stream: Buffer = Buffer.alloc(0);
  private closed = true;
  private canRead: Promise<boolean> | undefined = undefined;
  private resolveRead: ((val: boolean) => void) | undefined = undefined;
  private writeQueue: Array<Uint8Array | Buffer | ArrayBuffer> = [];
  private queuedWriteBytes = 0;
  private draining = false;

  getWebSocketLink(ip: string, port: number, testServers = false): string {
    return `${port === 443 ? 'wss' : 'ws'}://${ip}:${port}/apiws${testServers ? '_test' : ''}`;
  }

  getPendingWriteBytes(): number {
    const wsBuffered = this.client ? Number(this.client.bufferedAmount || 0) : 0;
    return wsBuffered + this.queuedWriteBytes;
  }

  async connect(port: number, ip: string, testServers = false): Promise<this> {
    this.stream = Buffer.alloc(0);
    this.closed = false;
    this.canRead = undefined;
    this.resolveRead = undefined;
    this.writeQueue = [];
    this.queuedWriteBytes = 0;
    this.draining = false;

    const wsUrl = this.getWebSocketLink(ip, port, testServers);
    const ws = new WebSocket(wsUrl, 'binary');
    ws.binaryType = 'arraybuffer';
    this.client = ws;

    return new Promise((resolve, reject) => {
      let settled = false;
      ws.onopen = () => {
        settled = true;
        resolve(this);
      };
      ws.onmessage = async (event: MessageEvent) => {
        try {
          const raw = event.data;
          let chunk: Buffer;
          if (raw instanceof ArrayBuffer) {
            chunk = Buffer.from(raw);
          } else if (ArrayBuffer.isView(raw)) {
            chunk = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
          } else if (raw && typeof raw.arrayBuffer === 'function') {
            chunk = Buffer.from(await raw.arrayBuffer());
          } else {
            chunk = Buffer.from(raw || []);
          }
          if (chunk.length > 0) {
            this.stream = Buffer.concat([this.stream, chunk]);
            if (this.resolveRead) {
              const fn = this.resolveRead;
              this.resolveRead = undefined;
              fn(true);
            }
          }
        } catch {
          // ignore malformed frame
        }
      };
      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error('Telegram WebSocket connection failed'));
        }
      };
      ws.onclose = () => {
        this.closed = true;
        if (this.resolveRead) {
          const fn = this.resolveRead;
          this.resolveRead = undefined;
          fn(false);
        }
        if (!settled) {
          settled = true;
          reject(new Error('Telegram WebSocket closed before connecting'));
        }
      };
    });
  }

  async read(number: number): Promise<Buffer> {
    if (this.closed && this.stream.length === 0) {
      throw new Error('WebSocket was closed');
    }
    while (this.stream.length === 0) {
      if (this.closed) throw new Error('WebSocket was closed');
      if (!this.canRead) {
        this.canRead = new Promise((resolve) => {
          this.resolveRead = resolve;
        });
      }
      await this.canRead;
      this.canRead = undefined;
    }
    const toReturn = this.stream.subarray(0, number);
    this.stream = this.stream.subarray(number);
    return Buffer.from(toReturn);
  }

  async readExactly(number: number): Promise<Buffer> {
    let readData = Buffer.alloc(0);
    while (readData.length < number) {
      const needed = number - readData.length;
      const chunk = await this.read(needed);
      if (!chunk || chunk.length === 0) {
        throw new Error('WebSocket closed before reading requested bytes');
      }
      readData = Buffer.concat([readData, chunk]);
    }
    return readData;
  }

  async readAll(): Promise<Buffer> {
    if (this.stream.length === 0) {
      return this.read(65536);
    }
    const out = this.stream;
    this.stream = Buffer.alloc(0);
    return Buffer.from(out);
  }

  write(data: Uint8Array | Buffer | ArrayBuffer): void {
    if (this.closed || !this.client) {
      throw new Error('WebSocket was closed');
    }
    const len = data instanceof ArrayBuffer ? data.byteLength : data.byteLength;
    this.writeQueue.push(data);
    this.queuedWriteBytes += len;
    void this.drainWriteQueue();
  }

  private async drainWriteQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.writeQueue.length > 0 && !this.closed && this.client) {
        if (this.client.readyState !== WebSocket.OPEN) {
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        const next = this.writeQueue[0];
        const nextLen = next instanceof ArrayBuffer ? next.byteLength : next.byteLength;
        while (
          !this.closed &&
          this.client &&
          this.client.bufferedAmount + nextLen > MAX_PENDING_WRITE_BYTES
        ) {
          await new Promise((r) => setTimeout(r, 16));
        }
        if (this.closed || !this.client) break;
        this.writeQueue.shift();
        this.queuedWriteBytes = Math.max(0, this.queuedWriteBytes - nextLen);
        this.client.send(next instanceof ArrayBuffer ? next : new Uint8Array(next));
      }
    } finally {
      this.draining = false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.writeQueue = [];
    this.queuedWriteBytes = 0;
    if (this.resolveRead) {
      const fn = this.resolveRead;
      this.resolveRead = undefined;
      fn(false);
    }
    if (this.client) {
      try {
        this.client.close();
      } catch {
        // ignore
      }
    }
  }

  toString(): string {
    return 'BoundedPromisedWebSocket';
  }
}

// ---------------- IndexedDB + Web Crypto PBKDF2-SHA256 / AES-256-GCM ----------------
function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB not available'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        db.createObjectStore(STORE_SESSIONS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_CHECKPOINTS)) {
        db.createObjectStore(STORE_CHECKPOINTS, { keyPath: 'fingerprint' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

function getBrowserVaultPassphrase(userKey: string): string {
  let localEntropy = '';
  try {
    localEntropy = localStorage.getItem(VAULT_SECRET_LS_KEY) || '';
    if (!localEntropy) {
      const rand = new Uint8Array(24);
      crypto.getRandomValues(rand);
      localEntropy = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(VAULT_SECRET_LS_KEY, localEntropy);
    }
  } catch {
    localEntropy = 'senbet-ephemeral-browser-vault';
  }
  return `${localEntropy}:${window.location.origin}:${userKey}`;
}

async function deriveVaultKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt.buffer as ArrayBuffer,
      iterations: 100_000,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptVaultJson(userKey: string, data: StoredVaultPayload): Promise<{
  saltB64: string;
  ivB64: string;
  cipherB64: string;
  plainJson?: string;
}> {
  const rawJson = JSON.stringify(data);
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return { saltB64: '', ivB64: '', cipherB64: '', plainJson: rawJson };
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveVaultKey(getBrowserVaultPassphrase(userKey), salt);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(rawJson)
  );
  return {
    saltB64: Buffer.from(salt).toString('base64'),
    ivB64: Buffer.from(iv).toString('base64'),
    cipherB64: Buffer.from(cipher).toString('base64'),
  };
}

async function decryptVaultJson(
  userKey: string,
  record: { saltB64?: string; ivB64?: string; cipherB64?: string; plainJson?: string }
): Promise<StoredVaultPayload | null> {
  if (!record) return null;
  if (record.plainJson) {
    return JSON.parse(record.plainJson);
  }
  if (!record.saltB64 || !record.ivB64 || !record.cipherB64 || typeof crypto === 'undefined' || !crypto.subtle) {
    return null;
  }
  const salt = new Uint8Array(Buffer.from(record.saltB64, 'base64'));
  const iv = new Uint8Array(Buffer.from(record.ivB64, 'base64'));
  const cipher = new Uint8Array(Buffer.from(record.cipherB64, 'base64'));
  const key = await deriveVaultKey(getBrowserVaultPassphrase(userKey), salt);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return JSON.parse(new TextDecoder().decode(plain));
}

async function saveEncryptedSession(userKey: string, payload: StoredVaultPayload): Promise<void> {
  const db = await openVaultDb();
  const encrypted = await encryptVaultJson(userKey, payload);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite');
    tx.objectStore(STORE_SESSIONS).put({ key: userKey, ...encrypted, updatedAt: Date.now() });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function loadEncryptedSession(userKey: string): Promise<StoredVaultPayload | null> {
  try {
    const db = await openVaultDb();
    const record = await new Promise<any>((resolve, reject) => {
      const tx = db.transaction(STORE_SESSIONS, 'readonly');
      const req = tx.objectStore(STORE_SESSIONS).get(userKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    return await decryptVaultJson(userKey, record);
  } catch {
    return null;
  }
}

async function clearEncryptedSession(userKey: string): Promise<void> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SESSIONS, 'readwrite');
      tx.objectStore(STORE_SESSIONS).delete(userKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}

export async function loadUploadCheckpoint(fingerprint: string): Promise<UploadCheckpoint | null> {
  try {
    const db = await openVaultDb();
    const row = await new Promise<any>((resolve, reject) => {
      const tx = db.transaction(STORE_CHECKPOINTS, 'readonly');
      const req = tx.objectStore(STORE_CHECKPOINTS).get(fingerprint);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    if (!row) return null;
    if (Date.now() - Number(row.updatedAt || 0) > 7 * 24 * 60 * 60 * 1000) return null;
    return row as UploadCheckpoint;
  } catch {
    return null;
  }
}

export async function saveUploadCheckpoint(cp: UploadCheckpoint): Promise<void> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CHECKPOINTS, 'readwrite');
      tx.objectStore(STORE_CHECKPOINTS).put(cp);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}

export async function clearUploadCheckpoint(fingerprint: string): Promise<void> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CHECKPOINTS, 'readwrite');
      tx.objectStore(STORE_CHECKPOINTS).delete(fingerprint);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}

// ---------------- Pure JS Streamable SHA-256 (Zero Full-File RAM Allocation) ----------------
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

class IncrementalSha256 {
  private h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private w = new Uint32Array(64);

  update(chunk: Uint8Array): void {
    let pos = 0;
    const len = chunk.length;
    this.totalBytes += len;
    while (pos < len) {
      const take = Math.min(64 - this.blockLen, len - pos);
      this.block.set(chunk.subarray(pos, pos + take), this.blockLen);
      this.blockLen += take;
      pos += take;
      if (this.blockLen === 64) {
        this.compress(this.block);
        this.blockLen = 0;
      }
    }
  }

  private compress(blk: Uint8Array): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = i * 4;
      w[i] = ((blk[j] << 24) | (blk[j + 1] << 16) | (blk[j + 2] << 8) | blk[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const v15 = w[i - 15];
      const s0 = (((v15 >>> 7) | (v15 << 25)) ^ ((v15 >>> 18) | (v15 << 14)) ^ (v15 >>> 3)) >>> 0;
      const v2 = w[i - 2];
      const s1 = (((v2 >>> 17) | (v2 << 15)) ^ ((v2 >>> 19) | (v2 << 13)) ^ (v2 >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = this.h;
    for (let i = 0; i < 64; i++) {
      const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + h) >>> 0;
  }

  digestHex(): string {
    const bitLenHi = Math.floor((this.totalBytes * 8) / 0x100000000);
    const bitLenLo = (this.totalBytes * 8) >>> 0;
    const rem = this.blockLen;
    this.block[rem] = 0x80;
    if (rem + 1 > 56) {
      this.block.fill(0, rem + 1, 64);
      this.compress(this.block);
      this.block.fill(0, 0, 56);
    } else {
      this.block.fill(0, rem + 1, 56);
    }
    const dv = new DataView(this.block.buffer);
    dv.setUint32(56, bitLenHi >>> 0, false);
    dv.setUint32(60, bitLenLo >>> 0, false);
    this.compress(this.block);
    return Array.from(this.h, (val) => val.toString(16).padStart(8, '0')).join('');
  }
}

export async function streamHashFileSha256(
  file: File,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<string> {
  const HASH_SLICE = 1024 * 1024; // 1 MiB slices -> zero RAM pressure
  const hasher = new IncrementalSha256();
  let offset = 0;
  while (offset < file.size) {
    if (signal?.aborted) throw new Error('Cancelled');
    const end = Math.min(offset + HASH_SLICE, file.size);
    const ab = await file.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(ab));
    offset = end;
    onProgress?.(Math.min(100, Math.round((offset / Math.max(1, file.size)) * 100)));
    await new Promise((r) => setTimeout(r, 0));
  }
  return hasher.digestHex();
}

// ---------------- Mediabunny Metadata Probe ----------------
export interface MediaProbeSummary {
  supportedByBrowser: boolean;
  containerFormat: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  width?: number;
  height?: number;
  durationSec?: number;
  needsRemux?: boolean;
  needsTranscode?: boolean;
  reason?: string;
}

export async function probeMediaWithMediabunny(file: File): Promise<MediaProbeSummary> {
  const ext = (file.name.toLowerCase().split('.').pop() || '').trim();
  const isAudio = (file.type || '').startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'oga', 'aac', 'flac', 'opus', 'wma', 'amr', 'mka'].includes(ext);
  const isVideo = (file.type || '').startsWith('video/') || ['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v', '3gp', 'flv', 'wmv', 'ogv', 'mpeg', 'mpg', 'ts'].includes(ext);
  if (!isAudio && !isVideo) {
    return { supportedByBrowser: false, containerFormat: null, videoCodec: null, audioCodec: null };
  }

  try {
    const mb = await import('mediabunny');
    const input = new mb.Input({
      formats: mb.ALL_FORMATS,
      source: new mb.BlobSource(file),
    });
    const format = await input.getFormat().catch(() => null);
    const durationSec = await input.computeDuration().catch(() => undefined);
    const videoTrack = await input.getPrimaryVideoTrack().catch(() => null);
    const audioTrack = await input.getPrimaryAudioTrack().catch(() => null);

    let videoCodec: string | null = null;
    let audioCodec: string | null = null;
    let videoSupported = true;
    let audioSupported = true;
    let width: number | undefined;
    let height: number | undefined;

    if (videoTrack) {
      videoCodec = videoTrack.codec ? String(videoTrack.codec) : null;
      width = videoTrack.displayWidth || undefined;
      height = videoTrack.displayHeight || undefined;
      if (typeof videoTrack.canDecode === 'function') {
        videoSupported = await videoTrack.canDecode().catch(() => false);
      }
    }
    if (audioTrack) {
      audioCodec = audioTrack.codec ? String(audioTrack.codec) : null;
      if (typeof audioTrack.canDecode === 'function') {
        audioSupported = await audioTrack.canDecode().catch(() => false);
      }
    }

    input.dispose?.();

    const containerName = format?.name ? String(format.name) : ext.toUpperCase();
    const incompatibleContainer = ['mkv', 'matroska', 'avi', 'wmv', 'flv'].includes(ext) || /matroska|avi/i.test(containerName);
    const codecsOk = videoSupported && audioSupported;

    return {
      supportedByBrowser: codecsOk && !incompatibleContainer,
      containerFormat: containerName,
      videoCodec,
      audioCodec,
      width,
      height,
      durationSec: typeof durationSec === 'number' && Number.isFinite(durationSec) ? durationSec : undefined,
      needsRemux: codecsOk && incompatibleContainer,
      needsTranscode: !codecsOk,
      reason: !codecsOk ? 'Unsupported device codec (download or native player fallback enabled)' : undefined,
    };
  } catch {
    const testEl = typeof document !== 'undefined' ? document.createElement(isVideo ? 'video' : 'audio') : null;
    const canPlay = testEl && file.type ? testEl.canPlayType(file.type) !== '' : ['mp4', 'webm', 'mov', 'mp3', 'm4a', 'wav', 'aac'].includes(ext);
    return {
      supportedByBrowser: Boolean(canPlay),
      containerFormat: ext.toUpperCase(),
      videoCodec: null,
      audioCodec: null,
      needsRemux: ['mkv', 'avi', 'wmv'].includes(ext),
    };
  }
}

// ---------------- GramJS Client Manager & Auto-Provisioner ----------------
function normalizePhoneNumber(raw: string): string {
  const cleaned = String(raw || '').trim().replace(/[\s()-]+/g, '');
  if (!cleaned) return '';
  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
}

export function randomTelegramFileIdString(): string {
  const buf = generateRandomBytes(8);
  buf[7] &= 0x7f;
  return readBigIntFromBuffer(buf, true, false).toString();
}

function randomSignedInt64BigInt() {
  return readBigIntFromBuffer(generateRandomBytes(8), true, true);
}

export function parseFloodWaitSeconds(err: unknown): number | null {
  if (!err) return null;
  const anyErr = err as { seconds?: number; errorMessage?: string; message?: string };
  if (typeof anyErr.seconds === 'number' && anyErr.seconds >= 0) {
    return anyErr.seconds;
  }
  const msg = String(anyErr.errorMessage || anyErr.message || err);
  const m = msg.match(/FLOOD_WAIT[_\s:]*(\d+)/i);
  if (m?.[1]) return Number(m[1]);
  return null;
}

const BROWSER_MTPROTO_AUTH_ERROR_RE =
  /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/i;

export function isBrowserMtprotoAuthError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { authExpired?: boolean; code?: string | number; errorMessage?: string; message?: string };
  if (anyErr.authExpired || anyErr.code === 'MTPROTO_AUTH_UNREGISTERED') return true;
  const msg = String(anyErr.errorMessage || anyErr.message || err || '');
  return BROWSER_MTPROTO_AUTH_ERROR_RE.test(msg);
}

function createBrowserTelegramClient(apiId: number, apiHash: string, sessionStr = ''): TelegramClient {
  const session = new StringSession(String(sessionStr || '').trim());
  const rawDc = Number(session.dcId || 4);
  const dcId = rawDc >= 1 && rawDc <= 5 ? rawDc : 4;
  const addr = String(session.serverAddress || '').trim();
  const isBrowserWsHost = /\.web\.telegram\.org$/i.test(addr);
  session.setDC(dcId, isBrowserWsHost ? addr : WEB_DC_HOSTS[dcId] || WEB_DC_HOSTS[4], 443);
  const client = new TelegramClient(session, Number(apiId), String(apiHash || '').trim(), {
    connectionRetries: 4,
    requestRetries: 2,
    retryDelay: 500,
    autoReconnect: true,
    useWSS: true,
    connection: ConnectionTCPObfuscated,
    networkSocket: BoundedPromisedWebSocket as unknown as any,
    floodSleepThreshold: 0, // Let our global 3-worker semaphore handle FloodWait UI cleanly
  });
  client.setLogLevel('error' as any);
  (client as any).getDC = (dc: number, downloadDC = false) =>
    (TelegramClient.prototype as any).getDC.call(client, dc, downloadDC, true);
  return client;
}

interface PendingBrowserAuth {
  client: TelegramClient;
  apiId: number;
  apiHash: string;
  phoneNumber: string;
  phoneCodeHash: string;
  createdAt: number;
}

const pendingBrowserAuthMap = new Map<string, PendingBrowserAuth>();
let activeClient: TelegramClient | null = null;
let activeState: BrowserTeleDriveState = { connected: false };
let activeVaultPayload: StoredVaultPayload | null = null;
let activeVaultUserKey: string | null = null;

async function purgeDeadBrowserSession(markExpired = true): Promise<void> {
  const userKey = activeVaultUserKey;
  if (userKey) {
    await clearEncryptedSession(userKey);
  }
  if (activeClient) {
    await activeClient.disconnect().catch(() => {});
  }
  activeClient = null;
  activeVaultPayload = null;
  activeState = { connected: false, ...(markExpired ? { authExpired: true } : {}) };
}

async function resolveOrCreateCatalogChannel(client: TelegramClient): Promise<string> {
  try {
    const dialogs = await client.getDialogs({ limit: 40 });
    for (const d of dialogs) {
      const entity = d.entity as any;
      if (entity && (entity.className === 'Channel' || d.isChannel || d.isGroup)) {
        const title = String(d.title || entity.title || '').trim();
        if (title === TELEDRIVE_CHANNEL_TITLE || title.includes('Senbet TeleDrive')) {
          return String(d.id || entity.id);
        }
        try {
          const pinned = await client.getMessages(entity, { limit: 1, filter: new Api.InputMessagesFilterPinned() });
          if (pinned?.[0]?.message && String(pinned[0].message).includes(TELEDRIVE_CATALOG_MARKER)) {
            return String(d.id || entity.id);
          }
        } catch {
          // ignore
        }
      }
    }
    const created: any = await client.invoke(
      new Api.channels.CreateChannel({
        title: TELEDRIVE_CHANNEL_TITLE,
        about: `Encrypted Senbet TeleDrive Archive Vault ${TELEDRIVE_CATALOG_MARKER}`,
        broadcast: true,
        megagroup: false,
      })
    );
    const chEntity = created?.chats?.[0];
    if (chEntity?.id != null) {
      const peer = await client.getInputEntity(chEntity);
      const anchorMsg = `${TELEDRIVE_CATALOG_MARKER}\n${JSON.stringify({ v: 3, app: 'senbet', createdAt: new Date().toISOString() })}`;
      const sent: any = await client.sendMessage(peer, { message: anchorMsg });
      if (sent?.id) {
        await client.invoke(
          new Api.messages.UpdatePinnedMessage({
            peer,
            id: Number(sent.id),
            silent: true,
          })
        ).catch(() => {});
      }
      const rawId = String(chEntity.id);
      return rawId.startsWith('-100') ? rawId : `-100${rawId}`;
    }
  } catch (err) {
    console.warn('[TeleDrive Browser] Channel lookup/create fallback to Saved Messages:', err);
  }
  return 'me';
}

export async function sendBrowserTeleDriveCode(params: {
  apiId: string | number;
  apiHash: string;
  phoneNumber: string;
}): Promise<{ authSessionId: string; phoneNumber: string }> {
  const apiId = Number(params.apiId);
  const apiHash = String(params.apiHash || '').trim();
  const phoneNumber = normalizePhoneNumber(params.phoneNumber);
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error('ትክክለኛ የTelegram API ID ያስገቡ (ቁጥር ብቻ)።');
  }
  if (!/^[a-fA-F0-9]{16,64}$/.test(apiHash)) {
    throw new Error('ትክክለኛ የTelegram API Hash (hex) ያስገቡ።');
  }
  if (!/^\+\d{7,15}$/.test(phoneNumber)) {
    throw new Error('የስልክ ቁጥር በአለም አቀፍ ቅርጽ (+2519...) ያስገቡ።');
  }

  const client = createBrowserTelegramClient(apiId, apiHash, '');
  await client.connect();
  try {
    const sent = await client.sendCode({ apiId, apiHash }, phoneNumber);
    const authSessionId = crypto.randomUUID();
    pendingBrowserAuthMap.set(authSessionId, {
      client,
      apiId,
      apiHash,
      phoneNumber,
      phoneCodeHash: sent.phoneCodeHash,
      createdAt: Date.now(),
    });
    return { authSessionId, phoneNumber };
  } catch (err) {
    await client.disconnect().catch(() => {});
    throw err;
  }
}

export async function verifyBrowserTeleDriveCode(params: {
  authSessionId: string;
  phoneCode: string;
  password?: string;
  userId: number | string;
}): Promise<{
  ok: boolean;
  needsPassword?: boolean;
  state?: BrowserTeleDriveState;
  sessionString?: string;
  apiId?: string;
  apiHash?: string;
  channelId?: string;
}> {
  const pending = pendingBrowserAuthMap.get(params.authSessionId);
  if (!pending) {
    throw new Error('የOTP ጊዜው አልፏል። እባክዎ ኮዱን እንደገና ይላኩ።');
  }
  const { client, apiId, apiHash, phoneNumber, phoneCodeHash } = pending;

  try {
    const code = String(params.phoneCode || '').trim();
    if (!params.password) {
      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber,
            phoneCodeHash,
            phoneCode: code,
          })
        );
      } catch (err: any) {
        const msg = String(err?.errorMessage || err?.message || '');
        if (/SESSION_PASSWORD_NEEDED/i.test(msg)) {
          return { ok: false, needsPassword: true };
        }
        throw err;
      }
    } else {
      await client.signInWithPassword(
        { apiId, apiHash },
        {
          password: async () => String(params.password || ''),
          onError: (e) => {
            throw e;
          },
        }
      );
    }

    const me: any = await client.getMe();
    const channelId = await resolveOrCreateCatalogChannel(client);
    const sessionString = String((client.session as StringSession).save() || '');
    const dcId = Number((client.session as StringSession).dcId || 4);
    const accountName = [me?.firstName, me?.lastName].filter(Boolean).join(' ').trim() || me?.username || 'Telegram';
    const accountUsername = me?.username || null;
    const isPremium = Boolean(me?.premium);

    const payload: StoredVaultPayload = {
      apiId,
      apiHash,
      phoneNumber,
      sessionString,
      channelId,
      dcId,
      accountName,
      accountUsername,
      isPremium,
      savedAt: Date.now(),
    };
    await saveEncryptedSession(String(params.userId), payload);

    if (activeClient && activeClient !== client) {
      await activeClient.disconnect().catch(() => {});
    }
    activeClient = client;
    activeVaultPayload = payload;
    activeVaultUserKey = String(params.userId);
    activeState = {
      connected: true,
      apiId: String(apiId),
      phoneNumber,
      channelId,
      dcId,
      accountName,
      accountUsername,
      isPremium,
      savedAt: payload.savedAt,
    };
    pendingBrowserAuthMap.delete(params.authSessionId);

    return {
      ok: true,
      state: activeState,
      sessionString,
      apiId: String(apiId),
      apiHash,
      channelId,
    };
  } catch (err) {
    throw err;
  }
}

let reconnectInFlight: Promise<BrowserTeleDriveState> | null = null;

async function fetchSharedServerVaultSession(forMessage?: boolean): Promise<{
  payload: StoredVaultPayload | null;
  authExpired?: boolean;
  error?: string;
  reason?: string;
}> {
  try {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('senbet_auth_token') : null;
    if (!token) {
      return {
        payload: null,
        error: 'የመግቢያ ማስመሰከሪያ (Auth Token) አልተገኘም። እባክዎ ገጹን አድሰው እንደገና ይግቡ።',
      };
    }
    const qs = forMessage ? '?forMessage=1' : '';
    const res = await fetch(`/api/files/teledrive/browser-session${qs}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
    });
    const rawText = await res.text().catch(() => '');
    let data: any = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      if (res.status === 404) {
        return {
          payload: null,
          error:
            'የTelegram Vault session endpoint (/api/files/teledrive/browser-session) በተሰማራው Cloudflare Worker ላይ አልተገኘም (HTTP 404)። እባክዎ አዲሱን worker.js እና dist ወደ Cloudflare እንደገና ይጫኑ (Redeploy)።',
        };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          payload: null,
          error:
            String(data?.error || '') ||
            `የTelegram Vault session ለማንበብ ፈቃድ የለዎትም (HTTP ${res.status})።`,
        };
      }
      return {
        payload: null,
        error:
          String(data?.error || '') ||
          `የTelegram Vault session ከአገልጋዩ ማንበብ አልተቻለም (HTTP ${res.status})።`,
      };
    }
    if (!data) {
      return {
        payload: null,
        error: 'አገልጋዩ ለTelegram Vault session ትክክለኛ JSON ምላሽ አልሰጠም። እባክዎ Worker መዘመኑን ያረጋግጡ።',
      };
    }
    if (!data.connected || !data.sessionString || !data.apiId || !data.apiHash) {
      return {
        payload: null,
        authExpired: Boolean(data.authExpired),
        reason: data.reason ? String(data.reason) : undefined,
        error: data.message ? String(data.message) : undefined,
      };
    }
    return {
      payload: {
        apiId: Number(data.apiId),
        apiHash: String(data.apiHash),
        phoneNumber: String(data.phoneNumber || ''),
        sessionString: String(data.sessionString),
        channelId: String(data.channelId || 'me'),
        dcId: Number(data.dcId || 4),
        accountName: String(data.accountName || 'Telegram'),
        accountUsername: data.accountUsername ? String(data.accountUsername) : null,
        isPremium: Boolean(data.isPremium),
        savedAt: Number(data.savedAt || Date.now()),
      },
    };
  } catch (err: any) {
    return {
      payload: null,
      error: `ከአገልጋዩ የTelegram Vault session ለማምጣት የኔትወርክ ስህተት ተፈጥሯል: ${String(err?.message || err)}`,
    };
  }
}

function hasValidKeyInSessionString(sessionStr: string): boolean {
  const cleaned = String(sessionStr || '').trim();
  if (!cleaned) return false;
  try {
    const parsedSession = new StringSession(cleaned);
    const rawKey = (parsedSession as any)._key;
    if (rawKey && rawKey.length >= 128) return true;
    const keyObj = (parsedSession as any).getAuthKey?.() || (parsedSession as any).authKey;
    const keyBytes = keyObj?.getKey?.();
    if (keyBytes && keyBytes.length >= 128) return true;
  } catch {
    // Fallback to raw base64 StringSession length verification below
  }
  try {
    if (cleaned[0] === '1' && cleaned.length >= 300) {
      const b64 = cleaned.slice(1).replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const bin = atob(padded);
      return bin.length >= 260;
    }
  } catch {
    return false;
  }
  return false;
}

export async function reconnectBrowserTeleDriveSilent(
  userId: number | string,
  options?: { forMessage?: boolean; forceServerRefresh?: boolean }
): Promise<BrowserTeleDriveState> {
  if (reconnectInFlight && !options?.forceServerRefresh) {
    return reconnectInFlight;
  }
  const run = async (): Promise<BrowserTeleDriveState> => {
    const userKey = String(userId);
    if (!options?.forceServerRefresh && activeClient && activeClient.connected && activeState.connected) {
      return activeState;
    }

    let saved: StoredVaultPayload | null = options?.forceServerRefresh
      ? null
      : await loadEncryptedSession(userKey);
    let fromLocalCache = Boolean(saved);

    if (saved && (!saved.sessionString || !saved.apiId || !saved.apiHash || !hasValidKeyInSessionString(saved.sessionString))) {
      await clearEncryptedSession(userKey);
      saved = null;
      fromLocalCache = false;
    }

    if (!saved) {
      const serverSnap = await fetchSharedServerVaultSession(options?.forMessage);
      if (serverSnap.payload && hasValidKeyInSessionString(serverSnap.payload.sessionString)) {
        saved = serverSnap.payload;
        await saveEncryptedSession(userKey, saved).catch(() => {});
      } else if (serverSnap.payload) {
        return {
          connected: false,
          authExpired: true,
          error: 'በአገልጋዩ የተቀመጠው የTelegram Session ቁልፍ ትክክል አይደለም። እባክዎ እንደገና በOTP ይግቡ።',
        };
      } else if (serverSnap.authExpired) {
        return { connected: false, authExpired: true, error: serverSnap.error };
      } else if (serverSnap.error) {
        return { connected: false, error: serverSnap.error };
      }
    }

    if (!saved || !saved.sessionString || !saved.apiId || !saved.apiHash) {
      return {
        connected: false,
        error: 'የTelegram Vault (OTP) Session በአገልጋዩ ላይ አልተገኘም። እባክዎ በAdmin Settings → Telegram Vault OTP አረጋግጠው ያስቀምጡ።',
      };
    }

    const connectWithPayload = async (payload: StoredVaultPayload): Promise<BrowserTeleDriveState> => {
      let client: TelegramClient | null = null;
      try {
        client = createBrowserTelegramClient(payload.apiId, payload.apiHash, payload.sessionString);
        await client.connect();
        const authorized = await client.checkAuthorization();
        if (!authorized) {
          await client.disconnect().catch(() => {});
          return { connected: false, authExpired: true };
        }
        if (activeClient && activeClient !== client) {
          await activeClient.disconnect().catch(() => {});
        }
        activeClient = client;
        activeVaultPayload = payload;
        activeVaultUserKey = userKey;
        activeState = {
          connected: true,
          apiId: String(payload.apiId),
          phoneNumber: payload.phoneNumber,
          channelId: payload.channelId || 'me',
          dcId: payload.dcId,
          accountName: payload.accountName,
          accountUsername: payload.accountUsername,
          isPremium: payload.isPremium,
          savedAt: payload.savedAt,
        };
        return activeState;
      } catch (err: any) {
        console.warn('[TeleDrive Browser] Silent reconnect failed:', err);
        if (client) {
          await client.disconnect().catch(() => {});
        }
        if (isBrowserMtprotoAuthError(err)) {
          return { connected: false, authExpired: true };
        }
        return {
          connected: false,
          error: String(err?.errorMessage || err?.message || 'ከTelegram WebSocket DC ጋር መገናኘት አልተቻለም።'),
        };
      }
    };

    let result = await connectWithPayload(saved);
    if (!result.connected && result.authExpired) {
      await clearEncryptedSession(userKey);
      if (fromLocalCache) {
        const freshServer = await fetchSharedServerVaultSession(options?.forMessage);
        if (
          freshServer.payload &&
          freshServer.payload.sessionString !== saved.sessionString &&
          hasValidKeyInSessionString(freshServer.payload.sessionString)
        ) {
          await saveEncryptedSession(userKey, freshServer.payload).catch(() => {});
          result = await connectWithPayload(freshServer.payload);
          if (!result.connected && result.authExpired) {
            await clearEncryptedSession(userKey);
          }
        }
      }
    }
    return result;
  };

  reconnectInFlight = run().finally(() => {
    reconnectInFlight = null;
  });
  return reconnectInFlight;
}

export async function disconnectBrowserTeleDrive(userId: number | string): Promise<void> {
  await clearEncryptedSession(String(userId));
  if (activeClient) {
    await activeClient.disconnect().catch(() => {});
  }
  activeClient = null;
  activeVaultPayload = null;
  activeState = { connected: false };
}

export function getBrowserTeleDriveState(): BrowserTeleDriveState {
  return activeState;
}

// ---------------- Adaptive AIMD Multi-Stream MTProto Scheduler & FloodWait ----------------
function getInitialWorkerProfile(): { initial: number; maxCap: number; isSlowLink: boolean } {
  if (typeof navigator !== 'undefined') {
    const conn = (navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string; downlink?: number };
    }).connection;
    if (conn?.saveData || conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g' || (typeof conn?.downlink === 'number' && conn.downlink > 0 && conn.downlink < 1.5)) {
      return { initial: MIN_MTPROTO_WORKERS, maxCap: 4, isSlowLink: true };
    }
    if (conn?.effectiveType === '4g' && typeof conn?.downlink === 'number' && conn.downlink >= 8) {
      return { initial: 5, maxCap: MAX_MTPROTO_WORKERS, isSlowLink: false };
    }
  }
  return { initial: GLOBAL_MTPROTO_WORKERS, maxCap: MAX_MTPROTO_WORKERS, isSlowLink: false };
}

const initialProfile = getInitialWorkerProfile();
let activeWorkers = 0;
let adaptiveWorkerLimit = initialProfile.initial;
let adaptiveMaxCap = initialProfile.maxCap;
let cleanChunkStreak = 0;
let globalFloodUntilMs = 0;
const workerWaiters: Array<() => void> = [];
const floodListeners = new Set<(remainingSec: number) => void>();

function wakeEligibleWaiters() {
  while (activeWorkers < adaptiveWorkerLimit && workerWaiters.length > 0 && Date.now() >= globalFloodUntilMs) {
    const next = workerWaiters.shift();
    if (next) next();
    else break;
  }
}

export function getAdaptiveWorkerCeiling(): number {
  return adaptiveWorkerLimit;
}

function recordAdaptiveChunkSuccess(elapsedMs: number) {
  cleanChunkStreak += 1;
  // Refresh ceiling bounds in case user switched Wi-Fi/mobile network dynamically
  const liveProfile = getInitialWorkerProfile();
  adaptiveMaxCap = liveProfile.maxCap;
  if (adaptiveWorkerLimit > adaptiveMaxCap) {
    adaptiveWorkerLimit = adaptiveMaxCap;
  }
  if (cleanChunkStreak >= 6 && elapsedMs <= 4500 && adaptiveWorkerLimit < adaptiveMaxCap) {
    adaptiveWorkerLimit = Math.min(adaptiveMaxCap, adaptiveWorkerLimit + 1);
    cleanChunkStreak = 0;
    wakeEligibleWaiters();
  }
}

function recordAdaptiveBackoff() {
  cleanChunkStreak = 0;
  adaptiveWorkerLimit = Math.max(MIN_MTPROTO_WORKERS, Math.floor(adaptiveWorkerLimit * 0.65));
}

export function subscribeGlobalFloodWait(fn: (remainingSec: number) => void): () => void {
  floodListeners.add(fn);
  return () => {
    floodListeners.delete(fn);
  };
}

function notifyFloodListeners(remainingSec: number) {
  for (const fn of floodListeners) {
    try {
      fn(remainingSec);
    } catch {
      // ignore
    }
  }
}

async function waitForGlobalWorkerSlot(signal?: AbortSignal): Promise<void> {
  while (true) {
    if (signal?.aborted) throw new Error('Paused');
    const now = Date.now();
    if (globalFloodUntilMs > now) {
      const waitMs = globalFloodUntilMs - now;
      notifyFloodListeners(Math.ceil(waitMs / 1000));
      await new Promise((r) => setTimeout(r, Math.min(1000, waitMs)));
      continue;
    }
    notifyFloodListeners(0);
    if (activeWorkers < adaptiveWorkerLimit) {
      activeWorkers += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      workerWaiters.push(resolve);
      if (signal) {
        const onAbort = () => {
          const idx = workerWaiters.indexOf(resolve);
          if (idx >= 0) workerWaiters.splice(idx, 1);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}

function releaseGlobalWorkerSlot(): void {
  activeWorkers = Math.max(0, activeWorkers - 1);
  wakeEligibleWaiters();
}

function triggerGlobalFloodPause(seconds: number): void {
  recordAdaptiveBackoff();
  const nextUntil = Date.now() + (Math.max(1, seconds) + 1) * 1000;
  if (nextUntil > globalFloodUntilMs) {
    globalFloodUntilMs = nextUntil;
  }
  notifyFloodListeners(seconds + 1);
}

function extractMsgIdFromUpdates(res: any): number | null {
  if (!res) return null;
  if (typeof res.id === 'number') return res.id;
  if (Array.isArray(res.updates)) {
    for (const upd of res.updates) {
      if (upd?.message?.id != null) return Number(upd.message.id);
      if (upd?.id != null) return Number(upd.id);
    }
  }
  return null;
}

async function resolveTargetPeer(client: TelegramClient, channelId?: string | null): Promise<any> {
  const ch = String(channelId || 'me').trim();
  if (!ch || ch === 'me') return 'me';
  const tryResolve = async () => {
    try {
      return await client.getInputEntity(ch);
    } catch {
      const clean = ch.replace(/^-100/, '');
      if (clean && clean !== ch) {
        try {
          return await client.getInputEntity(Number(clean));
        } catch {
          // continue
        }
      }
      return null;
    }
  };
  const direct = await tryResolve();
  if (direct) return direct;
  // Fresh/shared StringSession starts with an empty entity cache: warm dialogs so channel accessHash is known
  await client.getDialogs({ limit: 60 }).catch(() => []);
  const warmed = await tryResolve();
  return warmed || 'me';
}

export async function uploadCompanionBufferDirect(params: {
  buffer: Uint8Array;
  fileName: string;
  mimeType: string;
  channelId?: string | null;
}): Promise<number | null> {
  if (!activeClient || !activeVaultPayload) return null;
  const client = activeClient;
  const targetChannel = params.channelId || activeVaultPayload.channelId || 'me';
  const totalParts = Math.max(1, Math.ceil(params.buffer.byteLength / TELEDRIVE_TG_PART_BYTES));
  const isBig = params.buffer.byteLength > TELEDRIVE_BIG_FILE_THRESHOLD;
  const tgFileId = randomTelegramFileIdString();
  const tgIdBig = returnBigInt(tgFileId);

  for (let partIdx = 0; partIdx < totalParts; partIdx += 1) {
    const start = partIdx * TELEDRIVE_TG_PART_BYTES;
    const end = Math.min(start + TELEDRIVE_TG_PART_BYTES, params.buffer.byteLength);
    const bytes = Buffer.from(params.buffer.subarray(start, end));
    await waitForGlobalWorkerSlot();
    try {
      await (isBig
        ? client.invoke(
            new Api.upload.SaveBigFilePart({
              fileId: tgIdBig,
              filePart: partIdx,
              fileTotalParts: totalParts,
              bytes,
            })
          )
        : client.invoke(
            new Api.upload.SaveFilePart({
              fileId: tgIdBig,
              filePart: partIdx,
              bytes,
            })
          ));
    } finally {
      releaseGlobalWorkerSlot();
    }
  }

  const peer = await resolveTargetPeer(client, targetChannel);
  const inputFile = isBig
    ? new Api.InputFileBig({ id: tgIdBig, parts: totalParts, name: params.fileName })
    : new Api.InputFile({ id: tgIdBig, parts: totalParts, name: params.fileName, md5Checksum: '' });

  const updates = await client.invoke(
    new Api.messages.SendMedia({
      peer,
      media: new Api.InputMediaUploadedDocument({
        file: inputFile,
        mimeType: params.mimeType,
        attributes: [new Api.DocumentAttributeFilename({ fileName: params.fileName })],
        forceFile: true,
      }),
      message: `companion:${params.fileName}`.slice(0, 250),
      randomId: randomSignedInt64BigInt(),
    })
  );
  return extractMsgIdFromUpdates(updates);
}

async function waitForOnlineOrDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + delayMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Paused');
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      await new Promise((r) => setTimeout(r, Math.min(500, Math.max(50, deadline - Date.now()))));
      if (Date.now() >= deadline) break;
    } else {
      await new Promise((r) => setTimeout(r, 750));
    }
  }
}

export async function uploadFileDirectBrowserMtproto(params: {
  file: File;
  sha256Hash?: string;
  previewMsgId?: number | null;
  edition?: TeleDriveEdition;
  signal?: AbortSignal;
  onProgress: (info: {
    loadedBytes: number;
    totalBytes: number;
    percent: number;
    completedParts: number;
    totalParts: number;
    status: 'uploading' | 'throttled' | 'retrying';
    statusText: string;
    speedBytesPerSec?: number;
    etaSeconds?: number | null;
    activeStreams?: number;
    networkHint?: string;
    retryCount?: number;
  }) => void;
}): Promise<RemoteUploadRef> {
  if (!activeClient || !activeVaultPayload) {
    throw new Error('የTeleDrive Browser MTProto ግንኙነት አልተገናኘም።');
  }
  const client = activeClient;
  const channelId = activeVaultPayload.channelId || 'me';
  const file = params.file;
  const mimeType = file.type || 'application/octet-stream';
  const totalParts = Math.max(1, Math.ceil(file.size / TELEDRIVE_TG_PART_BYTES));
  const isBig = file.size > TELEDRIVE_BIG_FILE_THRESHOLD;
  const fingerprint = `${file.name}:${file.size}:${file.lastModified}:${params.sha256Hash || ''}`;

  let checkpoint = await loadUploadCheckpoint(fingerprint);
  if (!checkpoint || checkpoint.totalParts !== totalParts || checkpoint.isBig !== isBig) {
    checkpoint = {
      fingerprint,
      tgFileId: randomTelegramFileIdString(),
      totalParts,
      completedParts: [],
      isBig,
      updatedAt: Date.now(),
    };
  }
  const doneSet = new Set<number>(checkpoint.completedParts);
  const tgIdBig = returnBigInt(checkpoint.tgFileId);

  const pendingParts: number[] = [];
  for (let p = 0; p < totalParts; p += 1) {
    if (!doneSet.has(p)) pendingParts.push(p);
  }

  let cursor = 0;
  let completedParts = doneSet.size;
  let uploadedBytes = Math.min(file.size, completedParts * TELEDRIVE_TG_PART_BYTES);
  let totalRetries = 0;

  // Rolling 4s speed window
  const speedSamples: Array<{ ts: number; bytes: number }> = [];
  const computeSpeedAndEta = () => {
    const now = Date.now();
    while (speedSamples.length > 0 && now - speedSamples[0].ts > 4500) {
      speedSamples.shift();
    }
    if (speedSamples.length === 0) {
      return { speedBytesPerSec: 0, etaSeconds: null as number | null };
    }
    const windowBytes = speedSamples.reduce((acc, s) => acc + s.bytes, 0);
    const spanSec = Math.max(0.6, (now - speedSamples[0].ts) / 1000);
    const speed = Math.round(windowBytes / spanSec);
    const remainingBytes = Math.max(0, file.size - uploadedBytes);
    const eta = speed > 1024 ? Math.ceil(remainingBytes / speed) : null;
    return { speedBytesPerSec: speed, etaSeconds: eta };
  };

  // Non-blocking coalesced IndexedDB checkpoint writer
  let pendingCheckpointWrite: Promise<void> = Promise.resolve();
  const scheduleCheckpointSave = (immediate = false) => {
    const snapshot: UploadCheckpoint = {
      ...checkpoint!,
      completedParts: Array.from(doneSet),
      updatedAt: Date.now(),
    };
    const writePromise = saveUploadCheckpoint(snapshot).catch(() => {});
    pendingCheckpointWrite = writePromise;
    return immediate ? writePromise : undefined;
  };

  const emit = (
    status: 'uploading' | 'throttled' | 'retrying',
    statusText: string,
    extraHint?: string
  ) => {
    const pct = Math.min(97, Math.round((completedParts / totalParts) * 97));
    const { speedBytesPerSec, etaSeconds } = computeSpeedAndEta();
    const streams = Math.max(1, Math.min(adaptiveWorkerLimit, totalParts));
    const hint =
      extraHint ||
      (status === 'throttled'
        ? 'Telegram FloodWait'
        : status === 'retrying'
          ? 'Network drop — auto-retrying'
          : speedBytesPerSec > 0 && speedBytesPerSec < 180 * 1024
            ? `Slow link · ${streams}x streams`
            : `${streams}x adaptive streams`);
    params.onProgress({
      loadedBytes: Math.min(file.size, uploadedBytes),
      totalBytes: file.size,
      percent: pct,
      completedParts,
      totalParts,
      status,
      statusText,
      speedBytesPerSec,
      etaSeconds,
      activeStreams: streams,
      networkHint: hint,
      retryCount: totalRetries,
    });
  };

  emit('uploading', `Uploading (${Math.round((completedParts / totalParts) * 100)}%)`);

  // Shared lightweight next-part prefetch slot (only 1 buffer of <=512 KiB ahead)
  const claimNextPartIndex = (): number | null => {
    if (cursor >= pendingParts.length) return null;
    return pendingParts[cursor++];
  };

  const runPartWorker = async () => {
    let prefetched: { partNumber: number; promise: Promise<ArrayBuffer> } | null = null;

    while (true) {
      if (params.signal?.aborted) {
        await scheduleCheckpointSave(true);
        throw new Error('Paused');
      }

      const partNumber = prefetched ? prefetched.partNumber : claimNextPartIndex();
      if (partNumber === null) break;

      const start = partNumber * TELEDRIVE_TG_PART_BYTES;
      const end = Math.min(start + TELEDRIVE_TG_PART_BYTES, file.size);
      const bufferPromise = prefetched ? prefetched.promise : file.slice(start, end).arrayBuffer();
      prefetched = null;

      // Read-ahead prefetch for the very next pending chunk while waiting/uploading this chunk
      const lookAheadPart = cursor < pendingParts.length ? claimNextPartIndex() : null;
      if (lookAheadPart !== null) {
        const nextStart = lookAheadPart * TELEDRIVE_TG_PART_BYTES;
        const nextEnd = Math.min(nextStart + TELEDRIVE_TG_PART_BYTES, file.size);
        const prefetchPromise = file.slice(nextStart, nextEnd).arrayBuffer();
        prefetchPromise.catch(() => {});
        prefetched = {
          partNumber: lookAheadPart,
          promise: prefetchPromise,
        };
      }

      let attempt = 0;
      const maxTransientRetries = 5;

      while (true) {
        await waitForGlobalWorkerSlot(params.signal);
        const startedAt = Date.now();
        try {
          const ab = await bufferPromise;
          const sliceBuf = Buffer.from(ab);
          await (isBig
            ? client.invoke(
                new Api.upload.SaveBigFilePart({
                  fileId: tgIdBig,
                  filePart: partNumber,
                  fileTotalParts: totalParts,
                  bytes: sliceBuf,
                })
              )
            : client.invoke(
                new Api.upload.SaveFilePart({
                  fileId: tgIdBig,
                  filePart: partNumber,
                  bytes: sliceBuf,
                })
              ));
          doneSet.add(partNumber);
          completedParts += 1;
          const chunkLen = end - start;
          uploadedBytes = Math.min(file.size, uploadedBytes + chunkLen);
          speedSamples.push({ ts: Date.now(), bytes: chunkLen });
          recordAdaptiveChunkSuccess(Date.now() - startedAt);
          if (completedParts % 8 === 0 || completedParts === totalParts) {
            scheduleCheckpointSave(false);
          }
          emit('uploading', `${Math.min(97, Math.round((completedParts / totalParts) * 97))}%`);
          break;
        } catch (err: any) {
          if (params.signal?.aborted || /Paused|Cancelled|abort/i.test(String(err?.message || ''))) {
            await scheduleCheckpointSave(true);
            throw new Error('Paused');
          }
          if (isBrowserMtprotoAuthError(err)) {
            await clearUploadCheckpoint(fingerprint);
            await purgeDeadBrowserSession(true);
            const authErr = new Error(
              'የTeleDrive Telegram ክፍለ-ጊዜ (AUTH_KEY_UNREGISTERED) ጊዜው አልፏል ወይም ተሰርዟል።'
            ) as Error & { code?: string; authExpired?: boolean; retryable?: boolean };
            authErr.code = 'MTPROTO_AUTH_UNREGISTERED';
            authErr.authExpired = true;
            authErr.retryable = false;
            throw authErr;
          }
          const floodSec = parseFloodWaitSeconds(err);
          if (floodSec !== null) {
            triggerGlobalFloodPause(floodSec);
            emit('throttled', `Throttled — Auto-Resuming (${floodSec + 1}s)`);
            continue;
          }
          attempt += 1;
          totalRetries += 1;
          recordAdaptiveBackoff();
          scheduleCheckpointSave(false);
          if (attempt <= maxTransientRetries) {
            const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
            const waitMs = Math.min(10_000, 600 * Math.pow(2, attempt - 1) + Math.round(Math.random() * 400));
            emit(
              'retrying',
              isOffline
                ? `Offline — waiting for network...`
                : `Retrying part ${partNumber + 1} (${attempt}/${maxTransientRetries})...`,
              isOffline ? 'No internet connection' : `Network drop · retry ${attempt}/${maxTransientRetries}`
            );
            await waitForOnlineOrDelay(isOffline ? 5000 : waitMs, params.signal);
            continue;
          }
          await scheduleCheckpointSave(true);
          throw err;
        } finally {
          releaseGlobalWorkerSlot();
        }
      }
    }
  };

  // Spawn adaptive pool up to MAX_MTPROTO_WORKERS; gated cleanly by waitForGlobalWorkerSlot
  const poolSize = Math.min(MAX_MTPROTO_WORKERS, Math.max(1, pendingParts.length));
  const localPool = Array.from({ length: poolSize }, () => runPartWorker());
  await Promise.all(localPool);
  await pendingCheckpointWrite;

  let updates: any;
  try {
    const peer = await resolveTargetPeer(client, channelId);
    const cleanName = String(file.name || 'file.bin').slice(0, 240);
    const inputFile = isBig
      ? new Api.InputFileBig({ id: tgIdBig, parts: totalParts, name: cleanName })
      : new Api.InputFile({ id: tgIdBig, parts: totalParts, name: cleanName, md5Checksum: '' });

    updates = await client.invoke(
      new Api.messages.SendMedia({
        peer,
        media: new Api.InputMediaUploadedDocument({
          file: inputFile,
          mimeType,
          attributes: [new Api.DocumentAttributeFilename({ fileName: cleanName })],
          forceFile: true,
        }),
        message: `${cleanName}${params.sha256Hash ? `\nsha256:${params.sha256Hash}` : ''}`.slice(0, 900),
        randomId: randomSignedInt64BigInt(),
      })
    );
  } catch (err) {
    if (isBrowserMtprotoAuthError(err)) {
      await clearUploadCheckpoint(fingerprint);
      await purgeDeadBrowserSession(true);
      const authErr = new Error(
        'የTeleDrive Telegram ክፍለ-ጊዜ (AUTH_KEY_UNREGISTERED) ጊዜው አልፏል ወይም ተሰርዟል።'
      ) as Error & { code?: string; authExpired?: boolean; retryable?: boolean };
      authErr.code = 'MTPROTO_AUTH_UNREGISTERED';
      authErr.authExpired = true;
      authErr.retryable = false;
      throw authErr;
    }
    throw err;
  }

  const remoteMsgId = extractMsgIdFromUpdates(updates);
  if (!remoteMsgId) {
    throw new Error('Telegram did not return remoteMsgId');
  }
  await clearUploadCheckpoint(fingerprint);

  const teledriveFileId = `mtproto:${channelId}:${remoteMsgId}`;
  return {
    uploadId: crypto.randomUUID(),
    originalFileName: file.name,
    mimeType,
    fileSize: file.size,
    teledriveFileId,
    remoteChannelId: channelId,
    remoteMsgId,
    previewMsgId: params.previewMsgId ?? null,
    sha256Hash: params.sha256Hash ?? null,
    providerId: 'TELEDRIVE',
    providerEdition: params.edition || 'senapati484',
  };
}

// ---------------- Direct Browser MTProto Byte-Range Reader (for PDF/Video/Audio) ----------------
const msgMediaCache = new Map<string, { media: any; totalSize: number; mimeType: string }>();

export async function fetchBrowserTeleDriveRange(
  channelId: string,
  msgId: number,
  start: number,
  end: number
): Promise<{ data: Uint8Array; totalSize: number; mimeType: string }> {
  if (!activeClient) {
    throw new Error('No active browser MTProto session');
  }
  const cacheKey = `${channelId}:${msgId}`;
  let entry = msgMediaCache.get(cacheKey);
  if (!entry) {
    const peer = await resolveTargetPeer(activeClient, channelId);
    const msgs = await activeClient.getMessages(peer, { ids: [Number(msgId)] });
    const msg = msgs?.[0] as any;
    const doc = msg?.media?.document || msg?.document || null;
    if (!msg || !msg.media || !doc) {
      throw new Error('TeleDrive remote message not found');
    }
    entry = {
      media: msg.media,
      totalSize: Number(doc.size || 0),
      mimeType: String(doc.mimeType || 'application/octet-stream'),
    };
    msgMediaCache.set(cacheKey, entry);
  }

  const clampedStart = Math.max(0, Math.min(entry.totalSize - 1, start));
  const clampedEnd = Math.max(clampedStart, Math.min(entry.totalSize - 1, end));
  const needed = clampedEnd - clampedStart + 1;
  const alignedOffset = Math.floor(clampedStart / TELEDRIVE_TG_PART_BYTES) * TELEDRIVE_TG_PART_BYTES;
  let skipRemaining = clampedStart - alignedOffset;

  const out = new Uint8Array(needed);
  let outOffset = 0;

  const iterator = activeClient.iterDownload({
    file: entry.media,
    offset: returnBigInt(alignedOffset),
    requestSize: TELEDRIVE_TG_PART_BYTES,
    fileSize: returnBigInt(entry.totalSize),
  });

  for await (const rawChunk of iterator) {
    let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (skipRemaining > 0) {
      if (buf.length <= skipRemaining) {
        skipRemaining -= buf.length;
        continue;
      }
      buf = buf.subarray(skipRemaining);
      skipRemaining = 0;
    }
    const take = Math.min(buf.length, needed - outOffset);
    if (take > 0) {
      out.set(buf.subarray(0, take), outOffset);
      outOffset += take;
    }
    if (outOffset >= needed) break;
  }

  return {
    data: out.subarray(0, outOffset),
    totalSize: entry.totalSize,
    mimeType: entry.mimeType,
  };
}
