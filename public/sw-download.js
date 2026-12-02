/* StreamLens Service Worker — handles only /__sw_download__/ streaming responses */
const SW_DOWNLOAD_PREFIX = '/__sw_download__/';
const pendingStreams = new Map();

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'PING') {
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ type: 'PONG' });
    }
    return;
  }

  if (data.type !== 'REGISTER_STREAM') return;
  const port = event.ports && event.ports[0];
  const streamId = String(data.streamId || '');
  if (!port || !streamId) return;

  const filename = String(data.filename || 'video.mp4');
  const totalSize = Number(data.totalSize || 0);
  const mimeType = String(data.mimeType || 'video/mp4');

  let controllerRef = null;
  let closed = false;

  const cleanupTimer = setTimeout(() => {
    if (pendingStreams.has(streamId)) {
      pendingStreams.delete(streamId);
      try {
        port.postMessage({ type: 'ERROR', message: 'Download stream timed out' });
        port.close();
      } catch {}
    }
  }, 60000);

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
    },
    cancel() {
      closed = true;
      clearTimeout(cleanupTimer);
      pendingStreams.delete(streamId);
      try {
        port.postMessage({ type: 'CANCEL' });
        port.close();
      } catch {}
    },
  });

  port.onmessage = (msgEvent) => {
    const msg = msgEvent.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'CHUNK') {
      if (closed || !controllerRef) return;
      try {
        const bytes = new Uint8Array(msg.buffer);
        controllerRef.enqueue(bytes);
        port.postMessage({ type: 'ACK' });
      } catch (err) {
        closed = true;
        try {
          controllerRef.error(err);
        } catch {}
        try {
          port.close();
        } catch {}
      }
      return;
    }

    if (msg.type === 'END') {
      if (closed || !controllerRef) return;
      closed = true;
      try {
        controllerRef.close();
      } catch {}
      try {
        port.close();
      } catch {}
      return;
    }

    if (msg.type === 'ERROR') {
      if (closed || !controllerRef) return;
      closed = true;
      try {
        controllerRef.error(new Error(String(msg.message || 'Stream error')));
      } catch {}
      try {
        port.close();
      } catch {}
    }
  };

  pendingStreams.set(streamId, {
    stream,
    port,
    filename,
    totalSize,
    mimeType,
    cleanupTimer,
  });

  port.postMessage({ type: 'REGISTERED' });
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(SW_DOWNLOAD_PREFIX)) {
    return;
  }

  const rest = url.pathname.slice(SW_DOWNLOAD_PREFIX.length);
  const slashIdx = rest.indexOf('/');
  const streamId = decodeURIComponent(slashIdx >= 0 ? rest.slice(0, slashIdx) : rest);
  const entry = pendingStreams.get(streamId);

  if (!entry) {
    event.respondWith(
      new Response('Download stream expired or not found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }),
    );
    return;
  }

  pendingStreams.delete(streamId);
  clearTimeout(entry.cleanupTimer);

  const safeName = entry.filename.replace(/[\r\n"/\\<>:*?|]+/g, '_').trim() || 'video.mp4';
  const asciiName = safeName.replace(/[^\x20-\x7E]/g, '_') || 'video.mp4';
  const headers = new Headers({
    'Content-Type': entry.mimeType || 'video/mp4',
    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    'Cache-Control': 'no-store, no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (Number.isFinite(entry.totalSize) && entry.totalSize > 0) {
    headers.set('Content-Length', String(entry.totalSize));
  }

  try {
    entry.port.postMessage({ type: 'PULL_START' });
  } catch {}

  event.respondWith(
    new Response(entry.stream, {
      status: 200,
      headers,
    }),
  );
});
