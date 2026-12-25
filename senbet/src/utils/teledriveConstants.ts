export const TELEDRIVE_TG_PART_BYTES = 512 * 1024; // 512 KiB (valid up to 2 GiB on Telegram MTProto)
export const TELEDRIVE_BIG_FILE_THRESHOLD = 10 * 1024 * 1024; // > 10 MiB uses upload.SaveBigFilePart
export const MAX_PENDING_WRITE_BYTES = 4 * 1024 * 1024; // 4 MiB WebSocket write buffer cap
export const MIN_MTPROTO_WORKERS = 2; // Floor for slow/congested mobile networks
export const GLOBAL_MTPROTO_WORKERS = 4; // Initial seed concurrency (backwards-compatible export)
export const MAX_MTPROTO_WORKERS = 8; // Adaptive ceiling on fast broadband connections
export const TELEDRIVE_CATALOG_MARKER = '#SENBET_TELEDRIVE_CATALOG_V3';
export const TELEDRIVE_CHANNEL_TITLE = 'Senbet TeleDrive Vault';

export interface BrowserTeleDriveState {
  connected: boolean;
  apiId?: string;
  phoneNumber?: string;
  channelId?: string;
  dcId?: number;
  accountName?: string;
  accountUsername?: string | null;
  isPremium?: boolean;
  savedAt?: number;
  authExpired?: boolean;
  error?: string;
}

export interface StoredVaultPayload {
  apiId: number;
  apiHash: string;
  phoneNumber: string;
  sessionString: string;
  channelId: string;
  dcId: number;
  accountName: string;
  accountUsername: string | null;
  isPremium: boolean;
  savedAt: number;
}

export interface UploadCheckpoint {
  fingerprint: string;
  tgFileId: string;
  totalParts: number;
  completedParts: number[];
  isBig: boolean;
  updatedAt: number;
}
