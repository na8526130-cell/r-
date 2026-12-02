import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DownloadHistoryItem, DownloadQueueItem, SourceSite } from '../types';
import {
  buildApiUrl,
  buildCdnDownloadUrl,
  DEFAULT_CDN_BASE,
  DEFAULT_WORKER_API_BASE,
} from '../utils/apiBase';
import { apiFetch, gasFetchHlsProxy, isGasRuntime } from '../utils/gasTransport';
import {
  canUseWebShareFiles,
  downloadHlsAsMp4,
  isAppleMobileBrowser,
  sanitizeMp4Filename,
  shareBlobViaWebShare,
  triggerBlobDownload,
} from '../utils/mp4Downloader';
import {
  ensureDownloadServiceWorker,
  streamChunksViaServiceWorker,
} from '../utils/swStreamDownloader';

const HISTORY_STORAGE_KEY = 'streamlens_download_history_v1';
const MAX_HISTORY_ITEMS = 80;
const SAVE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB chunks stay well under proxy/Cloud Run limits
const MP4_BOX_TYPES = new Set([
  'ftyp',
  'moov',
  'styp',
  'mdat',
  'free',
  'skip',
  'wide',
  'pdin',
  'sidx',
]);

export interface EnqueueDownloadInput {
  title: string;
  code: string;
  slug?: string;
  site?: SourceSite;
  pageUrl?: string;
  thumbnail?: string;
  m3u8Url?: string;
  qualityLabel?: string;
  filenameBase?: string;
}

export interface ReadyFileEntry {
  id: string;
  fileUrl: string;
  fallbackFileUrl?: string;
  filename: string;
  sizeBytes: number;
}

export interface SaveFileState {
  status: 'saving' | 'ready' | 'done' | 'error';
  progress: number;
  blobUrl?: string;
  error?: string;
}

interface ServerJobDto {
  id: string;
  title: string;
  code: string;
  slug?: string;
  site?: SourceSite;
  pageUrl?: string;
  m3u8Url: string;
  qualityLabel: string;
  filename: string;
  status: DownloadQueueItem['status'];
  completedSegments: number;
  totalSegments: number;
  downloadedBytes: number;
  bytesPerSec: number;
  sizeBytes?: number;
  fileReady: boolean;
  fileUrl?: string;
  error?: string;
  createdAt: number;
  completedAt?: number;
}

function loadInitialHistory(): DownloadHistoryItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is DownloadHistoryItem =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof item.id === 'string' &&
          typeof item.title === 'string',
      )
      .slice(0, MAX_HISTORY_ITEMS);
  } catch {
    return [];
  }
}

function saveHistoryToStorage(items: DownloadHistoryItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      HISTORY_STORAGE_KEY,
      JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function isActiveJobStatus(status: DownloadQueueItem['status']): boolean {
  return (
    status === 'queued' ||
    status === 'resolving' ||
    status === 'preparing' ||
    status === 'downloading' ||
    status === 'finalizing'
  );
}

function isHtmlOrJsonContentType(ct: string | null): boolean {
  if (!ct) return false;
  const lower = ct.toLowerCase();
  return (
    lower.includes('text/html') ||
    lower.includes('application/xhtml+xml') ||
    lower.includes('application/json')
  );
}

async function validateMp4Chunk(
  blob: Blob,
  contentType: string | null,
  isFirstChunk: boolean,
): Promise<void> {
  if (isHtmlOrJsonContentType(contentType)) {
    throw new Error('動画データではなくHTMLまたはエラー応答が返されました');
  }
  if (!isFirstChunk) return;
  if (blob.size < 12) {
    throw new Error('MP4ファイルが空または不完全です');
  }
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const headText = String.fromCharCode(...head.subarray(0, 32))
    .trimStart()
    .toLowerCase();
  if (
    headText.startsWith('<') ||
    headText.startsWith('{') ||
    headText.includes('<!doc') ||
    headText.includes('<html') ||
    headText.includes('<head') ||
    headText.includes('<script') ||
    headText.includes('#extm3u')
  ) {
    throw new Error('動画データではなくHTMLページが返されました');
  }
  const boxType = String.fromCharCode(head[4] ?? 0, head[5] ?? 0, head[6] ?? 0, head[7] ?? 0);
  if (!MP4_BOX_TYPES.has(boxType)) {
    throw new Error(`有効なMP4ヘッダーが検出されませんでした (${boxType})`);
  }
}

function getRequestHeadersForUrl(
  url: string,
  authHeaders: Record<string, string>,
): Record<string, string> | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.origin === window.location.origin) {
      return authHeaders;
    }
  } catch {
    // No custom headers on cross-origin CDN requests
  }
  return undefined;
}

export function useDownloadManager(
  buildHeaders: () => Record<string, string>,
  enabled = true,
  apiBaseUrl: string = DEFAULT_WORKER_API_BASE,
  cdnBaseUrl: string = DEFAULT_CDN_BASE,
) {
  const [queue, setQueue] = useState<DownloadQueueItem[]>([]);
  const [history, setHistory] = useState<DownloadHistoryItem[]>(loadInitialHistory);
  const [readyFiles, setReadyFiles] = useState<Record<string, ReadyFileEntry>>({});
  const [savingStates, setSavingStates] = useState<Record<string, SaveFileState>>({});
  const [latestReadyId, setLatestReadyId] = useState<string | null>(null);

  const buildHeadersRef = useRef(buildHeaders);
  buildHeadersRef.current = buildHeaders;

  const apiBaseRef = useRef(apiBaseUrl);
  apiBaseRef.current = apiBaseUrl;

  const cdnBaseRef = useRef(cdnBaseUrl);
  cdnBaseRef.current = cdnBaseUrl;

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const seenFinishedIdsRef = useRef<Set<string>>(new Set());
  const autoTriggeredIdsRef = useRef<Set<string>>(new Set());
  const blobUrlsRef = useRef<Record<string, string>>({});
  const gasAbortControllersRef = useRef<Record<string, AbortController>>({});
  const gasProcessingIdRef = useRef<string | null>(null);
  const autoSaveFnRef = useRef<((rf: ReadyFileEntry) => Promise<void>) | null>(null);
  const pickerBlockedRef = useRef(false);

  useEffect(() => {
    const urlsMap = blobUrlsRef.current;
    const controllers = gasAbortControllersRef.current;
    return () => {
      for (const ctrl of Object.values(controllers)) {
        ctrl.abort();
      }
      for (const url of Object.values(urlsMap)) {
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  useEffect(() => {
    if (!enabled || isGasRuntime(apiBaseUrl)) return;
    void ensureDownloadServiceWorker();
  }, [enabled, apiBaseUrl]);

  const syncServerJobs = useCallback(async () => {
    if (!enabledRef.current) return;
    if (isGasRuntime(apiBaseRef.current)) return;
    const base = apiBaseRef.current;
    try {
      const res = await fetch(buildApiUrl('/api/download-jobs', base), {
        headers: buildHeadersRef.current(),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { ok?: boolean; jobs?: ServerJobDto[] };
      if (!data.ok || !Array.isArray(data.jobs)) return;

      const nextQueue: DownloadQueueItem[] = [];
      const nextReadyFiles: Record<string, ReadyFileEntry> = {};
      const newlyFinished: DownloadHistoryItem[] = [];
      let newestCompletedId: string | null = null;

      for (const job of data.jobs) {
        if (isActiveJobStatus(job.status)) {
          nextQueue.push({
            id: job.id,
            title: job.title,
            code: job.code,
            slug: job.slug,
            site: job.site,
            pageUrl: job.pageUrl,
            m3u8Url: job.m3u8Url,
            qualityLabel: job.qualityLabel,
            filename: job.filename,
            status: job.status,
            completedSegments: job.completedSegments,
            totalSegments: job.totalSegments,
            downloadedBytes: job.downloadedBytes,
            bytesPerSec: job.bytesPerSec,
            sizeBytes: job.sizeBytes,
            error: job.error,
            createdAt: job.createdAt,
            completedAt: job.completedAt,
          });
          continue;
        }

        const resolvedFileUrl = job.fileUrl
          ? buildCdnDownloadUrl(job.fileUrl, {
              apiBaseUrl: base,
              cdnBaseUrl: cdnBaseRef.current,
            })
          : undefined;
        const directApiFileUrl = job.fileUrl ? buildApiUrl(job.fileUrl, base) : undefined;
        const safeFilename = sanitizeMp4Filename(job.filename);
        if (job.status === 'completed' && job.fileReady && resolvedFileUrl) {
          nextReadyFiles[job.id] = {
            id: job.id,
            fileUrl: resolvedFileUrl,
            fallbackFileUrl:
              directApiFileUrl && directApiFileUrl !== resolvedFileUrl
                ? directApiFileUrl
                : undefined,
            filename: safeFilename,
            sizeBytes: job.sizeBytes ?? job.downloadedBytes,
          };
        }

        if (!seenFinishedIdsRef.current.has(job.id)) {
          seenFinishedIdsRef.current.add(job.id);
          const finishedStatus: DownloadHistoryItem['status'] =
            job.status === 'completed'
              ? 'completed'
              : job.status === 'cancelled'
                ? 'cancelled'
                : 'error';

          newlyFinished.push({
            id: job.id,
            title: job.title,
            code: job.code,
            slug: job.slug,
            site: job.site,
            pageUrl: job.pageUrl,
            m3u8Url: job.m3u8Url,
            qualityLabel: job.qualityLabel,
            filename: safeFilename,
            sizeBytes: job.sizeBytes ?? job.downloadedBytes,
            status: finishedStatus,
            error: job.error,
            createdAt: job.createdAt,
            completedAt: job.completedAt ?? Date.now(),
          });

          if (job.status === 'completed' && job.fileReady && nextReadyFiles[job.id]) {
            newestCompletedId = job.id;
            const readyEntry = nextReadyFiles[job.id];
            if (
              !isAppleMobileBrowser() &&
              !autoTriggeredIdsRef.current.has(job.id) &&
              readyEntry.sizeBytes <= 1024 * 1024 * 1024
            ) {
              autoTriggeredIdsRef.current.add(job.id);
              void autoSaveFnRef.current?.(readyEntry);
            }
          }
        }
      }

      setQueue(nextQueue);
      setReadyFiles(nextReadyFiles);

      if (newlyFinished.length > 0) {
        setHistory((prev) => {
          const existingIds = new Set(prev.map((h) => h.id));
          const uniqueNew = newlyFinished.filter((item) => !existingIds.has(item.id));
          if (uniqueNew.length === 0) return prev;
          const merged = [...uniqueNew, ...prev].slice(0, MAX_HISTORY_ITEMS);
          saveHistoryToStorage(merged);
          return merged;
        });
      }

      if (newestCompletedId) {
        setLatestReadyId(newestCompletedId);
      }
    } catch {
      // Ignore transient polling error
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (isGasRuntime(apiBaseUrl)) return;
    void syncServerJobs();
  }, [syncServerJobs, enabled, apiBaseUrl]);

  useEffect(() => {
    if (!enabled || queue.length === 0) return;
    if (isGasRuntime(apiBaseUrl)) return;
    const timer = window.setInterval(() => {
      void syncServerJobs();
    }, 450);
    return () => {
      window.clearInterval(timer);
    };
  }, [enabled, queue.length, syncServerJobs, apiBaseUrl]);

  useEffect(() => {
    if (!enabled || !isGasRuntime(apiBaseUrl)) return;
    if (gasProcessingIdRef.current) return;
    const nextJob = queue.find((item) => item.status === 'queued');
    if (!nextJob) return;

    const jobId = nextJob.id;
    gasProcessingIdRef.current = jobId;
    const controller = new AbortController();
    gasAbortControllersRef.current[jobId] = controller;

    void (async () => {
      let resolvedUrl = nextJob.m3u8Url;
      let resolvedTitle = nextJob.title;
      let resolvedCode = nextJob.code;
      try {
        if (!resolvedUrl) {
          setQueue((prev) =>
            prev.map((q) => (q.id === jobId ? { ...q, status: 'resolving' } : q)),
          );
          const params = new URLSearchParams();
          if (nextJob.site) params.set('site', nextJob.site);
          if (nextJob.slug) params.set('slug', nextJob.slug);
          if (nextJob.pageUrl) params.set('url', nextJob.pageUrl);
          const vRes = await apiFetch(
            `/api/video?${params.toString()}`,
            { headers: buildHeadersRef.current(), signal: controller.signal },
            apiBaseRef.current,
          );
          const vData = (await vRes.json().catch(() => ({}))) as {
            ok?: boolean;
            error?: string;
            video?: {
              title?: string;
              code?: string;
              streams?: Array<{ url?: string }>;
            };
          };
          if (!vRes.ok || !vData.ok || !vData.video?.streams?.[0]?.url) {
            throw new Error(vData.error || '動画ストリームが見つかりませんでした');
          }
          resolvedUrl = vData.video.streams[0].url;
          resolvedTitle = vData.video.title || resolvedTitle;
          resolvedCode = vData.video.code || resolvedCode;
        }

        const customUa = buildHeadersRef.current()['x-custom-ua'];
        const result = await downloadHlsAsMp4({
          m3u8Url: resolvedUrl,
          filename: nextJob.filename,
          signal: controller.signal,
          referer: nextJob.pageUrl,
          fetcher: (u, init) => gasFetchHlsProxy(u, init, customUa, nextJob.pageUrl),
          onProgress: (p) => {
            setQueue((prev) =>
              prev.map((q) =>
                q.id === jobId
                  ? {
                      ...q,
                      m3u8Url: resolvedUrl,
                      title: resolvedTitle,
                      code: resolvedCode,
                      status: p.phase,
                      completedSegments: p.completedSegments,
                      totalSegments: p.totalSegments,
                      downloadedBytes: p.downloadedBytes,
                      bytesPerSec: p.bytesPerSec,
                    }
                  : q,
              ),
            );
          },
        });

        const blobUrl = URL.createObjectURL(result.blob);
        blobUrlsRef.current[jobId] = blobUrl;

        setReadyFiles((prev) => ({
          ...prev,
          [jobId]: {
            id: jobId,
            fileUrl: blobUrl,
            filename: result.filename,
            sizeBytes: result.sizeBytes,
          },
        }));

        const completedAt = Date.now();
        setHistory((prev) => {
          const entry: DownloadHistoryItem = {
            id: jobId,
            title: resolvedTitle,
            code: resolvedCode,
            slug: nextJob.slug,
            site: nextJob.site,
            pageUrl: nextJob.pageUrl,
            m3u8Url: resolvedUrl,
            qualityLabel: nextJob.qualityLabel,
            filename: result.filename,
            sizeBytes: result.sizeBytes,
            status: 'completed',
            createdAt: nextJob.createdAt,
            completedAt,
          };
          const merged = [entry, ...prev.filter((h) => h.id !== jobId)].slice(
            0,
            MAX_HISTORY_ITEMS,
          );
          saveHistoryToStorage(merged);
          return merged;
        });

        setLatestReadyId(jobId);
        if (!isAppleMobileBrowser()) {
          try {
            triggerBlobDownload(blobUrl, result.filename);
          } catch {
            // Manual save buttons remain available
          }
        }
      } catch (err) {
        const isAbort =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError');
        const finishedStatus: DownloadHistoryItem['status'] = isAbort ? 'cancelled' : 'error';
        const errorMsg = isAbort
          ? undefined
          : err instanceof Error
            ? err.message
            : 'ダウンロードに失敗しました';

        setHistory((prev) => {
          const entry: DownloadHistoryItem = {
            id: jobId,
            title: resolvedTitle,
            code: resolvedCode,
            slug: nextJob.slug,
            site: nextJob.site,
            pageUrl: nextJob.pageUrl,
            m3u8Url: resolvedUrl,
            qualityLabel: nextJob.qualityLabel,
            filename: nextJob.filename,
            sizeBytes: 0,
            status: finishedStatus,
            error: errorMsg,
            createdAt: nextJob.createdAt,
            completedAt: Date.now(),
          };
          const merged = [entry, ...prev.filter((h) => h.id !== jobId)].slice(
            0,
            MAX_HISTORY_ITEMS,
          );
          saveHistoryToStorage(merged);
          return merged;
        });
      } finally {
        delete gasAbortControllersRef.current[jobId];
        gasProcessingIdRef.current = null;
        setQueue((prev) => prev.filter((item) => item.id !== jobId));
      }
    })();
  }, [enabled, apiBaseUrl, queue]);

  const enqueueDownload = useCallback(
    (input: EnqueueDownloadInput): { added: boolean; id: string } => {
      const trimmedUrl = (input.m3u8Url || '').trim();
      const trimmedSlug = (input.slug || '').trim();
      const trimmedPageUrl = (input.pageUrl || '').trim();

      const tempId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `dl_${Date.now()}`;

      const optimisticItem: DownloadQueueItem = {
        id: tempId,
        title: input.title || input.code || '動画',
        code: input.code || 'VIDEO',
        slug: trimmedSlug || undefined,
        site: input.site,
        pageUrl: trimmedPageUrl || undefined,
        thumbnail: input.thumbnail,
        m3u8Url: trimmedUrl,
        qualityLabel: input.qualityLabel || '最高画質',
        filename: sanitizeMp4Filename(
          input.filenameBase || input.code || input.title || 'video',
        ),
        status: 'queued',
        completedSegments: 0,
        totalSegments: 0,
        downloadedBytes: 0,
        bytesPerSec: 0,
        createdAt: Date.now(),
      };

      setQueue((prev) => {
        const dup = prev.some(
          (item) =>
            (trimmedUrl && item.m3u8Url === trimmedUrl) ||
            (!trimmedUrl && trimmedPageUrl && item.pageUrl === trimmedPageUrl) ||
            (!trimmedUrl &&
              !trimmedPageUrl &&
              trimmedSlug &&
              item.slug === trimmedSlug &&
              (item.site ?? 'njavtv') === (input.site ?? 'njavtv')),
        );
        return dup ? prev : [...prev, optimisticItem];
      });

      if (!isGasRuntime(apiBaseRef.current)) {
        void (async () => {
          try {
            const res = await fetch(buildApiUrl('/api/download-jobs', apiBaseRef.current), {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...buildHeadersRef.current(),
              },
              body: JSON.stringify({
                m3u8Url: trimmedUrl || undefined,
                slug: trimmedSlug || undefined,
                site: input.site,
                pageUrl: trimmedPageUrl || undefined,
                title: input.title,
                code: input.code,
                qualityLabel: input.qualityLabel,
                filenameBase: input.filenameBase,
              }),
            });
            if (!res.ok) {
              const errJson = (await res.json().catch(() => ({}))) as { error?: string };
              throw new Error(errJson.error || 'ダウンロードキューへの追加に失敗しました');
            }
            await syncServerJobs();
          } catch (err) {
            setQueue((prev) => prev.filter((item) => item.id !== tempId));
            setHistory((prev) => {
              const failedEntry: DownloadHistoryItem = {
                id: tempId,
                title: optimisticItem.title,
                code: optimisticItem.code,
                slug: optimisticItem.slug,
                site: optimisticItem.site,
                pageUrl: optimisticItem.pageUrl,
                m3u8Url: optimisticItem.m3u8Url,
                qualityLabel: optimisticItem.qualityLabel,
                filename: optimisticItem.filename,
                sizeBytes: 0,
                status: 'error',
                error: err instanceof Error ? err.message : '追加エラー',
                createdAt: optimisticItem.createdAt,
                completedAt: Date.now(),
              };
              const next = [failedEntry, ...prev].slice(0, MAX_HISTORY_ITEMS);
              saveHistoryToStorage(next);
              return next;
            });
          }
        })();
      }

      return { added: true, id: tempId };
    },
    [syncServerJobs],
  );

  const cancelDownload = useCallback(
    (id: string) => {
      if (isGasRuntime(apiBaseRef.current)) {
        const ctrl = gasAbortControllersRef.current[id];
        if (ctrl) {
          ctrl.abort();
        } else {
          setQueue((prev) => prev.filter((item) => item.id !== id));
        }
        return;
      }
      setQueue((prev) => prev.filter((item) => item.id !== id));
      void fetch(
        buildApiUrl(`/api/download-jobs/${encodeURIComponent(id)}`, apiBaseRef.current),
        {
          method: 'DELETE',
          headers: buildHeadersRef.current(),
        },
      ).then(() => syncServerJobs());
    },
    [syncServerJobs],
  );

  const retryHistoryItem = useCallback(
    (entry: DownloadHistoryItem) => {
      enqueueDownload({
        title: entry.title,
        code: entry.code,
        slug: entry.slug,
        site: entry.site,
        pageUrl: entry.pageUrl,
        m3u8Url: entry.m3u8Url,
        qualityLabel: entry.qualityLabel,
        filenameBase: entry.filename,
      });
    },
    [enqueueDownload],
  );

  const removeHistoryItem = useCallback((id: string) => {
    setLatestReadyId((prev) => (prev === id ? null : prev));
    setReadyFiles((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    if (blobUrlsRef.current[id]) {
      URL.revokeObjectURL(blobUrlsRef.current[id]);
      delete blobUrlsRef.current[id];
    }
    setSavingStates((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setHistory((prev) => {
      const next = prev.filter((item) => item.id !== id);
      saveHistoryToStorage(next);
      return next;
    });
    if (!isGasRuntime(apiBaseRef.current)) {
      void fetch(
        buildApiUrl(`/api/download-jobs/${encodeURIComponent(id)}`, apiBaseRef.current),
        {
          method: 'DELETE',
          headers: buildHeadersRef.current(),
        },
      );
    }
  }, []);

  const clearHistory = useCallback(() => {
    setLatestReadyId(null);
    setReadyFiles({});
    for (const url of Object.values(blobUrlsRef.current)) {
      URL.revokeObjectURL(url);
    }
    blobUrlsRef.current = {};
    setSavingStates({});
    setHistory([]);
    saveHistoryToStorage([]);
    if (!isGasRuntime(apiBaseRef.current)) {
      void fetch(buildApiUrl('/api/download-jobs', apiBaseRef.current), {
        method: 'DELETE',
        headers: buildHeadersRef.current(),
      });
    }
  }, []);

  const dismissLatestReady = useCallback(() => {
    setLatestReadyId(null);
  }, []);

  const canShareFiles = useMemo(() => canUseWebShareFiles(), []);

  const downloadVerifiedFileChunks = useCallback(
    async (
      readyFile: ReadyFileEntry,
      options: {
        filename: string;
        maxBlobBytes: number;
        swThresholdBytes?: number;
        writable?: {
          write: (data: Blob) => Promise<void>;
          close: () => Promise<void>;
          abort: () => Promise<void>;
        } | null;
      },
    ): Promise<{
      blob?: Blob;
      expired?: boolean;
      streamedViaSw?: boolean;
      cancelled?: boolean;
    }> => {
      const id = readyFile.id;
      const writable = options.writable ?? null;

      const candidates = [
        readyFile.fileUrl,
        ...(readyFile.fallbackFileUrl && readyFile.fallbackFileUrl !== readyFile.fileUrl
          ? [readyFile.fallbackFileUrl]
          : []),
      ];
      const authHeaders = buildHeadersRef.current();

      let selectedUrl = '';
      let firstRes: Response | null = null;
      let firstBlob: Blob | null = null;
      let lastError: Error | null = null;
      let saw404 = false;

      for (const candidateUrl of candidates) {
        try {
          const baseHeaders = getRequestHeadersForUrl(candidateUrl, authHeaders);
          const res = await fetch(candidateUrl, {
            headers: {
              ...(baseHeaders || {}),
              Range: `bytes=0-${SAVE_CHUNK_BYTES - 1}`,
            },
          });
          if (res.status === 404 || res.status === 410) {
            saw404 = true;
            lastError = new Error(
              '保存ファイルが期限切れまたは削除されています。「再キュー」から再取得してください。',
            );
            continue;
          }
          if (!res.ok) {
            lastError = new Error(`データ取得エラー (HTTP ${res.status})`);
            continue;
          }
          const blob = await res.blob();
          await validateMp4Chunk(blob, res.headers.get('content-type'), true);
          selectedUrl = candidateUrl;
          firstRes = res;
          firstBlob = blob;
          break;
        } catch (err) {
          lastError =
            err instanceof Error ? err : new Error('動画データの検証に失敗しました');
        }
      }

      if (!selectedUrl || !firstRes || !firstBlob) {
        if (saw404 && lastError) {
          return { expired: true };
        }
        throw lastError ?? new Error('動画データを取得できませんでした');
      }

      const contentRange = firstRes.headers.get('content-range') || '';
      const rangeTotalMatch = contentRange.match(/\/(\d+)\s*$/);
      const headerLen = Number.parseInt(firstRes.headers.get('content-length') ?? '0', 10);
      const totalSize = rangeTotalMatch
        ? Number.parseInt(rangeTotalMatch[1], 10)
        : firstRes.status === 200 && Number.isFinite(headerLen) && headerLen > 0
          ? headerLen
          : Math.max(readyFile.sizeBytes, firstBlob.size);

      const selectedHeaders = getRequestHeadersForUrl(selectedUrl, authHeaders);

      const fetchRangeChunk = async (start: number, end: number): Promise<Blob> => {
        const chunkRes = await fetch(selectedUrl, {
          headers: {
            ...(selectedHeaders || {}),
            Range: `bytes=${start}-${end}`,
          },
        });
        if (!chunkRes.ok) {
          throw new Error(`データ取得エラー (HTTP ${chunkRes.status})`);
        }
        const chunkBlob = await chunkRes.blob();
        await validateMp4Chunk(chunkBlob, chunkRes.headers.get('content-type'), false);
        if (chunkBlob.size === 0) {
          throw new Error('空のデータチャンクを受信しました');
        }
        return chunkBlob;
      };

      const appleMobile = isAppleMobileBrowser();
      const swThreshold = options.swThresholdBytes ?? Number.POSITIVE_INFINITY;
      const shouldTrySw =
        !writable &&
        ((!appleMobile && totalSize > swThreshold) || totalSize > options.maxBlobBytes);

      if (shouldTrySw) {
        const sw = await ensureDownloadServiceWorker();
        if (sw) {
          const swRes = await streamChunksViaServiceWorker({
            sw,
            filename: options.filename,
            totalSize,
            firstBlob,
            firstStatus: firstRes.status,
            chunkBytes: SAVE_CHUNK_BYTES,
            fetchChunk: fetchRangeChunk,
            useAnchorTrigger: appleMobile,
            onProgress: (loaded) => {
              const pct = Math.min(99, Math.round((loaded / totalSize) * 100));
              setSavingStates((prev) => ({
                ...prev,
                [id]: { status: 'saving', progress: pct },
              }));
            },
          });
          if (swRes.status === 'completed') {
            return { streamedViaSw: true };
          }
          if (swRes.status === 'cancelled') {
            return { cancelled: true };
          }
        }
      }

      if (!writable && totalSize > options.maxBlobBytes) {
        const mb = Math.round(totalSize / (1024 * 1024));
        throw new Error(
          `ファイルサイズが大きいため（${mb} MB）、この画面内では保存上限を超えています。別タブ・通常ブラウザウィンドウで開いてお試しください。`,
        );
      }

      const chunks: Blob[] = [];
      let offset = 0;

      if (writable) {
        await writable.write(firstBlob);
      } else {
        chunks.push(firstBlob);
      }
      offset += firstBlob.size;

      if (firstRes.status === 206 && offset < totalSize) {
        setSavingStates((prev) => ({
          ...prev,
          [id]: {
            status: 'saving',
            progress: Math.min(99, Math.round((offset / totalSize) * 100)),
          },
        }));

        while (offset < totalSize) {
          const end = Math.min(offset + SAVE_CHUNK_BYTES - 1, totalSize - 1);
          const chunkBlob = await fetchRangeChunk(offset, end);

          if (writable) {
            await writable.write(chunkBlob);
          } else {
            chunks.push(chunkBlob);
          }

          offset += chunkBlob.size;
          const pct = Math.min(99, Math.round((offset / totalSize) * 100));
          setSavingStates((prev) => ({
            ...prev,
            [id]: { status: 'saving', progress: pct },
          }));
        }
      }

      if (writable) {
        await writable.close();
        return {};
      }

      const fullBlob = new Blob(chunks, { type: 'video/mp4' });
      chunks.length = 0;
      return { blob: fullBlob };
    },
    [],
  );

  const saveReadyFile = useCallback(
    async (readyFile: ReadyFileEntry, skipPicker = false) => {
      const id = readyFile.id;
      const safeFilename = sanitizeMp4Filename(readyFile.filename);
      const existingBlob = blobUrlsRef.current[id];
      if (existingBlob) {
        setSavingStates((prev) => ({
          ...prev,
          [id]: { status: 'ready', progress: 100, blobUrl: existingBlob },
        }));
        triggerBlobDownload(existingBlob, safeFilename);
        return;
      }
      if (readyFile.fileUrl.startsWith('blob:')) {
        setSavingStates((prev) => ({
          ...prev,
          [id]: { status: 'ready', progress: 100, blobUrl: readyFile.fileUrl },
        }));
        triggerBlobDownload(readyFile.fileUrl, safeFilename);
        return;
      }

      type PickerFn = (opts?: unknown) => Promise<{
        createWritable: () => Promise<{
          write: (data: Blob) => Promise<void>;
          close: () => Promise<void>;
          abort: () => Promise<void>;
        }>;
      }>;
      const showPicker =
        !skipPicker && !pickerBlockedRef.current
          ? (window as unknown as { showSaveFilePicker?: PickerFn }).showSaveFilePicker
          : undefined;
      let writable: Awaited<ReturnType<Awaited<ReturnType<PickerFn>>['createWritable']>> | null =
        null;

      if (typeof showPicker === 'function') {
        try {
          const handle = await showPicker({
            suggestedName: safeFilename,
            types: [{ description: 'MP4 Video', accept: { 'video/mp4': ['.mp4'] } }],
          });
          writable = await handle.createWritable();
        } catch (pickerErr) {
          if (pickerErr instanceof DOMException && pickerErr.name === 'AbortError') {
            return;
          }
          if (
            pickerErr instanceof DOMException &&
            (pickerErr.name === 'SecurityError' || pickerErr.name === 'NotAllowedError')
          ) {
            pickerBlockedRef.current = true;
          }
          writable = null;
        }
      }

      setSavingStates((prev) => {
        if (prev[id]?.status === 'saving') return prev;
        return { ...prev, [id]: { status: 'saving', progress: 0 } };
      });

      const maxBlobBytes = isAppleMobileBrowser()
        ? 1500 * 1024 * 1024
        : 3500 * 1024 * 1024;

      try {
        const result = await downloadVerifiedFileChunks(readyFile, {
          filename: safeFilename,
          maxBlobBytes,
          swThresholdBytes: 1024 * 1024 * 1024,
          writable,
        });

        if (result.expired) {
          if (writable) {
            await writable.abort().catch(() => {});
          }
          setReadyFiles((prev) => {
            if (!prev[id]) return prev;
            const copy = { ...prev };
            delete copy[id];
            return copy;
          });
          void syncServerJobs();
          setSavingStates((prev) => ({
            ...prev,
            [id]: {
              status: 'error',
              progress: 0,
              error: '保存ファイルが期限切れまたは削除されています。「再キュー」から再取得してください。',
            },
          }));
          return;
        }

        if (result.cancelled) {
          setSavingStates((prev) => {
            if (!prev[id]) return prev;
            const copy = { ...prev };
            delete copy[id];
            return copy;
          });
          return;
        }

        if (writable || result.streamedViaSw) {
          setSavingStates((prev) => ({
            ...prev,
            [id]: { status: 'done', progress: 100 },
          }));
          return;
        }

        if (!result.blob) {
          throw new Error('MP4ファイルの生成に失敗しました');
        }

        const blobUrl = URL.createObjectURL(result.blob);
        blobUrlsRef.current[id] = blobUrl;

        setSavingStates((prev) => ({
          ...prev,
          [id]: { status: 'ready', progress: 100, blobUrl },
        }));

        triggerBlobDownload(blobUrl, safeFilename);
      } catch (err) {
        if (writable) {
          await writable.abort().catch(() => {});
        }
        setSavingStates((prev) => ({
          ...prev,
          [id]: {
            status: 'error',
            progress: 0,
            error: err instanceof Error ? err.message : 'ファイルの保存に失敗しました',
          },
        }));
      }
    },
    [downloadVerifiedFileChunks, syncServerJobs],
  );

  useEffect(() => {
    autoSaveFnRef.current = async (rf: ReadyFileEntry) => {
      await saveReadyFile(rf, true);
    };
  }, [saveReadyFile]);

  const directSaveReadyFile = useCallback(
    (readyFile: ReadyFileEntry) => {
      const id = readyFile.id;
      const safeFilename = sanitizeMp4Filename(readyFile.filename);
      const existingBlob = blobUrlsRef.current[id];
      if (existingBlob) {
        setSavingStates((prev) => ({
          ...prev,
          [id]: { status: 'ready', progress: 100, blobUrl: existingBlob },
        }));
        triggerBlobDownload(existingBlob, safeFilename);
        return;
      }
      if (readyFile.fileUrl.startsWith('blob:')) {
        setSavingStates((prev) => ({
          ...prev,
          [id]: { status: 'ready', progress: 100, blobUrl: readyFile.fileUrl },
        }));
        triggerBlobDownload(readyFile.fileUrl, safeFilename);
        return;
      }
      // Always fetch verified MP4 chunks -> Blob -> blob: URL (never raw HTTP /api/... downloads)
      void saveReadyFile(readyFile, true);
    },
    [saveReadyFile],
  );

  const shareReadyFile = useCallback(
    async (readyFile: ReadyFileEntry) => {
      const id = readyFile.id;
      const safeFilename = sanitizeMp4Filename(readyFile.filename);
      try {
        const existingBlobUrl =
          blobUrlsRef.current[id] ||
          (readyFile.fileUrl.startsWith('blob:') ? readyFile.fileUrl : '');
        if (existingBlobUrl) {
          const res = await fetch(existingBlobUrl);
          const blob = await res.blob();
          const outcome = await shareBlobViaWebShare(blob, safeFilename, 'video/mp4');
          if (outcome === 'shared') {
            setSavingStates((prev) => ({
              ...prev,
              [id]: { status: 'done', progress: 100, blobUrl: existingBlobUrl },
            }));
          }
          return;
        }

        if (readyFile.sizeBytes > 300 * 1024 * 1024) {
          await saveReadyFile(readyFile, true);
          return;
        }

        setSavingStates((prev) => {
          if (prev[id]?.status === 'saving') return prev;
          return { ...prev, [id]: { status: 'saving', progress: 0 } };
        });

        const result = await downloadVerifiedFileChunks(readyFile, {
          filename: safeFilename,
          maxBlobBytes: 300 * 1024 * 1024,
        });
        if (result.expired || !result.blob) {
          throw new Error(
            '保存ファイルが見つかりません。「再キュー」から再取得してください。',
          );
        }

        const blobUrl = URL.createObjectURL(result.blob);
        blobUrlsRef.current[id] = blobUrl;

        setSavingStates((prev) => ({
          ...prev,
          [id]: { status: 'ready', progress: 100, blobUrl },
        }));

        await shareBlobViaWebShare(result.blob, safeFilename, 'video/mp4');
      } catch (err) {
        setSavingStates((prev) => ({
          ...prev,
          [id]: {
            status: 'error',
            progress: 0,
            error: err instanceof Error ? err.message : '共有保存に失敗しました',
          },
        }));
      }
    },
    [downloadVerifiedFileChunks, saveReadyFile],
  );

  const activeItem =
    queue.find(
      (item) =>
        item.status === 'resolving' ||
        item.status === 'preparing' ||
        item.status === 'downloading' ||
        item.status === 'finalizing',
    ) ?? null;

  const queuedItems = queue.filter((item) => item.status === 'queued');
  const latestReadyHistoryItem = latestReadyId
    ? history.find((h) => h.id === latestReadyId) ?? null
    : null;
  const latestReadyFile = latestReadyId ? readyFiles[latestReadyId] ?? null : null;

  return {
    queue,
    activeItem,
    queuedItems,
    history,
    readyFiles,
    savingStates,
    latestReadyHistoryItem,
    latestReadyFile,
    canShareFiles,
    enqueueDownload,
    cancelDownload,
    retryHistoryItem,
    removeHistoryItem,
    clearHistory,
    dismissLatestReady,
    saveReadyFile,
    directSaveReadyFile,
    shareReadyFile,
  };
}
