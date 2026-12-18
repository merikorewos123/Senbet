export const TELEDRIVE_TG_PART_BYTES = 524_288; // 512 KiB
export const TELEDRIVE_BIG_FILE_THRESHOLD = 10 * 1024 * 1024; // 10 MiB
export const MAX_PENDING_WRITE_BYTES = 4_194_304; // 4 MB WebSocket write queue ceiling
export const GLOBAL_MTPROTO_WORKERS = 3;
export const TELEDRIVE_CATALOG_MARKER = '#SENBET_TELEDRIVE_CATALOG_V3';
export const TELEDRIVE_CHANNEL_TITLE = 'Senbet TeleDrive Vault';

export interface BrowserTeleDriveState {
  connected: boolean;
  apiId?: string;
  phoneNumber?: string;
  channelId?: string | null;
  dcId?: number | null;
  accountName?: string | null;
  accountUsername?: string | null;
  isPremium?: boolean;
  savedAt?: number;
}

export interface StoredVaultPayload {
  apiId: number;
  apiHash: string;
  phoneNumber: string;
  sessionString: string;
  channelId: string;
  dcId: number;
  accountName: string | null;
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
