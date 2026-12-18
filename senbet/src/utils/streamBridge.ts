import { getStoredToken } from './api';

interface ActiveBridgeEntry {
  streamId: string;
  mode: 'local-file' | 'mtproto' | 'url';
  file?: File;
  channelId?: string;
  msgId?: number;
  sourceUrl?: string;
  mimeType: string;
  totalSize: number;
}

const activeStreams = new Map<string, ActiveBridgeEntry>();
let bridgeInitialized = false;

function initSwMessageHandler() {
  if (bridgeInitialized || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  bridgeInitialized = true;
  navigator.serviceWorker.addEventListener('message', async (event: MessageEvent) => {
    const data = event.data;
    const port = event.ports?.[0];
    if (!data || data.type !== 'FETCH_STREAM_SLICE' || !port) return;
    const entry = activeStreams.get(String(data.streamId || ''));
    if (!entry) {
      port.postMessage({ error: 'Stream not found in client bridge' });
      return;
    }
    try {
      const start = Math.max(0, Number(data.start || 0));
      const end = Math.max(start, Number(data.end || start));
      if (entry.mode === 'local-file' && entry.file) {
        const clampedEnd = Math.min(entry.file.size - 1, end);
        const ab = await entry.file.slice(start, clampedEnd + 1).arrayBuffer();
        port.postMessage({ buffer: ab, mimeType: entry.mimeType }, [ab]);
        return;
      }
      if (entry.mode === 'mtproto' && entry.channelId && entry.msgId) {
        const { fetchBrowserTeleDriveRange } = await import('./teledriveClient');
        const res = await fetchBrowserTeleDriveRange(entry.channelId, entry.msgId, start, end);
        const copy = res.data.slice().buffer;
        port.postMessage({ buffer: copy, mimeType: res.mimeType || entry.mimeType }, [copy]);
        return;
      }
      port.postMessage({ error: 'Unsupported bridge mode' });
    } catch (err: any) {
      port.postMessage({ error: String(err?.message || 'Range slice error') });
    }
  });
}

async function ensureStreamServiceWorker(): Promise<ServiceWorker | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  initSwMessageHandler();
  try {
    const reg = await navigator.serviceWorker.register('/sw-stream.js', { scope: '/' });
    const readyReg = await navigator.serviceWorker.ready;
    const sw = readyReg.active || reg.active || reg.installing || reg.waiting || null;
    if (!sw) return null;
    if (!navigator.serviceWorker.controller) {
      await Promise.race([
        new Promise<void>((resolve) => {
          const onChange = () => {
            navigator.serviceWorker.removeEventListener('controllerchange', onChange);
            resolve();
          };
          navigator.serviceWorker.addEventListener('controllerchange', onChange);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 450)),
      ]);
    }
    return sw;
  } catch {
    return null;
  }
}

export function inferMediaMimeType(fileName: string, fallback = 'application/octet-stream'): string {
  const ext = (fileName.toLowerCase().split('.').pop() || '').trim();
  const map: Record<string, string> = {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    ogv: 'video/ogg',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    wmv: 'video/x-ms-wmv',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/opus',
    flac: 'audio/flac',
    pdf: 'application/pdf',
  };
  return map[ext] || fallback;
}

export async function registerStreamBridgeUrl(params: {
  fileName: string;
  mimeType?: string;
  totalSize?: number;
  file?: File;
  channelId?: string | null;
  msgId?: number | null;
  sourceUrl?: string;
}): Promise<{ url: string; unregister: () => void }> {
  const mimeType = inferMediaMimeType(params.fileName, params.mimeType || 'application/octet-stream');
  const streamId = crypto.randomUUID();
  const safeName = encodeURIComponent(params.fileName || 'stream.bin');

  const sw = await ensureStreamServiceWorker();
  if (!sw || !navigator.serviceWorker.controller) {
    if (params.file) {
      const objUrl = URL.createObjectURL(params.file);
      return { url: objUrl, unregister: () => URL.revokeObjectURL(objUrl) };
    }
    return { url: params.sourceUrl || '', unregister: () => {} };
  }

  let canDirectMtproto = false;
  if (!params.file && params.channelId && params.msgId) {
    const { getBrowserTeleDriveState } = await import('./teledriveClient');
    canDirectMtproto = getBrowserTeleDriveState().connected;
  }
  const mode: ActiveBridgeEntry['mode'] = params.file
    ? 'local-file'
    : canDirectMtproto
    ? 'mtproto'
    : 'url';

  const entry: ActiveBridgeEntry = {
    streamId,
    mode,
    file: params.file,
    channelId: params.channelId || undefined,
    msgId: params.msgId || undefined,
    sourceUrl: params.sourceUrl,
    mimeType,
    totalSize: Number(params.file?.size || params.totalSize || 0),
  };
  activeStreams.set(streamId, entry);

  await new Promise<void>((resolve) => {
    const mc = new MessageChannel();
    const timer = setTimeout(resolve, 600);
    mc.port1.onmessage = () => {
      clearTimeout(timer);
      resolve();
    };
    sw.postMessage(
      {
        type: 'REGISTER_STREAM',
        streamId,
        mode,
        mimeType,
        totalSize: entry.totalSize,
        sourceUrl: entry.sourceUrl || '',
        authToken: getStoredToken() || '',
      },
      [mc.port2]
    );
  });

  return {
    url: `/__senbet_stream__/${encodeURIComponent(streamId)}/${safeName}`,
    unregister: () => {
      activeStreams.delete(streamId);
      sw.postMessage({ type: 'UNREGISTER_STREAM', streamId });
    },
  };
}
