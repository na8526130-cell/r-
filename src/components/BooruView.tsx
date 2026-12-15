import {
  ChevronLeft,
  ChevronRight,
  Download,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { BooruPostItem, PaginationInfo } from '../types';
import { buildCdnImageUrl, buildCdnMediaUrl, DEFAULT_CDN_BASE } from '../utils/apiBase';
import { apiFetch, gasProxyImageDataUrl, isGasRuntime } from '../utils/gasTransport';
import { dataUrlToBytes, extFromMime } from '../utils/mangaExporter';
import { triggerBlobDownload } from '../utils/mp4Downloader';

const SAFE_BASE64_IMAGE_RE =
  /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

const QUICK_TAGS = [
  'animated',
  'large_breasts',
  'stockings',
  'thighhighs',
  'maid',
  'swimsuit',
  'genshin_impact',
  'blue_archive',
  'uncensored',
];

function BooruThumb({
  src,
  alt,
  source,
  apiBaseUrl,
  cdnBaseUrl,
}: {
  src: string;
  alt: string;
  source: 'xbooru' | 'yandere';
  apiBaseUrl: string;
  cdnBaseUrl: string;
}) {
  const [gasSrc, setGasSrc] = useState('');
  const [failed, setFailed] = useState(false);

  const isB64 = SAFE_BASE64_IMAGE_RE.test(src);
  const needsGas = Boolean(src && !isB64 && isGasRuntime(apiBaseUrl));
  const referer = source === 'yandere' ? 'https://yande.re/' : 'https://xbooru.com/';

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
        ? buildCdnImageUrl(src, { referer, apiBaseUrl, cdnBaseUrl, kind: 'image' })
        : '';

  if (!resolved || failed) {
    return (
      <div className="aspect-square w-full rounded-lg bg-[#16161C] border border-zinc-800/80 flex items-center justify-center">
        <ImageIcon className="w-7 h-7 text-zinc-600" />
      </div>
    );
  }

  return (
    <div className="aspect-square w-full overflow-hidden rounded-lg bg-[#121216] border border-zinc-800/80">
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

interface BooruViewProps {
  apiBaseUrl: string;
  cdnBaseUrl?: string;
  buildHeaders: () => Record<string, string>;
}

export function BooruView({
  apiBaseUrl,
  cdnBaseUrl = DEFAULT_CDN_BASE,
  buildHeaders,
}: BooruViewProps) {
  const [source, setSource] = useState<'xbooru' | 'yandere'>('xbooru');
  const [tags, setTags] = useState('');
  const [inputTags, setInputTags] = useState('');
  const [rating, setRating] = useState('');
  const [page, setPage] = useState(1);
  const [posts, setPosts] = useState<BooruPostItem[]>([]);
  const [pagination, setPagination] = useState<PaginationInfo>({
    currentPage: 1,
    hasNext: false,
    hasPrev: false,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Lightbox viewer
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [fullBase64, setFullBase64] = useState('');
  const [loadingFull, setLoadingFull] = useState(false);

  const fetchList = useCallback(
    async (opts?: {
      source?: 'xbooru' | 'yandere';
      tags?: string;
      rating?: string;
      page?: number;
      refresh?: boolean;
    }) => {
      const nextSource = opts?.source ?? source;
      const nextTags = opts?.tags ?? tags;
      const nextRating = opts?.rating ?? rating;
      const nextPage = opts?.page ?? page;

      setLoading(true);
      setError('');
      try {
        const params = new URLSearchParams({
          source: nextSource,
          page: String(nextPage),
        });
        if (nextTags.trim()) params.set('tags', nextTags.trim());
        if (nextRating) params.set('rating', nextRating);
        if (opts?.refresh) params.set('refresh', '1');

        const res = await apiFetch(
          `/api/sites/booru/list?${params.toString()}`,
          { headers: buildHeaders() },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok: boolean;
          posts?: BooruPostItem[];
          pagination?: PaginationInfo;
          error?: string;
        };
        if (!res.ok || !data.ok) {
          setError(data.error || 'イラスト一覧の取得に失敗しました');
          return;
        }
        setPosts(data.posts || []);
        setPagination(
          data.pagination || { currentPage: nextPage, hasPrev: nextPage > 1, hasNext: false },
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '通信エラーが発生しました');
      } finally {
        setLoading(false);
      }
    },
    [apiBaseUrl, buildHeaders, page, rating, source, tags],
  );

  useEffect(() => {
    void fetchList({ page: 1 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedPost = selectedIdx !== null ? posts[selectedIdx] || null : null;
  const isVideoPost = Boolean(
    selectedPost && /\.(mp4|webm)(\?|$)/i.test(selectedPost.imageUrl),
  );

  useEffect(() => {
    if (!selectedPost || isVideoPost) {
      setFullBase64('');
      setLoadingFull(false);
      return;
    }
    const controller = new AbortController();
    setFullBase64('');
    setLoadingFull(true);
    const params = new URLSearchParams({
      url: selectedPost.imageUrl,
      source: selectedPost.source,
    });
    void apiFetch(
      `/api/sites/booru/image?${params.toString()}`,
      { headers: buildHeaders(), signal: controller.signal },
      apiBaseUrl,
    )
      .then(async (res) => {
        const data = (await res.json()) as { ok: boolean; base64?: string };
        if (!controller.signal.aborted && data.ok && data.base64 && SAFE_BASE64_IMAGE_RE.test(data.base64)) {
          setFullBase64(data.base64);
        }
      })
      .catch(() => {
        // fallback to thumbnail preview
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingFull(false);
      });
    return () => controller.abort();
  }, [apiBaseUrl, buildHeaders, isVideoPost, selectedPost]);

  useEffect(() => {
    if (selectedIdx === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedIdx(null);
      else if (e.key === 'ArrowRight') {
        setSelectedIdx((i) => (i !== null && i + 1 < posts.length ? i + 1 : i));
      } else if (e.key === 'ArrowLeft') {
        setSelectedIdx((i) => (i !== null && i > 0 ? i - 1 : i));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [posts.length, selectedIdx]);

  const handleSearch = (e: FormEvent) => {
    e.preventDefault();
    const nextTags = inputTags
      .trim()
      .split(/[\s,、]+/)
      .filter(Boolean)
      .join(' ');
    setInputTags(nextTags);
    setTags(nextTags);
    setPage(1);
    void fetchList({ tags: nextTags, page: 1 });
  };

  const applyTag = (tag: string, append = false) => {
    const next = append
      ? Array.from(new Set([...inputTags.trim().split(/[\s,、]+/).filter(Boolean), tag])).join(' ')
      : tag;
    setInputTags(next);
    setTags(next);
    setPage(1);
    setSelectedIdx(null);
    void fetchList({ tags: next, page: 1 });
  };

  const handleDownloadSelected = () => {
    if (!selectedPost) return;
    if (fullBase64 && SAFE_BASE64_IMAGE_RE.test(fullBase64)) {
      const decoded = dataUrlToBytes(fullBase64);
      const ext = extFromMime(decoded.mimeType);
      const blob = new Blob([decoded.bytes.buffer as ArrayBuffer], { type: decoded.mimeType });
      const url = URL.createObjectURL(blob);
      triggerBlobDownload(url, `${selectedPost.source}_${selectedPost.id}.${ext}`);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
  };

  return (
    <div className="space-y-5">
      {/* Source + Search */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            setSource('xbooru');
            setPage(1);
            void fetchList({ source: 'xbooru', page: 1 });
          }}
          className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
            source === 'xbooru'
              ? 'border-rose-500 bg-rose-600 text-white'
              : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:bg-zinc-800'
          }`}
        >
          Xbooru (GIF・2D/3D)
        </button>
        <button
          type="button"
          onClick={() => {
            setSource('yandere');
            setPage(1);
            void fetchList({ source: 'yandere', page: 1 });
          }}
          className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
            source === 'yandere'
              ? 'border-rose-500 bg-rose-600 text-white'
              : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:bg-zinc-800'
          }`}
        >
          Yande.re (高画質イラスト)
        </button>

        <select
          value={rating}
          onChange={(e) => {
            const nextR = e.target.value;
            setRating(nextR);
            setPage(1);
            void fetchList({ rating: nextR, page: 1 });
          }}
          className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
        >
          <option value="">レーティング: すべて</option>
          <option value="explicit">Explicit (R18)</option>
          <option value="questionable">Questionable</option>
          <option value="safe">Safe</option>
        </select>
      </div>

      <form onSubmit={handleSearch} className="flex gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={inputTags}
            onChange={(e) => setInputTags(e.target.value)}
            placeholder="スペース区切りで複数タグAND検索 (例: large_breasts stockings animated)..."
            className="w-full rounded-lg border border-zinc-800 bg-[#111520] pl-9 pr-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-rose-500 focus:outline-none"
          />
        </div>
        <button
          type="submit"
          className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
        >
          タグ検索
        </button>
        <button
          type="button"
          onClick={() => void fetchList({ refresh: true })}
          className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-800"
          title="再読み込み"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </form>

      <div className="flex flex-wrap gap-1.5">
        {QUICK_TAGS.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => applyTag(t, Boolean(inputTags.trim()))}
            className="rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-400 hover:text-zinc-200 hover:border-zinc-700"
          >
            +{t}
          </button>
        ))}
        {tags && (
          <button
            type="button"
            onClick={() => {
              setInputTags('');
              setTags('');
              setPage(1);
              void fetchList({ tags: '', page: 1 });
            }}
            className="rounded-md border border-zinc-700 bg-zinc-800/60 px-2.5 py-1 text-xs text-zinc-300 hover:text-white"
          >
            タグクリア
          </button>
        )}
      </div>

      {error && (
        <div className="rounded-xl border border-rose-900/60 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {loading && posts.length === 0 ? (
        <div className="py-20 flex flex-col items-center gap-2 text-zinc-400">
          <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
          <span className="text-sm">イラストを読み込み中...</span>
        </div>
      ) : posts.length === 0 ? (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center text-sm text-zinc-400">
          該当する投稿が見つかりませんでした。英語タグやタグ数の調整をお試しください。
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3.5">
          {posts.map((post, idx) => (
            <button
              key={`${post.source}-${post.id}`}
              type="button"
              onClick={() => setSelectedIdx(idx)}
              className="group text-left rounded-xl border border-zinc-800/80 bg-[#111520] p-2 space-y-1.5 hover:border-zinc-600 transition-colors"
            >
              <div className="relative">
                <BooruThumb
                  src={post.thumbnail}
                  alt={post.title}
                  source={post.source}
                  apiBaseUrl={apiBaseUrl}
                  cdnBaseUrl={cdnBaseUrl}
                />
                {post.isAnimated && (
                  <span className="absolute top-1.5 left-1.5 rounded bg-rose-600/90 px-1.5 py-0.5 text-[10px] font-mono text-white">
                    GIF/動
                  </span>
                )}
                {post.width > 0 && (
                  <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-mono text-zinc-200">
                    {post.width}x{post.height}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-zinc-400 truncate">
                {post.tags.slice(0, 4).join(' ')}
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

      {/* Lightbox Modal */}
      {selectedPost && (
        <div className="fixed inset-0 z-50 bg-black/90 flex flex-col p-3 sm:p-6">
          <div className="flex items-center justify-between gap-3 pb-3">
            <div className="min-w-0 text-xs text-zinc-300">
              <span className="font-mono text-rose-400 mr-2">
                {selectedPost.source.toUpperCase()} #{selectedPost.id}
              </span>
              {selectedPost.width > 0 && (
                <span className="font-mono text-zinc-400">
                  {selectedPost.width}x{selectedPost.height}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {fullBase64 && (
                <button
                  type="button"
                  onClick={handleDownloadSelected}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
                >
                  <Download className="w-3.5 h-3.5" />
                  保存
                </button>
              )}
              <button
                type="button"
                onClick={() => setSelectedIdx(null)}
                className="rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 text-zinc-300 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="relative flex-1 min-h-0 flex items-center justify-center">
            <button
              type="button"
              disabled={selectedIdx === 0}
              onClick={() => setSelectedIdx((i) => (i !== null && i > 0 ? i - 1 : i))}
              className="absolute left-2 z-10 rounded-full bg-black/70 border border-zinc-700 p-2.5 text-white hover:bg-zinc-800 disabled:opacity-30"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>

            {isVideoPost ? (
              <video
                src={buildCdnMediaUrl(
                  `/api/cdn/media/clip.mp4?url=${encodeURIComponent(selectedPost.imageUrl)}&ref=${encodeURIComponent('https://xbooru.com/')}`,
                  { apiBaseUrl, cdnBaseUrl },
                )}
                controls
                autoPlay
                loop
                playsInline
                className="max-h-full max-w-full rounded-lg"
              />
            ) : (
              <div className="relative max-h-full max-w-full flex items-center justify-center">
                <img
                  src={
                    fullBase64 ||
                    (SAFE_BASE64_IMAGE_RE.test(selectedPost.thumbnail) ? selectedPost.thumbnail : '')
                  }
                  alt={selectedPost.title}
                  className="max-h-[75vh] max-w-full object-contain rounded-lg"
                />
                {loadingFull && (
                  <div className="absolute bottom-3 right-3 rounded-full bg-black/80 px-3 py-1.5 text-xs text-zinc-200 inline-flex items-center gap-1.5">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-400" />
                    高画質Base64読込中...
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={selectedIdx === posts.length - 1}
              onClick={() =>
                setSelectedIdx((i) => (i !== null && i + 1 < posts.length ? i + 1 : i))
              }
              className="absolute right-2 z-10 rounded-full bg-black/70 border border-zinc-700 p-2.5 text-white hover:bg-zinc-800 disabled:opacity-30"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>

          {/* Tags bar */}
          <div className="pt-3 max-h-24 overflow-y-auto flex flex-wrap gap-1.5 justify-center">
            {selectedPost.tags.slice(0, 24).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => applyTag(t, false)}
                className="rounded border border-zinc-800 bg-[#111520] px-2 py-0.5 text-[11px] text-zinc-300 hover:border-rose-500 hover:text-white"
              >
                {t}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
