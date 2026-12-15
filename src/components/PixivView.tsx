import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Image as ImageIcon,
  KeyRound,
  Layers,
  Loader2,
  RefreshCw,
  Rows3,
  Search,
  User,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { PaginationInfo, PixivIllustDetail, PixivIllustItem } from '../types';
import { apiFetch } from '../utils/gasTransport';
import { dataUrlToBytes, extFromMime } from '../utils/mangaExporter';
import { triggerBlobDownload } from '../utils/mp4Downloader';

const SAFE_BASE64_IMAGE_RE =
  /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

const PIXIV_QUICK_TAGS = [
  'R-18',
  'オリジナル',
  'ブルーアーカイブ',
  '原神',
  '崩壊スターレイル',
  'ウマ娘',
  '巨乳',
  '黒スト',
  'メイド',
  '水着',
];

const PIXIV_RANK_MODES = [
  { value: 'daily_r18', label: '日間 R-18' },
  { value: 'weekly_r18', label: '週間 R-18' },
  { value: 'male_r18', label: '男性に人気 R-18' },
  { value: 'female_r18', label: '女性に人気 R-18' },
  { value: 'daily_r18_ai', label: 'AI生成 R-18' },
];

function PixivThumb({
  src,
  illustId,
  alt,
  apiBaseUrl,
  buildPixivHeaders,
}: {
  src: string;
  illustId: string;
  alt: string;
  apiBaseUrl: string;
  buildPixivHeaders: () => Record<string, string>;
}) {
  const [resolved, setResolved] = useState(() => (SAFE_BASE64_IMAGE_RE.test(src) ? src : ''));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (SAFE_BASE64_IMAGE_RE.test(src)) {
      setResolved(src);
      return;
    }
    setResolved('');
    if (!src || (!src.startsWith('https://i.pximg.net/') && !src.startsWith('https://s.pximg.net/'))) {
      setFailed(true);
      return;
    }

    const controller = new AbortController();
    const params = new URLSearchParams({ url: src, id: illustId });
    void apiFetch(
      `/api/sites/pixiv/image?${params.toString()}`,
      { headers: buildPixivHeaders(), signal: controller.signal },
      apiBaseUrl,
    )
      .then(async (res) => {
        const data = (await res.json()) as { ok: boolean; base64?: string };
        if (!controller.signal.aborted && res.ok && data.ok && data.base64 && SAFE_BASE64_IMAGE_RE.test(data.base64)) {
          setResolved(data.base64);
        } else if (!controller.signal.aborted) {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });

    return () => controller.abort();
  }, [apiBaseUrl, buildPixivHeaders, illustId, src]);

  if (!resolved || failed) {
    return (
      <div className="aspect-[3/4] w-full rounded-lg bg-[#16161C] border border-zinc-800/80 flex items-center justify-center">
        <ImageIcon className="w-7 h-7 text-zinc-600" />
      </div>
    );
  }

  return (
    <div className="aspect-[3/4] w-full overflow-hidden rounded-lg bg-[#121216] border border-zinc-800/80">
      <img
        src={resolved}
        alt={alt}
        loading="lazy"
        onError={() => setFailed(true)}
        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
      />
    </div>
  );
}

interface PixivViewProps {
  apiBaseUrl: string;
  buildHeaders: () => Record<string, string>;
}

export function PixivView({ apiBaseUrl, buildHeaders }: PixivViewProps) {
  const [mode, setMode] = useState<'pickup' | 'search' | 'ranking' | 'user'>('pickup');
  const [query, setQuery] = useState('');
  const [inputQuery, setInputQuery] = useState('');
  const [directIdInput, setDirectIdInput] = useState('');
  const [order, setOrder] = useState<'date_d' | 'popular_d'>('date_d');
  const [restrict, setRestrict] = useState<'r18' | 'all'>('r18');
  const [illustType, setIllustType] = useState<'all' | 'illust' | 'manga'>('all');
  const [rankMode, setRankMode] = useState('daily_r18');
  const [activeUserId, setActiveUserId] = useState('');
  const [activeUserName, setActiveUserName] = useState('');

  // Optional PHPSESSID cookie strictly kept in React memory (never persisted)
  const [showCookieBox, setShowCookieBox] = useState(false);
  const [pixivCookie, setPixivCookie] = useState('');
  const [serverHasCookie, setServerHasCookie] = useState(false);

  const [page, setPage] = useState(1);
  const [items, setItems] = useState<PixivIllustItem[]>([]);
  const [pagination, setPagination] = useState<PaginationInfo>({
    currentPage: 1,
    hasPrev: false,
    hasNext: false,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Detail & Base64 pages viewer
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [detail, setDetail] = useState<PixivIllustDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [pageIndex, setPageIndex] = useState(0);
  const [viewLayout, setViewLayout] = useState<'single' | 'scroll'>('single');
  const [quality, setQuality] = useState<'regular' | 'original'>('regular');
  const [pageBase64Map, setPageBase64Map] = useState<Record<string, string>>({});
  const [loadingPageKeys, setLoadingPageKeys] = useState<Record<string, boolean>>({});
  const activeDetailIdRef = useRef('');

  const buildPixivHeaders = useCallback((): Record<string, string> => {
    const hdrs = buildHeaders();
    if (pixivCookie.trim()) {
      hdrs['x-pixiv-cookie'] = pixivCookie.trim();
    }
    return hdrs;
  }, [buildHeaders, pixivCookie]);

  const fetchList = useCallback(
    async (opts?: {
      mode?: 'pickup' | 'search' | 'ranking' | 'user';
      q?: string;
      order?: 'date_d' | 'popular_d';
      restrict?: 'r18' | 'all';
      type?: 'all' | 'illust' | 'manga';
      rankMode?: string;
      userId?: string;
      page?: number;
      refresh?: boolean;
    }) => {
      const nextMode = opts?.mode ?? mode;
      const nextQ = opts?.q ?? query;
      const nextOrder = opts?.order ?? order;
      const nextRestrict = opts?.restrict ?? restrict;
      const nextType = opts?.type ?? illustType;
      const nextRankMode = opts?.rankMode ?? rankMode;
      const nextUserId = opts?.userId ?? activeUserId;
      const nextPage = opts?.page ?? page;

      setLoading(true);
      setError('');
      try {
        const params = new URLSearchParams({
          mode: nextMode,
          order: nextOrder,
          restrict: nextRestrict,
          type: nextType,
          rankMode: nextRankMode,
          page: String(nextPage),
        });
        if (nextQ.trim()) params.set('q', nextQ.trim());
        if (nextUserId.trim()) params.set('userId', nextUserId.trim());
        if (opts?.refresh) params.set('refresh', '1');

        const res = await apiFetch(
          `/api/sites/pixiv/list?${params.toString()}`,
          { headers: buildPixivHeaders() },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok: boolean;
          items?: PixivIllustItem[];
          pagination?: PaginationInfo;
          hasCookie?: boolean;
          error?: string;
        };
        if (typeof data.hasCookie === 'boolean') {
          setServerHasCookie(data.hasCookie);
        }
        if (!res.ok || !data.ok) {
          setError(data.error || 'Pixiv R-18 の読み込みに失敗しました');
          return;
        }
        setItems(data.items || []);
        setPagination(
          data.pagination || { currentPage: nextPage, hasPrev: nextPage > 1, hasNext: false },
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '通信エラーが発生しました');
      } finally {
        setLoading(false);
      }
    },
    [activeUserId, apiBaseUrl, buildPixivHeaders, illustType, mode, order, page, query, rankMode, restrict],
  );

  useEffect(() => {
    void fetchList({ mode: 'pickup', page: 1 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadImageAsBase64 = useCallback(
    async (imageUrl: string, illustId: string, signal?: AbortSignal) => {
      if (!imageUrl) return '';
      const cacheKey = `${illustId}:${imageUrl}`;
      setLoadingPageKeys((prev) => ({ ...prev, [cacheKey]: true }));
      try {
        const params = new URLSearchParams({ url: imageUrl, id: illustId });
        const res = await apiFetch(
          `/api/sites/pixiv/image?${params.toString()}`,
          { headers: buildPixivHeaders(), signal },
          apiBaseUrl,
        );
        const data = (await res.json()) as { ok: boolean; base64?: string };
        if (
          !signal?.aborted &&
          res.ok &&
          data.ok &&
          data.base64 &&
          SAFE_BASE64_IMAGE_RE.test(data.base64) &&
          activeDetailIdRef.current === illustId
        ) {
          setPageBase64Map((prev) => ({ ...prev, [cacheKey]: data.base64! }));
          return data.base64;
        }
      } catch {
        // ignore abort or transient error
      } finally {
        if (!signal?.aborted) {
          setLoadingPageKeys((prev) => {
            const copy = { ...prev };
            delete copy[cacheKey];
            return copy;
          });
        }
      }
      return '';
    },
    [apiBaseUrl, buildPixivHeaders],
  );

  const openDetail = useCallback(
    async (idOrUrl: string, listIndex: number | null = null) => {
      const m = idOrUrl.trim().match(/(\d{3,15})/);
      const cleanId = m?.[1] || '';
      if (!cleanId) return;

      activeDetailIdRef.current = cleanId;
      setSelectedIdx(listIndex);
      setDetail(null);
      setDetailError('');
      setPageIndex(0);
      setPageBase64Map({});
      setLoadingPageKeys({});
      setLoadingDetail(true);

      try {
        const params = new URLSearchParams({ id: cleanId });
        const res = await apiFetch(
          `/api/sites/pixiv/detail?${params.toString()}`,
          { headers: buildPixivHeaders() },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok: boolean;
          detail?: PixivIllustDetail;
          error?: string;
        };
        if (activeDetailIdRef.current !== cleanId) return;
        if (!res.ok || !data.ok || !data.detail) {
          setDetailError(data.error || '作品詳細の取得に失敗しました');
          return;
        }
        setDetail(data.detail);
        if (
          data.detail.initialBase64 &&
          SAFE_BASE64_IMAGE_RE.test(data.detail.initialBase64) &&
          data.detail.pages[0]?.regularUrl
        ) {
          const k = `${data.detail.id}:${data.detail.pages[0].regularUrl}`;
          setPageBase64Map({ [k]: data.detail.initialBase64 });
        }
      } catch (err) {
        if (activeDetailIdRef.current === cleanId) {
          setDetailError(err instanceof Error ? err.message : '通信エラーが発生しました');
        }
      } finally {
        if (activeDetailIdRef.current === cleanId) {
          setLoadingDetail(false);
        }
      }
    },
    [apiBaseUrl, buildPixivHeaders],
  );

  // Fetch Base64 for visible pages whenever detail/pageIndex/quality/layout changes
  useEffect(() => {
    if (!detail || detail.pages.length === 0) return;
    const controller = new AbortController();

    const targetPages =
      viewLayout === 'scroll'
        ? detail.pages.slice(0, 20)
        : [detail.pages[pageIndex], detail.pages[pageIndex + 1]].filter(Boolean);

    const run = async () => {
      for (const p of targetPages) {
        if (controller.signal.aborted) return;
        const targetUrl = quality === 'original' ? p.originalUrl : p.regularUrl;
        const key = `${detail.id}:${targetUrl}`;
        if (!pageBase64Map[key]) {
          await loadImageAsBase64(targetUrl, detail.id, controller.signal);
        }
      }
    };
    void run();

    return () => controller.abort();
  }, [detail, loadImageAsBase64, pageBase64Map, pageIndex, quality, viewLayout]);

  useEffect(() => {
    if (!detail && !loadingDetail && !detailError) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        activeDetailIdRef.current = '';
        setDetail(null);
        setSelectedIdx(null);
        setDetailError('');
      } else if (e.key === 'ArrowRight' && detail && detail.pages.length > 1 && viewLayout === 'single') {
        setPageIndex((p) => (p + 1 < detail.pages.length ? p + 1 : p));
      } else if (e.key === 'ArrowLeft' && detail && detail.pages.length > 1 && viewLayout === 'single') {
        setPageIndex((p) => (p > 0 ? p - 1 : p));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detail, detailError, loadingDetail, viewLayout]);

  const handleSearch = (e: FormEvent) => {
    e.preventDefault();
    const nextQ = inputQuery.trim();
    const nextMode = nextQ && mode === 'pickup' && !/^[A-Za-z0-9_:\-\s]+$/.test(nextQ) ? 'search' : mode === 'ranking' || mode === 'user' ? 'search' : mode;
    setMode(nextMode);
    setQuery(nextQ);
    setPage(1);
    void fetchList({ mode: nextMode, q: nextQ, page: 1 });
  };

  const handleDirectOpen = (e: FormEvent) => {
    e.preventDefault();
    if (!directIdInput.trim()) return;
    void openDetail(directIdInput.trim(), null);
  };

  const applyQuickTag = (tag: string) => {
    const nextMode = tag === 'R-18' ? 'search' : 'search';
    setInputQuery(tag);
    setQuery(tag);
    setMode(nextMode);
    setPage(1);
    void fetchList({ mode: nextMode, q: tag, page: 1 });
  };

  const handleDownloadPage = (pIdx: number) => {
    if (!detail) return;
    const p = detail.pages[pIdx];
    if (!p) return;
    const targetUrl = quality === 'original' ? p.originalUrl : p.regularUrl;
    const b64 = pageBase64Map[`${detail.id}:${targetUrl}`] || pageBase64Map[`${detail.id}:${p.regularUrl}`];
    if (!b64 || !SAFE_BASE64_IMAGE_RE.test(b64)) return;
    const decoded = dataUrlToBytes(b64);
    const ext = extFromMime(decoded.mimeType);
    const blob = new Blob([decoded.bytes.buffer as ArrayBuffer], { type: decoded.mimeType });
    const url = URL.createObjectURL(blob);
    triggerBlobDownload(url, `pixiv_${detail.id}_p${pIdx}.${ext}`);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const closeModal = () => {
    activeDetailIdRef.current = '';
    setDetail(null);
    setSelectedIdx(null);
    setDetailError('');
    setLoadingDetail(false);
  };

  const activePage = detail?.pages[pageIndex];
  const activePageUrl = activePage
    ? quality === 'original'
      ? activePage.originalUrl
      : activePage.regularUrl
    : '';
  const activePageKey = detail && activePageUrl ? `${detail.id}:${activePageUrl}` : '';
  const activePageFallbackKey =
    detail && activePage?.regularUrl ? `${detail.id}:${activePage.regularUrl}` : '';
  const activePageBase64 =
    (activePageKey && pageBase64Map[activePageKey]) ||
    (activePageFallbackKey && pageBase64Map[activePageFallbackKey]) ||
    '';

  return (
    <div className="space-y-5">
      {/* Mode + Settings Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setMode('pickup');
              setPage(1);
              void fetchList({ mode: 'pickup', page: 1 });
            }}
            className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
              mode === 'pickup'
                ? 'border-rose-500 bg-rose-600 text-white'
                : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:bg-zinc-800'
            }`}
          >
            R-18ピックアップ
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('search');
              setPage(1);
              void fetchList({ mode: 'search', page: 1 });
            }}
            className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
              mode === 'search'
                ? 'border-rose-500 bg-rose-600 text-white'
                : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:bg-zinc-800'
            }`}
          >
            タグ検索
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('ranking');
              setPage(1);
              void fetchList({ mode: 'ranking', page: 1 });
            }}
            className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
              mode === 'ranking'
                ? 'border-rose-500 bg-rose-600 text-white'
                : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:bg-zinc-800'
            }`}
          >
            R-18ランキング
          </button>
          {mode === 'user' && activeUserId && (
            <span className="inline-flex items-center gap-1 rounded-lg border border-rose-500/60 bg-rose-950/40 px-3 py-1.5 text-xs text-rose-200">
              <User className="w-3.5 h-3.5" />
              {activeUserName || `User #${activeUserId}`}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => setShowCookieBox((v) => !v)}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs transition-colors ${
            serverHasCookie || pixivCookie.trim()
              ? 'border-emerald-700/70 bg-emerald-950/30 text-emerald-300'
              : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:bg-zinc-800'
          }`}
        >
          <KeyRound className="w-3.5 h-3.5" />
          {serverHasCookie || pixivCookie.trim() ? 'Pixiv認証有効' : 'PHPSESSID設定 (任意)'}
        </button>
      </div>

      {showCookieBox && (
        <div className="rounded-xl border border-zinc-800 bg-[#111520] p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-zinc-200">
              Pixiv PHPSESSID（任意・メモリ内のみ保持）
            </p>
            {pixivCookie.trim() && (
              <button
                type="button"
                onClick={() => setPixivCookie('')}
                className="text-xs text-zinc-400 hover:text-zinc-200"
              >
                クリア
              </button>
            )}
          </div>
          <p className="text-[11px] text-zinc-400 leading-relaxed">
            R-18ピックアップや作品ID/URLの直接閲覧は未設定でもBase64表示できます。R-18ランキングやログイン限定R-18検索を使う場合のみ、ブラウザ上のPixiv Cookie (PHPSESSID) を入力してください。
          </p>
          <div className="flex gap-2">
            <input
              type="password"
              value={pixivCookie}
              onChange={(e) => setPixivCookie(e.target.value)}
              placeholder="PHPSESSID の値（例: 12345678_abc...）"
              className="flex-1 rounded-lg border border-zinc-800 bg-[#0D1018] px-3 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 focus:border-rose-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                setPage(1);
                void fetchList({ page: 1, refresh: true });
              }}
              className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
            >
              反映して再読込
            </button>
          </div>
        </div>
      )}

      {/* Search + Direct ID/URL Row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <form onSubmit={handleSearch} className="lg:col-span-2 flex gap-2">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={inputQuery}
              onChange={(e) => setInputQuery(e.target.value)}
              placeholder={
                mode === 'pickup'
                  ? '英語タグで絞込 (例: genshin_impact) または日本語タグで検索...'
                  : 'Pixivタグ・作品名で検索 (例: ブルーアーカイブ R-18)...'
              }
              className="w-full rounded-lg border border-zinc-800 bg-[#111520] pl-9 pr-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-rose-500 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
          >
            検索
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

        <form onSubmit={handleDirectOpen} className="flex gap-2">
          <input
            type="text"
            value={directIdInput}
            onChange={(e) => setDirectIdInput(e.target.value)}
            placeholder="作品IDまたはURL (例: 152866410)"
            className="flex-1 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-2 text-xs text-zinc-100 placeholder-zinc-500 focus:border-rose-500 focus:outline-none"
          />
          <button
            type="submit"
            className="rounded-lg border border-zinc-700 bg-[#181C28] px-3.5 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800"
          >
            直接開く
          </button>
        </form>
      </div>

      {/* Filters Row */}
      <div className="flex flex-wrap items-center gap-2">
        {mode === 'ranking' ? (
          <select
            value={rankMode}
            onChange={(e) => {
              const next = e.target.value;
              setRankMode(next);
              setPage(1);
              void fetchList({ mode: 'ranking', rankMode: next, page: 1 });
            }}
            className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
          >
            {PIXIV_RANK_MODES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        ) : (
          mode === 'search' && (
            <>
              <select
                value={order}
                onChange={(e) => {
                  const next = e.target.value === 'popular_d' ? 'popular_d' : 'date_d';
                  setOrder(next);
                  setPage(1);
                  void fetchList({ order: next, page: 1 });
                }}
                className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
              >
                <option value="date_d">新着順</option>
                <option value="popular_d">人気順</option>
              </select>
              <select
                value={restrict}
                onChange={(e) => {
                  const next = e.target.value === 'all' ? 'all' : 'r18';
                  setRestrict(next);
                  setPage(1);
                  void fetchList({ restrict: next, page: 1 });
                }}
                className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
              >
                <option value="r18">年齢制限: R-18</option>
                <option value="all">年齢制限: すべて</option>
              </select>
              <select
                value={illustType}
                onChange={(e) => {
                  const next =
                    e.target.value === 'illust' || e.target.value === 'manga'
                      ? e.target.value
                      : 'all';
                  setIllustType(next);
                  setPage(1);
                  void fetchList({ type: next, page: 1 });
                }}
                className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
              >
                <option value="all">種別: イラスト・漫画</option>
                <option value="illust">イラストのみ</option>
                <option value="manga">漫画のみ</option>
              </select>
            </>
          )
        )}

        <div className="flex flex-wrap gap-1.5">
          {PIXIV_QUICK_TAGS.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => applyQuickTag(t)}
              className="rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-400 hover:text-zinc-200 hover:border-zinc-700"
            >
              #{t}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-900/60 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="py-20 flex flex-col items-center gap-2 text-zinc-400">
          <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
          <span className="text-sm">Pixiv作品をBase64変換して読み込み中...</span>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center text-sm text-zinc-400">
          表示できるPixiv作品が見つかりませんでした。検索ワードやモードを切り替えてお試しください。
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3.5">
          {items.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              onClick={() => void openDetail(item.id, idx)}
              className="group text-left rounded-xl border border-zinc-800/80 bg-[#111520] p-2 space-y-1.5 hover:border-zinc-600 transition-colors"
            >
              <div className="relative">
                <PixivThumb
                  src={item.thumbnail}
                  illustId={item.id}
                  alt={item.title}
                  apiBaseUrl={apiBaseUrl}
                  buildPixivHeaders={buildPixivHeaders}
                />
                {item.xRestrict >= 1 && (
                  <span className="absolute top-1.5 left-1.5 rounded bg-rose-600/95 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-white">
                    {item.xRestrict === 2 ? 'R-18G' : 'R-18'}
                  </span>
                )}
                {item.pageCount > 1 && (
                  <span className="absolute top-1.5 right-1.5 inline-flex items-center gap-0.5 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-mono text-zinc-100">
                    <Layers className="w-3 h-3" />
                    {item.pageCount}
                  </span>
                )}
              </div>
              <p className="text-xs font-medium text-zinc-100 line-clamp-2 leading-snug">
                {item.title}
              </p>
              <p className="text-[11px] text-zinc-400 truncate">{item.userName}</p>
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

      {/* Detail / Base64 Multi-Page Viewer Modal */}
      {(loadingDetail || detail || detailError) && (
        <div className="fixed inset-0 z-50 bg-black/92 flex flex-col p-3 sm:p-5">
          {/* Header Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-800/80">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-mono text-rose-400">
                  PIXIV #{detail?.id || activeDetailIdRef.current}
                </span>
                {detail && detail.xRestrict >= 1 && (
                  <span className="rounded bg-rose-600 px-1.5 py-0.5 text-[10px] font-mono text-white">
                    {detail.xRestrict === 2 ? 'R-18G' : 'R-18'}
                  </span>
                )}
                {detail && (
                  <span className="text-zinc-400 font-mono">
                    {detail.pageCount}P
                    {detail.bookmarkCount > 0 ? ` ・ ★${detail.bookmarkCount}` : ''}
                  </span>
                )}
              </div>
              {detail && (
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-white truncate max-w-xl">
                    {detail.title}
                  </h3>
                  {detail.userId && (
                    <button
                      type="button"
                      onClick={() => {
                        const uid = detail.userId;
                        const uname = detail.userName;
                        closeModal();
                        setMode('user');
                        setActiveUserId(uid);
                        setActiveUserName(uname);
                        setPage(1);
                        void fetchList({ mode: 'user', userId: uid, page: 1 });
                      }}
                      className="inline-flex items-center gap-1 text-xs text-rose-300 hover:text-rose-200 underline-offset-2 hover:underline"
                    >
                      <User className="w-3 h-3" />
                      {detail.userName}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              {detail && detail.pages.length > 1 && (
                <button
                  type="button"
                  onClick={() => setViewLayout((v) => (v === 'single' ? 'scroll' : 'single'))}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  <Rows3 className="w-3.5 h-3.5" />
                  {viewLayout === 'single' ? '縦スクロール' : '1枚ずつ'}
                </button>
              )}
              {detail && (
                <button
                  type="button"
                  onClick={() =>
                    setQuality((q) => (q === 'regular' ? 'original' : 'regular'))
                  }
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  {quality === 'original' ? '原寸 (Original)' : '標準 (1200px)'}
                </button>
              )}
              {activePageBase64 && (
                <button
                  type="button"
                  onClick={() => handleDownloadPage(viewLayout === 'single' ? pageIndex : 0)}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
                >
                  <Download className="w-3.5 h-3.5" />
                  Base64保存
                </button>
              )}
              {detail && (
                <a
                  href={detail.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:text-white"
                  title="元ページ"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
              <button
                type="button"
                onClick={closeModal}
                className="rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 text-zinc-300 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Main Image Stage */}
          <div className="relative flex-1 min-h-0 flex items-center justify-center overflow-hidden py-3">
            {loadingDetail ? (
              <div className="flex flex-col items-center gap-2 text-zinc-300">
                <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
                <span className="text-xs">作品ページ情報を取得中...</span>
              </div>
            ) : detailError ? (
              <div className="rounded-xl border border-rose-900/60 bg-rose-950/40 px-5 py-4 text-xs text-rose-200">
                {detailError}
              </div>
            ) : detail && viewLayout === 'scroll' ? (
              <div className="h-full w-full overflow-y-auto flex flex-col items-center gap-4 px-2">
                {detail.pages.slice(0, 20).map((p, idx) => {
                  const u = quality === 'original' ? p.originalUrl : p.regularUrl;
                  const k = `${detail.id}:${u}`;
                  const fk = `${detail.id}:${p.regularUrl}`;
                  const b64 = pageBase64Map[k] || pageBase64Map[fk] || '';
                  return (
                    <div key={`${p.page}-${u}`} className="w-full max-w-3xl flex flex-col items-center gap-1.5">
                      <div className="w-full flex items-center justify-between text-[11px] text-zinc-400 px-1">
                        <span className="font-mono">Page {idx + 1} / {detail.pages.length}</span>
                        {b64 && (
                          <button
                            type="button"
                            onClick={() => handleDownloadPage(idx)}
                            className="text-rose-300 hover:text-rose-200 inline-flex items-center gap-1"
                          >
                            <Download className="w-3 h-3" />
                            保存
                          </button>
                        )}
                      </div>
                      {b64 ? (
                        <img
                          src={b64}
                          alt={`${detail.title} p${idx + 1}`}
                          className="max-w-full rounded-lg border border-zinc-800/80"
                        />
                      ) : (
                        <div className="w-full h-72 rounded-lg border border-zinc-800 bg-[#111520] flex items-center justify-center gap-2 text-xs text-zinc-400">
                          <Loader2 className="w-4 h-4 animate-spin text-rose-500" />
                          Base64読込中...
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : detail ? (
              <>
                {detail.pages.length > 1 ? (
                  <button
                    type="button"
                    disabled={pageIndex === 0}
                    onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                    className="absolute left-2 z-10 rounded-full bg-black/75 border border-zinc-700 p-2.5 text-white hover:bg-zinc-800 disabled:opacity-30"
                    title="前のページ"
                  >
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                ) : (
                  selectedIdx !== null &&
                  selectedIdx > 0 && (
                    <button
                      type="button"
                      onClick={() => void openDetail(items[selectedIdx - 1].id, selectedIdx - 1)}
                      className="absolute left-2 z-10 rounded-full bg-black/75 border border-zinc-700 p-2.5 text-white hover:bg-zinc-800"
                      title="前の作品"
                    >
                      <ChevronLeft className="w-5 h-5" />
                    </button>
                  )
                )}

                <div className="relative max-h-full max-w-full flex items-center justify-center">
                  {activePageBase64 ? (
                    <img
                      src={activePageBase64}
                      alt={`${detail.title} p${pageIndex + 1}`}
                      className="max-h-[72vh] max-w-full object-contain rounded-lg"
                    />
                  ) : (
                    <div className="h-72 w-72 sm:w-96 rounded-xl border border-zinc-800 bg-[#111520] flex flex-col items-center justify-center gap-2 text-xs text-zinc-300">
                      <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
                      <span>Base64画像を読み込み中...</span>
                    </div>
                  )}
                  {loadingPageKeys[activePageKey] && activePageBase64 && (
                    <div className="absolute bottom-3 right-3 rounded-full bg-black/80 px-3 py-1.5 text-xs text-zinc-200 inline-flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-400" />
                      原寸Base64読込中...
                    </div>
                  )}
                  {detail.pages.length > 1 && (
                    <div className="absolute bottom-3 left-3 rounded-full bg-black/80 px-3 py-1 text-xs font-mono text-zinc-200">
                      {pageIndex + 1} / {detail.pages.length}
                    </div>
                  )}
                </div>

                {detail.pages.length > 1 ? (
                  <button
                    type="button"
                    disabled={pageIndex + 1 >= detail.pages.length}
                    onClick={() =>
                      setPageIndex((p) => (p + 1 < detail.pages.length ? p + 1 : p))
                    }
                    className="absolute right-2 z-10 rounded-full bg-black/75 border border-zinc-700 p-2.5 text-white hover:bg-zinc-800 disabled:opacity-30"
                    title="次のページ"
                  >
                    <ChevronRight className="w-5 h-5" />
                  </button>
                ) : (
                  selectedIdx !== null &&
                  selectedIdx + 1 < items.length && (
                    <button
                      type="button"
                      onClick={() => void openDetail(items[selectedIdx + 1].id, selectedIdx + 1)}
                      className="absolute right-2 z-10 rounded-full bg-black/75 border border-zinc-700 p-2.5 text-white hover:bg-zinc-800"
                      title="次の作品"
                    >
                      <ChevronRight className="w-5 h-5" />
                    </button>
                  )
                )}
              </>
            ) : null}
          </div>

          {/* Caption + Tags Footer */}
          {detail && (
            <div className="pt-2 border-t border-zinc-800/80 space-y-2">
              {detail.caption && (
                <p className="text-xs text-zinc-400 line-clamp-2 text-center max-w-3xl mx-auto">
                  {detail.caption}
                </p>
              )}
              <div className="max-h-20 overflow-y-auto flex flex-wrap gap-1.5 justify-center">
                {detail.tags.map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => {
                      closeModal();
                      applyQuickTag(t);
                    }}
                    className="rounded border border-zinc-800 bg-[#111520] px-2 py-0.5 text-[11px] text-zinc-300 hover:border-rose-500 hover:text-white"
                  >
                    #{t}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
