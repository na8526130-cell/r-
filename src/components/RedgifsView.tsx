import {
  ChevronDown,
  ChevronUp,
  Download,
  Film,
  Grid,
  Loader2,
  RefreshCw,
  Search,
  Smartphone,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, TouchEvent } from 'react';
import type { PaginationInfo, RedgifItem } from '../types';
import { buildCdnImageUrl, buildCdnMediaUrl, DEFAULT_CDN_BASE } from '../utils/apiBase';
import {
  apiFetch,
  gasFetchHlsProxy,
  gasProxyImageDataUrl,
  isGasRuntime,
} from '../utils/gasTransport';
import { triggerBlobDownload } from '../utils/mp4Downloader';

const SAFE_BASE64_IMAGE_RE =
  /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

const ORDERS = [
  { value: 'trending', label: '急上昇' },
  { value: 'latest', label: '新着' },
  { value: 'top7', label: '週間TOP' },
  { value: 'top28', label: '月間TOP' },
  { value: 'best', label: '歴代人気' },
];

const QUICK_TAGS = ['japanese', 'hentai', 'anime', 'cosplay', 'pov', 'tits', 'ass', 'gif'];

function RedgifThumb({
  src,
  alt,
  apiBaseUrl,
  cdnBaseUrl,
}: {
  src: string;
  alt: string;
  apiBaseUrl: string;
  cdnBaseUrl: string;
}) {
  const [gasSrc, setGasSrc] = useState('');
  const [failed, setFailed] = useState(false);

  const isB64 = SAFE_BASE64_IMAGE_RE.test(src);
  const needsGas = Boolean(src && !isB64 && isGasRuntime(apiBaseUrl));

  useEffect(() => {
    setFailed(false);
    setGasSrc('');
    if (!needsGas) return;
    let cancelled = false;
    void gasProxyImageDataUrl(src).then((res) => {
      if (!cancelled && res && SAFE_BASE64_IMAGE_RE.test(res)) {
        setGasSrc(res);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [src, needsGas]);

  const resolved = isB64
    ? src
    : isGasRuntime(apiBaseUrl)
      ? gasSrc
      : src
        ? buildCdnImageUrl(src, { referer: 'https://www.redgifs.com/', apiBaseUrl, cdnBaseUrl, kind: 'image' })
        : '';

  if (!resolved || failed) {
    return (
      <div className="aspect-[9/14] w-full rounded-lg bg-[#16161C] border border-zinc-800/80 flex items-center justify-center">
        <Film className="w-7 h-7 text-zinc-600" />
      </div>
    );
  }

  return (
    <div className="aspect-[9/14] w-full overflow-hidden rounded-lg bg-[#121216] border border-zinc-800/80">
      <img
        src={resolved}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
      />
    </div>
  );
}

interface RedgifsViewProps {
  apiBaseUrl: string;
  cdnBaseUrl?: string;
  buildHeaders: () => Record<string, string>;
}

export function RedgifsView({
  apiBaseUrl,
  cdnBaseUrl = DEFAULT_CDN_BASE,
  buildHeaders,
}: RedgifsViewProps) {
  const [query, setQuery] = useState('');
  const [inputQuery, setInputQuery] = useState('');
  const [order, setOrder] = useState('trending');
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<RedgifItem[]>([]);
  const [pagination, setPagination] = useState<PaginationInfo>({
    currentPage: 1,
    hasNext: false,
    hasPrev: false,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [viewMode, setViewMode] = useState<'shorts' | 'grid'>('shorts');
  const [activeIndex, setActiveIndex] = useState(0);
  const [muted, setMuted] = useState(true);
  const [preferHd, setPreferHd] = useState(true);
  const [gasVideoUrl, setGasVideoUrl] = useState('');
  const [loadingGasVideo, setLoadingGasVideo] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const touchStartYRef = useRef<number | null>(null);
  const gasBlobCacheRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const map = gasBlobCacheRef.current;
    return () => {
      for (const u of map.values()) {
        URL.revokeObjectURL(u);
      }
      map.clear();
    };
  }, []);

  const fetchList = useCallback(
    async (opts?: { q?: string; order?: string; page?: number; refresh?: boolean }) => {
      const nextQ = opts?.q ?? query;
      const nextOrder = opts?.order ?? order;
      const nextPage = opts?.page ?? page;
      setLoading(true);
      setError('');
      try {
        const params = new URLSearchParams({
          order: nextOrder,
          page: String(nextPage),
        });
        if (nextQ.trim()) params.set('q', nextQ.trim());
        if (opts?.refresh) params.set('refresh', '1');

        const res = await apiFetch(
          `/api/sites/redgifs/list?${params.toString()}`,
          { headers: buildHeaders() },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok: boolean;
          items?: RedgifItem[];
          pagination?: PaginationInfo;
          error?: string;
        };
        if (!res.ok || !data.ok) {
          setError(data.error || 'RedGIFs の取得に失敗しました');
          return;
        }
        setItems(data.items || []);
        setActiveIndex(0);
        setPagination(
          data.pagination || { currentPage: nextPage, hasPrev: nextPage > 1, hasNext: false },
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '通信エラーが発生しました');
      } finally {
        setLoading(false);
      }
    },
    [apiBaseUrl, buildHeaders, order, page, query],
  );

  useEffect(() => {
    void fetchList({ page: 1 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const currentItem = items[activeIndex] || null;
  const rawMp4Url = currentItem
    ? preferHd
      ? currentItem.hdUrl || currentItem.sdUrl
      : currentItem.sdUrl || currentItem.hdUrl
    : '';
  const proxyVideoPath = rawMp4Url
    ? `/api/cdn/media/${encodeURIComponent(currentItem?.id || 'clip')}.mp4?url=${encodeURIComponent(rawMp4Url)}&ref=${encodeURIComponent('https://www.redgifs.com/')}`
    : '';

  const gasActive = isGasRuntime(apiBaseUrl);

  // In GAS runtime, load clip bytes via gasFetchHlsProxy into blob URL
  useEffect(() => {
    if (!gasActive || viewMode !== 'shorts' || !proxyVideoPath) {
      setGasVideoUrl('');
      return;
    }
    const cached = gasBlobCacheRef.current.get(rawMp4Url);
    if (cached) {
      setGasVideoUrl(cached);
      return;
    }
    const controller = new AbortController();
    setLoadingGasVideo(true);
    setGasVideoUrl('');
    void gasFetchHlsProxy(
      proxyVideoPath,
      { signal: controller.signal },
      undefined,
      'https://www.redgifs.com/',
    )
      .then(async (res) => {
        if (!res.ok) throw new Error('動画の取得に失敗しました');
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        const blobUrl = URL.createObjectURL(blob);
        if (gasBlobCacheRef.current.size >= 8) {
          const first = gasBlobCacheRef.current.keys().next().value;
          if (first) {
            const oldUrl = gasBlobCacheRef.current.get(first);
            if (oldUrl) URL.revokeObjectURL(oldUrl);
            gasBlobCacheRef.current.delete(first);
          }
        }
        gasBlobCacheRef.current.set(rawMp4Url, blobUrl);
        setGasVideoUrl(blobUrl);
      })
      .catch(() => {
        // Ignore abort / load error
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingGasVideo(false);
      });
    return () => controller.abort();
  }, [gasActive, proxyVideoPath, rawMp4Url, viewMode]);

  const activeVideoSrc = gasActive
    ? gasVideoUrl
    : proxyVideoPath
      ? buildCdnMediaUrl(proxyVideoPath, { apiBaseUrl, cdnBaseUrl })
      : '';

  const goPrevClip = useCallback(() => {
    setActiveIndex((i) => (i > 0 ? i - 1 : i));
  }, []);

  const goNextClip = useCallback(() => {
    setActiveIndex((i) => (i + 1 < items.length ? i + 1 : 0));
  }, [items.length]);

  useEffect(() => {
    if (viewMode !== 'shorts') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowDown' || e.key === 'j') {
        e.preventDefault();
        goNextClip();
      } else if (e.key === 'ArrowUp' || e.key === 'k') {
        e.preventDefault();
        goPrevClip();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goNextClip, goPrevClip, viewMode]);

  const handleTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    touchStartYRef.current = e.touches[0]?.clientY ?? null;
  };

  const handleTouchEnd = (e: TouchEvent<HTMLDivElement>) => {
    const startY = touchStartYRef.current;
    touchStartYRef.current = null;
    if (startY === null) return;
    const endY = e.changedTouches[0]?.clientY ?? startY;
    const diff = startY - endY;
    if (diff > 45) goNextClip();
    else if (diff < -45) goPrevClip();
  };

  const handleDownloadMp4 = async () => {
    if (!currentItem || !proxyVideoPath) return;
    setDownloading(true);
    try {
      if (gasActive && gasVideoUrl) {
        triggerBlobDownload(gasVideoUrl, `${currentItem.id}.mp4`);
      } else {
        const res = await fetch(buildCdnMediaUrl(proxyVideoPath, { apiBaseUrl, cdnBaseUrl }));
        if (res.ok) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          triggerBlobDownload(url, `${currentItem.id}.mp4`);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        }
      }
    } finally {
      setDownloading(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const nextQ = inputQuery.trim();
    setQuery(nextQ);
    setPage(1);
    void fetchList({ q: nextQ, page: 1 });
  };

  return (
    <div className="space-y-5">
      {/* Search & Mode Controls */}
      <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-2.5">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={inputQuery}
            onChange={(e) => setInputQuery(e.target.value)}
            placeholder="RedGIFs タグ検索 (英語タグ例: japanese, cosplay, hentai)..."
            className="w-full rounded-lg border border-zinc-800 bg-[#111520] pl-9 pr-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-rose-500 focus:outline-none"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={order}
            onChange={(e) => {
              const nextOrder = e.target.value;
              setOrder(nextOrder);
              setPage(1);
              void fetchList({ order: nextOrder, page: 1 });
            }}
            className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-2 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
          >
            {ORDERS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
          >
            検索
          </button>
          <div className="inline-flex rounded-lg border border-zinc-800 bg-[#111520] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('shorts')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs ${
                viewMode === 'shorts'
                  ? 'bg-rose-600 text-white'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5" />
              縦ループ
            </button>
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs ${
                viewMode === 'grid'
                  ? 'bg-rose-600 text-white'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Grid className="w-3.5 h-3.5" />
              一覧
            </button>
          </div>
          <button
            type="button"
            onClick={() => void fetchList({ refresh: true })}
            className="rounded-lg border border-zinc-800 bg-[#111520] p-2 text-zinc-300 hover:bg-zinc-800"
            title="再読み込み"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </form>

      {/* Quick tags */}
      <div className="flex flex-wrap gap-1.5">
        {QUICK_TAGS.map((tag) => (
          <button
            key={tag}
            type="button"
            onClick={() => {
              setInputQuery(tag);
              setQuery(tag);
              setPage(1);
              void fetchList({ q: tag, page: 1 });
            }}
            className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
              query === tag
                ? 'border-rose-500 bg-rose-600/20 text-rose-200'
                : 'border-zinc-800 bg-[#111520] text-zinc-400 hover:text-zinc-200'
            }`}
          >
            #{tag}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-xl border border-rose-900/60 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="py-20 flex flex-col items-center gap-2 text-zinc-400">
          <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
          <span className="text-sm">ショート動画を読み込み中...</span>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center text-sm text-zinc-400">
          該当するクリップが見つかりませんでした。
        </div>
      ) : viewMode === 'shorts' && currentItem ? (
        <div className="mx-auto max-w-md space-y-3">
          <div
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            className="relative aspect-[9/15] max-h-[76vh] w-full overflow-hidden rounded-2xl border border-zinc-800 bg-black flex items-center justify-center"
          >
            {loadingGasVideo && !activeVideoSrc ? (
              <div className="flex flex-col items-center gap-2 text-zinc-400">
                <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
                <span className="text-xs">クリップ読み込み中...</span>
              </div>
            ) : activeVideoSrc ? (
              <video
                key={activeVideoSrc}
                src={activeVideoSrc}
                autoPlay
                loop
                muted={muted}
                playsInline
                controls
                className="h-full w-full object-contain"
              />
            ) : (
              <RedgifThumb
                src={currentItem.thumbnail}
                alt={currentItem.title}
                apiBaseUrl={apiBaseUrl}
                cdnBaseUrl={cdnBaseUrl}
              />
            )}

            {/* Floating side buttons */}
            <div className="absolute right-3 top-1/2 -translate-y-1/2 flex flex-col gap-2">
              <button
                type="button"
                onClick={goPrevClip}
                disabled={activeIndex === 0}
                className="rounded-full bg-black/70 border border-zinc-700 p-2.5 text-white hover:bg-zinc-800 disabled:opacity-35"
                title="前へ (↑)"
              >
                <ChevronUp className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={goNextClip}
                className="rounded-full bg-rose-600/90 border border-rose-400/50 p-2.5 text-white hover:bg-rose-500"
                title="次へ (↓)"
              >
                <ChevronDown className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setMuted((m) => !m)}
                className="rounded-full bg-black/70 border border-zinc-700 p-2.5 text-white hover:bg-zinc-800"
                title={muted ? 'ミュート解除' : 'ミュート'}
              >
                {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            </div>

            <div className="absolute top-3 left-3 rounded-md bg-black/75 px-2.5 py-1 text-[11px] font-mono text-zinc-200">
              {activeIndex + 1} / {items.length}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800 bg-[#111520] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-medium text-white truncate">{currentItem.title}</p>
                <p className="text-xs text-zinc-400">
                  @{currentItem.userName || 'redgifs'}
                  {currentItem.durationSec ? ` / ${currentItem.durationSec.toFixed(1)}秒` : ''}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setPreferHd((h) => !h)}
                  className="rounded border border-zinc-700 bg-[#0A0D14] px-2.5 py-1.5 text-[11px] font-mono text-zinc-300 hover:text-white"
                >
                  {preferHd ? 'HD' : 'SD'}
                </button>
                <button
                  type="button"
                  disabled={downloading}
                  onClick={() => void handleDownloadMp4()}
                  className="inline-flex items-center gap-1 rounded bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  MP4
                </button>
              </div>
            </div>
            {currentItem.tags.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {currentItem.tags.slice(0, 8).map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => {
                      setInputQuery(tag);
                      setQuery(tag);
                      setPage(1);
                      void fetchList({ q: tag, page: 1 });
                    }}
                    className="rounded border border-zinc-800 bg-[#0A0D14] px-2 py-0.5 text-[11px] text-zinc-400 hover:text-zinc-200"
                  >
                    #{tag}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3.5">
          {items.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveIndex(idx);
                setViewMode('shorts');
              }}
              className="group text-left rounded-xl border border-zinc-800/80 bg-[#111520] p-2 space-y-2 hover:border-zinc-600 transition-colors"
            >
              <div className="relative">
                <RedgifThumb
                  src={item.thumbnail}
                  alt={item.title}
                  apiBaseUrl={apiBaseUrl}
                  cdnBaseUrl={cdnBaseUrl}
                />
                {item.durationSec ? (
                  <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-mono text-zinc-200">
                    {item.durationSec.toFixed(0)}s
                  </span>
                ) : null}
              </div>
              <p className="text-xs text-zinc-200 line-clamp-2 group-hover:text-rose-400">
                {item.title}
              </p>
            </button>
          ))}
        </div>
      )}

      {(pagination.hasPrev || pagination.hasNext) && (
        <div className="flex items-center justify-center gap-3 pt-2">
          <button
            type="button"
            disabled={!pagination.hasPrev || loading}
            onClick={() => {
              const p = Math.max(1, page - 1);
              setPage(p);
              void fetchList({ page: p });
            }}
            className="rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            前のページ
          </button>
          <span className="text-xs font-mono text-zinc-400">Page {page}</span>
          <button
            type="button"
            disabled={!pagination.hasNext || loading}
            onClick={() => {
              const p = page + 1;
              setPage(p);
              void fetchList({ page: p });
            }}
            className="rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
          >
            次のページ
          </button>
        </div>
      )}
    </div>
  );
}
