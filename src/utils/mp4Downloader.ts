import {
  createAudSafeTsTransmuxer,
  ProgressiveMp4Assembler,
  stripDisguisedTsHeader,
} from './tsMp4Transmuxer';

export interface Mp4DownloadProgress {
  phase: 'preparing' | 'downloading' | 'finalizing';
  completedSegments: number;
  totalSegments: number;
  downloadedBytes: number;
  bytesPerSec: number;
}

export interface Mp4DownloadResult {
  blob: Blob;
  filename: string;
  sizeBytes: number;
}

interface ParsedSegment {
  proxyUrl: string;
  duration: number;
  sequence: number;
  byteRange?: { start: number; end: number };
  keyProxyUrl?: string;
  iv?: Uint8Array;
}

function toOwnedBuffer(u8: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(u8);
}

function parseHexIv(hexRaw: string): Uint8Array {
  const hex = hexRaw.padStart(32, '0').slice(-32);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function sequenceToIv(seq: number): Uint8Array {
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint32(12, seq >>> 0, false);
  return out;
}

function pickBestVariantProxyUrl(masterText: string): string | null {
  const lines = masterText.split(/\r?\n/);
  let bestBw = -1;
  let bestUrl: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const bw = bwMatch ? Number.parseInt(bwMatch[1], 10) : 0;

    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate || candidate.startsWith('#')) continue;
      if (bw > bestBw) {
        bestBw = bw;
        bestUrl = candidate;
      }
      break;
    }
  }

  return bestUrl;
}

function parseRewrittenMediaPlaylist(manifestText: string): {
  totalDuration: number;
  initMapProxyUrl?: string;
  segments: ParsedSegment[];
} {
  const lines = manifestText.split(/\r?\n/);
  const segments: ParsedSegment[] = [];
  let mediaSequence = 0;
  let totalDuration = 0;
  let currentDuration = 0;
  let initMapProxyUrl: string | undefined;
  let currentKeyProxyUrl: string | undefined;
  let currentIv: Uint8Array | undefined;
  let nextByteRangeOffset = 0;
  let pendingByteRange: { start: number; end: number } | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = Number.parseInt(line.split(':')[1] ?? '0', 10);
      if (Number.isFinite(seq)) mediaSequence = seq;
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch) initMapProxyUrl = uriMatch[1];
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const methodMatch = line.match(/METHOD=([^,]+)/i);
      const method = (methodMatch?.[1] ?? 'NONE').trim().toUpperCase();
      if (method === 'NONE') {
        currentKeyProxyUrl = undefined;
        currentIv = undefined;
      } else if (method === 'AES-128') {
        const uriMatch = line.match(/URI="([^"]+)"/i);
        const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/i);
        currentKeyProxyUrl = uriMatch?.[1];
        currentIv = ivMatch ? parseHexIv(ivMatch[1]) : undefined;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const spec = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      const [lenStr, offStr] = spec.split('@');
      const len = Number.parseInt(lenStr ?? '0', 10);
      if (Number.isFinite(len) && len > 0) {
        const start =
          offStr !== undefined && offStr !== ''
            ? Number.parseInt(offStr, 10)
            : nextByteRangeOffset;
        if (Number.isFinite(start) && start >= 0) {
          pendingByteRange = { start, end: start + len - 1 };
          nextByteRangeOffset = start + len;
        }
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const dur = Number.parseFloat(line.slice(8).split(',')[0] ?? '0');
      currentDuration = Number.isFinite(dur) ? dur : 0;
      continue;
    }

    if (line.startsWith('#')) continue;

    segments.push({
      proxyUrl: line,
      duration: currentDuration,
      sequence: mediaSequence + segments.length,
      byteRange: pendingByteRange,
      keyProxyUrl: currentKeyProxyUrl,
      iv: currentIv,
    });
    totalDuration += currentDuration;
    currentDuration = 0;
    pendingByteRange = undefined;
  }

  return { totalDuration, initMapProxyUrl, segments };
}

async function assertValidMp4Blob(blob: Blob): Promise<void> {
  if (blob.size < 16) {
    throw new Error('取得したMP4ファイルが空または破損しています');
  }
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const headAscii = String.fromCharCode(...head.subarray(0, 16)).toLowerCase();
  if (headAscii.includes('<!doc') || headAscii.includes('<html') || headAscii.includes('#extm3u')) {
    throw new Error('MP4ではなくHTMLまたはプレイリストが返されました');
  }
}

export function sanitizeMp4Filename(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n"/\\<>:*?|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90)
    .replace(/\.(html?|mp4|ts|m3u8)$/i, '')
    .replace(/\.(mp4|ts|m3u8)$/i, '');
  return `${cleaned || 'video'}.mp4`;
}

export function isAppleMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iP(hone|ad|od)/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function triggerBlobDownload(blobUrl: string, filename: string): void {
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
  }, 5000);
}

export function canUseWebShareFiles(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false;
  }
  try {
    const probe = new File([new Uint8Array([0])], 'probe.mp4', { type: 'video/mp4' });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export async function shareBlobViaWebShare(
  blob: Blob,
  filename: string,
  mimeType = 'video/mp4',
): Promise<'shared' | 'cancelled'> {
  const file = new File([blob], filename, { type: blob.type || mimeType });
  try {
    await navigator.share({ files: [file], title: filename });
    return 'shared';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return 'cancelled';
    }
    throw err;
  }
}

export async function downloadHlsAsMp4(options: {
  m3u8Url: string;
  filename: string;
  signal: AbortSignal;
  onProgress: (progress: Mp4DownloadProgress) => void;
  fetcher?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  referer?: string;
}): Promise<Mp4DownloadResult> {
  const safeName = sanitizeMp4Filename(options.filename);
  const fetcher = options.fetcher ?? fetch;
  const refParam = options.referer ? `&ref=${encodeURIComponent(options.referer)}` : '';

  options.onProgress({
    phase: 'preparing',
    completedSegments: 0,
    totalSegments: 0,
    downloadedBytes: 0,
    bytesPerSec: 0,
  });

  // Direct MP4 link case
  if (/\.mp4(\?|$)/i.test(options.m3u8Url)) {
    const startTime = performance.now();
    const proxyUrl = `/api/hls-proxy?url=${encodeURIComponent(options.m3u8Url)}${refParam}`;

    if (options.fetcher) {
      const CHUNK_BYTES = 4 * 1024 * 1024;
      const firstRes = await fetcher(proxyUrl, {
        signal: options.signal,
        headers: { Range: `bytes=0-${CHUNK_BYTES - 1}` },
      });
      if (!firstRes.ok) throw new Error(`MP4取得エラー (HTTP ${firstRes.status})`);

      const firstBlob = await firstRes.blob();
      await assertValidMp4Blob(firstBlob);
      const rangeHeader = firstRes.headers.get('content-range') || '';
      const totalMatch = rangeHeader.match(/\/(\d+)\s*$/);
      const totalSize = totalMatch ? Number.parseInt(totalMatch[1], 10) : 0;

      if (firstRes.status === 206 && totalSize > firstBlob.size) {
        const parts: Blob[] = [firstBlob];
        let offset = firstBlob.size;
        const totalChunks = Math.ceil(totalSize / CHUNK_BYTES);
        let completedChunks = 1;

        while (offset < totalSize) {
          if (options.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          const elapsed = Math.max(0.1, (performance.now() - startTime) / 1000);
          options.onProgress({
            phase: 'downloading',
            completedSegments: completedChunks,
            totalSegments: totalChunks,
            downloadedBytes: offset,
            bytesPerSec: Math.round(offset / elapsed),
          });
          const end = Math.min(offset + CHUNK_BYTES - 1, totalSize - 1);
          const chunkRes = await fetcher(proxyUrl, {
            signal: options.signal,
            headers: { Range: `bytes=${offset}-${end}` },
          });
          if (!chunkRes.ok) {
            throw new Error(`MP4チャンク取得エラー (HTTP ${chunkRes.status})`);
          }
          const chunkBlob = await chunkRes.blob();
          if (chunkBlob.size === 0) break;
          parts.push(chunkBlob);
          offset += chunkBlob.size;
          completedChunks++;
        }

        const mp4Blob = new Blob(parts, { type: 'video/mp4' });
        const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
        options.onProgress({
          phase: 'finalizing',
          completedSegments: totalChunks,
          totalSegments: totalChunks,
          downloadedBytes: mp4Blob.size,
          bytesPerSec: Math.round(mp4Blob.size / elapsedSec),
        });
        return { blob: mp4Blob, filename: safeName, sizeBytes: mp4Blob.size };
      }

      const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
      options.onProgress({
        phase: 'finalizing',
        completedSegments: 1,
        totalSegments: 1,
        downloadedBytes: firstBlob.size,
        bytesPerSec: Math.round(firstBlob.size / elapsedSec),
      });
      const mp4Blob =
        firstBlob.type === 'video/mp4' ? firstBlob : new Blob([firstBlob], { type: 'video/mp4' });
      return { blob: mp4Blob, filename: safeName, sizeBytes: mp4Blob.size };
    }

    const res = await fetcher(proxyUrl, {
      signal: options.signal,
    });
    if (!res.ok) throw new Error(`MP4取得エラー (HTTP ${res.status})`);
    const blob = await res.blob();
    await assertValidMp4Blob(blob);
    const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
    options.onProgress({
      phase: 'finalizing',
      completedSegments: 1,
      totalSegments: 1,
      downloadedBytes: blob.size,
      bytesPerSec: Math.round(blob.size / elapsedSec),
    });
    const mp4Blob =
      blob.type === 'video/mp4' ? blob : new Blob([blob], { type: 'video/mp4' });
    return { blob: mp4Blob, filename: safeName, sizeBytes: mp4Blob.size };
  }

  let playlistRes = await fetcher(
    `/api/hls-proxy?url=${encodeURIComponent(options.m3u8Url)}${refParam}`,
    { signal: options.signal },
  );
  if (!playlistRes.ok) {
    throw new Error(`プレイリスト取得失敗 (HTTP ${playlistRes.status})`);
  }

  let playlistText = await playlistRes.text();
  if (playlistText.includes('#EXT-X-STREAM-INF')) {
    const bestVariantProxy = pickBestVariantProxyUrl(playlistText);
    if (!bestVariantProxy) {
      throw new Error('有効な画質プレイリストが見つかりませんでした');
    }
    playlistRes = await fetcher(bestVariantProxy, { signal: options.signal });
    if (!playlistRes.ok) {
      throw new Error(`バリアント取得失敗 (HTTP ${playlistRes.status})`);
    }
    playlistText = await playlistRes.text();
  }

  const parsed = parseRewrittenMediaPlaylist(playlistText);
  if (parsed.segments.length === 0) {
    throw new Error('ダウンロード可能な動画セグメントが見つかりませんでした');
  }

  const keyCache = new Map<string, Promise<CryptoKey>>();
  const getAesKey = (keyProxyUrl: string): Promise<CryptoKey> => {
    const cached = keyCache.get(keyProxyUrl);
    if (cached) return cached;

    const keyPromise = (async () => {
      const res = await fetcher(keyProxyUrl, { signal: options.signal });
      if (!res.ok) throw new Error('復号鍵の取得に失敗しました');
      const rawKey = await res.arrayBuffer();
      return crypto.subtle.importKey(
        'raw',
        rawKey,
        { name: 'AES-CBC' },
        false,
        ['decrypt'],
      );
    })();

    keyCache.set(keyProxyUrl, keyPromise);
    return keyPromise;
  };

  const fetchSegmentBytes = async (seg: ParsedSegment): Promise<Uint8Array> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (options.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      try {
        const init: RequestInit = { signal: options.signal };
        if (seg.byteRange) {
          init.headers = { Range: `bytes=${seg.byteRange.start}-${seg.byteRange.end}` };
        }
        const res = await fetcher(seg.proxyUrl, init);
        if (!res.ok) {
          throw new Error(`セグメント取得失敗 (${seg.sequence + 1}): HTTP ${res.status}`);
        }
        const raw = new Uint8Array(await res.arrayBuffer());
        if (seg.keyProxyUrl) {
          const key = await getAesKey(seg.keyProxyUrl);
          const iv = seg.iv ?? sequenceToIv(seg.sequence);
          const ivCopy = new Uint8Array(iv);
          const decrypted = await crypto.subtle.decrypt(
            { name: 'AES-CBC', iv: ivCopy },
            key,
            raw,
          );
          return stripDisguisedTsHeader(new Uint8Array(decrypted)).bytes;
        }
        return stripDisguisedTsHeader(raw).bytes;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw err;
        }
        lastError = err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`セグメント取得失敗 (${seg.sequence + 1})`);
  };

  // Incrementally compact raw mdat payload chunks into 8 MB Blobs so JS heap
  // stays small while assembling a clean standard progressive MP4 (ftyp + moov + mdat).
  const COMPACT_THRESHOLD_BYTES = 8 * 1024 * 1024;
  const compactedMdatBlobs: Blob[] = [];
  const pendingRawChunks: Uint8Array<ArrayBuffer>[] = [];
  let pendingRawBytes = 0;

  const flushRawToBlob = () => {
    if (pendingRawChunks.length === 0) return;
    compactedMdatBlobs.push(new Blob(pendingRawChunks));
    pendingRawChunks.length = 0;
    pendingRawBytes = 0;
  };

  const assembler = new ProgressiveMp4Assembler((payloadChunk) => {
    if (payloadChunk.byteLength === 0) return;
    const owned = toOwnedBuffer(payloadChunk);
    pendingRawChunks.push(owned);
    pendingRawBytes += owned.byteLength;
    if (pendingRawBytes >= COMPACT_THRESHOLD_BYTES) {
      flushRawToBlob();
    }
  });

  if (parsed.initMapProxyUrl) {
    const mapRes = await fetcher(parsed.initMapProxyUrl, { signal: options.signal });
    if (!mapRes.ok) throw new Error('初期化セグメント取得失敗');
    const mapBytes = new Uint8Array(await mapRes.arrayBuffer());
    assembler.feedInitSegment(mapBytes);
  }

  const transmuxer = parsed.initMapProxyUrl
    ? null
    : createAudSafeTsTransmuxer({ keepOriginalTimestamps: false });

  if (transmuxer) {
    transmuxer.on('data', (segment) => {
      if (segment.initSegment) {
        assembler.feedInitSegment(segment.initSegment);
      }
      if (segment.data.length > 0) {
        assembler.feedFragment(segment.data);
      }
    });
  }

  // Sliding worker pool with bounded read-ahead to prevent out-of-order memory growth
  const CONCURRENCY = Math.min(isAppleMobileBrowser() ? 6 : 10, parsed.segments.length);
  const MAX_READ_AHEAD = 18;
  const pendingResults = new Map<number, Uint8Array>();
  const flushWaiters: Array<() => void> = [];
  let nextIndex = 0;
  let nextToFlush = 0;
  let completedCount = 0;
  let fetchedBytes = 0;
  let lastProgressAt = 0;
  const startTime = performance.now();

  const wakeWaiters = () => {
    while (flushWaiters.length > 0) {
      flushWaiters.shift()?.();
    }
  };

  const handleAbort = () => wakeWaiters();
  options.signal.addEventListener('abort', handleAbort, { once: true });

  const flushOrdered = () => {
    let advanced = false;
    while (pendingResults.has(nextToFlush)) {
      const buf = pendingResults.get(nextToFlush)!;
      pendingResults.delete(nextToFlush);
      nextToFlush++;
      advanced = true;

      if (transmuxer) {
        transmuxer.push(buf);
        transmuxer.flush();
      } else {
        assembler.feedFragment(buf);
      }
    }
    if (advanced) {
      wakeWaiters();
    }
  };

  const emitProgress = (force = false) => {
    const now = performance.now();
    if (!force && now - lastProgressAt < 90) return;
    lastProgressAt = now;
    const elapsedSec = (now - startTime) / 1000;
    const bytesPerSec = elapsedSec > 0.15 ? Math.round(fetchedBytes / elapsedSec) : 0;
    options.onProgress({
      phase: 'downloading',
      completedSegments: completedCount,
      totalSegments: parsed.segments.length,
      downloadedBytes: Math.max(assembler.totalMdatPayloadBytes, fetchedBytes),
      bytesPerSec,
    });
  };

  const worker = async () => {
    while (true) {
      if (options.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (
        nextIndex < parsed.segments.length &&
        nextIndex - nextToFlush >= MAX_READ_AHEAD
      ) {
        await new Promise<void>((resolve) => flushWaiters.push(resolve));
        continue;
      }

      const idx = nextIndex++;
      if (idx >= parsed.segments.length) return;

      const buf = await fetchSegmentBytes(parsed.segments[idx]);
      pendingResults.set(idx, buf);
      completedCount++;
      fetchedBytes += buf.byteLength;

      flushOrdered();
      emitProgress(completedCount === parsed.segments.length);
    }
  };

  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  } finally {
    options.signal.removeEventListener('abort', handleAbort);
    pendingResults.clear();
    wakeWaiters();
    if (transmuxer) {
      transmuxer.dispose?.();
    }
  }

  options.onProgress({
    phase: 'finalizing',
    completedSegments: parsed.segments.length,
    totalSegments: parsed.segments.length,
    downloadedBytes: Math.max(assembler.totalMdatPayloadBytes, fetchedBytes),
    bytesPerSec: Math.round(
      fetchedBytes / Math.max(0.1, (performance.now() - startTime) / 1000),
    ),
  });

  if (assembler.totalMdatPayloadBytes === 0) {
    throw new Error('有効な映像・音声データが見つかりませんでした');
  }

  flushRawToBlob();
  const { ftyp, moov, mdatHeader } = assembler.finalize();
  const blob = new Blob(
    [
      toOwnedBuffer(ftyp),
      toOwnedBuffer(moov),
      toOwnedBuffer(mdatHeader),
      ...compactedMdatBlobs,
    ],
    { type: 'video/mp4' },
  );
  compactedMdatBlobs.length = 0;

  return { blob, filename: safeName, sizeBytes: blob.size };
}
