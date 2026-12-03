import Hls from 'hls.js';
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Film,
  Grid,
  Hash,
  History,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  Play,
  RefreshCw,
  Rows3,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EnqueueDownloadInput } from '../hooks/useDownloadManager';
import type {
  DownloadQueueItem,
  ExtractedStream,
  ExtractedVideoDetail,
  MangaDetail,
  PaginationInfo,
  PokakitoArticleDetail,
  PokakitoArticleItem,
  PokakitoTagItem,
} from '../types';
import { buildApiUrl, buildCdnMediaUrl } from '../utils/apiBase';
import {
  apiFetch,
  createGasHlsLoaderClass,
  gasFetchHlsProxy,
  isGasRuntime,
} from '../utils/gasTransport';
import {
  downloadSingleMangaPage,
  exportMangaPackage,
  type MangaExportFormat,
  type MangaExportProgress,
} from '../utils/mangaExporter';
import {
  downloadHlsAsMp4,
  sanitizeMp4Filename,
  triggerBlobDownload,
} from '../utils/mp4Downloader';

const SAFE_BASE64_IMAGE_RE =
  /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

const POKAKITO_CATEGORIES = [
  { value: '', label: '新着 (すべて)' },
  { value: 'ero', label: 'エロ' },
  { value: 'guro', label: 'グロ' },
  { value: 'ranking', label: '人気ランキング' },
];

const QUICK_KEYWORDS = [
  'ハメ撮り',
  '流出',
  '巨乳',
  '中出し',
  '素人',
  '美少女',
  '人妻',
  'フェラ',
];

const FAVORITES_KEY = 'streamlens_pokakito_favorites_v1';
const SEARCH_HISTORY_KEY = 'streamlens_pokakito_history_v1';

interface SavedBookmark {
  id: string;
  title: string;
  url: string;
  categories: string[];
  hasVideo?: boolean;
  savedAt: number;
}

function loadBookmarks(): SavedBookmark[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(FAVORITES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 80) : [];
  } catch {
    return [];
  }
}

function saveBookmarks(items: SavedBookmark[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(items.slice(0, 80)));
  } catch {
    // ignore quota errors
  }
}

function loadSearchHistory(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SEARCH_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 12)
      : [];
  } catch {
    return [];
  }
}

function saveSearchHistory(terms: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(terms.slice(0, 12)));
  } catch {
    // ignore quota errors
  }
}

interface PokakitoViewProps {
  apiBaseUrl: string;
  cdnBaseUrl?: string;
  buildHeaders: () => Record<string, string>;
  category: string;
  tag: string;
  query: string;
  items: PokakitoArticleItem[];
  pagination: PaginationInfo;
  loading: boolean;
  onLoadList: (opts: {
    category?: string;
    tag?: string;
    q?: string;
    page?: number;
    refresh?: boolean;
  }) => void;
  queue: DownloadQueueItem[];
  onEnqueueDownload: (input: EnqueueDownloadInput) => void;
  onOpenInMainPlayer: (detail: ExtractedVideoDetail) => void;
}

export function PokakitoView({
  apiBaseUrl,
  cdnBaseUrl = '',
  buildHeaders,
  category,
  tag,
  query,
  items,
  pagination,
  loading,
  onLoadList,
  queue,
  onEnqueueDownload,
  onOpenInMainPlayer,
}: PokakitoViewProps) {
  const [viewTab, setViewTab] = useState<'browse' | 'favorites'>('browse');
  const [videoOnly, setVideoOnly] = useState(false);
  const [localFilter, setLocalFilter] = useState('');
  const [bookmarks, setBookmarks] = useState<SavedBookmark[]>(loadBookmarks);
  const [searchHistory, setSearchHistory] = useState<string[]>(loadSearchHistory);

  // Tags drawer state
  const [showTagsPanel, setShowTagsPanel] = useState(false);
  const [allTags, setAllTags] = useState<PokakitoTagItem[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);
  const [tagFilterText, setTagFilterText] = useState('');

  // Article detail state
  const [activeArticle, setActiveArticle] = useState<PokakitoArticleDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [imageBase64Map, setImageBase64Map] = useState<Record<string, string>>({});
  const [loadingRemainingImages, setLoadingRemainingImages] = useState(false);
  const [imageLayout, setImageLayout] = useState<'grid' | 'scroll'>('grid');
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Video playback & download inside article detail
  const [selectedStreamIdx, setSelectedStreamIdx] = useState(0);
  const [playEngine, setPlayEngine] = useState<'hls' | 'html5'>('hls');
  const [useProxy, setUseProxy] = useState(true);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [hlsLevels, setHlsLevels] = useState<Array<{ index: number; label: string; bitrate: number }>>([]);
  const [activeHlsLevel, setActiveHlsLevel] = useState(-1);
  const [playerStatus, setPlayerStatus] = useState('');
  const [playerError, setPlayerError] = useState('');
  const [playerReloadNonce, setPlayerReloadNonce] = useState(0);
  const [directDownloadingUrl, setDirectDownloadingUrl] = useState<string | null>(null);
  const [directDownloadError, setDirectDownloadError] = useState('');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  // Batch image export
  const [exportFormat, setExportFormat] = useState<MangaExportFormat>('zip');
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<MangaExportProgress | null>(null);
  const [exportMessage, setExportMessage] = useState('');

  // Track search query history
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearchHistory((prev) => {
      const next = [trimmed, ...prev.filter((t) => t !== trimmed)].slice(0, 12);
      saveSearchHistory(next);
      return next;
    });
  }, [query]);

  // Return to list view if parent starts loading a new search/category
  useEffect(() => {
    if (loading) {
      setActiveArticle(null);
      setDetailError('');
      setLightboxIndex(null);
      setViewTab('browse');
    }
  }, [loading]);

  const loadTagsList = useCallback(async () => {
    if (allTags.length > 0 || loadingTags) return;
    setLoadingTags(true);
    try {
      const res = await apiFetch(
        '/api/sites/pokakito/tags',
        { headers: buildHeaders() },
        apiBaseUrl,
      );
      const data = (await res.json()) as { ok?: boolean; tags?: PokakitoTagItem[] };
      if (res.ok && data.ok && Array.isArray(data.tags)) {
        setAllTags(data.tags);
      }
    } catch {
      // ignore tag fetch failures
    } finally {
      setLoadingTags(false);
    }
  }, [allTags.length, loadingTags, apiBaseUrl, buildHeaders]);

  const toggleBookmark = (article: {
    id: string;
    title: string;
    url: string;
    categories?: string[];
    hasVideo?: boolean;
  }) => {
    setBookmarks((prev) => {
      const exists = prev.some((b) => b.url === article.url);
      const next = exists
        ? prev.filter((b) => b.url !== article.url)
        : [
            {
              id: article.id,
              title: article.title,
              url: article.url,
              categories: article.categories ?? [],
              hasVideo: article.hasVideo,
              savedAt: Date.now(),
            },
            ...prev,
          ].slice(0, 80);
      saveBookmarks(next);
      return next;
    });
  };

  const isBookmarked = useCallback(
    (url: string) => bookmarks.some((b) => b.url === url),
    [bookmarks],
  );

  const openArticleDetail = useCallback(
    async (articleUrl: string) => {
      setLoadingDetail(true);
      setDetailError('');
      setActiveArticle(null);
      setImageBase64Map({});
      setSelectedStreamIdx(0);
      setDirectDownloadError('');
      setExportMessage('');
      setLightboxIndex(null);

      try {
        const params = new URLSearchParams({ url: articleUrl });
        const res = await apiFetch(
          `/api/sites/pokakito/detail?${params.toString()}`,
          { headers: buildHeaders() },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok?: boolean;
          error?: string;
          article?: PokakitoArticleDetail;
        };
        if (!res.ok || !data.ok || !data.article) {
          throw new Error(data.error || '記事の解析に失敗しました');
        }
        const art = data.article;
        setActiveArticle(art);
        setPlayEngine(
          isGasRuntime(apiBaseUrl) && art.streams[0]?.type === 'mp4' ? 'html5' : 'hls',
        );
        setPlayerError('');
        setPlayerStatus('');

        const initialMap: Record<string, string> = {};
        for (const img of art.images) {
          if (img.url && img.base64 && SAFE_BASE64_IMAGE_RE.test(img.base64)) {
            initialMap[img.url] = img.base64;
          }
        }
        setImageBase64Map(initialMap);

        // Fetch any remaining images (>24) as Base64 in background batches
        const missingUrls = art.imageUrls.filter((u) => !initialMap[u]);
        if (missingUrls.length > 0) {
          setLoadingRemainingImages(true);
          void (async () => {
            try {
              for (let i = 0; i < missingUrls.length; i += 12) {
                const batch = missingUrls.slice(i, i + 12);
                const batchRes = await apiFetch(
                  '/api/manga/pages',
                  {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      ...buildHeaders(),
                    },
                    body: JSON.stringify({ urls: batch, referer: art.referer }),
                  },
                  apiBaseUrl,
                );
                if (!batchRes.ok) continue;
                const batchData = (await batchRes.json()) as {
                  ok?: boolean;
                  images?: Array<{ url: string; base64: string }>;
                };
                if (batchData.ok && Array.isArray(batchData.images)) {
                  setImageBase64Map((prev) => {
                    const next = { ...prev };
                    for (const item of batchData.images ?? []) {
                      if (item.url && item.base64 && SAFE_BASE64_IMAGE_RE.test(item.base64)) {
                        next[item.url] = item.base64;
                      }
                    }
                    return next;
                  });
                }
              }
            } finally {
              setLoadingRemainingImages(false);
            }
          })();
        } else {
          setLoadingRemainingImages(false);
        }
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : '記事の取得に失敗しました');
      } finally {
        setLoadingDetail(false);
      }
    },
    [apiBaseUrl, buildHeaders],
  );

  // Active stream attachment inside article detail player
  const activeStream: ExtractedStream | null =
    activeArticle?.streams[selectedStreamIdx] ?? null;

  const proxiedStreamUrl = useMemo(() => {
    if (!activeStream) return '';
    const refParam = activeStream.referer
      ? `&ref=${encodeURIComponent(activeStream.referer)}`
      : '';
    if (
      playEngine === 'hls' &&
      activeStream.type === 'mp4' &&
      !isGasRuntime(apiBaseUrl)
    ) {
      return buildCdnMediaUrl(
        `/api/mp4-hls/playlist.m3u8?url=${encodeURIComponent(activeStream.url)}${refParam}`,
        { apiBaseUrl, cdnBaseUrl },
      );
    }
    if (!useProxy) {
      return activeStream.url;
    }
    return buildCdnMediaUrl(
      `/api/hls-proxy?url=${encodeURIComponent(activeStream.url)}${refParam}`,
      { apiBaseUrl, cdnBaseUrl },
    );
  }, [activeStream, playEngine, useProxy, apiBaseUrl, cdnBaseUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !proxiedStreamUrl || !activeStream) return;

    setPlayerError('');
    setHlsLevels([]);
    setActiveHlsLevel(-1);

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const isGas = isGasRuntime(apiBaseUrl);
    const isDirectStreamMp4 =
      activeStream.type === 'mp4' && !proxiedStreamUrl.includes('/api/mp4-hls/');
    const useHlsEngine = playEngine === 'hls' && !isDirectStreamMp4 && Hls.isSupported();
    if (useHlsEngine) {
      setPlayerStatus(
        proxiedStreamUrl.includes('/api/mp4-hls/')
          ? 'MP4をHLS変換・読み込み中...'
          : 'HLSマニフェストを読み込み中...',
      );
      const hls = new Hls({
        enableWorker: !isGas,
        lowLatencyMode: false,
        backBufferLength: 60,
        maxBufferLength: isGas ? 45 : 35,
        manifestLoadingTimeOut: 45000,
        levelLoadingTimeOut: 25000,
        fragLoadingTimeOut: 25000,
        ...(isGas && useProxy
          ? { loader: createGasHlsLoaderClass(buildHeaders) }
          : {}),
      });
      hlsRef.current = hls;
      hls.loadSource(proxiedStreamUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        setPlayerStatus('');
        setHlsLevels(
          data.levels.map((lvl, idx) => ({
            index: idx,
            label: lvl.height ? `${lvl.height}p` : `Track ${idx + 1}`,
            bitrate: lvl.bitrate,
          })),
        );
        video.playbackRate = playbackRate;
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
        setActiveHlsLevel(hls.autoLevelEnabled ? -1 : data.level);
      });

      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          setPlayerStatus('メディアエラーを復旧中...');
          hls.recoverMediaError();
          return;
        }
        setPlayerStatus('');
        setPlayerError(
          `HLS再生エラー (${data.details})。HTML5再生への切替または再読込をお試しください。`,
        );
        hls.destroy();
        if (hlsRef.current === hls) hlsRef.current = null;
      });

      return () => {
        hls.destroy();
        hlsRef.current = null;
      };
    }

    const supportsNativeHls = Boolean(video.canPlayType('application/vnd.apple.mpegurl'));
    let cancelled = false;
    let objectBlobUrl = '';
    setPlayerStatus(
      playEngine === 'hls' && supportsNativeHls && !isDirectStreamMp4
        ? proxiedStreamUrl.includes('/api/mp4-hls/')
          ? 'MP4をHLS変換・読み込み中...'
          : 'HLSを読み込み中...'
        : '',
    );
    const onNativeReady = () => setPlayerStatus('');
    const onHtml5Error = () => {
      setPlayerStatus('');
      setPlayerError(
        playEngine === 'hls'
          ? 'ネイティブHLS再生に失敗しました。HTML5再生への切替または再読込をお試しください。'
          : 'HTML5再生に失敗しました。HLS再生またはプロキシ設定を切り替えてお試しください。',
      );
    };
    video.addEventListener('loadedmetadata', onNativeReady);
    video.addEventListener('canplay', onNativeReady);
    video.addEventListener('error', onHtml5Error);

    if (isGas && useProxy && activeStream.type === 'mp4') {
      const controller = new AbortController();
      const customUa = buildHeaders?.()['x-custom-ua'];
      void gasFetchHlsProxy(
        proxiedStreamUrl,
        { signal: controller.signal },
        customUa,
        activeStream.referer || activeArticle?.referer,
      )
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          if (cancelled) return;
          objectBlobUrl = URL.createObjectURL(blob);
          video.src = objectBlobUrl;
          video.playbackRate = playbackRate;
        })
        .catch(() => {
          if (!cancelled) onHtml5Error();
        });

      return () => {
        cancelled = true;
        controller.abort();
        video.removeEventListener('loadedmetadata', onNativeReady);
        video.removeEventListener('canplay', onNativeReady);
        video.removeEventListener('error', onHtml5Error);
        video.removeAttribute('src');
        video.load();
        if (objectBlobUrl) {
          URL.revokeObjectURL(objectBlobUrl);
        }
      };
    }

    video.src = proxiedStreamUrl;
    video.playbackRate = playbackRate;
    return () => {
      video.removeEventListener('loadedmetadata', onNativeReady);
      video.removeEventListener('canplay', onNativeReady);
      video.removeEventListener('error', onHtml5Error);
      video.removeAttribute('src');
      video.load();
    };
  }, [proxiedStreamUrl, activeStream, playEngine, playerReloadNonce, apiBaseUrl, useProxy, buildHeaders, activeArticle?.referer]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  // Lightbox keyboard navigation
  useEffect(() => {
    if (lightboxIndex === null || !activeArticle) return;
    const total = activeArticle.imageUrls.length;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxIndex(null);
      else if (e.key === 'ArrowRight') setLightboxIndex((i) => (i === null ? null : Math.min(total - 1, i + 1)));
      else if (e.key === 'ArrowLeft') setLightboxIndex((i) => (i === null ? null : Math.max(0, i - 1)));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxIndex, activeArticle]);

  const handleCopy = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      // clipboard unavailable
    }
  };

  const handleDirectStreamDownload = async (stream: ExtractedStream, idx: number) => {
    if (!activeArticle) return;
    setDirectDownloadingUrl(stream.url);
    setDirectDownloadError('');
    try {
      const baseTitle = sanitizeMp4Filename(
        activeArticle.streams.length > 1
          ? `${activeArticle.title}_${idx + 1}`
          : activeArticle.title,
      );
      if (isGasRuntime(apiBaseUrl)) {
        const customUa = buildHeaders()?.['x-custom-ua'];
        const ref = stream.referer || activeArticle.referer;
        const dlResult = await downloadHlsAsMp4({
          m3u8Url: stream.url,
          filename: baseTitle,
          signal: new AbortController().signal,
          referer: ref,
          fetcher: (u, init) => gasFetchHlsProxy(u, init, customUa, ref),
          onProgress: () => {},
        });
        const blobUrl = URL.createObjectURL(dlResult.blob);
        triggerBlobDownload(blobUrl, dlResult.filename);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        return;
      }
      const refParam = stream.referer ? `&ref=${encodeURIComponent(stream.referer)}` : '';
      const dlUrl = buildApiUrl(
        `/api/download?url=${encodeURIComponent(stream.url)}${refParam}&format=mp4&filename=${encodeURIComponent(baseTitle)}`,
        apiBaseUrl,
      );
      const res = await fetch(dlUrl, { headers: buildHeaders() });
      if (!res.ok) {
        const errDetail = (await res.text().catch(() => '')).trim();
        throw new Error(
          errDetail
            ? `${errDetail} (HTTP ${res.status})`
            : `ダウンロードに失敗しました (HTTP ${res.status})`,
        );
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) {
        throw new Error('動画ファイルではなくHTMLページが返されました');
      }
      const blob = await res.blob();
      if (blob.size === 0) {
        throw new Error('空のファイルが返されました');
      }
      const blobUrl = URL.createObjectURL(blob);
      triggerBlobDownload(blobUrl, baseTitle);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } catch (err) {
      setDirectDownloadError(err instanceof Error ? err.message : 'ダウンロードに失敗しました');
    } finally {
      setDirectDownloadingUrl(null);
    }
  };

  const handleSendToMainPlayer = () => {
    if (!activeArticle || activeArticle.streams.length === 0) return;
    const firstImgUrl = activeArticle.imageUrls[0];
    const poster = (firstImgUrl && imageBase64Map[firstImgUrl]) || '';
    onOpenInMainPlayer({
      slug: activeArticle.id,
      code: activeArticle.id.toUpperCase(),
      title: activeArticle.title,
      poster,
      duration: '',
      releaseDate: activeArticle.date ?? '',
      actresses: [],
      genres: activeArticle.categories.map((c) => ({
        slug: c,
        name: c,
        url: activeArticle.url,
      })),
      maker: 'ポッカキット (po-kaki-to.com)',
      description: activeArticle.bodyParagraphs.join('\n'),
      sourceUrl: activeArticle.url,
      streams: activeArticle.streams,
    });
  };

  const handleBatchImageExport = async () => {
    if (!activeArticle || activeArticle.imageUrls.length === 0 || exporting) return;
    setExporting(true);
    setExportMessage('');
    setExportProgress(null);

    const controller = new AbortController();
    try {
      const resolvedMap: Record<string, string> = { ...imageBase64Map };
      const missing = activeArticle.imageUrls.filter(
        (u) => !resolvedMap[u] || !SAFE_BASE64_IMAGE_RE.test(resolvedMap[u]),
      );

      if (missing.length > 0) {
        for (let i = 0; i < missing.length; i += 10) {
          const batch = missing.slice(i, i + 10);
          setExportProgress({
            phase: 'fetching',
            completed: i,
            total: missing.length,
            detailText: `未取得画像を Base64 変換中 (${i}/${missing.length})...`,
          });
          const batchRes = await apiFetch(
            '/api/manga/pages',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...buildHeaders(),
              },
              body: JSON.stringify({ urls: batch, referer: activeArticle.referer }),
            },
            apiBaseUrl,
          );
          if (batchRes.ok) {
            const data = (await batchRes.json()) as {
              images?: Array<{ url: string; base64: string }>;
            };
            for (const item of data.images ?? []) {
              if (item.url && item.base64 && SAFE_BASE64_IMAGE_RE.test(item.base64)) {
                resolvedMap[item.url] = item.base64;
              }
            }
          }
        }
        setImageBase64Map(resolvedMap);
      }

      const orderedDataUrls = activeArticle.imageUrls
        .map((u) => resolvedMap[u])
        .filter((d): d is string => Boolean(d && SAFE_BASE64_IMAGE_RE.test(d)));

      if (orderedDataUrls.length === 0) {
        throw new Error('保存可能な Base64 画像を取得できませんでした');
      }

      const mangaStub: MangaDetail = {
        title: activeArticle.title,
        url: activeArticle.url,
        tags: activeArticle.tags,
        pageUrls: activeArticle.imageUrls,
        initialImages: orderedDataUrls.map((base64, idx) => ({
          url: activeArticle.imageUrls[idx] ?? '',
          base64,
        })),
        referer: activeArticle.referer,
      };

      const res = await exportMangaPackage({
        manga: mangaStub,
        orderedDataUrls,
        exportFormat,
        imageFormat: 'original',
        signal: controller.signal,
        onProgress: (p) => setExportProgress(p),
      });
      setExportMessage(
        `${orderedDataUrls.length} 枚の Base64 画像を ${res.filename} として書き出しました。`,
      );
    } catch (err) {
      setExportMessage(
        err instanceof Error ? err.message : '画像の一括エクスポートに失敗しました',
      );
    } finally {
      setExporting(false);
      setExportProgress(null);
    }
  };

  const filteredItems = useMemo(() => {
    const lf = localFilter.trim().toLowerCase();
    return items.filter((item) => {
      if (videoOnly && !item.hasVideo) return false;
      if (lf && !item.title.toLowerCase().includes(lf)) return false;
      return true;
    });
  }, [items, videoOnly, localFilter]);

  const filteredTags = useMemo(() => {
    const q = tagFilterText.trim().toLowerCase();
    if (!q) return allTags.slice(0, 60);
    return allTags.filter((t) => t.name.toLowerCase().includes(q)).slice(0, 60);
  }, [allTags, tagFilterText]);

  // --- ARTICLE DETAIL VIEW ---
  if (loadingDetail || activeArticle || detailError) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              setActiveArticle(null);
              setDetailError('');
              setLightboxIndex(null);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            記事一覧へ戻る
          </button>

          {activeArticle && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => toggleBookmark(activeArticle)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                  isBookmarked(activeArticle.url)
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                    : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:text-white'
                }`}
              >
                <Bookmark className="w-3.5 h-3.5" />
                {isBookmarked(activeArticle.url) ? 'お気に入り済み' : 'お気に入り保存'}
              </button>

              <button
                type="button"
                onClick={() => void handleCopy(activeArticle.url, 'article-url')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-300 hover:text-white"
              >
                {copiedId === 'article-url' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                記事URLコピー
              </button>

              <a
                href={activeArticle.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-300 hover:text-white"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                元ページ
              </a>
            </div>
          )}
        </div>

        {loadingDetail && (
          <div className="py-20 flex flex-col items-center justify-center gap-3 rounded-xl border border-zinc-800/80 bg-[#111520] text-zinc-400">
            <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
            <span className="text-sm">
              記事を解析し、画像を Base64 変換・動画ストリームを抽出しています...
            </span>
          </div>
        )}

        {detailError && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-950/25 p-5 text-sm text-rose-200 flex items-center justify-between gap-4">
            <span>{detailError}</span>
            <button
              type="button"
              onClick={() => setDetailError('')}
              className="text-xs text-rose-300 hover:text-white"
            >
              閉じる
            </button>
          </div>
        )}

        {activeArticle && (
          <div className="space-y-8">
            {/* Title & Metadata */}
            <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-5 space-y-3">
              <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-zinc-400">
                {activeArticle.categories.map((cat) => (
                  <span
                    key={cat}
                    className="rounded bg-rose-600/20 border border-rose-500/30 px-2 py-0.5 text-rose-300"
                  >
                    {cat}
                  </span>
                ))}
                {activeArticle.date && <span>{activeArticle.date}</span>}
                <span>· Base64画像 {activeArticle.imageUrls.length}枚</span>
                <span>· 動画ストリーム {activeArticle.streams.length}本</span>
              </div>

              <h1 className="text-lg sm:text-xl font-bold text-white leading-snug">
                {activeArticle.title}
              </h1>

              {activeArticle.tags.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {activeArticle.tags.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        setActiveArticle(null);
                        setViewTab('browse');
                        onLoadList({ category: '', tag: t, q: '', page: 1 });
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#0A0D14] px-2.5 py-1 text-xs text-zinc-300 hover:border-rose-500/50 hover:text-white transition-colors"
                    >
                      <Hash className="w-3 h-3 text-rose-400" />
                      {t}
                    </button>
                  ))}
                </div>
              )}

              {activeArticle.bodyParagraphs.length > 0 && (
                <div className="pt-2 border-t border-zinc-800/80 space-y-1.5 text-sm text-zinc-300 leading-relaxed">
                  {activeArticle.bodyParagraphs.map((p, idx) => (
                    <p key={idx}>{p}</p>
                  ))}
                </div>
              )}
            </div>

            {/* Extracted Video Streams & Streaming Player */}
            {activeArticle.streams.length > 0 && (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-4 sm:p-5 space-y-4 min-w-0 max-w-full overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Film className="w-4 h-4 text-rose-400" />
                    <h2 className="text-base font-semibold text-white">
                      抽出された動画ストリーム ({activeArticle.streams.length}本)
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={handleSendToMainPlayer}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    HLSプレイヤーで開く
                  </button>
                </div>

                {/* Inline Stream Selector Tabs when multiple videos exist */}
                {activeArticle.streams.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {activeArticle.streams.map((s, idx) => (
                      <button
                        key={s.url}
                        type="button"
                        onClick={() => setSelectedStreamIdx(idx)}
                        className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                          selectedStreamIdx === idx
                            ? 'bg-rose-600 text-white'
                            : 'border border-zinc-800 bg-[#0A0D14] text-zinc-300 hover:text-white'
                        }`}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                )}

                {/* Inline Streaming Video Player */}
                <div className="relative aspect-video w-full max-w-4xl overflow-hidden rounded-xl border border-zinc-800 bg-black">
                  <video
                    ref={videoRef}
                    controls
                    playsInline
                    preload="metadata"
                    poster={
                      activeArticle.imageUrls[0] && imageBase64Map[activeArticle.imageUrls[0]]
                        ? imageBase64Map[activeArticle.imageUrls[0]]
                        : undefined
                    }
                    className="h-full w-full object-contain bg-black"
                  />
                  {playerStatus && !playerError && (
                    <div className="pointer-events-none absolute top-3 left-3 rounded-md bg-black/75 px-3 py-1.5 text-xs text-zinc-200 backdrop-blur-sm border border-white/10">
                      {playerStatus}
                    </div>
                  )}
                </div>

                {/* Playback Method & Controls Bar */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800/80 bg-[#0A0D14] px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-zinc-400 whitespace-nowrap">再生方法</span>
                      <div
                        className="inline-flex items-center rounded-lg border border-zinc-700/80 bg-[#111520] p-0.5"
                        role="group"
                        aria-label="ポッカキット再生方法"
                      >
                        <button
                          type="button"
                          onClick={() => setPlayEngine('hls')}
                          className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                            playEngine === 'hls'
                              ? 'bg-rose-600 text-white'
                              : 'text-zinc-400 hover:text-zinc-100'
                          }`}
                        >
                          HLS
                        </button>
                        <button
                          type="button"
                          onClick={() => setPlayEngine('html5')}
                          className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                            playEngine === 'html5'
                              ? 'bg-rose-600 text-white'
                              : 'text-zinc-400 hover:text-zinc-100'
                          }`}
                        >
                          HTML5
                        </button>
                      </div>
                    </div>

                    {playEngine === 'hls' && hlsLevels.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs text-zinc-400">画質</span>
                        <select
                          value={activeHlsLevel}
                          onChange={(e) => {
                            const lvl = Number(e.target.value);
                            if (hlsRef.current) hlsRef.current.currentLevel = lvl;
                            setActiveHlsLevel(lvl);
                          }}
                          className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                        >
                          <option value={-1}>自動 (ABR)</option>
                          {hlsLevels.map((lvl) => (
                            <option key={lvl.index} value={lvl.index}>
                              {lvl.label} ({Math.round(lvl.bitrate / 1000)} kbps)
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div className="flex items-center gap-1.5">
                      <span className="text-xs text-zinc-400">速度</span>
                      <select
                        value={playbackRate}
                        onChange={(e) => setPlaybackRate(Number(e.target.value))}
                        className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-100 tabular-nums"
                      >
                        {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
                          <option key={rate} value={rate}>
                            {rate}x
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {!(playEngine === 'hls' && activeStream?.type === 'mp4' && !isGasRuntime(apiBaseUrl)) && (
                      <button
                        type="button"
                        onClick={() => setUseProxy((prev) => !prev)}
                        className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-300 hover:bg-zinc-800 whitespace-nowrap"
                      >
                        {useProxy ? 'プロキシ経由' : '直接再生'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setPlayerReloadNonce((n) => n + 1)}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
                    >
                      <RefreshCw className="w-3 h-3" />
                      再読込
                    </button>
                  </div>
                </div>

                {playerError && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-500/30 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200">
                    <span>{playerError}</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setPlayEngine((prev) => (prev === 'hls' ? 'html5' : 'hls'))}
                        className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                      >
                        {playEngine === 'hls' ? 'HTML5に切替' : 'HLSに切替'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPlayerReloadNonce((n) => n + 1)}
                        className="rounded-md bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-500"
                      >
                        再試行
                      </button>
                    </div>
                  </div>
                )}

                {directDownloadError && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3.5 py-2 text-xs text-rose-200">
                    {directDownloadError}
                  </div>
                )}

                {/* Stream Download & Action Rows */}
                <div className="space-y-2.5">
                  {activeArticle.streams.map((stream, idx) => {
                    const queuedItem = queue.find((q) => q.m3u8Url === stream.url);
                    const isDownloadingDirect = directDownloadingUrl === stream.url;
                    const filenameBase = sanitizeMp4Filename(
                      activeArticle.streams.length > 1
                        ? `${activeArticle.id}_${idx + 1}`
                        : activeArticle.id,
                    );
                    return (
                      <div
                        key={stream.url}
                        className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-[#0A0D14] p-3 sm:px-3.5 sm:py-2.5 min-w-0 max-w-full overflow-hidden"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5 w-full">
                          <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
                            <span>{stream.label}</span>
                            <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                              {stream.type.toUpperCase()}
                            </span>
                          </div>
                          <p className="font-mono text-[11px] text-zinc-500 truncate max-w-full">
                            {stream.url}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedStreamIdx(idx);
                              setPlayEngine('hls');
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                          >
                            <Play className="w-3 h-3" />
                            HLS再生
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setSelectedStreamIdx(idx);
                              setPlayEngine('html5');
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                          >
                            <Play className="w-3 h-3" />
                            HTML5再生
                          </button>

                          <button
                            type="button"
                            disabled={isDownloadingDirect}
                            onClick={() => void handleDirectStreamDownload(stream, idx)}
                            className="inline-flex items-center gap-1 rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                          >
                            {isDownloadingDirect ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Download className="w-3.5 h-3.5" />
                            )}
                            {isDownloadingDirect ? '取得中...' : '直接保存'}
                          </button>

                          {queuedItem ? (
                            <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2.5 py-1.5 text-xs font-medium text-emerald-300">
                              <ListChecks className="w-3.5 h-3.5" />
                              キュー中
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                onEnqueueDownload({
                                  title:
                                    activeArticle.streams.length > 1
                                      ? `${activeArticle.title} (${idx + 1})`
                                      : activeArticle.title,
                                  code: filenameBase,
                                  slug: activeArticle.id,
                                  pageUrl: activeArticle.url,
                                  m3u8Url: stream.url,
                                  qualityLabel: stream.quality || 'MP4',
                                  filenameBase,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                            >
                              <ListChecks className="w-3.5 h-3.5" />
                              バックグラウンド保存
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => void handleCopy(stream.url, `stream-${idx}`)}
                            className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                          >
                            {copiedId === `stream-${idx}` ? (
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                            コピー
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Base64 Images Gallery Section */}
            {activeArticle.imageUrls.length > 0 && (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <ImageIcon className="w-4 h-4 text-rose-400" />
                    <h2 className="text-base font-semibold text-white">
                      Base64 変換画像 ({Object.keys(imageBase64Map).length} /{' '}
                      {activeArticle.imageUrls.length}枚)
                    </h2>
                    {loadingRemainingImages && (
                      <span className="inline-flex items-center gap-1 text-xs text-zinc-400">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-400" />
                        残り画像を Base64 変換中...
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {/* Layout switch */}
                    <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-[#0A0D14] p-0.5">
                      <button
                        type="button"
                        onClick={() => setImageLayout('grid')}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
                          imageLayout === 'grid'
                            ? 'bg-rose-600 text-white'
                            : 'text-zinc-400 hover:text-white'
                        }`}
                      >
                        <Grid className="w-3.5 h-3.5" />
                        グリッド
                      </button>
                      <button
                        type="button"
                        onClick={() => setImageLayout('scroll')}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
                          imageLayout === 'scroll'
                            ? 'bg-rose-600 text-white'
                            : 'text-zinc-400 hover:text-white'
                        }`}
                      >
                        <Rows3 className="w-3.5 h-3.5" />
                        縦表示
                      </button>
                    </div>

                    {/* Batch export */}
                    <select
                      value={exportFormat}
                      onChange={(e) => setExportFormat(e.target.value as MangaExportFormat)}
                      aria-label="一括保存形式"
                      className="rounded-lg border border-zinc-800 bg-[#0A0D14] px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                    >
                      <option value="zip">ZIP (.zip)</option>
                      <option value="cbz">CBZ (.cbz)</option>
                      <option value="pdf">PDF (.pdf)</option>
                      <option value="epub">EPUB (.epub)</option>
                      <option value="html">HTML (.html)</option>
                      <option value="images">連番画像</option>
                    </select>
                    <button
                      type="button"
                      disabled={exporting}
                      onClick={() => void handleBatchImageExport()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                    >
                      {exporting ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      画像を一括保存
                    </button>
                  </div>
                </div>

                {exportProgress && (
                  <div className="rounded-lg border border-zinc-800 bg-[#0A0D14] px-3.5 py-2 text-xs text-zinc-300">
                    {exportProgress.detailText} ({exportProgress.completed} / {exportProgress.total})
                  </div>
                )}
                {exportMessage && (
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-950/25 px-3.5 py-2 text-xs text-emerald-200">
                    {exportMessage}
                  </div>
                )}

                <div
                  className={
                    imageLayout === 'grid'
                      ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4'
                      : 'flex flex-col items-center gap-4'
                  }
                >
                  {activeArticle.imageUrls.map((imgUrl, idx) => {
                    const b64 = imageBase64Map[imgUrl];
                    return (
                      <div
                        key={imgUrl}
                        className={`rounded-lg border border-zinc-800/80 bg-[#0A0D14] overflow-hidden ${
                          imageLayout === 'scroll' ? 'w-full max-w-3xl' : ''
                        }`}
                      >
                        {b64 ? (
                          <button
                            type="button"
                            onClick={() => setLightboxIndex(idx)}
                            className="group relative block w-full bg-black focus:outline-none"
                          >
                            <img
                              src={b64}
                              alt={`${activeArticle.title} #${idx + 1}`}
                              className={`w-full ${
                                imageLayout === 'grid'
                                  ? 'max-h-[420px] object-contain'
                                  : 'h-auto object-contain'
                              }`}
                            />
                            <span className="absolute top-2 right-2 rounded-md bg-black/75 p-1.5 text-zinc-200 opacity-0 group-hover:opacity-100 transition-opacity">
                              <ZoomIn className="w-4 h-4" />
                            </span>
                          </button>
                        ) : (
                          <div className="aspect-video w-full flex flex-col items-center justify-center gap-2 text-zinc-500 text-xs">
                            <Loader2 className="w-5 h-5 animate-spin text-rose-500" />
                            <span>Base64 変換中...</span>
                          </div>
                        )}

                        <div className="flex items-center justify-between gap-2 px-3 py-2 border-t border-zinc-800/80 text-xs">
                          <span className="font-mono text-zinc-400">
                            #{idx + 1} · {b64 ? 'Base64' : '待機中'}
                          </span>
                          <div className="flex items-center gap-1.5">
                            {b64 && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void handleCopy(b64, `b64-${idx}`)}
                                  className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 hover:text-white"
                                >
                                  {copiedId === `b64-${idx}` ? (
                                    <Check className="w-3 h-3 text-emerald-400" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                  Base64
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void downloadSingleMangaPage({
                                      title: activeArticle.title,
                                      pageNumber: idx + 1,
                                      totalPages: activeArticle.imageUrls.length,
                                      dataUrl: b64,
                                      imageFormat: 'original',
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-800"
                                >
                                  <Download className="w-3 h-3" />
                                  保存
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Related Articles */}
            {activeArticle.related.length > 0 && (
              <div className="space-y-3">
                <h2 className="text-sm font-semibold text-zinc-300">関連記事</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  {activeArticle.related.map((rel) => (
                    <button
                      key={rel.url}
                      type="button"
                      onClick={() => void openArticleDetail(rel.url)}
                      className="group text-left rounded-lg border border-zinc-800/80 bg-[#111520] p-2.5 space-y-2 hover:border-zinc-700 transition-colors"
                    >
                      <div className="aspect-video w-full overflow-hidden rounded bg-[#0A0D14]">
                        {SAFE_BASE64_IMAGE_RE.test(rel.thumbnail) ? (
                          <img
                            src={rel.thumbnail}
                            alt={rel.title}
                            className="h-full w-full object-cover group-hover:scale-[1.03] transition-transform"
                          />
                        ) : (
                          <div className="h-full w-full flex items-center justify-center text-zinc-600">
                            <ImageIcon className="w-6 h-6" />
                          </div>
                        )}
                      </div>
                      <p className="text-xs font-medium text-zinc-200 group-hover:text-white line-clamp-2">
                        {rel.title}
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Image Lightbox Modal */}
        {lightboxIndex !== null && activeArticle && (
          <div
            className="fixed inset-0 z-50 bg-black/90 backdrop-blur-sm flex flex-col items-center justify-center p-4"
            onClick={() => setLightboxIndex(null)}
          >
            <div
              className="w-full max-w-5xl flex items-center justify-between gap-4 pb-3 text-xs text-zinc-300"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="font-mono">
                {lightboxIndex + 1} / {activeArticle.imageUrls.length}
              </span>
              <div className="flex items-center gap-2">
                {imageBase64Map[activeArticle.imageUrls[lightboxIndex]] && (
                  <button
                    type="button"
                    onClick={() =>
                      void downloadSingleMangaPage({
                        title: activeArticle.title,
                        pageNumber: lightboxIndex + 1,
                        totalPages: activeArticle.imageUrls.length,
                        dataUrl: imageBase64Map[activeArticle.imageUrls[lightboxIndex]],
                        imageFormat: 'original',
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
                  >
                    <Download className="w-3.5 h-3.5" />
                    保存
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLightboxIndex(null)}
                  className="rounded-md border border-zinc-700 bg-zinc-900 p-1.5 text-zinc-200 hover:bg-zinc-800"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div
              className="relative flex-1 w-full max-w-5xl flex items-center justify-center min-h-0"
              onClick={(e) => e.stopPropagation()}
            >
              {lightboxIndex > 0 && (
                <button
                  type="button"
                  onClick={() => setLightboxIndex((i) => (i === null ? null : Math.max(0, i - 1)))}
                  className="absolute left-2 rounded-full bg-black/70 border border-zinc-700 p-2 text-white hover:bg-zinc-800"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}

              {imageBase64Map[activeArticle.imageUrls[lightboxIndex]] ? (
                <img
                  src={imageBase64Map[activeArticle.imageUrls[lightboxIndex]]}
                  alt={`${activeArticle.title} #${lightboxIndex + 1}`}
                  className="max-h-[82vh] max-w-full object-contain rounded"
                />
              ) : (
                <Loader2 className="w-8 h-8 animate-spin text-rose-500" />
              )}

              {lightboxIndex < activeArticle.imageUrls.length - 1 && (
                <button
                  type="button"
                  onClick={() =>
                    setLightboxIndex((i) =>
                      i === null ? null : Math.min(activeArticle.imageUrls.length - 1, i + 1),
                    )
                  }
                  className="absolute right-2 rounded-full bg-black/70 border border-zinc-700 p-2 text-white hover:bg-zinc-800"
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // --- BROWSE / SEARCH / FAVORITES LIST VIEW ---
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            {(query || tag) && (
              <button
                type="button"
                onClick={() => onLoadList({ category: '', tag: '', q: '', page: 1 })}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                新着一覧へ戻る
              </button>
            )}
            <h1 className="text-xl font-bold text-white">
              ポッカキット (po-kaki-to.com)
              {tag ? ` · タグ: #${tag}` : ''}
              {query ? ` · 検索: ${query}` : ''}
            </h1>
          </div>
          <p className="text-xs text-zinc-400">
            記事サムネイル・記事内画像をサーバー側で Base64 変換し、動画はストリーム抽出して直接再生・MP4保存・一括画像保存できます。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
            {POKAKITO_CATEGORIES.map((cat) => {
              const active = viewTab === 'browse' && !query && !tag && category === cat.value;
              return (
                <button
                  key={cat.value || 'all'}
                  type="button"
                  onClick={() => {
                    setViewTab('browse');
                    onLoadList({ category: cat.value, tag: '', q: '', page: 1 });
                  }}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    active ? 'bg-rose-600 text-white' : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => setViewTab('favorites')}
              className={`inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                viewTab === 'favorites'
                  ? 'bg-rose-600 text-white'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Bookmark className="w-3.5 h-3.5" />
              お気に入り ({bookmarks.length})
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              const next = !showTagsPanel;
              setShowTagsPanel(next);
              if (next) void loadTagsList();
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              showTagsPanel
                ? 'border-rose-500/50 bg-rose-600/20 text-white'
                : 'border-zinc-800 bg-[#111520] text-zinc-200 hover:bg-zinc-800'
            }`}
          >
            <Hash className="w-3.5 h-3.5" />
            タグ一覧
          </button>

          <button
            type="button"
            onClick={() =>
              onLoadList({
                category,
                tag,
                q: query,
                page: pagination.currentPage || 1,
                refresh: true,
              })
            }
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            再取得
          </button>
        </div>
      </div>

      {/* Quick Keyword Chips, Search History & Local Filters */}
      {viewTab === 'browse' && (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-zinc-500 mr-1">人気キーワード:</span>
              {QUICK_KEYWORDS.map((kw) => (
                <button
                  key={kw}
                  type="button"
                  onClick={() => onLoadList({ category: '', tag: '', q: kw, page: 1 })}
                  className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                    query === kw
                      ? 'border-rose-500 bg-rose-600/20 text-white'
                      : 'border-zinc-800 bg-[#0A0D14] text-zinc-300 hover:border-zinc-700 hover:text-white'
                  }`}
                >
                  {kw}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-xs text-zinc-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={videoOnly}
                  onChange={(e) => setVideoOnly(e.target.checked)}
                  className="rounded border-zinc-700 bg-zinc-900 text-rose-600 focus:ring-rose-500"
                />
                動画ありのみ表示
              </label>

              <input
                type="text"
                value={localFilter}
                onChange={(e) => setLocalFilter(e.target.value)}
                placeholder="表示中をタイトル絞り込み..."
                className="w-44 rounded-md border border-zinc-800 bg-[#0A0D14] px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              />
            </div>
          </div>

          {searchHistory.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-zinc-800/70">
              <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500 mr-1">
                <History className="w-3 h-3" />
                検索履歴:
              </span>
              {searchHistory.map((term) => (
                <button
                  key={term}
                  type="button"
                  onClick={() => onLoadList({ category: '', tag: '', q: term, page: 1 })}
                  className="rounded-md border border-zinc-800 bg-[#0A0D14] px-2 py-0.5 text-[11px] text-zinc-300 hover:text-white hover:border-zinc-700"
                >
                  {term}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  setSearchHistory([]);
                  saveSearchHistory([]);
                }}
                className="ml-auto inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-rose-400"
              >
                <Trash2 className="w-3 h-3" />
                履歴クリア
              </button>
            </div>
          )}
        </div>
      )}

      {/* Expandable Tag Drawer */}
      {showTagsPanel && viewTab === 'browse' && (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-zinc-200">
              ポッカキット タグ一覧 ({allTags.length}件)
            </span>
            <input
              type="text"
              value={tagFilterText}
              onChange={(e) => setTagFilterText(e.target.value)}
              placeholder="タグ名で絞り込み..."
              className="w-48 rounded-md border border-zinc-800 bg-[#0A0D14] px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
            />
          </div>
          {loadingTags ? (
            <div className="py-4 flex items-center gap-2 text-xs text-zinc-400">
              <Loader2 className="w-4 h-4 animate-spin text-rose-500" />
              タグを取得中...
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5 max-h-48 overflow-y-auto pr-1">
              {filteredTags.map((t) => (
                <button
                  key={t.slug}
                  type="button"
                  onClick={() => {
                    setShowTagsPanel(false);
                    onLoadList({ category: '', tag: t.slug, q: '', page: 1 });
                  }}
                  className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                    tag === t.slug
                      ? 'border-rose-500 bg-rose-600/20 text-white'
                      : 'border-zinc-800 bg-[#0A0D14] text-zinc-300 hover:border-zinc-700 hover:text-white'
                  }`}
                >
                  #{t.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Favorites View */}
      {viewTab === 'favorites' ? (
        bookmarks.length === 0 ? (
          <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-12 text-center space-y-2">
            <Bookmark className="w-8 h-8 text-zinc-600 mx-auto" />
            <p className="text-sm text-zinc-300">お気に入りに保存された記事はありません。</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {bookmarks.map((bm) => (
              <div
                key={bm.url}
                className="rounded-xl border border-zinc-800/80 bg-[#111520] p-4 flex flex-col justify-between gap-3"
              >
                <button
                  type="button"
                  onClick={() => void openArticleDetail(bm.url)}
                  className="text-left space-y-1.5 group"
                >
                  <div className="flex items-center gap-1.5 text-[11px] font-mono text-zinc-400">
                    {bm.categories.map((c) => (
                      <span key={c} className="text-rose-400">
                        {c}
                      </span>
                    ))}
                    {bm.hasVideo && (
                      <span className="rounded bg-rose-600/20 px-1.5 py-0.5 text-rose-300">
                        動画あり
                      </span>
                    )}
                  </div>
                  <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2">
                    {bm.title}
                  </h3>
                </button>
                <div className="flex items-center justify-between pt-2 border-t border-zinc-800/70">
                  <button
                    type="button"
                    onClick={() => void openArticleDetail(bm.url)}
                    className="text-xs font-medium text-rose-400 hover:text-rose-300"
                  >
                    記事を開く
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleBookmark(bm)}
                    className="text-xs text-zinc-500 hover:text-rose-400"
                  >
                    削除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )
      ) : loading ? (
        <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
          <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
          <span className="text-sm">
            ポッカキットの記事を取得しサムネイルを Base64 変換中...
          </span>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
          <ImageIcon className="w-8 h-8 text-zinc-600 mx-auto" />
          <p className="text-sm text-zinc-300">
            {query
              ? `「${query}」に一致する記事が見つかりませんでした。`
              : '条件に一致する記事が見つかりませんでした。'}
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {filteredItems.map((item) => {
              const saved = isBookmarked(item.url);
              const hasB64 = SAFE_BASE64_IMAGE_RE.test(item.thumbnail);
              return (
                <div
                  key={item.url}
                  className="group rounded-xl border border-zinc-800/80 bg-[#111520] overflow-hidden flex flex-col justify-between hover:border-zinc-700 transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => void openArticleDetail(item.url)}
                    className="text-left focus:outline-none"
                  >
                    <div className="relative aspect-video w-full overflow-hidden bg-[#0A0D14]">
                      {hasB64 ? (
                        <img
                          src={item.thumbnail}
                          alt={item.title}
                          loading="lazy"
                          className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                        />
                      ) : (
                        <div className="h-full w-full flex flex-col items-center justify-center text-zinc-600">
                          <ImageIcon className="w-7 h-7 mb-1" />
                          <span className="text-[11px] font-mono">{item.id}</span>
                        </div>
                      )}

                      <div className="absolute top-2 left-2 flex items-center gap-1">
                        {item.categories.map((cat) => (
                          <span
                            key={cat}
                            className="rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-medium text-rose-300 border border-white/10"
                          >
                            {cat}
                          </span>
                        ))}
                        {item.hasVideo && (
                          <span className="rounded bg-rose-600/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                            動画
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="p-3.5 space-y-1.5">
                      <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                        {item.title}
                      </h3>
                      {(item.date || item.pvCount || item.commentCount) && (
                        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-zinc-500">
                          {item.date && <span>{item.date}</span>}
                          {item.pvCount && <span>PV {item.pvCount}</span>}
                          {item.commentCount && <span>コメ {item.commentCount}</span>}
                        </div>
                      )}
                    </div>
                  </button>

                  <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-t border-zinc-800/70 text-xs">
                    <button
                      type="button"
                      onClick={() => void openArticleDetail(item.url)}
                      className="text-xs font-medium text-rose-400 hover:text-rose-300"
                    >
                      画像・動画を抽出して開く
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleBookmark(item)}
                      aria-label="お気に入り切替"
                      className={`p-1 rounded transition-colors ${
                        saved ? 'text-amber-400' : 'text-zinc-500 hover:text-zinc-200'
                      }`}
                    >
                      <Bookmark className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Pagination */}
          {(pagination.hasPrev || pagination.hasNext) && (
            <div className="flex items-center justify-between gap-4 pt-4 border-t border-zinc-800/80">
              <button
                type="button"
                disabled={!pagination.hasPrev}
                onClick={() =>
                  onLoadList({
                    category,
                    tag,
                    q: query,
                    page: Math.max(1, pagination.currentPage - 1),
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                <ChevronLeft className="w-4 h-4" />
                前のページ
              </button>

              <span className="text-xs font-mono tabular-nums text-zinc-400">
                Page {pagination.currentPage}
                {pagination.totalPages ? ` / ${pagination.totalPages}` : ''}
              </span>

              <button
                type="button"
                disabled={!pagination.hasNext}
                onClick={() =>
                  onLoadList({
                    category,
                    tag,
                    q: query,
                    page: pagination.currentPage + 1,
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                次のページ
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
