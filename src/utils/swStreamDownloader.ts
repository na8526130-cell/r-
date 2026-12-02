export type SwStreamResult =
  | { status: 'completed' }
  | { status: 'cancelled' }
  | { status: 'fallback'; reason: string };

let cachedSwRegistrationPromise: Promise<ServiceWorker | null> | null = null;

function withTimeout<T>(promise: Promise<T>, ms: number, fallbackValue: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallbackValue);
      }
    }, ms);

    promise
      .then((val) => {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          resolve(fallbackValue);
        }
      });
  });
}

export async function ensureDownloadServiceWorker(): Promise<ServiceWorker | null> {
  if (
    typeof window === 'undefined' ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator) ||
    typeof MessageChannel === 'undefined'
  ) {
    return null;
  }

  const host = window.location.hostname;
  if (
    host.endsWith('.googleusercontent.com') ||
    host === 'script.google.com' ||
    window.location.protocol === 'file:'
  ) {
    return null;
  }

  if (cachedSwRegistrationPromise) {
    const existing = await cachedSwRegistrationPromise;
    if (existing && existing.state !== 'redundant') {
      return existing;
    }
    cachedSwRegistrationPromise = null;
  }

  cachedSwRegistrationPromise = (async () => {
    try {
      const reg = await withTimeout(
        navigator.serviceWorker.register('/sw-download.js', { scope: '/' }),
        3500,
        null,
      );
      if (!reg) return null;

      if (reg.active) return reg.active;

      const candidate = reg.installing || reg.waiting;
      if (candidate) {
        const activated = await withTimeout(
          new Promise<ServiceWorker | null>((resolve) => {
            if (candidate.state === 'activated') {
              resolve(candidate);
              return;
            }
            const onChange = () => {
              if (candidate.state === 'activated') {
                candidate.removeEventListener('statechange', onChange);
                resolve(candidate);
              } else if (candidate.state === 'redundant') {
                candidate.removeEventListener('statechange', onChange);
                resolve(reg.active);
              }
            };
            candidate.addEventListener('statechange', onChange);
          }),
          3500,
          reg.active,
        );
        if (activated) return activated;
      }

      const readyReg = await withTimeout(navigator.serviceWorker.ready, 2500, null);
      return readyReg?.active ?? null;
    } catch {
      return null;
    }
  })();

  return cachedSwRegistrationPromise;
}

export async function streamChunksViaServiceWorker(options: {
  sw: ServiceWorker;
  filename: string;
  totalSize: number;
  firstBlob: Blob;
  firstStatus: number;
  chunkBytes: number;
  fetchChunk: (start: number, end: number) => Promise<Blob>;
  onProgress: (loadedBytes: number) => void;
  useAnchorTrigger?: boolean;
}): Promise<SwStreamResult> {
  const { sw, filename, totalSize, firstBlob, firstStatus, chunkBytes, fetchChunk, onProgress } =
    options;

  const streamId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `swdl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const channel = new MessageChannel();
  const port = channel.port1;

  let cancelled = false;
  let pullStarted = false;
  let ackResolver: ((ok: boolean) => void) | null = null;
  let pullStartResolver: ((started: boolean) => void) | null = null;
  let registeredResolver: ((ok: boolean) => void) | null = null;

  port.onmessage = (event) => {
    const msg = event.data as { type?: string } | null;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'REGISTERED') {
      registeredResolver?.(true);
      registeredResolver = null;
    } else if (msg.type === 'PULL_START') {
      pullStarted = true;
      pullStartResolver?.(true);
      pullStartResolver = null;
    } else if (msg.type === 'ACK') {
      ackResolver?.(true);
      ackResolver = null;
    } else if (msg.type === 'CANCEL') {
      cancelled = true;
      ackResolver?.(false);
      ackResolver = null;
      pullStartResolver?.(false);
      pullStartResolver = null;
    }
  };

  let triggerIframe: HTMLIFrameElement | null = null;
  let triggerAnchor: HTMLAnchorElement | null = null;
  let keepAliveTimer: number | null = null;

  const cleanup = () => {
    if (keepAliveTimer !== null) {
      window.clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    try {
      port.close();
    } catch {
      // ignore
    }
    if (triggerIframe) {
      window.setTimeout(() => triggerIframe?.remove(), 5000);
    }
    if (triggerAnchor) {
      window.setTimeout(() => triggerAnchor?.remove(), 5000);
    }
  };

  try {
    const registeredPromise = new Promise<boolean>((resolve) => {
      registeredResolver = resolve;
      window.setTimeout(() => {
        if (registeredResolver === resolve) {
          registeredResolver = null;
          resolve(false);
        }
      }, 2000);
    });

    sw.postMessage(
      {
        type: 'REGISTER_STREAM',
        streamId,
        filename,
        totalSize,
        mimeType: 'video/mp4',
      },
      [channel.port2],
    );

    const registered = await registeredPromise;
    if (!registered) {
      cleanup();
      return { status: 'fallback', reason: 'Service Worker registration timeout' };
    }

    const downloadPath = `/__sw_download__/${encodeURIComponent(streamId)}/${encodeURIComponent(filename)}`;
    const pullPromise = new Promise<boolean>((resolve) => {
      pullStartResolver = resolve;
      window.setTimeout(() => {
        if (pullStartResolver === resolve) {
          pullStartResolver = null;
          resolve(false);
        }
      }, 4500);
    });

    if (options.useAnchorTrigger) {
      triggerAnchor = document.createElement('a');
      triggerAnchor.href = downloadPath;
      triggerAnchor.download = filename;
      triggerAnchor.style.display = 'none';
      document.body.appendChild(triggerAnchor);
      triggerAnchor.click();
    } else {
      triggerIframe = document.createElement('iframe');
      triggerIframe.style.display = 'none';
      triggerIframe.style.width = '0';
      triggerIframe.style.height = '0';
      triggerIframe.style.border = '0';
      triggerIframe.setAttribute('aria-hidden', 'true');
      triggerIframe.src = downloadPath;
      document.body.appendChild(triggerIframe);
    }

    const started = await pullPromise;
    if (!started || !pullStarted) {
      cleanup();
      return { status: 'fallback', reason: 'Service Worker fetch not intercepted' };
    }

    keepAliveTimer = window.setInterval(() => {
      try {
        const pingChan = new MessageChannel();
        sw.postMessage({ type: 'PING' }, [pingChan.port2]);
      } catch {
        // ignore
      }
    }, 15000);

    const sendChunk = async (blob: Blob): Promise<boolean> => {
      const buf = await blob.arrayBuffer();
      if (cancelled) return false;
      const ackPromise = new Promise<boolean>((resolve) => {
        ackResolver = resolve;
        window.setTimeout(() => {
          if (ackResolver === resolve) {
            ackResolver = null;
            resolve(false);
          }
        }, 30000);
      });
      port.postMessage({ type: 'CHUNK', buffer: buf }, [buf]);
      return ackPromise;
    };

    const firstAck = await sendChunk(firstBlob);
    if (!firstAck) {
      cleanup();
      return cancelled
        ? { status: 'cancelled' }
        : { status: 'fallback', reason: 'Service Worker ACK timeout on first chunk' };
    }

    let offset = firstBlob.size;
    onProgress(offset);

    if (firstStatus === 206 && offset < totalSize) {
      while (offset < totalSize) {
        if (cancelled) {
          cleanup();
          return { status: 'cancelled' };
        }
        const end = Math.min(offset + chunkBytes - 1, totalSize - 1);
        const chunkBlob = await fetchChunk(offset, end);
        if (cancelled) {
          cleanup();
          return { status: 'cancelled' };
        }
        const acked = await sendChunk(chunkBlob);
        if (!acked) {
          cleanup();
          return { status: 'cancelled' };
        }
        offset += chunkBlob.size;
        onProgress(offset);
      }
    }

    port.postMessage({ type: 'END' });
    cleanup();
    return { status: 'completed' };
  } catch (err) {
    try {
      port.postMessage({
        type: 'ERROR',
        message: err instanceof Error ? err.message : 'Download stream error',
      });
    } catch {
      // ignore
    }
    cleanup();
    throw err;
  }
}
