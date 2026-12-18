export const TELEDRIVE_MAX_FILE_BYTES: number;
export const TELEDRIVE_TG_PART_BYTES: number;
export const TELEDRIVE_HTTP_CHUNK_BYTES: number;
export const TELEDRIVE_BIG_FILE_THRESHOLD: number;

export interface MtprotoAccountInfo {
  id: string;
  phone: string;
  username: string | null;
  name: string;
  premium: boolean;
}

export function normalizePhoneNumber(raw: string): string;
export function randomTelegramFileIdString(): string;
export function parseMtprotoFileRef(teledriveFileId: string): { channelId: string; msgId: number } | null;
export function isMtprotoAuthError(err: unknown): boolean;
export function normalizeMtprotoRpcError(err: unknown): Error & { code?: string; authExpired?: boolean; retryable?: boolean; originalMessage?: string };
export function validateMtprotoSessionString(sessionStr: string): { ok: true; session: unknown; dcId: number } | { ok: false; error: Error & { code?: string; authExpired?: boolean; retryable?: boolean } };

export function mtprotoSendLoginCode(params: {
  apiId: number | string;
  apiHash: string;
  phoneNumber: string;
}): Promise<{ phoneNumber: string; phoneCodeHash: string; tempSession: string }>;

export function mtprotoVerifyLoginCode(params: {
  apiId: number | string;
  apiHash: string;
  phoneNumber: string;
  phoneCodeHash: string;
  phoneCode?: string;
  password?: string;
  tempSession: string;
  preferredChannelId?: string;
}): Promise<
  | { ok: false; needsPassword: true; tempSession: string }
  | {
      ok: true;
      needsPassword: false;
      sessionString: string;
      channelId: string;
      account: MtprotoAccountInfo;
    }
>;

export function mtprotoGetStatus(params: {
  apiId: number | string;
  apiHash: string;
  sessionString: string;
  channelId?: string;
}): Promise<{ ok: boolean; channelId: string; account: MtprotoAccountInfo }>;

export function mtprotoSaveFileChunkParts(params: {
  apiId: number | string;
  apiHash: string;
  sessionString: string;
  tgFileId: string;
  chunkIndex: number;
  httpChunkSize?: number;
  totalTgParts: number;
  isBig: boolean;
  bytes: Uint8Array;
}): Promise<{ ok: boolean; savedParts: number }>;

export function mtprotoCompleteFileUpload(params: {
  apiId: number | string;
  apiHash: string;
  sessionString: string;
  channelId?: string;
  tgFileId: string;
  totalTgParts: number;
  isBig: boolean;
  fileName: string;
  mimeType?: string;
  caption?: string;
}): Promise<{ teledriveFileId: string; remoteChannelId: string; remoteMsgId: number }>;

export function mtprotoUploadSingleBuffer(params: {
  apiId: number | string;
  apiHash: string;
  sessionString: string;
  channelId?: string;
  buffer: Uint8Array;
  fileName: string;
  mimeType?: string;
  caption?: string;
}): Promise<{ teledriveFileId: string; remoteChannelId: string; remoteMsgId: number }>;

export function mtprotoDeleteMessage(params: {
  apiId: number | string;
  apiHash: string;
  sessionString: string;
  channelId?: string;
  msgId: number;
}): Promise<boolean>;

export function mtprotoOpenDownloadStream(params: {
  apiId: number | string;
  apiHash: string;
  sessionString: string;
  channelId?: string;
  msgId: number;
  rangeStart?: number | null;
  rangeEnd?: number | null;
}): Promise<{
  totalSize: number;
  mimeType: string;
  start: number;
  end: number;
  isPartial: boolean;
  stream: ReadableStream<Uint8Array>;
}>;
