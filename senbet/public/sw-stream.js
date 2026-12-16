/* Senbet TeleDrive HTTP 206 Partial Content Streaming Service Worker */
const STREAM_PREFIX = '/__senbet_stream__/';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

const streamRegistry = new Map();

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'REGISTER_STREAM' && data.streamId) {
    streamRegistry.set(String(data.streamId), {
      mode: data.mode || 'bridge',
      mimeType: data.mimeType || 'application/octet-stream',
      totalSize: Number(data.totalSize || 0),
      sourceUrl: data.sourceUrl || '',
      authToken: data.authToken || '',
      clientId: event.source ? event.source.id : null,
      createdAt: Date.now(),
    });
    // Prune stale entries older than 6 hours
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    for (const [k, v] of streamRegistry.entries()) {
      if (v.createdAt < cutoff) streamRegistry.delete(k);
    }
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true });
    }
  } else if (data.type === 'UNREGISTER_STREAM' && data.streamId) {
    streamRegistry.delete(String(data.streamId));
  }
});

function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || !/^bytes=/i.test(rangeHeader)) return null;
  const spec = rangeHeader.replace(/^bytes=/i, '').split(',')[0].trim();
  const [rawStart, rawEnd] = spec.split('-');
  if (rawStart === '' && rawEnd !== '') {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isFinite(start) || start < 0) return null;
  let end = rawEnd !== '' ? Number(rawEnd) : Math.min(totalSize - 1, start + 2 * 1024 * 1024 - 1);
  if (!Number.isFinite(end) || end >= totalSize) end = totalSize - 1;
  if (end < start) return null;
  return { start, end };
}

async function requestSliceFromClient(entry, streamId, start, end) {
  let targetClient = null;
  if (entry.clientId) {
    targetClient = await self.clients.get(entry.clientId);
  }
  if (!targetClient) {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    targetClient = all[0] || null;
  }
  if (!targetClient) {
    throw new Error('No active browser client for stream bridge');
  }
  return new Promise((resolve, reject) => {
    const mc = new MessageChannel();
    const timer = setTimeout(() => {
      reject(new Error('Stream slice timeout'));
    }, 30000);
    mc.port1.onmessage = (ev) => {
      clearTimeout(timer);
      const res = ev.data;
      if (res && res.error) {
        reject(new Error(res.error));
      } else {
        resolve(res);
      }
    };
    targetClient.postMessage(
      {
        type: 'FETCH_STREAM_SLICE',
        streamId,
        start,
        end,
      },
      [mc.port2]
    );
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(STREAM_PREFIX)) return;

  const rest = url.pathname.slice(STREAM_PREFIX.length);
  const streamId = decodeURIComponent(rest.split('/')[0] || '');
  const entry = streamRegistry.get(streamId);

  if (!entry) {
    event.respondWith(
      new Response('Stream expired or not found', {
        status: 404,
        headers: { 'X-Content-Type-Options': 'nosniff' },
      })
    );
    return;
  }

  event.respondWith(
    (async () => {
      const rangeHeader = event.request.headers.get('Range');

      // Direct authenticated URL proxy mode (supports <video>/<audio> + bearer auth cleanly)
      if (entry.mode === 'url' && entry.sourceUrl) {
        const headers = new Headers();
        if (entry.authToken) headers.set('Authorization', `Bearer ${entry.authToken}`);
        if (rangeHeader) headers.set('Range', rangeHeader);
        const upstream = await fetch(entry.sourceUrl, {
          method: event.request.method || 'GET',
          headers,
          credentials: 'same-origin',
        });
        const outHeaders = new Headers(upstream.headers);
        outHeaders.set('X-Content-Type-Options', 'nosniff');
        outHeaders.set('Accept-Ranges', 'bytes');
        if (entry.mimeType && entry.mimeType !== 'application/octet-stream') {
          outHeaders.set('Content-Type', entry.mimeType);
        }
        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: outHeaders,
        });
      }

      const totalSize = Number(entry.totalSize || 0);
      if (totalSize <= 0) {
        return new Response('Empty stream', { status: 416 });
      }

      const parsed = parseRangeHeader(rangeHeader, totalSize);
      const isRange = Boolean(parsed);
      const start = parsed ? parsed.start : 0;
      const end = parsed ? parsed.end : Math.min(totalSize - 1, 1024 * 1024 - 1);

      const sliceRes = await requestSliceFromClient(entry, streamId, start, end);
      const bytes = sliceRes?.buffer instanceof ArrayBuffer ? sliceRes.buffer : new Uint8Array(sliceRes?.bytes || []).buffer;
      const len = bytes.byteLength;
      const actualEnd = start + len - 1;
      const mimeType = sliceRes?.mimeType || entry.mimeType || 'application/octet-stream';

      const headers = new Headers({
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(len),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      if (isRange || actualEnd < totalSize - 1) {
        headers.set('Content-Range', `bytes ${start}-${actualEnd}/${totalSize}`);
        return new Response(bytes, { status: 206, headers });
      }
      return new Response(bytes, { status: 200, headers });
    })().catch((err) => {
      return new Response(String(err?.message || 'Stream failed'), {
        status: 500,
        headers: { 'X-Content-Type-Options': 'nosniff' },
      });
    })
  );
});
