import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Download,
  ImageOff,
  Loader2,
  RefreshCw,
  Rows3,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MangaDetail, MangarawChapter } from '../types';
import {
  buildCdnImageUrl,
  buildCdnNukibooksUrl,
  DEFAULT_CDN_BASE,
  DEFAULT_NUKIBOOKS_WORKER_BASE,
  normalizeApiBase,
} from '../utils/apiBase';
import { apiFetch, isGasRuntime } from '../utils/gasTransport';
import {
  downloadSingleMangaPage,
  exportMangaPackage,
  type MangaExportFormat,
  type MangaExportProgress,
  type MangaImageFormat,
} from '../utils/mangaExporter';

export interface MangaChapterNav {
  chapters: MangarawChapter[];
  currentChapterId: number;
  onSelectChapter: (chapterId: number) => void;
}

interface MangaReaderProps {
  manga: MangaDetail | null;
  loading: boolean;
  onBackToList: () => void;
  buildHeaders: () => Record<string, string>;
  apiBaseUrl: string;
  cdnBaseUrl?: string;
  nukibooksWorkerUrl?: string;
  chapterNav?: MangaChapterNav | null;
}

const SAFE_BASE64_IMAGE_RE =
  /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

async function blobToSafeImageDataUrl(blob: Blob): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('画像変換に失敗しました'));
    reader.readAsDataURL(blob);
  });
  if (SAFE_BASE64_IMAGE_RE.test(dataUrl)) return dataUrl;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx > 0) {
    const b64 = dataUrl.slice(commaIdx + 1);
    const normalized = `data:image/jpeg;base64,${b64}`;
    if (SAFE_BASE64_IMAGE_RE.test(normalized)) return normalized;
  }
  return '';
}

const EXPORT_FORMAT_OPTIONS: Array<{ value: MangaExportFormat; label: string }> = [
  { value: 'cbz', label: 'CBZ (.cbz)' },
  { value: 'zip', label: 'ZIP (.zip)' },
  { value: 'pdf', label: 'PDF (.pdf)' },
  { value: 'epub', label: 'EPUB (.epub)' },
  { value: 'html', label: 'HTML (.html)' },
  { value: 'images', label: '連番画像 (1枚ずつ)' },
];

const IMAGE_FORMAT_OPTIONS: Array<{ value: MangaImageFormat; label: string }> = [
  { value: 'original', label: '画質: 元形式' },
  { value: 'jpeg', label: '画質: JPG' },
  { value: 'png', label: '画質: PNG' },
  { value: 'webp', label: '画質: WebP' },
];

export function MangaReader({
  manga,
  loading,
  onBackToList,
  buildHeaders,
  apiBaseUrl,
  cdnBaseUrl = DEFAULT_CDN_BASE,
  nukibooksWorkerUrl = DEFAULT_NUKIBOOKS_WORKER_BASE,
  chapterNav,
}: MangaReaderProps) {
  const isCdnMode = !isGasRuntime(apiBaseUrl);
  const normalizedNukibooksWorker =
    normalizeApiBase(nukibooksWorkerUrl) || normalizeApiBase(cdnBaseUrl);
  const isNukibooksCfBase64 =
    Boolean(normalizedNukibooksWorker) &&
    (manga?.referer || '').includes('nukibooks.com');
  const useCfEdgeMangaBase64 = isNukibooksCfBase64;
  const useDirectCdnImages = isCdnMode && !useCfEdgeMangaBase64;
  const useLazyGasPaging = !isCdnMode && !useCfEdgeMangaBase64;

  const [pageImages, setPageImages] = useState<Record<string, string>>({});
  const pageImagesRef = useRef<Record<string, string>>({});
  pageImagesRef.current = pageImages;

  const [failedPages, setFailedPages] = useState<Record<string, boolean>>({});
  const failedPagesRef = useRef<Record<string, boolean>>({});
  failedPagesRef.current = failedPages;

  const [cdnLoadedUrls, setCdnLoadedUrls] = useState<Record<string, boolean>>({});
  const [cdnErrorUrls, setCdnErrorUrls] = useState<Record<string, boolean>>({});
  const [retryCounts, setRetryCounts] = useState<Record<string, number>>({});

  const [loadingRemaining, setLoadingRemaining] = useState(false);
  const [viewMode, setViewMode] = useState<'scroll' | 'single'>('scroll');
  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  const [widthMode, setWidthMode] = useState<'fit' | 'wide'>('fit');

  const pendingQueueRef = useRef<string[]>([]);
  const queuedOrActiveRef = useRef<Set<string>>(new Set());
  const processingQueueRef = useRef(false);
  const activeSessionIdRef = useRef(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // Multi-format download state
  const [exportFormat, setExportFormat] = useState<MangaExportFormat>('cbz');
  const [imageFormat, setImageFormat] = useState<MangaImageFormat>('original');
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<MangaExportProgress | null>(null);
  const [exportResultMsg, setExportResultMsg] = useState('');
  const [exportErrorMsg, setExportErrorMsg] = useState('');
  const exportAbortRef = useRef<AbortController | null>(null);

  const getCdnPageUrl = useCallback(
    (pageUrl: string, referer: string, retry = 0) =>
      buildCdnImageUrl(pageUrl, {
        referer,
        apiBaseUrl,
        cdnBaseUrl,
        kind: 'manga',
        retry,
      }),
    [apiBaseUrl, cdnBaseUrl],
  );

  const fetchCdnPageAsDataUrl = useCallback(
    async (pageUrl: string, referer: string, retry = 0, signal?: AbortSignal) => {
      const cdnUrl = getCdnPageUrl(pageUrl, referer, retry);
      if (!cdnUrl) return '';
      try {
        const res = await fetch(cdnUrl, {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          signal,
        });
        if (!res.ok) return '';
        const blob = await res.blob();
        if (blob.size === 0) return '';
        return await blobToSafeImageDataUrl(blob);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        return '';
      }
    },
    [getCdnPageUrl],
  );

  const fetchPagesBatch = useCallback(
    async (urls: string[], referer: string, signal?: AbortSignal) => {
      const collected: Array<{ url: string; base64: string }> = [];
      let remainingUrls = urls;

      if (useCfEdgeMangaBase64) {
        const cfPagesUrl = buildCdnNukibooksUrl('/pages', normalizedNukibooksWorker);
        if (cfPagesUrl) {
          try {
            const rawHeaders = buildHeaders();
            const cfHeaders: Record<string, string> = {
              'Content-Type': 'application/json',
            };
            for (const k of ['x-flaresolverr-url', 'x-custom-ua', 'x-custom-cookie']) {
              if (rawHeaders[k]) cfHeaders[k] = rawHeaders[k];
            }
            const cfRes = await fetch(cfPagesUrl, {
              method: 'POST',
              mode: 'cors',
              credentials: 'omit',
              headers: cfHeaders,
              body: JSON.stringify({ urls, referer }),
              signal,
            });
            if (cfRes.ok) {
              const cfData = (await cfRes.json()) as {
                ok?: boolean;
                images?: Array<{ url: string; base64: string }>;
              };
              if (cfData.ok && Array.isArray(cfData.images)) {
                const valid = cfData.images.filter(
                  (img) => Boolean(img.base64) && SAFE_BASE64_IMAGE_RE.test(img.base64),
                );
                collected.push(...valid);
                const got = new Set(valid.map((img) => img.url));
                remainingUrls = urls.filter((u) => !got.has(u));
              }
            }
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') throw err;
          }
        }
      }

      if (remainingUrls.length === 0) {
        return collected;
      }

      const init: RequestInit = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildHeaders(),
        },
        body: JSON.stringify({ urls: remainingUrls, referer }),
        signal,
      };
      let res = await apiFetch('/api/manga/pages', init, apiBaseUrl);
      if (res.status === 404 && apiBaseUrl.trim() && !isGasRuntime(apiBaseUrl)) {
        res = await fetch('/api/manga/pages', init);
      }
      if (res.ok) {
        const data = (await res.json()) as {
          ok?: boolean;
          images?: Array<{ url: string; base64: string }>;
        };
        if (data.ok && Array.isArray(data.images)) {
          collected.push(
            ...data.images.filter(
              (img) => Boolean(img.base64) && SAFE_BASE64_IMAGE_RE.test(img.base64),
            ),
          );
        }
      }
      return collected;
    },
    [
      apiBaseUrl,
      buildHeaders,
      normalizedNukibooksWorker,
      useCfEdgeMangaBase64,
    ],
  );

  const enqueueGasPageUrls = useCallback(
    (urls: string[]) => {
      if (!manga || !useLazyGasPaging) return;
      let added = false;
      for (const u of urls) {
        if (!u) continue;
        if (pageImagesRef.current[u] || failedPagesRef.current[u]) continue;
        if (queuedOrActiveRef.current.has(u)) continue;
        queuedOrActiveRef.current.add(u);
        pendingQueueRef.current.push(u);
        added = true;
      }
      if (!added || processingQueueRef.current) return;

      const sessionId = activeSessionIdRef.current;
      const referer = manga.referer || 'https://momon-ga.com/';
      processingQueueRef.current = true;
      setLoadingRemaining(true);

      const drain = async () => {
        const BATCH_SIZE = 6;
        try {
          while (pendingQueueRef.current.length > 0) {
            if (activeSessionIdRef.current !== sessionId) return;
            const batch = pendingQueueRef.current.splice(0, BATCH_SIZE);
            let validImages: Array<{ url: string; base64: string }> = [];
            try {
              validImages = await fetchPagesBatch(batch, referer);
            } catch {
              validImages = [];
            }
            if (activeSessionIdRef.current !== sessionId) return;

            const foundSet = new Set(validImages.map((img) => img.url));
            if (validImages.length > 0) {
              setPageImages((prev) => {
                const next = { ...prev };
                for (const img of validImages) {
                  next[img.url] = img.base64;
                }
                pageImagesRef.current = next;
                return next;
              });
            }
            const missedUrls = batch.filter((u) => !foundSet.has(u));
            if (missedUrls.length > 0) {
              setFailedPages((prev) => {
                const next = { ...prev };
                for (const u of missedUrls) {
                  next[u] = true;
                }
                failedPagesRef.current = next;
                return next;
              });
            }
            for (const u of batch) {
              queuedOrActiveRef.current.delete(u);
            }
          }
        } finally {
          if (activeSessionIdRef.current === sessionId) {
            processingQueueRef.current = false;
            setLoadingRemaining(false);
          }
        }
      };

      void drain();
    },
    [manga, useLazyGasPaging, fetchPagesBatch],
  );

  useEffect(() => {
    activeSessionIdRef.current += 1;
    pendingQueueRef.current = [];
    queuedOrActiveRef.current = new Set();
    processingQueueRef.current = false;
    exportAbortRef.current?.abort();
    setExporting(false);
    setExportProgress(null);
    setExportResultMsg('');
    setExportErrorMsg('');
    setCdnLoadedUrls({});
    setCdnErrorUrls({});
    setRetryCounts({});
    setFailedPages({});
    failedPagesRef.current = {};

    if (!manga) {
      setPageImages({});
      pageImagesRef.current = {};
      setCurrentPageIndex(0);
      setLoadingRemaining(false);
      return;
    }

    const initialMap: Record<string, string> = {};
    for (const item of manga.initialImages) {
      if (item.base64 && SAFE_BASE64_IMAGE_RE.test(item.base64)) {
        initialMap[item.url] = item.base64;
      }
    }
    setPageImages(initialMap);
    pageImagesRef.current = initialMap;
    setCurrentPageIndex(0);

    // On Render / Node deployments (except NukiBooks when Cloudflare Edge Base64 is active),
    // stream every manga page directly from Cloudflare CDN edge instead of JSON Base64.
    if (useDirectCdnImages) {
      setLoadingRemaining(false);
      return;
    }

    const remainingUrls = manga.pageUrls.filter((u) => !initialMap[u]);
    if (remainingUrls.length === 0) {
      setLoadingRemaining(false);
      return;
    }

    // In GAS non-Cloudflare mode, fetch an initial window of 12 pages and load the rest on scroll/page navigation
    // so opening a long gallery does not immediately exhaust daily UrlFetchApp quota.
    if (useLazyGasPaging) {
      setLoadingRemaining(false);
      enqueueGasPageUrls(remainingUrls.slice(0, 12));
      return;
    }

    let cancelled = false;
    setLoadingRemaining(true);

    const loadBatches = async () => {
      const BATCH_SIZE = 6;
      for (let i = 0; i < remainingUrls.length; i += BATCH_SIZE) {
        if (cancelled) return;
        const batch = remainingUrls.slice(i, i + BATCH_SIZE);
        let validImages: Array<{ url: string; base64: string }> = [];
        try {
          validImages = await fetchPagesBatch(batch, manga.referer || 'https://momon-ga.com/');
        } catch {
          validImages = [];
        }
        if (!cancelled && validImages.length > 0) {
          setPageImages((prev) => {
            const next = { ...prev };
            for (const img of validImages) {
              next[img.url] = img.base64;
            }
            pageImagesRef.current = next;
            return next;
          });
        }
      }
      if (!cancelled) {
        setLoadingRemaining(false);
      }
    };

    void loadBatches();

    return () => {
      cancelled = true;
    };
  }, [manga, useDirectCdnImages, useLazyGasPaging, fetchPagesBatch, enqueueGasPageUrls]);

  useEffect(() => {
    if (!manga || !useLazyGasPaging || viewMode !== 'single') return;
    const windowUrls = manga.pageUrls.slice(
      currentPageIndex,
      Math.min(manga.pageUrls.length, currentPageIndex + 6),
    );
    if (windowUrls.length > 0) {
      enqueueGasPageUrls(windowUrls);
    }
  }, [manga, useLazyGasPaging, viewMode, currentPageIndex, enqueueGasPageUrls]);

  useEffect(() => {
    if (!manga || !useLazyGasPaging || viewMode !== 'scroll') return;
    const container = scrollContainerRef.current;
    if (!container) return;
    if (typeof IntersectionObserver === 'undefined') {
      enqueueGasPageUrls(manga.pageUrls);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const visibleIndices: number[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const idxAttr = (entry.target as HTMLElement).dataset.pageIdx;
          if (idxAttr !== undefined) {
            const idx = Number.parseInt(idxAttr, 10);
            if (!Number.isNaN(idx)) visibleIndices.push(idx);
          }
        }
        if (visibleIndices.length > 0) {
          const minIdx = Math.min(...visibleIndices);
          const maxIdx = Math.max(...visibleIndices);
          enqueueGasPageUrls(
            manga.pageUrls.slice(minIdx, Math.min(manga.pageUrls.length, maxIdx + 6)),
          );
        }
      },
      { rootMargin: '900px 0px' },
    );

    const nodes = container.querySelectorAll('[data-page-idx]');
    nodes.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [manga, useLazyGasPaging, viewMode, enqueueGasPageUrls]);

  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
    };
  }, []);

  const retrySinglePage = useCallback(
    async (pageUrl: string) => {
      if (useDirectCdnImages) {
        setCdnErrorUrls((prev) => {
          if (!prev[pageUrl]) return prev;
          const copy = { ...prev };
          delete copy[pageUrl];
          return copy;
        });
        setCdnLoadedUrls((prev) => {
          if (!prev[pageUrl]) return prev;
          const copy = { ...prev };
          delete copy[pageUrl];
          return copy;
        });
        setRetryCounts((prev) => ({ ...prev, [pageUrl]: (prev[pageUrl] ?? 0) + 1 }));
        return;
      }

      setFailedPages((prev) => {
        if (!prev[pageUrl]) return prev;
        const copy = { ...prev };
        delete copy[pageUrl];
        failedPagesRef.current = copy;
        return copy;
      });

      try {
        const validImages = await fetchPagesBatch(
          [pageUrl],
          manga?.referer || 'https://momon-ga.com/',
        );
        const found = validImages[0];
        if (found) {
          setPageImages((prev) => {
            const next = { ...prev, [found.url]: found.base64 };
            pageImagesRef.current = next;
            return next;
          });
        } else {
          setFailedPages((prev) => {
            const next = { ...prev, [pageUrl]: true };
            failedPagesRef.current = next;
            return next;
          });
        }
      } catch {
        setFailedPages((prev) => {
          const next = { ...prev, [pageUrl]: true };
          failedPagesRef.current = next;
          return next;
        });
      }
    },
    [useDirectCdnImages, fetchPagesBatch, manga],
  );

  const handleExportDownload = async () => {
    if (!manga || exporting || manga.pageUrls.length === 0) return;

    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExporting(true);
    setExportResultMsg('');
    setExportErrorMsg('');

    try {
      const currentMap: Record<string, string> = { ...pageImagesRef.current };
      const missing = manga.pageUrls.filter((u) => !currentMap[u]);
      const referer = manga.referer || 'https://momon-ga.com/';

      if (missing.length > 0) {
        const totalAll = manga.pageUrls.length;
        const BATCH_SIZE = 6;
        for (let i = 0; i < missing.length; i += BATCH_SIZE) {
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          const loadedSoFar = manga.pageUrls.filter((u) => Boolean(currentMap[u])).length;
          setExportProgress({
            phase: 'fetching',
            completed: loadedSoFar,
            total: totalAll,
            detailText: useDirectCdnImages
              ? `CDN から画像をダウンロード中 (${loadedSoFar}/${totalAll})...`
              : `未読込ページを取得中 (${loadedSoFar}/${totalAll})...`,
          });

          const batch = missing.slice(i, i + BATCH_SIZE);
          const fetched = useDirectCdnImages
            ? (
                await Promise.all(
                  batch.map(async (u) => {
                    const b64 = await fetchCdnPageAsDataUrl(
                      u,
                      referer,
                      retryCounts[u] ?? 0,
                      controller.signal,
                    );
                    return b64 ? { url: u, base64: b64 } : null;
                  }),
                )
              ).filter((x): x is { url: string; base64: string } => Boolean(x))
            : await fetchPagesBatch(batch, referer, controller.signal);

          if (fetched.length > 0) {
            for (const img of fetched) {
              currentMap[img.url] = img.base64;
            }
            setPageImages((prev) => {
              const next = { ...prev };
              for (const img of fetched) {
                next[img.url] = img.base64;
              }
              pageImagesRef.current = next;
              return next;
            });
          }
        }
      }

      const orderedDataUrls = manga.pageUrls
        .map((u) => currentMap[u])
        .filter((b64): b64 is string => Boolean(b64) && SAFE_BASE64_IMAGE_RE.test(b64));

      if (orderedDataUrls.length === 0) {
        throw new Error('保存できる画像ページが取得できませんでした');
      }

      const result = await exportMangaPackage({
        manga,
        orderedDataUrls,
        exportFormat,
        imageFormat,
        signal: controller.signal,
        onProgress: (p) => setExportProgress(p),
      });

      const sizeMb = (result.sizeBytes / (1024 * 1024)).toFixed(2);
      setExportResultMsg(`保存完了: ${result.filename} (${sizeMb} MB)`);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setExportErrorMsg(
          err instanceof Error ? err.message : 'ダウンロードファイルの作成に失敗しました',
        );
      }
    } finally {
      setExporting(false);
      setExportProgress(null);
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
    }
  };

  const handleSaveSinglePage = async (pageIndex: number) => {
    if (!manga) return;
    const url = manga.pageUrls[pageIndex];
    let b64 = pageImagesRef.current[url];
    if (!b64 && useDirectCdnImages) {
      b64 = await fetchCdnPageAsDataUrl(
        url,
        manga.referer || 'https://momon-ga.com/',
        retryCounts[url] ?? 0,
      );
      if (b64) {
        setPageImages((prev) => {
          const next = { ...prev, [url]: b64 };
          pageImagesRef.current = next;
          return next;
        });
      }
    } else if (!b64 && useCfEdgeMangaBase64) {
      try {
        const imgs = await fetchPagesBatch(
          [url],
          manga.referer || 'https://nukibooks.com/',
        );
        b64 = imgs[0]?.base64 || '';
        if (b64) {
          setPageImages((prev) => {
            const next = { ...prev, [url]: b64 };
            pageImagesRef.current = next;
            return next;
          });
        }
      } catch {
        // handled below
      }
    }
    if (!b64) {
      setExportErrorMsg('ページ画像の取得に失敗しました');
      return;
    }
    try {
      setExportErrorMsg('');
      const savedName = await downloadSingleMangaPage({
        title: manga.title,
        pageNumber: pageIndex + 1,
        totalPages: manga.pageUrls.length,
        dataUrl: b64,
        imageFormat,
      });
      setExportResultMsg(`ページ保存: ${savedName}`);
    } catch (err) {
      setExportErrorMsg(err instanceof Error ? err.message : 'ページ保存に失敗しました');
    }
  };

  useEffect(() => {
    if (viewMode !== 'single' || !manga) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') {
        setCurrentPageIndex((p) => Math.min(manga.pageUrls.length - 1, p + 1));
      } else if (e.key === 'ArrowLeft') {
        setCurrentPageIndex((p) => Math.max(0, p - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [viewMode, manga]);

  if (loading) {
    return (
      <div className="py-24 flex flex-col items-center justify-center gap-3 text-zinc-400">
        <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
        <span className="text-sm">
          {useDirectCdnImages
            ? '漫画ページ一覧を取得中...'
            : '画像ページを取得し Base64 へ変換中...'}
        </span>
      </div>
    );
  }

  if (!manga) {
    return (
      <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-4">
        <p className="text-sm text-zinc-300">表示する作品・ギャラリーが選択されていません。</p>
        <button
          type="button"
          onClick={onBackToList}
          className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          一覧に戻る
        </button>
      </div>
    );
  }

  const totalPages = manga.pageUrls.length;
  const loadedCount = manga.pageUrls.filter(
    (u) => Boolean(pageImages[u]) || Boolean(cdnLoadedUrls[u]),
  ).length;
  const activeSingleUrl = manga.pageUrls[currentPageIndex] ?? '';
  const imageFormatDisabled = exportFormat === 'pdf';
  const mangaReferer = manga.referer || 'https://momon-ga.com/';
  const getDisplaySrc = (pageUrl: string): string => {
    if (pageImages[pageUrl]) return pageImages[pageUrl];
    if (!useDirectCdnImages) return '';
    return getCdnPageUrl(pageUrl, mangaReferer, retryCounts[pageUrl] ?? 0);
  };
  const hasPageFailed = (pageUrl: string): boolean => {
    if (pageImages[pageUrl]) return false;
    if (useDirectCdnImages) return Boolean(cdnErrorUrls[pageUrl]);
    return Boolean(failedPages[pageUrl]);
  };

  const chapterIndex = chapterNav
    ? chapterNav.chapters.findIndex((c) => c.id === chapterNav.currentChapterId)
    : -1;
  // chapters are ordered newest-first [latest, ..., oldest]
  const prevChapter =
    chapterNav && chapterIndex >= 0 && chapterIndex < chapterNav.chapters.length - 1
      ? chapterNav.chapters[chapterIndex + 1]
      : null;
  const nextChapter =
    chapterNav && chapterIndex > 0 ? chapterNav.chapters[chapterIndex - 1] : null;

  const handleJumpChapter = (chapterId: number) => {
    if (!chapterNav) return;
    chapterNav.onSelectChapter(chapterId);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const renderChapterNavBar = () => {
    if (!chapterNav || chapterNav.chapters.length === 0) return null;
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800/80 bg-[#111520] px-3.5 py-2.5">
        <button
          type="button"
          disabled={!prevChapter}
          onClick={() => prevChapter && handleJumpChapter(prevChapter.id)}
          className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
          前の話{prevChapter ? ` (${prevChapter.title})` : ''}
        </button>

        <select
          aria-label="チャプターを選択"
          value={chapterNav.currentChapterId}
          onChange={(e) => handleJumpChapter(Number(e.target.value))}
          className="max-w-[240px] rounded-lg border border-zinc-700 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
        >
          {chapterNav.chapters.map((ch) => (
            <option key={ch.id} value={ch.id}>
              {ch.title}
            </option>
          ))}
        </select>

        <button
          type="button"
          disabled={!nextChapter}
          onClick={() => nextChapter && handleJumpChapter(nextChapter.id)}
          className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap"
        >
          次の話{nextChapter ? ` (${nextChapter.title})` : ''}
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  };

  return (
    <section className="space-y-6">
      <div className="space-y-4 border-b border-zinc-800/80 pb-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1.5 min-w-0">
            <button
              type="button"
              onClick={onBackToList}
              className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              作品一覧へ戻る
            </button>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white leading-snug">
              {manga.title}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 font-mono tabular-nums">
              {manga.artist && <span>{manga.artist}</span>}
              {manga.artist && <span aria-hidden="true">·</span>}
              <span>
                {useCfEdgeMangaBase64
                  ? 'CF Base64読込'
                  : useDirectCdnImages
                    ? 'CDN読込'
                    : 'Base64読込'}
                : {loadedCount} / {totalPages} ページ
              </span>
              {loadingRemaining && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1 text-rose-400">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    残りのページを変換中...
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-[#111520] p-0.5">
              <button
                type="button"
                onClick={() => setViewMode('scroll')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  viewMode === 'scroll'
                    ? 'bg-rose-600 text-white'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                <Rows3 className="w-3.5 h-3.5" />
                縦スクロール
              </button>
              <button
                type="button"
                onClick={() => setViewMode('single')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  viewMode === 'single'
                    ? 'bg-rose-600 text-white'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                <Columns2 className="w-3.5 h-3.5" />
                1ページ表示
              </button>
            </div>

            <button
              type="button"
              onClick={() => setWidthMode((w) => (w === 'fit' ? 'wide' : 'fit'))}
              className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap"
            >
              {widthMode === 'fit' ? '幅: 標準' : '幅: ワイド'}
            </button>
          </div>
        </div>

        {/* Multi-Format Manga Download Toolbar */}
        {totalPages > 0 && (
          <div className="rounded-xl border border-zinc-800/90 bg-[#111520] p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-zinc-300 whitespace-nowrap">
                  形式を選んで保存:
                </span>
                <select
                  aria-label="ダウンロードファイル形式"
                  value={exportFormat}
                  disabled={exporting}
                  onChange={(e) => {
                    setExportFormat(e.target.value as MangaExportFormat);
                    setExportResultMsg('');
                    setExportErrorMsg('');
                  }}
                  className="rounded-lg border border-zinc-700 bg-[#0A0D14] px-3 py-1.5 text-xs font-medium text-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 disabled:opacity-50"
                >
                  {EXPORT_FORMAT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="画像エンコード形式"
                  value={imageFormatDisabled ? 'jpeg' : imageFormat}
                  disabled={exporting || imageFormatDisabled}
                  onChange={(e) => setImageFormat(e.target.value as MangaImageFormat)}
                  className="rounded-lg border border-zinc-700 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 disabled:opacity-50"
                >
                  {imageFormatDisabled ? (
                    <option value="jpeg">画像: JPEG自動変換</option>
                  ) : (
                    IMAGE_FORMAT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="flex items-center gap-2">
                {exporting ? (
                  <button
                    type="button"
                    onClick={() => exportAbortRef.current?.abort()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <X className="w-3.5 h-3.5" />
                    中止
                  </button>
                ) : null}

                <button
                  type="button"
                  disabled={exporting}
                  onClick={() => void handleExportDownload()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-60 whitespace-nowrap"
                >
                  {exporting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      作成中...
                    </>
                  ) : (
                    <>
                      <Download className="w-3.5 h-3.5" />
                      全{totalPages}P ダウンロード
                    </>
                  )}
                </button>
              </div>
            </div>

            {exporting && exportProgress && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-zinc-400">
                  <span>{exportProgress.detailText}</span>
                  <span>
                    {exportProgress.total > 0
                      ? `${Math.round((exportProgress.completed / exportProgress.total) * 100)}%`
                      : ''}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className="h-full bg-rose-600 transition-all duration-150"
                    style={{
                      width: `${
                        exportProgress.total > 0
                          ? Math.max(
                              5,
                              Math.round((exportProgress.completed / exportProgress.total) * 100),
                            )
                          : 15
                      }%`,
                    }}
                  />
                </div>
              </div>
            )}

            {exportResultMsg && (
              <div className="flex items-center gap-1.5 text-xs text-emerald-400">
                <Check className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{exportResultMsg}</span>
              </div>
            )}

            {exportErrorMsg && (
              <p className="text-xs text-rose-400">{exportErrorMsg}</p>
            )}
          </div>
        )}

        {renderChapterNavBar()}
      </div>

      {totalPages === 0 ? (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center text-sm text-zinc-400">
          このページから画像を検出できませんでした。
        </div>
      ) : viewMode === 'scroll' ? (
        <div
          ref={scrollContainerRef}
          className={`mx-auto space-y-2 ${
            widthMode === 'fit' ? 'max-w-3xl' : 'max-w-5xl'
          }`}
        >
          {manga.pageUrls.map((pageUrl, idx) => {
            const b64 = pageImages[pageUrl];
            const imgSrc = getDisplaySrc(pageUrl);
            const failed = hasPageFailed(pageUrl);
            return (
              <div
                key={pageUrl}
                data-page-idx={idx}
                className="overflow-hidden rounded-lg border border-zinc-800/70 bg-[#111520]"
              >
                {imgSrc && !failed ? (
                  <div className="relative group">
                    <img
                      src={imgSrc}
                      alt={`${manga.title} ${idx + 1}ページ`}
                      loading="lazy"
                      decoding="async"
                      crossOrigin="anonymous"
                      referrerPolicy="no-referrer"
                      onLoad={() => {
                        if (!b64 && useDirectCdnImages) {
                          setCdnLoadedUrls((prev) =>
                            prev[pageUrl] ? prev : { ...prev, [pageUrl]: true },
                          );
                          setCdnErrorUrls((prev) => {
                            if (!prev[pageUrl]) return prev;
                            const copy = { ...prev };
                            delete copy[pageUrl];
                            return copy;
                          });
                        }
                      }}
                      onError={() => {
                        if (!b64 && useDirectCdnImages) {
                          setCdnErrorUrls((prev) => ({ ...prev, [pageUrl]: true }));
                        }
                      }}
                      className="w-full h-auto block select-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handleSaveSinglePage(idx)}
                      title={`Page ${idx + 1} を保存`}
                      className="opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity absolute bottom-3 right-3 inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-[#0A0D14]/90 px-2.5 py-1.5 text-[11px] font-medium text-zinc-100 hover:bg-rose-600 hover:border-rose-500"
                    >
                      <Download className="w-3 h-3" />
                      P{idx + 1} 保存
                    </button>
                  </div>
                ) : (
                  <div className="py-20 flex flex-col items-center justify-center gap-2 text-zinc-400">
                    {loadingRemaining ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin text-rose-500" />
                        <span className="text-xs font-mono">
                          Page {idx + 1} Base64変換中...
                        </span>
                      </>
                    ) : (
                      <>
                        <ImageOff className="w-5 h-5 text-zinc-500" />
                        <span className="text-xs font-mono">
                          Page {idx + 1} 読込失敗
                        </span>
                        <button
                          type="button"
                          onClick={() => void retrySinglePage(pageUrl)}
                          className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
                        >
                          <RefreshCw className="w-3 h-3" />
                          再読込
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              disabled={currentPageIndex <= 0}
              onClick={() => setCurrentPageIndex((p) => Math.max(0, p - 1))}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap"
            >
              <ChevronLeft className="w-4 h-4" />
              前のページ
            </button>
            <span className="text-xs font-mono tabular-nums text-zinc-300">
              {currentPageIndex + 1} / {totalPages}
            </span>
            <button
              type="button"
              disabled={currentPageIndex >= totalPages - 1}
              onClick={() =>
                setCurrentPageIndex((p) => Math.min(totalPages - 1, p + 1))
              }
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap"
            >
              次のページ
              <ChevronRight className="w-4 h-4" />
            </button>
            {activeSingleUrl && getDisplaySrc(activeSingleUrl) && !hasPageFailed(activeSingleUrl) && (
              <button
                type="button"
                onClick={() => void handleSaveSinglePage(currentPageIndex)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                このページを保存
              </button>
            )}
          </div>

          <div
            className={`mx-auto rounded-lg border border-zinc-800/80 bg-[#111520] overflow-hidden ${
              widthMode === 'fit' ? 'max-w-3xl' : 'max-w-5xl'
            }`}
          >
            {activeSingleUrl && getDisplaySrc(activeSingleUrl) && !hasPageFailed(activeSingleUrl) ? (
              <img
                src={getDisplaySrc(activeSingleUrl)}
                alt={`${manga.title} ${currentPageIndex + 1}ページ`}
                loading="eager"
                decoding="async"
                crossOrigin="anonymous"
                referrerPolicy="no-referrer"
                onLoad={() => {
                  if (!pageImages[activeSingleUrl] && useDirectCdnImages) {
                    setCdnLoadedUrls((prev) =>
                      prev[activeSingleUrl] ? prev : { ...prev, [activeSingleUrl]: true },
                    );
                    setCdnErrorUrls((prev) => {
                      if (!prev[activeSingleUrl]) return prev;
                      const copy = { ...prev };
                      delete copy[activeSingleUrl];
                      return copy;
                    });
                  }
                }}
                onError={() => {
                  if (!pageImages[activeSingleUrl] && useDirectCdnImages) {
                    setCdnErrorUrls((prev) => ({ ...prev, [activeSingleUrl]: true }));
                  }
                }}
                className="w-full h-auto block mx-auto select-none"
              />
            ) : (
              <div className="py-24 flex flex-col items-center justify-center gap-2 text-zinc-400">
                {loadingRemaining ? (
                  <>
                    <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
                    <span className="text-xs font-mono">
                      Page {currentPageIndex + 1} Base64変換中...
                    </span>
                  </>
                ) : (
                  <>
                    <ImageOff className="w-6 h-6 text-zinc-500" />
                    <span className="text-xs font-mono">
                      Page {currentPageIndex + 1} 読込失敗
                    </span>
                    {activeSingleUrl && (
                      <button
                        type="button"
                        onClick={() => void retrySinglePage(activeSingleUrl)}
                        className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
                      >
                        <RefreshCw className="w-3 h-3" />
                        再読込
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {renderChapterNavBar()}
    </section>
  );
}
