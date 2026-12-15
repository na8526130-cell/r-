import {
  Check,
  Download,
  ListChecks,
  Loader2,
  Play,
  Share2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { AgeGate } from './components/AgeGate';
import { CloudflareNotice } from './components/CloudflareNotice';
import { DownloadsView } from './components/DownloadsView';
import { BunseView } from './components/BunseView';
import { HlsPlayer } from './components/HlsPlayer';
import { MangaReader } from './components/MangaReader';
import { NovelReader } from './components/NovelReader';
import { OkazuShareView } from './components/OkazuShareView';
import { PortalView } from './components/PortalView';
import { SiteBrowserView } from './components/SiteBrowserView';
import { StudyPortal } from './components/StudyPortal';
import { TermsGate } from './components/TermsGate';
import { useDownloadManager } from './hooks/useDownloadManager';
import type {
  ActiveTab,
  ConnectionConfig,
  DownloadHistoryItem,
  ExtractedVideoDetail,
  GenreItem,
  MangaCardItem,
  MangaDetail,
  MangarawGenre,
  MangarawMangaInfo,
  NovelCardItem,
  NovelDetail,
  PaginationInfo,
  PokakitoArticleItem,
  SiteId,
  SourceSite,
  VideoCardItem,
} from './types';
import {
  buildCdnNukibooksUrl,
  DEFAULT_CDN_BASE,
  DEFAULT_NUKIBOOKS_WORKER_BASE,
  DEFAULT_WORKER_API_BASE,
  normalizeApiBase,
} from './utils/apiBase';
import { apiFetch, isGasRuntime } from './utils/gasTransport';

const AGE_STORAGE_KEY = 'streamlens_age_verified_v1';
const TERMS_STORAGE_KEY = 'streamlens_terms_accepted_v1';
const CLIENT_CACHE_TTL_MS = 4 * 60 * 1000;
const GAS_CLIENT_CACHE_TTL_MS = 15 * 60 * 1000;
const CLIENT_CACHE_MAX_ENTRIES = 160;

const EMPTY_PAGINATION: PaginationInfo = {
  currentPage: 1,
  hasNext: false,
  hasPrev: false,
};

function readSessionFlag(key: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.sessionStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

export default function App() {
  // Authentication session token strictly held in React memory (cleared on reload)
  const [authToken, setAuthToken] = useState('');

  const [ageVerified, setAgeVerified] = useState<boolean>(() =>
    readSessionFlag(AGE_STORAGE_KEY),
  );
  const [termsAccepted, setTermsAccepted] = useState<boolean>(() =>
    readSessionFlag(TERMS_STORAGE_KEY),
  );

  const [activeTab, setActiveTab] = useState<ActiveTab>('portal');
  const [activeSite, setActiveSite] = useState<SiteId>('missav');

  // Connection settings held strictly in React state (no localStorage credentials)
  const [config, setConfig] = useState<ConnectionConfig>({
    apiBaseUrl: DEFAULT_WORKER_API_BASE,
    cdnBaseUrl: DEFAULT_CDN_BASE,
    nukibooksWorkerUrl: DEFAULT_NUKIBOOKS_WORKER_BASE,
    flareSolverrUrl: '',
    userAgent: '',
    cookie: '',
  });
  const [serverHasSolver, setServerHasSolver] = useState(false);

  const clientCacheRef = useRef<
    Map<string, { data: Record<string, unknown>; expiresAt: number }>
  >(new Map());

  // MissAV state
  const [missavLoaded, setMissavLoaded] = useState(false);
  const [missavGenres, setMissavGenres] = useState<GenreItem[]>([]);
  const [missavSelectedGenre, setMissavSelectedGenre] = useState<GenreItem | null>(null);
  const [missavVideos, setMissavVideos] = useState<VideoCardItem[]>([]);
  const [missavPagination, setMissavPagination] = useState<PaginationInfo>({
    currentPage: 2,
    hasNext: false,
    hasPrev: true,
  });
  const [missavSort, setMissavSort] = useState('');
  const [missavQuery, setMissavQuery] = useState('');
  const [loadingMissav, setLoadingMissav] = useState(false);

  // njavtv state
  const [njavLoaded, setNjavLoaded] = useState(false);
  const [njavGenres, setNjavGenres] = useState<GenreItem[]>([]);
  const [njavSelectedGenre, setNjavSelectedGenre] = useState<GenreItem | null>(null);
  const [njavVideos, setNjavVideos] = useState<VideoCardItem[]>([]);
  const [njavPagination, setNjavPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [njavSort, setNjavSort] = useState('');
  const [njavQuery, setNjavQuery] = useState('');
  const [loadingNjavGenres, setLoadingNjavGenres] = useState(false);
  const [loadingNjavVideos, setLoadingNjavVideos] = useState(false);

  // XVideos state
  const [xvideosLoaded, setXvideosLoaded] = useState(false);
  const [xvideosQuery, setXvideosQuery] = useState('');
  const [xvideosVideos, setXvideosVideos] = useState<VideoCardItem[]>([]);
  const [xvideosPagination, setXvideosPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingXvideos, setLoadingXvideos] = useState(false);

  // Jable.tv state
  const [jableLoaded, setJableLoaded] = useState(false);
  const [jableQuery, setJableQuery] = useState('');
  const [jableVideos, setJableVideos] = useState<VideoCardItem[]>([]);
  const [jablePagination, setJablePagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingJable, setLoadingJable] = useState(false);

  // XSZ-AV state
  const [xszavLoaded, setXszavLoaded] = useState(false);
  const [xszavQuery, setXszavQuery] = useState('');
  const [xszavVideos, setXszavVideos] = useState<VideoCardItem[]>([]);
  const [xszavPagination, setXszavPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingXszav, setLoadingXszav] = useState(false);

  // Twrank state
  const [twrankLoaded, setTwrankLoaded] = useState(false);
  const [twrankPeriod, setTwrankPeriod] = useState('daily');
  const [twrankVideos, setTwrankVideos] = useState<VideoCardItem[]>([]);
  const [twrankPagination, setTwrankPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingTwrank, setLoadingTwrank] = useState(false);

  // Stripchat state
  const [stripchatLoaded, setStripchatLoaded] = useState(false);
  const [stripchatCategory, setStripchatCategory] = useState('girls');
  const [stripchatQuery, setStripchatQuery] = useState('');
  const [stripchatVideos, setStripchatVideos] = useState<VideoCardItem[]>([]);
  const [stripchatPagination, setStripchatPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingStripchat, setLoadingStripchat] = useState(false);

  // Pornhub state
  const [pornhubLoaded, setPornhubLoaded] = useState(false);
  const [pornhubSort, setPornhubSort] = useState('');
  const [pornhubQuery, setPornhubQuery] = useState('');
  const [pornhubVideos, setPornhubVideos] = useState<VideoCardItem[]>([]);
  const [pornhubPagination, setPornhubPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingPornhub, setLoadingPornhub] = useState(false);

  // momon-ga state
  const [momongaLoaded, setMomongaLoaded] = useState(false);
  const [momongaCategory, setMomongaCategory] = useState('latest');
  const [momongaQuery, setMomongaQuery] = useState('');
  const [momongaItems, setMomongaItems] = useState<MangaCardItem[]>([]);
  const [momongaPagination, setMomongaPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingMomonga, setLoadingMomonga] = useState(false);

  // Hitomi.la state
  const [hitomiLoaded, setHitomiLoaded] = useState(false);
  const [hitomiCategory, setHitomiCategory] = useState('index');
  const [hitomiQuery, setHitomiQuery] = useState('');
  const [hitomiItems, setHitomiItems] = useState<MangaCardItem[]>([]);
  const [hitomiPagination, setHitomiPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingHitomi, setLoadingHitomi] = useState(false);

  // NukiBooks state
  const [nukibooksLoaded, setNukibooksLoaded] = useState(false);
  const [nukibooksCategory, setNukibooksCategory] = useState('');
  const [nukibooksType, setNukibooksType] = useState('');
  const [nukibooksQuery, setNukibooksQuery] = useState('');
  const [nukibooksItems, setNukibooksItems] = useState<MangaCardItem[]>([]);
  const [nukibooksPagination, setNukibooksPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingNukibooks, setLoadingNukibooks] = useState(false);

  // MangaRaw state
  const [mangarawLoaded, setMangarawLoaded] = useState(false);
  const [mangarawSort, setMangarawSort] = useState('latest');
  const [mangarawGenre, setMangarawGenre] = useState('');
  const [mangarawGenres, setMangarawGenres] = useState<MangarawGenre[]>([]);
  const [mangarawQuery, setMangarawQuery] = useState('');
  const [mangarawItems, setMangarawItems] = useState<MangaCardItem[]>([]);
  const [mangarawPagination, setMangarawPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingMangaraw, setLoadingMangaraw] = useState(false);
  const [mangarawSelectedManga, setMangarawSelectedManga] = useState<MangarawMangaInfo | null>(null);
  const [loadingMangarawManga, setLoadingMangarawManga] = useState(false);
  const [mangarawActiveChapterId, setMangarawActiveChapterId] = useState<number | null>(null);

  // pashalism state
  const [pashalismLoaded, setPashalismLoaded] = useState(false);
  const [pashalismCategory, setPashalismCategory] = useState('');
  const [pashalismQuery, setPashalismQuery] = useState('');
  const [pashalismItems, setPashalismItems] = useState<MangaCardItem[]>([]);
  const [pashalismPagination, setPashalismPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingPashalism, setLoadingPashalism] = useState(false);

  // eropuru state
  const [eropuruLoaded, setEropuruLoaded] = useState(false);
  const [eropuruPath, setEropuruPath] = useState('/');
  const [eropuruTitle, setEropuruTitle] = useState('');
  const [eropuruSort, setEropuruSort] = useState('');
  const [eropuruCollections, setEropuruCollections] = useState<MangaCardItem[]>([]);
  const [eropuruItems, setEropuruItems] = useState<MangaCardItem[]>([]);
  const [eropuruPagination, setEropuruPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingEropuru, setLoadingEropuru] = useState(false);

  // pokakito state
  const [pokakitoLoaded, setPokakitoLoaded] = useState(false);
  const [pokakitoCategory, setPokakitoCategory] = useState('');
  const [pokakitoTag, setPokakitoTag] = useState('');
  const [pokakitoQuery, setPokakitoQuery] = useState('');
  const [pokakitoItems, setPokakitoItems] = useState<PokakitoArticleItem[]>([]);
  const [pokakitoPagination, setPokakitoPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingPokakito, setLoadingPokakito] = useState(false);

  // h-ken.net/txt state
  const [hkenLoaded, setHkenLoaded] = useState(false);
  const [hkenMode, setHkenMode] = useState('new');
  const [hkenQuery, setHkenQuery] = useState('');
  const [hkenItems, setHkenItems] = useState<NovelCardItem[]>([]);
  const [hkenPagination, setHkenPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingHken, setLoadingHken] = useState(false);

  // min-h.com state
  const [minhLoaded, setMinhLoaded] = useState(false);
  const [minhCategory, setMinhCategory] = useState('');
  const [minhQuery, setMinhQuery] = useState('');
  const [minhItems, setMinhItems] = useState<NovelCardItem[]>([]);
  const [minhPagination, setMinhPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingMinh, setLoadingMinh] = useState(false);

  // Eporner state
  const [epornerLoaded, setEpornerLoaded] = useState(false);
  const [epornerOrder, setEpornerOrder] = useState('top-weekly');
  const [epornerQuery, setEpornerQuery] = useState('');
  const [epornerVideos, setEpornerVideos] = useState<VideoCardItem[]>([]);
  const [epornerPagination, setEpornerPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingEporner, setLoadingEporner] = useState(false);

  // xHamster state
  const [xhamsterLoaded, setXhamsterLoaded] = useState(false);
  const [xhamsterCat, setXhamsterCat] = useState('newest');
  const [xhamsterQuery, setXhamsterQuery] = useState('');
  const [xhamsterVideos, setXhamsterVideos] = useState<VideoCardItem[]>([]);
  const [xhamsterPagination, setXhamsterPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingXhamster, setLoadingXhamster] = useState(false);

  // Rule34Video state
  const [rule34videoLoaded, setRule34videoLoaded] = useState(false);
  const [rule34videoSort, setRule34videoSort] = useState('latest');
  const [rule34videoQuery, setRule34videoQuery] = useState('');
  const [rule34videoVideos, setRule34videoVideos] = useState<VideoCardItem[]>([]);
  const [rule34videoPagination, setRule34videoPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingRule34video, setLoadingRule34video] = useState(false);

  // Twidouga state
  const [twidougaLoaded, setTwidougaLoaded] = useState(false);
  const [twidougaPeriod, setTwidougaPeriod] = useState('daily');
  const [twidougaVideos, setTwidougaVideos] = useState<VideoCardItem[]>([]);
  const [twidougaPagination, setTwidougaPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingTwidouga, setLoadingTwidouga] = useState(false);

  // nhentai state
  const [nhentaiLoaded, setNhentaiLoaded] = useState(false);
  const [nhentaiSort, setNhentaiSort] = useState('date');
  const [nhentaiQuery, setNhentaiQuery] = useState('');
  const [nhentaiItems, setNhentaiItems] = useState<MangaCardItem[]>([]);
  const [nhentaiPagination, setNhentaiPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingNhentai, setLoadingNhentai] = useState(false);

  // E-Hentai state
  const [ehentaiLoaded, setEhentaiLoaded] = useState(false);
  const [ehentaiCat, setEhentaiCat] = useState('');
  const [ehentaiQuery, setEhentaiQuery] = useState('');
  const [ehentaiItems, setEhentaiItems] = useState<MangaCardItem[]>([]);
  const [ehentaiPagination, setEhentaiPagination] = useState<PaginationInfo>(EMPTY_PAGINATION);
  const [loadingEhentai, setLoadingEhentai] = useState(false);

  // Shared Base64 gallery reader state
  const [lastGallerySite, setLastGallerySite] = useState<
    'momonga' | 'hitomi' | 'nukibooks' | 'mangaraw' | 'pashalism' | 'eropuru' | 'nhentai' | 'ehentai'
  >('momonga');
  const [activeManga, setActiveManga] = useState<MangaDetail | null>(null);
  const [loadingMangaDetail, setLoadingMangaDetail] = useState(false);

  // Shared Novel reader state
  const [lastNovelSite, setLastNovelSite] = useState<'hken' | 'minh'>('hken');
  const [activeNovel, setActiveNovel] = useState<NovelDetail | null>(null);
  const [loadingNovelDetail, setLoadingNovelDetail] = useState(false);

  // Player state
  const [activeVideo, setActiveVideo] = useState<ExtractedVideoDetail | null>(null);
  const [loadingVideoDetail, setLoadingVideoDetail] = useState(false);
  const [directM3u8Input, setDirectM3u8Input] = useState('');

  // Shared error / Cloudflare block state
  const [cfBlock, setCfBlock] = useState<{ message: string; targetUrl?: string } | null>(null);
  const [errorMessage, setErrorMessage] = useState('');

  const buildHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    if (config.flareSolverrUrl.trim()) {
      headers['x-flaresolverr-url'] = config.flareSolverrUrl.trim();
    }
    if (config.userAgent.trim()) {
      headers['x-custom-ua'] = config.userAgent.trim();
    }
    if (config.cookie.trim()) {
      headers['x-custom-cookie'] = config.cookie.trim();
    }
    return headers;
  }, [authToken, config.cookie, config.flareSolverrUrl, config.userAgent]);

  const buildEdgeWorkerHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (config.flareSolverrUrl.trim()) {
      headers['x-flaresolverr-url'] = config.flareSolverrUrl.trim();
    }
    if (config.userAgent.trim()) {
      headers['x-custom-ua'] = config.userAgent.trim();
    }
    if (config.cookie.trim()) {
      headers['x-custom-cookie'] = config.cookie.trim();
    }
    return headers;
  }, [config.cookie, config.flareSolverrUrl, config.userAgent]);

  useEffect(() => {
    clientCacheRef.current.clear();
  }, [
    config.apiBaseUrl,
    config.cdnBaseUrl,
    config.nukibooksWorkerUrl,
    config.cookie,
    config.flareSolverrUrl,
    config.userAgent,
  ]);

  const downloadManager = useDownloadManager(
    buildHeaders,
    Boolean(authToken),
    config.apiBaseUrl,
    config.cdnBaseUrl,
  );

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = authToken ? 'MIST' : '中学・学習サイト';
    }
  }, [authToken]);

  useEffect(() => {
    if (!authToken) return;
    apiFetch('/api/health', undefined, config.apiBaseUrl)
      .then((r) => r.json())
      .then(
        (data: {
          hasServerFlareSolverr?: boolean;
          cdnBaseUrl?: string;
          nukibooksWorkerUrl?: string;
        }) => {
          setServerHasSolver(Boolean(data.hasServerFlareSolverr));
          const serverCdn =
            typeof data.cdnBaseUrl === 'string' ? data.cdnBaseUrl.trim() : '';
          const serverNukiWorker =
            typeof data.nukibooksWorkerUrl === 'string'
              ? data.nukibooksWorkerUrl.trim()
              : '';
          if (serverCdn || serverNukiWorker) {
            setConfig((prev) => ({
              ...prev,
              cdnBaseUrl: prev.cdnBaseUrl || serverCdn,
              nukibooksWorkerUrl: serverNukiWorker || prev.nukibooksWorkerUrl,
            }));
          }
        },
      )
      .catch(() => {
        // Ignore initial health check failure
      });
  }, [config.apiBaseUrl, authToken]);

  const readApiJson = useCallback(async (res: Response) => {
    if (res.status === 401) {
      setAuthToken('');
      throw new Error('認証セッションが無効になりました。再度ログインしてください。');
    }
    const rawText = await res.text();
    try {
      return JSON.parse(rawText);
    } catch {
      throw new Error(`HTTP ${res.status}: サーバー応答を解析できませんでした`);
    }
  }, []);

  const fetchCachedApiJson = useCallback(
    async (
      pathAndQuery: string,
      refresh = false,
      ttlMs?: number,
    ): Promise<{ ok: boolean; data: any }> => {
      const effectiveTtlMs =
        ttlMs ?? (isGasRuntime(config.apiBaseUrl) ? GAS_CLIENT_CACHE_TTL_MS : CLIENT_CACHE_TTL_MS);
      const useCdn = !isGasRuntime(config.apiBaseUrl);
      const basePath =
        useCdn && !pathAndQuery.includes('cdn=1')
          ? `${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}cdn=1`
          : pathAndQuery;
      const cache = clientCacheRef.current;
      if (!refresh) {
        const hit = cache.get(basePath);
        if (hit && hit.expiresAt > Date.now()) {
          cache.delete(basePath);
          cache.set(basePath, hit);
          return { ok: true, data: hit.data };
        }
        if (hit) cache.delete(basePath);
      }

      const fetchPath = refresh
        ? `${basePath}${basePath.includes('?') ? '&' : '?'}refresh=1`
        : basePath;
      const res = await apiFetch(fetchPath, { headers: buildHeaders() }, config.apiBaseUrl);
      const data = await readApiJson(res);

      if (res.ok && data?.ok) {
        if (cache.has(basePath)) cache.delete(basePath);
        cache.set(basePath, { data, expiresAt: Date.now() + effectiveTtlMs });
        if (cache.size > CLIENT_CACHE_MAX_ENTRIES) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
      }
      return { ok: res.ok, data };
    },
    [config.apiBaseUrl, buildHeaders, readApiJson],
  );

  const fetchCachedNukibooksCfJson = useCallback(
    async (
      subpathAndQuery: string,
      refresh = false,
      ttlMs = CLIENT_CACHE_TTL_MS,
    ): Promise<{ ok: boolean; data: any }> => {
      const workerBase =
        normalizeApiBase(config.nukibooksWorkerUrl) || normalizeApiBase(config.cdnBaseUrl);
      const targetUrl = buildCdnNukibooksUrl(subpathAndQuery, workerBase);
      const cacheKey = `cf:${targetUrl}`;
      const cache = clientCacheRef.current;
      if (!refresh) {
        const hit = cache.get(cacheKey);
        if (hit && hit.expiresAt > Date.now()) {
          cache.delete(cacheKey);
          cache.set(cacheKey, hit);
          return { ok: true, data: hit.data };
        }
        if (hit) cache.delete(cacheKey);
      }

      const fetchUrl = refresh
        ? `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}refresh=1`
        : targetUrl;
      const res = await fetch(fetchUrl, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        headers: buildEdgeWorkerHeaders(),
      });
      const rawText = await res.text();
      let data: any;
      try {
        data = JSON.parse(rawText);
      } catch {
        if (rawText.includes('1101')) {
          throw new Error(
            `HTTP ${res.status}: Cloudflare Worker (${workerBase}) で実行エラー (1101) が発生しました。cloudflare/cdn-worker.js を再デプロイしてください`,
          );
        }
        throw new Error(`HTTP ${res.status}: Cloudflare Worker 応答を解析できませんでした`);
      }

      if (res.ok && data?.ok) {
        if (cache.has(cacheKey)) cache.delete(cacheKey);
        cache.set(cacheKey, { data, expiresAt: Date.now() + ttlMs });
        if (cache.size > CLIENT_CACHE_MAX_ENTRIES) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
      }
      return { ok: res.ok, data };
    },
    [config.nukibooksWorkerUrl, config.cdnBaseUrl, buildEdgeWorkerHeaders],
  );

  const handleConfirmAge = () => {
    setAgeVerified(true);
    try {
      window.sessionStorage.setItem(AGE_STORAGE_KEY, 'true');
    } catch {
      // Ignore storage error
    }
  };

  const handleAcceptTerms = () => {
    setTermsAccepted(true);
    try {
      window.sessionStorage.setItem(TERMS_STORAGE_KEY, 'true');
    } catch {
      // Ignore storage error
    }
  };

  const handleDeclineTerms = () => {
    setAgeVerified(false);
    setTermsAccepted(false);
    try {
      window.sessionStorage.removeItem(AGE_STORAGE_KEY);
      window.sessionStorage.removeItem(TERMS_STORAGE_KEY);
    } catch {
      // Ignore storage error
    }
  };

  // --- Site Loaders ---

  const loadMissav = useCallback(
    async (opts: {
      mode?: 'genres' | 'genre' | 'search';
      genre?: GenreItem | null;
      q?: string;
      page?: number;
      sort?: string;
      refresh?: boolean;
    }) => {
      const mode = opts.mode ?? 'genres';
      const page = opts.page ?? (mode === 'genres' ? 2 : 1);
      const sort = opts.sort ?? missavSort;
      const q = (opts.q ?? '').trim();

      setMissavLoaded(true);
      setMissavSort(sort);
      setMissavQuery(mode === 'search' ? q : '');
      setMissavSelectedGenre(mode === 'genre' ? opts.genre ?? null : null);
      setLoadingMissav(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ mode, page: String(page) });
        if (mode === 'genre' && opts.genre?.slug) params.set('slug', opts.genre.slug);
        if (mode === 'search' && q) params.set('q', q);
        if (sort) params.set('sort', sort);

        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/missav/browse?${params.toString()}`,
          Boolean(opts.refresh),
        );

        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'MissAV の取得に失敗しました');
          }
          return;
        }

        if (Array.isArray(data.genres) && data.genres.length > 0) {
          setMissavGenres(data.genres);
        }
        setMissavVideos(data.videos ?? []);
        setMissavPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'MissAV の通信に失敗しました');
      } finally {
        setLoadingMissav(false);
      }
    },
    [fetchCachedApiJson, missavSort],
  );

  const loadNjavGenres = useCallback(
    async (refresh = false) => {
      setNjavLoaded(true);
      setLoadingNjavGenres(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const { ok, data } = await fetchCachedApiJson(
          '/api/genres?site=njavtv',
          refresh,
          10 * 60 * 1000,
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'ジャンル一覧の取得に失敗しました');
          }
          return;
        }
        setNjavGenres(data.genres ?? []);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'サーバーとの通信に失敗しました');
      } finally {
        setLoadingNjavGenres(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadNjavGenreVideos = useCallback(
    async (genre: GenreItem, page = 1, sort = njavSort, refresh = false) => {
      setNjavSelectedGenre(genre);
      setNjavQuery('');
      setNjavSort(sort);
      setLoadingNjavVideos(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ site: 'njavtv' });
        if (page > 1) params.set('page', String(page));
        if (sort) params.set('sort', sort);
        const { ok, data } = await fetchCachedApiJson(
          `/api/genres/${encodeURIComponent(genre.slug)}?${params.toString()}`,
          refresh,
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || '動画一覧の取得に失敗しました');
          }
          return;
        }
        setNjavVideos(data.videos ?? []);
        setNjavPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '動画一覧の通信に失敗しました');
      } finally {
        setLoadingNjavVideos(false);
      }
    },
    [fetchCachedApiJson, njavSort],
  );

  const searchNjav = useCallback(
    async (query: string, page = 1, sort = njavSort, refresh = false) => {
      const trimmed = query.trim();
      if (!trimmed) {
        setNjavQuery('');
        setNjavSelectedGenre(null);
        setNjavVideos([]);
        return;
      }

      setNjavSelectedGenre(null);
      setNjavQuery(trimmed);
      setNjavSort(sort);
      setLoadingNjavVideos(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ q: trimmed, site: 'njavtv' });
        if (page > 1) params.set('page', String(page));
        if (sort) params.set('sort', sort);

        const { ok, data } = await fetchCachedApiJson(
          `/api/search?${params.toString()}`,
          refresh,
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || '検索に失敗しました');
          }
          return;
        }
        setNjavVideos(data.videos ?? []);
        setNjavPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '検索リクエストの通信に失敗しました');
      } finally {
        setLoadingNjavVideos(false);
      }
    },
    [fetchCachedApiJson, njavSort],
  );

  const loadXvideos = useCallback(
    async (opts: { q?: string; page?: number; refresh?: boolean }) => {
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setXvideosLoaded(true);
      setXvideosQuery(q);
      setLoadingXvideos(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/xvideos/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'XVideos の取得に失敗しました');
          }
          return;
        }
        setXvideosVideos(data.videos ?? []);
        setXvideosPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'XVideos の通信に失敗しました');
      } finally {
        setLoadingXvideos(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadJable = useCallback(
    async (opts: { q?: string; page?: number; refresh?: boolean }) => {
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setJableLoaded(true);
      setJableQuery(q);
      setLoadingJable(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/jable/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'Jable.tv の取得に失敗しました');
          }
          return;
        }
        setJableVideos(data.videos ?? []);
        setJablePagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Jable.tv の通信に失敗しました');
      } finally {
        setLoadingJable(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadXszav = useCallback(
    async (opts: { q?: string; page?: number; refresh?: boolean }) => {
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setXszavLoaded(true);
      setXszavQuery(q);
      setLoadingXszav(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/xszav/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'XSZ-AV の取得に失敗しました');
          }
          return;
        }
        setXszavVideos(data.videos ?? []);
        setXszavPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'XSZ-AV の通信に失敗しました');
      } finally {
        setLoadingXszav(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadTwrank = useCallback(
    async (period = 'daily', page = 1, refresh = false) => {
      setTwrankLoaded(true);
      setTwrankPeriod(period);
      setLoadingTwrank(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ period, page: String(page) });
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/twrank/list?${params.toString()}`,
          refresh,
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'Twrank の取得に失敗しました');
          }
          return;
        }
        setTwrankVideos(data.videos ?? []);
        setTwrankPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Twrank の通信に失敗しました');
      } finally {
        setLoadingTwrank(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadStripchat = useCallback(
    async (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => {
      const category = opts.category ?? stripchatCategory;
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setStripchatLoaded(true);
      setStripchatCategory(category);
      setStripchatQuery(q);
      setLoadingStripchat(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ category, page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/stripchat/list?${params.toString()}`,
          Boolean(opts.refresh),
          90 * 1000,
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'Stripchat の取得に失敗しました');
          }
          return;
        }
        setStripchatVideos(data.videos ?? []);
        setStripchatPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Stripchat の通信に失敗しました');
      } finally {
        setLoadingStripchat(false);
      }
    },
    [fetchCachedApiJson, stripchatCategory],
  );

  const loadPornhub = useCallback(
    async (opts: { q?: string; sort?: string; page?: number; refresh?: boolean }) => {
      const q = (opts.q ?? '').trim();
      const sort = opts.sort ?? '';
      const page = opts.page ?? 1;
      setPornhubLoaded(true);
      setPornhubQuery(q);
      setPornhubSort(sort);
      setLoadingPornhub(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (q) params.set('q', q);
        if (sort) params.set('sort', sort);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/pornhub/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'Pornhub の取得に失敗しました');
          }
          return;
        }
        setPornhubVideos(data.videos ?? []);
        setPornhubPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Pornhub の通信に失敗しました');
      } finally {
        setLoadingPornhub(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadMomonga = useCallback(
    async (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => {
      const category = opts.category ?? 'latest';
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setMomongaLoaded(true);
      setMomongaCategory(category);
      setMomongaQuery(q);
      setLoadingMomonga(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ category, page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/momon-ga/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'momon-ga の取得に失敗しました');
          }
          return;
        }
        setMomongaItems(data.items ?? []);
        setMomongaPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'momon-ga の通信に失敗しました');
      } finally {
        setLoadingMomonga(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadHitomi = useCallback(
    async (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => {
      const category = opts.category ?? 'index';
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setHitomiLoaded(true);
      setHitomiCategory(category);
      setHitomiQuery(q);
      setLoadingHitomi(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ category, page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/hitomi/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'Hitomi.la の取得に失敗しました');
          }
          return;
        }
        setHitomiItems(data.items ?? []);
        setHitomiPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Hitomi.la の通信に失敗しました');
      } finally {
        setLoadingHitomi(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadNukibooks = useCallback(
    async (opts: {
      category?: string;
      type?: string;
      q?: string;
      page?: number;
      refresh?: boolean;
    }) => {
      const category = opts.category ?? '';
      const type = opts.type ?? '';
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setNukibooksLoaded(true);
      setNukibooksCategory(category);
      setNukibooksType(type);
      setNukibooksQuery(q);
      setLoadingNukibooks(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (category) params.set('category', category);
        if (type) params.set('type', type);
        if (q) params.set('q', q);
        const useCfEdgeNukibooks = Boolean(
          normalizeApiBase(config.nukibooksWorkerUrl) || normalizeApiBase(config.cdnBaseUrl),
        );
        let responsePair: { ok: boolean; data: any };
        if (useCfEdgeNukibooks) {
          try {
            responsePair = await fetchCachedNukibooksCfJson(
              `/list?${params.toString()}`,
              Boolean(opts.refresh),
            );
            if (!responsePair.ok || !responsePair.data?.ok) {
              responsePair = await fetchCachedApiJson(
                `/api/sites/nukibooks/list?${params.toString()}`,
                Boolean(opts.refresh),
              );
            }
          } catch {
            responsePair = await fetchCachedApiJson(
              `/api/sites/nukibooks/list?${params.toString()}`,
              Boolean(opts.refresh),
            );
          }
        } else {
          responsePair = await fetchCachedApiJson(
            `/api/sites/nukibooks/list?${params.toString()}`,
            Boolean(opts.refresh),
          );
        }
        const { ok, data } = responsePair;
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'NukiBooks の取得に失敗しました');
          }
          return;
        }
        setNukibooksItems(data.items ?? []);
        setNukibooksPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'NukiBooks の通信に失敗しました');
      } finally {
        setLoadingNukibooks(false);
      }
    },
    [
      config.apiBaseUrl,
      config.cdnBaseUrl,
      config.nukibooksWorkerUrl,
      fetchCachedApiJson,
      fetchCachedNukibooksCfJson,
    ],
  );

  const loadMangaraw = useCallback(
    async (opts: {
      sort?: string;
      genre?: string;
      q?: string;
      page?: number;
      refresh?: boolean;
    }) => {
      const sort = opts.sort ?? 'latest';
      const genre = opts.genre ?? '';
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setMangarawLoaded(true);
      setMangarawSort(sort);
      setMangarawGenre(genre);
      setMangarawQuery(q);
      setMangarawSelectedManga(null);
      setLoadingMangaraw(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ sort, page: String(page) });
        if (genre) params.set('genre', genre);
        if (q) params.set('q', q);
        if (mangarawGenres.length === 0) params.set('includeGenres', '1');
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/mangaraw/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          setErrorMessage(data.error || 'MangaRaw の取得に失敗しました');
          return;
        }
        if (Array.isArray(data.genres) && data.genres.length > 0) {
          setMangarawGenres(data.genres as MangarawGenre[]);
        }
        setMangarawItems(data.items ?? []);
        setMangarawPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'MangaRaw の通信に失敗しました');
      } finally {
        setLoadingMangaraw(false);
      }
    },
    [fetchCachedApiJson, mangarawGenres.length],
  );

  const selectMangarawManga = useCallback(
    async (mangaId: string) => {
      setLoadingMangarawManga(true);
      setCfBlock(null);
      setErrorMessage('');
      try {
        const params = new URLSearchParams({ id: mangaId });
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/mangaraw/manga?${params.toString()}`,
          false,
          10 * 60 * 1000,
        );
        if (!ok || !data.ok) {
          setErrorMessage(data.error || 'MangaRaw 作品詳細の取得に失敗しました');
          return;
        }
        setMangarawSelectedManga(data.manga as MangarawMangaInfo);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'MangaRaw 作品通信に失敗しました');
      } finally {
        setLoadingMangarawManga(false);
      }
    },
    [fetchCachedApiJson],
  );

  const openMangarawChapter = useCallback(
    async (chapterId: number) => {
      setLastGallerySite('mangaraw');
      setMangarawActiveChapterId(chapterId);
      setLoadingMangaDetail(true);
      setCfBlock(null);
      setErrorMessage('');
      setActiveTab('manga');

      try {
        const params = new URLSearchParams({ id: String(chapterId) });
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/mangaraw/detail?${params.toString()}`,
          false,
          15 * 60 * 1000,
        );
        if (!ok || !data.ok) {
          setErrorMessage(data.error || 'MangaRaw チャプター画像の取得に失敗しました');
          return;
        }
        setActiveManga(data.manga as MangaDetail);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'MangaRaw チャプター通信に失敗しました');
      } finally {
        setLoadingMangaDetail(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadPashalism = useCallback(
    async (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => {
      const category = opts.category ?? '';
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setPashalismLoaded(true);
      setPashalismCategory(category);
      setPashalismQuery(q);
      setLoadingPashalism(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (category) params.set('category', category);
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/pashalism/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'ぱしゃりずむの取得に失敗しました');
          }
          return;
        }
        setPashalismItems(data.items ?? []);
        setPashalismPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'ぱしゃりずむの通信に失敗しました',
        );
      } finally {
        setLoadingPashalism(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadEropuru = useCallback(
    async (opts: { path?: string; p?: number; s?: string; refresh?: boolean }) => {
      const path = opts.path ?? '/';
      const p = opts.p ?? 1;
      const s = opts.s ?? '';
      setEropuruLoaded(true);
      setEropuruPath(path);
      setEropuruSort(s);
      setLoadingEropuru(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ path, p: String(p) });
        if (s) params.set('s', s);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/eropuru/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'エロプルの取得に失敗しました');
          }
          return;
        }
        setEropuruTitle(data.pageTitle ?? '');
        setEropuruCollections(data.collections ?? []);
        setEropuruItems(data.items ?? []);
        setEropuruPagination(
          data.pagination ?? { currentPage: p, hasNext: false, hasPrev: p > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'エロプルの通信に失敗しました');
      } finally {
        setLoadingEropuru(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadHken = useCallback(
    async (opts: { mode?: string; q?: string; page?: number; refresh?: boolean }) => {
      const mode = opts.mode ?? 'new';
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setHkenLoaded(true);
      setHkenMode(mode);
      setHkenQuery(q);
      setLoadingHken(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ mode, page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/hken/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          setErrorMessage(data.error || 'エチケンの取得に失敗しました');
          return;
        }
        setHkenItems(data.items ?? []);
        setHkenPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'エチケンの通信に失敗しました');
      } finally {
        setLoadingHken(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadMinh = useCallback(
    async (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => {
      const category = opts.category ?? '';
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setMinhLoaded(true);
      setMinhCategory(category);
      setMinhQuery(q);
      setLoadingMinh(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (category) params.set('category', category);
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/minh/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'min-h.com の取得に失敗しました');
          }
          return;
        }
        setMinhItems(data.items ?? []);
        setMinhPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'min-h.com の通信に失敗しました');
      } finally {
        setLoadingMinh(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadPokakito = useCallback(
    async (opts: {
      category?: string;
      tag?: string;
      q?: string;
      page?: number;
      refresh?: boolean;
    }) => {
      const category = opts.category ?? '';
      const tag = (opts.tag ?? '').trim();
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setPokakitoLoaded(true);
      setPokakitoCategory(category);
      setPokakitoTag(tag);
      setPokakitoQuery(q);
      setLoadingPokakito(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (category) params.set('category', category);
        if (tag) params.set('tag', tag);
        if (q) params.set('q', q);
        if (opts.refresh) params.set('refresh', '1');
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/pokakito/list?${params.toString()}`,
          Boolean(opts.refresh),
          5 * 60 * 1000,
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'ポッカキットの取得に失敗しました');
          }
          return;
        }
        setPokakitoItems(data.items ?? []);
        setPokakitoPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'ポッカキットの通信に失敗しました');
      } finally {
        setLoadingPokakito(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadEporner = useCallback(
    async (opts: { order?: string; q?: string; page?: number; refresh?: boolean }) => {
      const order = opts.order ?? epornerOrder;
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setEpornerLoaded(true);
      setEpornerOrder(order);
      setEpornerQuery(q);
      setLoadingEporner(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ order, page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/eporner/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          setErrorMessage(data.error || 'Eporner の取得に失敗しました');
          return;
        }
        setEpornerVideos(data.videos ?? []);
        setEpornerPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Eporner の通信に失敗しました');
      } finally {
        setLoadingEporner(false);
      }
    },
    [epornerOrder, fetchCachedApiJson],
  );

  const loadXhamster = useCallback(
    async (opts: { cat?: string; q?: string; page?: number; refresh?: boolean }) => {
      const cat = opts.cat ?? xhamsterCat;
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setXhamsterLoaded(true);
      setXhamsterCat(cat);
      setXhamsterQuery(q);
      setLoadingXhamster(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ cat, page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/xhamster/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'xHamster の取得に失敗しました');
          }
          return;
        }
        setXhamsterVideos(data.videos ?? []);
        setXhamsterPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'xHamster の通信に失敗しました');
      } finally {
        setLoadingXhamster(false);
      }
    },
    [fetchCachedApiJson, xhamsterCat],
  );

  const loadRule34Video = useCallback(
    async (opts: { sort?: string; q?: string; page?: number; refresh?: boolean }) => {
      const sort = opts.sort ?? rule34videoSort;
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setRule34videoLoaded(true);
      setRule34videoSort(sort);
      setRule34videoQuery(q);
      setLoadingRule34video(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ sort, page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/rule34video/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          if (data.cloudflareBlocked) {
            setCfBlock({ message: data.error, targetUrl: data.targetUrl });
          } else {
            setErrorMessage(data.error || 'Rule34Video の取得に失敗しました');
          }
          return;
        }
        setRule34videoVideos(data.videos ?? []);
        setRule34videoPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Rule34Video の通信に失敗しました');
      } finally {
        setLoadingRule34video(false);
      }
    },
    [fetchCachedApiJson, rule34videoSort],
  );

  const loadTwidouga = useCallback(
    async (period = 'daily', refresh = false) => {
      setTwidougaLoaded(true);
      setTwidougaPeriod(period);
      setLoadingTwidouga(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ period });
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/twidouga/list?${params.toString()}`,
          refresh,
        );
        if (!ok || !data.ok) {
          setErrorMessage(data.error || 'Twidouga の取得に失敗しました');
          return;
        }
        setTwidougaVideos(data.videos ?? []);
        setTwidougaPagination(
          data.pagination ?? { currentPage: 1, hasNext: false, hasPrev: false },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Twidouga の通信に失敗しました');
      } finally {
        setLoadingTwidouga(false);
      }
    },
    [fetchCachedApiJson],
  );

  const loadNhentai = useCallback(
    async (opts: { sort?: string; q?: string; page?: number; refresh?: boolean }) => {
      const sort = opts.sort ?? nhentaiSort;
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setNhentaiLoaded(true);
      setNhentaiSort(sort);
      setNhentaiQuery(q);
      setLoadingNhentai(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ sort, page: String(page) });
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/nhentai/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          setErrorMessage(data.error || 'nhentai の取得に失敗しました');
          return;
        }
        setNhentaiItems(data.items ?? []);
        setNhentaiPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'nhentai の通信に失敗しました');
      } finally {
        setLoadingNhentai(false);
      }
    },
    [fetchCachedApiJson, nhentaiSort],
  );

  const loadEhentai = useCallback(
    async (opts: { cat?: string; q?: string; page?: number; refresh?: boolean }) => {
      const cat = opts.cat ?? ehentaiCat;
      const q = (opts.q ?? '').trim();
      const page = opts.page ?? 1;
      setEhentaiLoaded(true);
      setEhentaiCat(cat);
      setEhentaiQuery(q);
      setLoadingEhentai(true);
      setCfBlock(null);
      setErrorMessage('');

      try {
        const params = new URLSearchParams({ page: String(page) });
        if (cat) params.set('cat', cat);
        if (q) params.set('q', q);
        const { ok, data } = await fetchCachedApiJson(
          `/api/sites/ehentai/list?${params.toString()}`,
          Boolean(opts.refresh),
        );
        if (!ok || !data.ok) {
          setErrorMessage(data.error || 'E-Hentai の取得に失敗しました');
          return;
        }
        setEhentaiItems(data.items ?? []);
        setEhentaiPagination(
          data.pagination ?? { currentPage: page, hasNext: false, hasPrev: page > 1 },
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'E-Hentai の通信に失敗しました');
      } finally {
        setLoadingEhentai(false);
      }
    },
    [ehentaiCat, fetchCachedApiJson],
  );

  const ensureSiteLoaded = useCallback(
    (site: SiteId, forceReload = false) => {
      if (site === 'missav' && (!missavLoaded || forceReload)) {
        void loadMissav({
          mode: missavQuery ? 'search' : missavSelectedGenre ? 'genre' : 'genres',
          genre: missavSelectedGenre,
          q: missavQuery,
          page: missavPagination.currentPage || (missavQuery ? 1 : 2),
          sort: missavSort,
          refresh: forceReload,
        });
      } else if (site === 'xvideos' && (!xvideosLoaded || forceReload)) {
        void loadXvideos({ q: xvideosQuery, page: xvideosPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'jable' && (!jableLoaded || forceReload)) {
        void loadJable({ q: jableQuery, page: jablePagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'xszav' && (!xszavLoaded || forceReload)) {
        void loadXszav({ q: xszavQuery, page: xszavPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'eporner' && (!epornerLoaded || forceReload)) {
        void loadEporner({ order: epornerOrder, q: epornerQuery, page: epornerPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'xhamster' && (!xhamsterLoaded || forceReload)) {
        void loadXhamster({ cat: xhamsterCat, q: xhamsterQuery, page: xhamsterPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'rule34video' && (!rule34videoLoaded || forceReload)) {
        void loadRule34Video({ sort: rule34videoSort, q: rule34videoQuery, page: rule34videoPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'twrank' && (!twrankLoaded || forceReload)) {
        void loadTwrank(twrankPeriod, twrankPagination.currentPage || 1, forceReload);
      } else if (site === 'twidouga' && (!twidougaLoaded || forceReload)) {
        void loadTwidouga(twidougaPeriod, forceReload);
      } else if (site === 'stripchat' && (!stripchatLoaded || forceReload)) {
        void loadStripchat({
          category: stripchatCategory,
          q: stripchatQuery,
          page: stripchatPagination.currentPage || 1,
          refresh: forceReload,
        });
      } else if (site === 'pornhub' && (!pornhubLoaded || forceReload)) {
        void loadPornhub({ q: pornhubQuery, sort: pornhubSort, page: pornhubPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'momonga' && (!momongaLoaded || forceReload)) {
        void loadMomonga({ category: momongaCategory, q: momongaQuery, page: momongaPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'hitomi' && (!hitomiLoaded || forceReload)) {
        void loadHitomi({ category: hitomiCategory, q: hitomiQuery, page: hitomiPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'nhentai' && (!nhentaiLoaded || forceReload)) {
        void loadNhentai({ sort: nhentaiSort, q: nhentaiQuery, page: nhentaiPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'ehentai' && (!ehentaiLoaded || forceReload)) {
        void loadEhentai({ cat: ehentaiCat, q: ehentaiQuery, page: ehentaiPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'nukibooks' && (!nukibooksLoaded || forceReload)) {
        void loadNukibooks({
          category: nukibooksCategory,
          type: nukibooksType,
          q: nukibooksQuery,
          page: nukibooksPagination.currentPage || 1,
          refresh: forceReload,
        });
      } else if (site === 'mangaraw' && (!mangarawLoaded || forceReload)) {
        void loadMangaraw({
          sort: mangarawSort,
          genre: mangarawGenre,
          q: mangarawQuery,
          page: mangarawPagination.currentPage || 1,
          refresh: forceReload,
        });
      } else if (site === 'pashalism' && (!pashalismLoaded || forceReload)) {
        void loadPashalism({ category: pashalismCategory, q: pashalismQuery, page: pashalismPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'eropuru' && (!eropuruLoaded || forceReload)) {
        void loadEropuru({ path: eropuruPath, p: eropuruPagination.currentPage || 1, s: eropuruSort, refresh: forceReload });
      } else if (site === 'hken' && (!hkenLoaded || forceReload)) {
        void loadHken({ mode: hkenMode, q: hkenQuery, page: hkenPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'minh' && (!minhLoaded || forceReload)) {
        void loadMinh({ category: minhCategory, q: minhQuery, page: minhPagination.currentPage || 1, refresh: forceReload });
      } else if (site === 'pokakito' && (!pokakitoLoaded || forceReload)) {
        void loadPokakito({
          category: pokakitoCategory,
          tag: pokakitoTag,
          q: pokakitoQuery,
          page: pokakitoPagination.currentPage || 1,
          refresh: forceReload,
        });
      } else if (site === 'njavtv' && (!njavLoaded || forceReload)) {
        if (forceReload && njavQuery) {
          void searchNjav(njavQuery, njavPagination.currentPage || 1, njavSort, true);
        } else if (forceReload && njavSelectedGenre) {
          void loadNjavGenreVideos(njavSelectedGenre, njavPagination.currentPage || 1, njavSort, true);
        } else {
          void loadNjavGenres(forceReload);
        }
      }
    },
    [
      missavLoaded,
      missavQuery,
      missavSelectedGenre,
      missavPagination.currentPage,
      missavSort,
      xvideosLoaded,
      xvideosQuery,
      xvideosPagination.currentPage,
      jableLoaded,
      jableQuery,
      jablePagination.currentPage,
      xszavLoaded,
      xszavQuery,
      xszavPagination.currentPage,
      epornerLoaded,
      epornerOrder,
      epornerQuery,
      epornerPagination.currentPage,
      xhamsterLoaded,
      xhamsterCat,
      xhamsterQuery,
      xhamsterPagination.currentPage,
      rule34videoLoaded,
      rule34videoSort,
      rule34videoQuery,
      rule34videoPagination.currentPage,
      twrankLoaded,
      twrankPeriod,
      twrankPagination.currentPage,
      twidougaLoaded,
      twidougaPeriod,
      stripchatLoaded,
      stripchatCategory,
      stripchatQuery,
      stripchatPagination.currentPage,
      pornhubLoaded,
      pornhubQuery,
      pornhubSort,
      pornhubPagination.currentPage,
      momongaLoaded,
      momongaCategory,
      momongaQuery,
      momongaPagination.currentPage,
      hitomiLoaded,
      hitomiCategory,
      hitomiQuery,
      hitomiPagination.currentPage,
      nhentaiLoaded,
      nhentaiSort,
      nhentaiQuery,
      nhentaiPagination.currentPage,
      ehentaiLoaded,
      ehentaiCat,
      ehentaiQuery,
      ehentaiPagination.currentPage,
      nukibooksLoaded,
      nukibooksCategory,
      nukibooksType,
      nukibooksQuery,
      nukibooksPagination.currentPage,
      mangarawLoaded,
      mangarawSort,
      mangarawGenre,
      mangarawQuery,
      mangarawPagination.currentPage,
      pashalismLoaded,
      pashalismCategory,
      pashalismQuery,
      pashalismPagination.currentPage,
      eropuruLoaded,
      eropuruPath,
      eropuruPagination.currentPage,
      eropuruSort,
      hkenLoaded,
      hkenMode,
      hkenQuery,
      hkenPagination.currentPage,
      minhLoaded,
      minhCategory,
      minhQuery,
      minhPagination.currentPage,
      pokakitoLoaded,
      pokakitoCategory,
      pokakitoTag,
      pokakitoQuery,
      pokakitoPagination.currentPage,
      njavLoaded,
      njavQuery,
      njavSelectedGenre,
      njavPagination.currentPage,
      njavSort,
      loadMissav,
      loadXvideos,
      loadJable,
      loadXszav,
      loadEporner,
      loadXhamster,
      loadRule34Video,
      loadTwrank,
      loadTwidouga,
      loadStripchat,
      loadPornhub,
      loadMomonga,
      loadHitomi,
      loadNhentai,
      loadEhentai,
      loadNukibooks,
      loadMangaraw,
      loadPashalism,
      loadEropuru,
      loadHken,
      loadMinh,
      loadPokakito,
      loadNjavGenres,
      searchNjav,
      loadNjavGenreVideos,
    ],
  );

  const handleSelectSite = (site: SiteId) => {
    const enteringBrowse = activeTab !== 'browse';
    setActiveSite(site);
    setActiveTab('browse');
    setErrorMessage('');
    setCfBlock(null);
    ensureSiteLoaded(site);
    if (enteringBrowse && typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  };

  // --- Video, Gallery & Novel Openers ---

  const openVideoForPlayback = async (site: SiteId, video: VideoCardItem) => {
    setLoadingVideoDetail(true);
    setCfBlock(null);
    setErrorMessage('');
    setActiveTab('player');

    try {
      const params = new URLSearchParams({ site });
      if (video.url && video.url.startsWith('https://')) {
        params.set('url', video.url);
      }
      if (video.slug) {
        params.set('slug', video.slug);
      }
      const { ok, data } = await fetchCachedApiJson(
        `/api/video?${params.toString()}`,
        false,
        3 * 60 * 1000,
      );

      if (!ok || !data.ok) {
        if (data.cloudflareBlocked) {
          setCfBlock({ message: data.error, targetUrl: data.targetUrl });
        } else {
          setErrorMessage(data.error || 'ストリームの抽出に失敗しました');
        }
        return;
      }

      const detail = data.video as ExtractedVideoDetail;
      if (!detail.poster && video.thumbnail) {
        detail.poster = video.thumbnail;
      }
      setActiveVideo(detail);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '動画ページの解析通信に失敗しました');
    } finally {
      setLoadingVideoDetail(false);
    }
  };

  const openGallery = async (
    site: 'momonga' | 'hitomi' | 'nukibooks' | 'pashalism' | 'eropuru' | 'nhentai' | 'ehentai',
    item: MangaCardItem,
  ) => {
    setLastGallerySite(site);
    setLoadingMangaDetail(true);
    setCfBlock(null);
    setErrorMessage('');
    setActiveTab('manga');

    const routeSite = site === 'momonga' ? 'momon-ga' : site;
    try {
      const params = new URLSearchParams({ url: item.url });
      if (item.id) params.set('id', item.id);
      const useCfEdgeNukibooks =
        site === 'nukibooks' &&
        Boolean(normalizeApiBase(config.nukibooksWorkerUrl) || normalizeApiBase(config.cdnBaseUrl));
      let responsePair: { ok: boolean; data: any };
      if (useCfEdgeNukibooks) {
        try {
          responsePair = await fetchCachedNukibooksCfJson(
            `/detail?${params.toString()}`,
            false,
            15 * 60 * 1000,
          );
          if (!responsePair.ok || !responsePair.data?.ok) {
            responsePair = await fetchCachedApiJson(
              `/api/sites/${routeSite}/detail?${params.toString()}`,
              false,
              15 * 60 * 1000,
            );
          }
        } catch {
          responsePair = await fetchCachedApiJson(
            `/api/sites/${routeSite}/detail?${params.toString()}`,
            false,
            15 * 60 * 1000,
          );
        }
      } else {
        responsePair = await fetchCachedApiJson(
          `/api/sites/${routeSite}/detail?${params.toString()}`,
          false,
          15 * 60 * 1000,
        );
      }
      const { ok, data } = responsePair;

      if (!ok || !data.ok) {
        if (data.cloudflareBlocked) {
          setCfBlock({ message: data.error, targetUrl: data.targetUrl });
        } else {
          setErrorMessage(data.error || '画像の読み込みに失敗しました');
        }
        return;
      }

      setActiveManga(data.manga as MangaDetail);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'ギャラリーページの解析通信に失敗しました');
    } finally {
      setLoadingMangaDetail(false);
    }
  };

  const openNovel = async (site: 'hken' | 'minh', item: NovelCardItem) => {
    setLastNovelSite(site);
    setLoadingNovelDetail(true);
    setCfBlock(null);
    setErrorMessage('');
    setActiveTab('novel');

    try {
      const params = new URLSearchParams({ url: item.url });
      if (item.id) params.set('id', item.id);
      const { ok, data } = await fetchCachedApiJson(
        `/api/sites/${site}/detail?${params.toString()}`,
        false,
        15 * 60 * 1000,
      );

      if (!ok || !data.ok) {
        if (data.cloudflareBlocked) {
          setCfBlock({ message: data.error, targetUrl: data.targetUrl });
        } else {
          setErrorMessage(data.error || '小説ページの読み込みに失敗しました');
        }
        return;
      }

      setActiveNovel(data.novel as NovelDetail);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '小説ページの解析通信に失敗しました');
    } finally {
      setLoadingNovelDetail(false);
    }
  };

  const enqueueVideoCardDownload = (site: SiteId, video: VideoCardItem) => {
    const sourceSite: SourceSite | undefined =
      video.site ?? (site === 'missav' || site === 'njavtv' ? site : undefined);

    downloadManager.enqueueDownload({
      title: video.title,
      code: video.code,
      slug: video.slug,
      site: sourceSite,
      pageUrl: video.url || undefined,
      thumbnail: video.thumbnail,
      qualityLabel:
        site === 'twrank' || site === 'twidouga' || site === 'xvideos' || site === 'rule34video'
          ? 'HTML5 MP4'
          : '最高画質',
      filenameBase: video.code || video.slug,
    });
  };

  const handlePlayHistoryItem = (item: DownloadHistoryItem) => {
    if (item.m3u8Url) {
      setErrorMessage('');
      const isMp4 = /\.mp4(\?|$)/i.test(item.m3u8Url);
      setActiveVideo({
        slug: item.slug || 'history-hls',
        code: item.code || (isMp4 ? 'MP4' : 'HLS'),
        title: item.title || item.filename,
        poster: '',
        duration: '',
        releaseDate: '',
        actresses: [],
        genres: [],
        maker: '',
        description: '',
        sourceUrl: item.pageUrl || item.m3u8Url,
        site: item.site,
        streams: [
          {
            label: item.qualityLabel || (isMp4 ? 'Direct MP4' : 'HLS (.m3u8)'),
            quality: item.qualityLabel || 'auto',
            url: item.m3u8Url,
            type: isMp4 ? 'mp4' : 'hls',
            sourceType: 'direct',
          },
        ],
      });
      setActiveTab('player');
      return;
    }

    if (item.slug || item.pageUrl) {
      let siteGuess: SiteId = item.site ?? 'njavtv';
      let urlGuess =
        item.pageUrl ||
        `https://${siteGuess === 'missav' ? 'missav.ws' : 'njavtv.com'}/ja/${item.slug}`;
      if (item.pageUrl?.includes('twrank.net') || item.code.startsWith('TW-')) {
        siteGuess = 'twrank';
        urlGuess = item.pageUrl || `https://twrank.net/videos/${encodeURIComponent(item.slug || '')}`;
      } else if (item.pageUrl?.includes('pornhub.com') || item.code.startsWith('PH-')) {
        siteGuess = 'pornhub';
        urlGuess =
          item.pageUrl ||
          `https://jp.pornhub.com/view_video.php?viewkey=${encodeURIComponent(item.slug || '')}`;
      } else if (item.pageUrl?.includes('xvideos.com') || item.code.startsWith('XV-')) {
        siteGuess = 'xvideos';
        urlGuess =
          item.pageUrl ||
          `https://www.xvideos.com/video.${encodeURIComponent(item.slug || '')}/video`;
      } else if (item.pageUrl?.includes('jable.tv')) {
        siteGuess = 'jable';
        urlGuess =
          item.pageUrl || `https://jable.tv/videos/${encodeURIComponent(item.slug || '')}/`;
      } else if (item.pageUrl?.includes('xsz-av.com')) {
        siteGuess = 'xszav';
        urlGuess = item.pageUrl || '';
      } else if (item.pageUrl?.includes('stripchat.')) {
        siteGuess = 'stripchat';
        urlGuess = item.pageUrl || `https://stripchat.com/${encodeURIComponent(item.slug || '')}`;
      } else if (item.pageUrl?.includes('eporner.com')) {
        siteGuess = 'eporner';
        urlGuess = item.pageUrl || '';
      } else if (item.pageUrl?.includes('xhamster.com')) {
        siteGuess = 'xhamster';
        urlGuess = item.pageUrl || '';
      } else if (item.pageUrl?.includes('rule34video.com')) {
        siteGuess = 'rule34video';
        urlGuess = item.pageUrl || '';
      } else if (item.code === 'TWIDOUGA') {
        siteGuess = 'twidouga';
        urlGuess = item.pageUrl || '';
      }
      void openVideoForPlayback(siteGuess, {
        slug: item.slug || 'video',
        code: item.code,
        title: item.title,
        thumbnail: '',
        duration: '',
        url: urlGuess,
        site: item.site,
      });
    }
  };

  const handleDirectM3u8Play = (e: FormEvent) => {
    e.preventDefault();
    const url = directM3u8Input.trim();
    if (!url) return;

    const isMp4 = /\.mp4(\?|$)/i.test(url);
    const isM3u8 = /\.m3u8(\?|$)/i.test(url);
    if (!isMp4 && !isM3u8 && /^https?:\/\/(?:www\.)?stripchat\.(?:app|com|nl|girls\.com)\//i.test(url)) {
      try {
        const u = new URL(url);
        const parts = u.pathname.split('/').filter(Boolean);
        const modelSlug = decodeURIComponent(parts[parts.length - 1] ?? '');
        if (modelSlug) {
          void openVideoForPlayback('stripchat', {
            slug: modelSlug,
            code: 'LIVE',
            title: modelSlug,
            thumbnail: '',
            duration: 'LIVE',
            url: `https://stripchat.com/${encodeURIComponent(modelSlug)}`,
          });
          return;
        }
      } catch {
        // fall through to direct stream handling
      }
    }

    setErrorMessage('');
    setActiveVideo({
      slug: isMp4 ? 'direct-mp4' : 'direct-hls',
      code: isMp4 ? 'DIRECT-MP4' : 'DIRECT-HLS',
      title: url.split('/').slice(-2).join('/') || 'Direct Stream',
      poster: '',
      duration: '',
      releaseDate: '',
      actresses: [],
      genres: [],
      maker: '',
      description: '直接指定されたストリームURL',
      sourceUrl: url,
      streams: [
        {
          label: isMp4 ? 'Direct MP4 (HTML5)' : 'Direct HLS (.m3u8)',
          quality: 'auto',
          url,
          type: isMp4 ? 'mp4' : 'hls',
          sourceType: 'direct',
        },
      ],
    });
  };

  // Initial Study Portal Gate (renders normally as study portal until unlocked via Login)
  if (!authToken) {
    return (
      <StudyPortal
        apiBaseUrl={config.apiBaseUrl}
        onLoginSuccess={(token: string) => setAuthToken(token)}
      />
    );
  }

  if (!ageVerified) {
    return <AgeGate onConfirm={handleConfirmAge} />;
  }

  if (!termsAccepted) {
    return <TermsGate onAccept={handleAcceptTerms} onDecline={handleDeclineTerms} />;
  }

  const navItems: Array<{ id: ActiveTab; label: string; count?: number }> = [
    { id: 'portal', label: 'サイト一覧' },
    { id: 'browse', label: '動画・漫画・小説' },
    { id: 'okazu', label: 'おかず共有' },
    { id: 'bunse', label: '匿名文セ' },
    { id: 'downloads', label: 'キュー・履歴', count: downloadManager.queue.length },
    { id: 'settings', label: '接続設定' },
  ];

  const handleNavClick = (tab: ActiveTab) => {
    setActiveTab(tab);
    setErrorMessage('');
    setCfBlock(null);
    if (tab === 'browse') {
      ensureSiteLoaded(activeSite);
    }
  };

  const latestReadyFile = downloadManager.latestReadyFile;
  const latestSavingState = latestReadyFile
    ? downloadManager.savingStates[latestReadyFile.id]
    : undefined;

  return (
    <div className="min-h-screen bg-[#0A0D14] text-zinc-100 flex flex-col">
      {/* 3-Zone Top Bar Contract (Desktop) + Clean Scrollable Mobile Nav */}
      <header className="md:sticky md:top-0 z-30 border-b border-zinc-800/80 bg-[#0A0D14]/95 backdrop-blur-md">
        <div className="mx-auto max-w-[1440px] flex items-center justify-between gap-4 md:gap-8 px-4 md:px-6 py-3">
          {/* Zone 1: Single-element Brand Wordmark */}
          <button
            type="button"
            onClick={() => handleNavClick('portal')}
            className="text-lg font-bold tracking-widest text-white whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded"
          >
            MIST
          </button>

          {/* Zone 2: Desktop single-line text nav links */}
          <nav className="hidden md:flex items-center gap-6" aria-label="メインナビゲーション">
            {navItems.map((item) => {
              const isActive =
                activeTab === item.id ||
                ((activeTab === 'manga' || activeTab === 'novel') && item.id === 'browse');
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNavClick(item.id)}
                  className={`inline-flex items-center gap-1.5 py-1 text-sm font-medium transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                    isActive
                      ? 'border-rose-500 text-white'
                      : 'border-transparent text-zinc-400 hover:text-zinc-100'
                  }`}
                >
                  <span>{item.label}</span>
                  {typeof item.count === 'number' && item.count > 0 && (
                    <span className="font-mono text-xs tabular-nums text-rose-400">
                      ({item.count})
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 Primary Action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('player')}
              className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-3.5 md:px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              HLSプレイヤー
            </button>
          </div>
        </div>

        {/* Mobile Nav Row (unclipped, full touch targets) */}
        <nav
          className="flex md:hidden items-center gap-5 overflow-x-auto px-4 border-t border-zinc-800/60"
          aria-label="モバイルナビゲーション"
        >
          {navItems.map((item) => {
            const isActive =
              activeTab === item.id ||
              ((activeTab === 'manga' || activeTab === 'novel') && item.id === 'browse');
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavClick(item.id)}
                className={`inline-flex items-center gap-1 min-h-[42px] py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                  isActive
                    ? 'border-rose-500 text-white'
                    : 'border-transparent text-zinc-400 hover:text-zinc-100'
                }`}
              >
                <span>{item.label}</span>
                {typeof item.count === 'number' && item.count > 0 && (
                  <span className="font-mono text-[11px] tabular-nums text-rose-400">
                    ({item.count})
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto w-full max-w-[1440px] flex-1 px-6 py-8 space-y-8">
        {/* Global Error / Cloudflare Banner (outside browse tab; browse renders inline in active site view) */}
        {activeTab !== 'browse' && cfBlock && (
          <CloudflareNotice
            message={cfBlock.message}
            targetUrl={cfBlock.targetUrl}
            onNavigate={(tab) => setActiveTab(tab)}
            onRetry={() => {
              setActiveTab('browse');
              ensureSiteLoaded(activeSite, true);
            }}
          />
        )}

        {activeTab !== 'browse' && errorMessage && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-950/25 px-5 py-3.5 text-sm text-rose-200 flex items-center justify-between gap-4">
            <span>{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage('')}
              className="text-xs text-rose-300 hover:text-white whitespace-nowrap shrink-0"
            >
              閉じる
            </button>
          </div>
        )}

        {/* PORTAL TAB */}
        {activeTab === 'portal' && (
          <PortalView
            onSelectSite={handleSelectSite}
            onSelectTab={(tab) => handleNavClick(tab)}
          />
        )}

        {/* OKAZU SHARE TAB */}
        {activeTab === 'okazu' && (
          <OkazuShareView apiBaseUrl={config.apiBaseUrl} authToken={authToken} />
        )}

        {/* ANONYMOUS BUNSE TAB */}
        {activeTab === 'bunse' && (
          <BunseView apiBaseUrl={config.apiBaseUrl} authToken={authToken} />
        )}

        {/* BROWSE TAB (Multi-Site) */}
        {activeTab === 'browse' && (
          <SiteBrowserView
            activeSite={activeSite}
            onSelectSite={handleSelectSite}
            apiBaseUrl={config.apiBaseUrl}
            cdnBaseUrl={config.cdnBaseUrl}
            queue={downloadManager.queue}
            onPlayVideo={(site, video) => void openVideoForPlayback(site, video)}
            onEnqueueVideo={enqueueVideoCardDownload}
            missavGenres={missavGenres}
            missavSelectedGenre={missavSelectedGenre}
            missavVideos={missavVideos}
            missavPagination={missavPagination}
            missavSort={missavSort}
            missavQuery={missavQuery}
            loadingMissav={loadingMissav}
            onLoadMissav={(opts) => void loadMissav(opts)}
            njavGenres={njavGenres}
            njavSelectedGenre={njavSelectedGenre}
            njavVideos={njavVideos}
            njavPagination={njavPagination}
            njavSort={njavSort}
            njavQuery={njavQuery}
            loadingNjavGenres={loadingNjavGenres}
            loadingNjavVideos={loadingNjavVideos}
            onRefreshNjavGenres={(refresh) => void loadNjavGenres(refresh)}
            onLoadNjavGenreVideos={(genre, page, sort, refresh) =>
              void loadNjavGenreVideos(genre, page, sort, refresh)
            }
            onSearchNjav={(q, page, sort, refresh) => void searchNjav(q, page, sort, refresh)}
            twrankPeriod={twrankPeriod}
            twrankVideos={twrankVideos}
            twrankPagination={twrankPagination}
            loadingTwrank={loadingTwrank}
            onLoadTwrank={(period, page, refresh) => void loadTwrank(period, page, refresh)}
            stripchatCategory={stripchatCategory}
            stripchatQuery={stripchatQuery}
            stripchatVideos={stripchatVideos}
            stripchatPagination={stripchatPagination}
            loadingStripchat={loadingStripchat}
            onLoadStripchat={(opts) => void loadStripchat(opts)}
            pornhubSort={pornhubSort}
            pornhubQuery={pornhubQuery}
            pornhubVideos={pornhubVideos}
            pornhubPagination={pornhubPagination}
            loadingPornhub={loadingPornhub}
            onLoadPornhub={(opts) => void loadPornhub(opts)}
            momongaCategory={momongaCategory}
            momongaQuery={momongaQuery}
            momongaItems={momongaItems}
            momongaPagination={momongaPagination}
            loadingMomonga={loadingMomonga}
            onLoadMomonga={(opts) => void loadMomonga(opts)}
            hitomiCategory={hitomiCategory}
            hitomiQuery={hitomiQuery}
            hitomiItems={hitomiItems}
            hitomiPagination={hitomiPagination}
            loadingHitomi={loadingHitomi}
            onLoadHitomi={(opts) => void loadHitomi(opts)}
            nukibooksCategory={nukibooksCategory}
            nukibooksType={nukibooksType}
            nukibooksQuery={nukibooksQuery}
            nukibooksItems={nukibooksItems}
            nukibooksPagination={nukibooksPagination}
            loadingNukibooks={loadingNukibooks}
            onLoadNukibooks={(opts) => void loadNukibooks(opts)}
            mangarawSort={mangarawSort}
            mangarawGenre={mangarawGenre}
            mangarawGenres={mangarawGenres}
            mangarawQuery={mangarawQuery}
            mangarawItems={mangarawItems}
            mangarawPagination={mangarawPagination}
            loadingMangaraw={loadingMangaraw}
            mangarawSelectedManga={mangarawSelectedManga}
            loadingMangarawManga={loadingMangarawManga}
            onLoadMangaraw={(opts) => void loadMangaraw(opts)}
            onSelectMangarawManga={(mangaId) => void selectMangarawManga(mangaId)}
            onBackMangarawList={() => setMangarawSelectedManga(null)}
            onOpenMangarawChapter={(chapterId) => void openMangarawChapter(chapterId)}
            pashalismCategory={pashalismCategory}
            pashalismQuery={pashalismQuery}
            pashalismItems={pashalismItems}
            pashalismPagination={pashalismPagination}
            loadingPashalism={loadingPashalism}
            onLoadPashalism={(opts) => void loadPashalism(opts)}
            eropuruPath={eropuruPath}
            eropuruTitle={eropuruTitle}
            eropuruSort={eropuruSort}
            eropuruCollections={eropuruCollections}
            eropuruItems={eropuruItems}
            eropuruPagination={eropuruPagination}
            loadingEropuru={loadingEropuru}
            onLoadEropuru={(opts) => void loadEropuru(opts)}
            onOpenGallery={(site, item) => void openGallery(site, item)}
            xvideosQuery={xvideosQuery}
            xvideosVideos={xvideosVideos}
            xvideosPagination={xvideosPagination}
            loadingXvideos={loadingXvideos}
            onLoadXvideos={(opts) => void loadXvideos(opts)}
            jableQuery={jableQuery}
            jableVideos={jableVideos}
            jablePagination={jablePagination}
            loadingJable={loadingJable}
            onLoadJable={(opts) => void loadJable(opts)}
            xszavQuery={xszavQuery}
            xszavVideos={xszavVideos}
            xszavPagination={xszavPagination}
            loadingXszav={loadingXszav}
            onLoadXszav={(opts) => void loadXszav(opts)}
            epornerOrder={epornerOrder}
            epornerQuery={epornerQuery}
            epornerVideos={epornerVideos}
            epornerPagination={epornerPagination}
            loadingEporner={loadingEporner}
            onLoadEporner={(opts) => void loadEporner(opts)}
            xhamsterCat={xhamsterCat}
            xhamsterQuery={xhamsterQuery}
            xhamsterVideos={xhamsterVideos}
            xhamsterPagination={xhamsterPagination}
            loadingXhamster={loadingXhamster}
            onLoadXhamster={(opts) => void loadXhamster(opts)}
            rule34videoSort={rule34videoSort}
            rule34videoQuery={rule34videoQuery}
            rule34videoVideos={rule34videoVideos}
            rule34videoPagination={rule34videoPagination}
            loadingRule34video={loadingRule34video}
            onLoadRule34video={(opts) => void loadRule34Video(opts)}
            twidougaPeriod={twidougaPeriod}
            twidougaVideos={twidougaVideos}
            twidougaPagination={twidougaPagination}
            loadingTwidouga={loadingTwidouga}
            onLoadTwidouga={(period, refresh) => void loadTwidouga(period, refresh)}
            nhentaiSort={nhentaiSort}
            nhentaiQuery={nhentaiQuery}
            nhentaiItems={nhentaiItems}
            nhentaiPagination={nhentaiPagination}
            loadingNhentai={loadingNhentai}
            onLoadNhentai={(opts) => void loadNhentai(opts)}
            ehentaiCat={ehentaiCat}
            ehentaiQuery={ehentaiQuery}
            ehentaiItems={ehentaiItems}
            ehentaiPagination={ehentaiPagination}
            loadingEhentai={loadingEhentai}
            onLoadEhentai={(opts) => void loadEhentai(opts)}
            hkenMode={hkenMode}
            hkenQuery={hkenQuery}
            hkenItems={hkenItems}
            hkenPagination={hkenPagination}
            loadingHken={loadingHken}
            onLoadHken={(opts) => void loadHken(opts)}
            minhCategory={minhCategory}
            minhQuery={minhQuery}
            minhItems={minhItems}
            minhPagination={minhPagination}
            loadingMinh={loadingMinh}
            onLoadMinh={(opts) => void loadMinh(opts)}
            onOpenNovel={(site, item) => void openNovel(site, item)}
            pokakitoCategory={pokakitoCategory}
            pokakitoTag={pokakitoTag}
            pokakitoQuery={pokakitoQuery}
            pokakitoItems={pokakitoItems}
            pokakitoPagination={pokakitoPagination}
            loadingPokakito={loadingPokakito}
            onLoadPokakito={(opts) => void loadPokakito(opts)}
            buildHeaders={buildHeaders}
            onEnqueueDownload={downloadManager.enqueueDownload}
            onOpenInMainPlayer={(detail) => {
              setErrorMessage('');
              setCfBlock(null);
              setActiveVideo(detail);
              setActiveTab('player');
            }}
            cfBlock={cfBlock}
            errorMessage={errorMessage}
            onNavigateTab={(tab) => setActiveTab(tab)}
            onRetryActiveSite={() => ensureSiteLoaded(activeSite, true)}
            onClearError={() => setErrorMessage('')}
          />
        )}

        {/* MANGA & IMAGE GALLERY READER TAB */}
        {activeTab === 'manga' && (
          <MangaReader
            manga={activeManga}
            loading={loadingMangaDetail}
            onBackToList={() => {
              setActiveSite(lastGallerySite);
              setActiveTab('browse');
              ensureSiteLoaded(lastGallerySite);
            }}
            buildHeaders={buildHeaders}
            apiBaseUrl={config.apiBaseUrl}
            cdnBaseUrl={config.cdnBaseUrl}
            nukibooksWorkerUrl={config.nukibooksWorkerUrl}
            chapterNav={
              lastGallerySite === 'mangaraw' &&
              mangarawSelectedManga &&
              mangarawActiveChapterId !== null
                ? {
                    chapters: mangarawSelectedManga.chapters,
                    currentChapterId: mangarawActiveChapterId,
                    onSelectChapter: (chapterId) => void openMangarawChapter(chapterId),
                  }
                : null
            }
          />
        )}

        {/* NOVEL READER TAB */}
        {activeTab === 'novel' && (
          <NovelReader
            novel={activeNovel}
            loading={loadingNovelDetail}
            apiBaseUrl={config.apiBaseUrl}
            cdnBaseUrl={config.cdnBaseUrl}
            onBackToList={() => {
              setActiveSite(lastNovelSite);
              setActiveTab('browse');
              ensureSiteLoaded(lastNovelSite);
            }}
          />
        )}

        {/* PLAYER TAB */}
        {activeTab === 'player' && (
          <section className="space-y-8">
            {/* Quick Direct M3U8 / MP4 Loader */}
            <form
              onSubmit={handleDirectM3u8Play}
              className="flex flex-wrap items-center gap-3 rounded-xl border border-zinc-800/80 bg-[#111520] p-3.5"
            >
              <input
                type="url"
                value={directM3u8Input}
                onChange={(e) => setDirectM3u8Input(e.target.value)}
                placeholder="抽出した .m3u8 または .mp4 URL を直接入力して再生..."
                className="flex-1 min-w-[260px] rounded-lg border border-zinc-800 bg-[#0A0D14] px-3.5 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              />
              <button
                type="submit"
                disabled={!directM3u8Input.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                ストリーム読込
              </button>
            </form>

            {loadingVideoDetail ? (
              <div className="aspect-video w-full rounded-xl border border-zinc-800/80 bg-[#111520] flex flex-col items-center justify-center gap-3 text-zinc-400">
                <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
                <span className="text-sm">動画ページからストリームを抽出中...</span>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">
                {/* Main 16:9 Player Column */}
                <div className="lg:col-span-2 space-y-5">
                  {(() => {
                    const readyFileForCurrent = activeVideo
                      ? (() => {
                          const match = downloadManager.history.find(
                            (h) =>
                              h.status === 'completed' &&
                              ((activeVideo.slug && h.slug === activeVideo.slug) ||
                                (activeVideo.sourceUrl && h.pageUrl === activeVideo.sourceUrl) ||
                                activeVideo.streams.some((s) => s.url === h.m3u8Url)) &&
                              Boolean(downloadManager.readyFiles[h.id]),
                          );
                          return match ? downloadManager.readyFiles[match.id] : null;
                        })()
                      : null;

                    return (
                      <HlsPlayer
                        streams={activeVideo?.streams ?? []}
                        poster={activeVideo?.poster}
                        title={activeVideo?.title}
                        code={activeVideo?.code}
                        slug={activeVideo?.slug}
                        site={activeVideo?.site}
                        pageUrl={activeVideo?.sourceUrl}
                        filenameBase={activeVideo?.code || activeVideo?.slug}
                        apiBaseUrl={config.apiBaseUrl}
                        cdnBaseUrl={config.cdnBaseUrl}
                        buildHeaders={buildHeaders}
                        queue={downloadManager.queue}
                        readyFileForCurrent={readyFileForCurrent}
                        savingStateForCurrent={
                          readyFileForCurrent
                            ? downloadManager.savingStates[readyFileForCurrent.id] ?? null
                            : null
                        }
                        canShareFiles={downloadManager.canShareFiles}
                        onEnqueueDownload={(input) => {
                          downloadManager.enqueueDownload({
                            ...input,
                            pageUrl: input.pageUrl || activeVideo?.sourceUrl,
                          });
                        }}
                        onCancelDownload={downloadManager.cancelDownload}
                        onSaveReadyFile={(rf) => void downloadManager.saveReadyFile(rf)}
                        onDirectSaveReadyFile={downloadManager.directSaveReadyFile}
                        onShareReadyFile={(rf) => void downloadManager.shareReadyFile(rf)}
                        onOpenDownloadsTab={() => setActiveTab('downloads')}
                      />
                    );
                  })()}

                  {activeVideo && (
                    <div className="space-y-3 pt-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 font-mono tabular-nums">
                        <span className="text-rose-400 font-semibold">{activeVideo.code}</span>
                        {activeVideo.releaseDate && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{activeVideo.releaseDate}</span>
                          </>
                        )}
                        {activeVideo.duration && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{activeVideo.duration}</span>
                          </>
                        )}
                        {activeVideo.maker && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{activeVideo.maker}</span>
                          </>
                        )}
                      </div>

                      <h1 className="text-xl font-bold tracking-tight text-white leading-snug">
                        {activeVideo.title}
                      </h1>

                      {activeVideo.description && (
                        <p className="text-sm text-zinc-400 leading-relaxed">
                          {activeVideo.description}
                        </p>
                      )}
                    </div>
                  )}
                </div>

                {/* Right Metadata & Extracted Streams Panel */}
                <aside className="space-y-6 rounded-xl border border-zinc-800/80 bg-[#111520] p-5">
                  <div className="space-y-3">
                    <h2 className="text-sm font-semibold text-white">抽出されたストリーム</h2>
                    {activeVideo && activeVideo.streams.length > 0 ? (
                      <div className="divide-y divide-zinc-800/80">
                        {activeVideo.streams.map((s) => {
                          const queuedStream = downloadManager.queue.find(
                            (q) => q.m3u8Url === s.url,
                          );
                          return (
                            <div key={s.url} className="py-2.5 space-y-1.5">
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <span className="font-medium text-zinc-200">{s.label}</span>
                                <button
                                  type="button"
                                  disabled={Boolean(queuedStream)}
                                  onClick={() =>
                                    downloadManager.enqueueDownload({
                                      title: activeVideo.title,
                                      code: activeVideo.code,
                                      slug: activeVideo.slug,
                                      site: activeVideo.site,
                                      pageUrl: activeVideo.sourceUrl,
                                      thumbnail: activeVideo.poster,
                                      m3u8Url: s.url,
                                      qualityLabel: s.label || s.quality,
                                      filenameBase: `${activeVideo.code || 'video'}_${s.quality}`,
                                    })
                                  }
                                  className={`inline-flex items-center gap-1 font-medium whitespace-nowrap shrink-0 transition-colors ${
                                    queuedStream
                                      ? 'text-emerald-400 cursor-default'
                                      : 'text-rose-400 hover:text-rose-300'
                                  }`}
                                >
                                  {queuedStream ? (
                                    <>
                                      <Check className="w-3 h-3" />
                                      キュー済み
                                    </>
                                  ) : (
                                    <>
                                      <Download className="w-3 h-3" />
                                      MP4キュー
                                    </>
                                  )}
                                </button>
                              </div>
                              <p className="text-[11px] font-mono text-zinc-400 break-all">
                                {s.url}
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-xs text-zinc-500">
                        {activeVideo
                          ? 'このページからはストリーム URL を検出できませんでした。'
                          : '動画を選択すると抽出されたストリーム一覧が表示されます。'}
                      </p>
                    )}
                  </div>

                  {activeVideo && activeVideo.actresses.length > 0 && (
                    <div className="border-t border-zinc-800/80 pt-4 space-y-2">
                      <h3 className="text-xs font-semibold text-zinc-400">出演</h3>
                      <div className="flex flex-wrap gap-2">
                        {activeVideo.actresses.map((name) => (
                          <button
                            key={name}
                            type="button"
                            onClick={() => {
                              const targetSite = activeVideo.site === 'missav' ? 'missav' : 'njavtv';
                              setActiveSite(targetSite);
                              setActiveTab('browse');
                              if (targetSite === 'missav') {
                                void loadMissav({ mode: 'search', q: name, page: 1 });
                              } else {
                                void searchNjav(name, 1, njavSort);
                              }
                            }}
                            className="text-xs text-zinc-200 hover:text-rose-400 underline underline-offset-4 transition-colors"
                          >
                            {name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {activeVideo && activeVideo.genres.length > 0 && (
                    <div className="border-t border-zinc-800/80 pt-4 space-y-2">
                      <h3 className="text-xs font-semibold text-zinc-400">ジャンル</h3>
                      <div className="flex flex-wrap gap-2">
                        {activeVideo.genres.map((g) => (
                          <button
                            key={g.slug}
                            type="button"
                            onClick={() => {
                              const targetSite = g.site ?? (activeVideo.site === 'missav' ? 'missav' : 'njavtv');
                              setActiveSite(targetSite);
                              setActiveTab('browse');
                              if (targetSite === 'missav') {
                                void loadMissav({ mode: 'genre', genre: g, page: 1 });
                              } else {
                                void loadNjavGenreVideos(g, 1, njavSort);
                              }
                            }}
                            className="rounded-md border border-zinc-800 bg-[#0A0D14] px-2.5 py-1 text-xs text-zinc-300 hover:border-rose-500/60 hover:text-white transition-colors"
                          >
                            {g.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </aside>
              </div>
            )}
          </section>
        )}

        {/* DOWNLOADS TAB */}
        {activeTab === 'downloads' && (
          <DownloadsView
            queue={downloadManager.queue}
            history={downloadManager.history}
            readyFiles={downloadManager.readyFiles}
            savingStates={downloadManager.savingStates}
            canShareFiles={downloadManager.canShareFiles}
            onCancel={downloadManager.cancelDownload}
            onRetry={downloadManager.retryHistoryItem}
            onPlayHistory={handlePlayHistoryItem}
            onSaveReadyFile={(rf) => void downloadManager.saveReadyFile(rf)}
            onDirectSaveReadyFile={downloadManager.directSaveReadyFile}
            onShareReadyFile={(rf) => void downloadManager.shareReadyFile(rf)}
            onRemoveHistory={downloadManager.removeHistoryItem}
            onClearHistory={downloadManager.clearHistory}
          />
        )}

        {/* SETTINGS TAB */}
        {activeTab === 'settings' && (
          <section className="max-w-2xl space-y-6">
            <div className="space-y-1.5 border-b border-zinc-800/80 pb-6">
              <h1 className="text-2xl font-bold tracking-tight text-white">接続設定</h1>
              <p className="text-sm text-zinc-400 leading-relaxed">
                外部APIベースURL（任意）や、MissAV / Jable.tv / njavtv 側の Cloudflare Managed Challenge を通過するための FlareSolverr エンドポイント、またはブラウザで取得した Cookie・User-Agent を指定できます。
              </p>
            </div>

            <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-5 space-y-4">
              <div className="space-y-2">
                <label htmlFor="api-base-url" className="block text-sm font-medium text-zinc-200">
                  外部プロキシAPIベースURL（空欄でローカルサーバーを使用）
                </label>
                <div className="flex flex-wrap gap-2">
                  <input
                    id="api-base-url"
                    type="url"
                    value={config.apiBaseUrl}
                    onChange={(e) =>
                      setConfig((prev) => ({ ...prev, apiBaseUrl: e.target.value }))
                    }
                    placeholder="http://localhost:3000 (空欄時は同一オリジン)"
                    className="flex-1 min-w-[240px] rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-2.5 text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  />
                  <button
                    type="button"
                    onClick={() => setConfig((prev) => ({ ...prev, apiBaseUrl: '' }))}
                    className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
                  >
                    ローカルAPIを使用
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <label htmlFor="cdn-base-url" className="block text-sm font-medium text-zinc-200">
                  Cloudflare CDN ベース URL（Render 漫画・画像・動画セグメント配信用 / 任意）
                </label>
                <div className="flex flex-wrap gap-2">
                  <input
                    id="cdn-base-url"
                    type="url"
                    value={config.cdnBaseUrl}
                    onChange={(e) =>
                      setConfig((prev) => ({ ...prev, cdnBaseUrl: e.target.value }))
                    }
                    placeholder="https://your-cdn-worker.workers.dev (カスタムドメイン時は空欄で自動キャッシュ)"
                    className="flex-1 min-w-[240px] rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-2.5 text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  />
                  {config.cdnBaseUrl && (
                    <button
                      type="button"
                      onClick={() => setConfig((prev) => ({ ...prev, cdnBaseUrl: '' }))}
                      className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
                    >
                      CDN URLをクリア
                    </button>
                  )}
                </div>
                <p className="text-xs text-zinc-500 leading-relaxed">
                  Render 環境では漫画ページ・サムネイル・動画セグメントをキャッシュ可能な静的 URL 経由で配信します。Cloudflare Workers 無料プランの CDN URL（環境変数 <code className="font-mono text-zinc-300">CDN_BASE_URL</code>）または Cloudflare プロキシ配下のカスタムドメインを通すことでオリジン帯域を大幅に削減できます。
                </p>
              </div>

              <div className="space-y-2">
                <label
                  htmlFor="nukibooks-worker-url"
                  className="block text-sm font-medium text-zinc-200"
                >
                  NukiBooks 専用 Cloudflare Worker URL（/api/cf/nukibooks/*）
                </label>
                <div className="flex flex-wrap gap-2">
                  <input
                    id="nukibooks-worker-url"
                    type="url"
                    value={config.nukibooksWorkerUrl}
                    onChange={(e) =>
                      setConfig((prev) => ({ ...prev, nukibooksWorkerUrl: e.target.value }))
                    }
                    placeholder="https://nuki.a226219171717.workers.dev"
                    className="flex-1 min-w-[240px] rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-2.5 text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  />
                  {config.nukibooksWorkerUrl && (
                    <button
                      type="button"
                      onClick={() =>
                        setConfig((prev) => ({ ...prev, nukibooksWorkerUrl: '' }))
                      }
                      className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
                    >
                      クリア
                    </button>
                  )}
                </div>
                <p className="text-xs text-zinc-500 leading-relaxed">
                  NukiBooks の一覧・作品詳細・ページ画像の Base64 取得をこの Worker 経由で実行します（他サイトの CDN 配信には影響しません）。
                </p>
              </div>

              <div className="flex items-center justify-between text-sm">
                <span className="text-zinc-300">サーバー環境変数 FLARESOLVERR_URL</span>
                <span className="font-mono text-xs text-zinc-400">
                  {serverHasSolver ? '設定済み' : '未設定'}
                </span>
              </div>

              <div className="space-y-2">
                <label htmlFor="flaresolverr-url" className="block text-sm font-medium text-zinc-200">
                  FlareSolverr API URL（公開 HTTPS トンネルURL）
                </label>
                <input
                  id="flaresolverr-url"
                  type="url"
                  value={config.flareSolverrUrl}
                  onChange={(e) =>
                    setConfig((prev) => ({ ...prev, flareSolverrUrl: e.target.value }))
                  }
                  placeholder="https://your-flaresolverr-tunnel.example.com/v1"
                  className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-2.5 text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                />
                <p className="text-xs text-zinc-500 leading-relaxed">
                  ローカル環境で実行する場合は <code className="font-mono text-zinc-300">.env</code> に <code className="font-mono text-zinc-300">FLARESOLVERR_URL=http://localhost:8191/v1</code> を設定して起動できます。
                </p>
              </div>

              <div className="space-y-2">
                <label htmlFor="custom-cookie" className="block text-sm font-medium text-zinc-200">
                  Cookie 上書き（任意・cf_clearance=...）
                </label>
                <input
                  id="custom-cookie"
                  type="text"
                  value={config.cookie}
                  onChange={(e) =>
                    setConfig((prev) => ({ ...prev, cookie: e.target.value }))
                  }
                  placeholder="cf_clearance=xxxxxxxx..."
                  className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-2.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                />
                <p className="text-xs text-zinc-500 leading-relaxed">
                  Cloudflare 保護サイトをブラウザで開いた際の <code className="font-mono text-zinc-300">cf_clearance</code> と同じ User-Agent を下に設定すると、設定期間中メモリ上で再利用されます。
                </p>
              </div>

              <div className="space-y-2">
                <label htmlFor="custom-ua" className="block text-sm font-medium text-zinc-200">
                  User-Agent 上書き（任意）
                </label>
                <input
                  id="custom-ua"
                  type="text"
                  value={config.userAgent}
                  onChange={(e) =>
                    setConfig((prev) => ({ ...prev, userAgent: e.target.value }))
                  }
                  placeholder="Mozilla/5.0 (Windows NT 10.0; Win64; x64)..."
                  className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-2.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                />
              </div>

              <div className="pt-2 flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    clientCacheRef.current.clear();
                    setActiveTab('browse');
                    ensureSiteLoaded(activeSite, true);
                  }}
                  className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap shrink-0"
                >
                  設定を適用して再取得
                </button>
                <button
                  type="button"
                  onClick={() => {
                    clientCacheRef.current.clear();
                    setConfig({
                      apiBaseUrl: DEFAULT_WORKER_API_BASE,
                      cdnBaseUrl: DEFAULT_CDN_BASE,
                      nukibooksWorkerUrl: DEFAULT_NUKIBOOKS_WORKER_BASE,
                      flareSolverrUrl: '',
                      userAgent: '',
                      cookie: '',
                    });
                  }}
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white transition-colors whitespace-nowrap shrink-0"
                >
                  リセット
                </button>
              </div>
            </div>
          </section>
        )}
      </main>

      {/* Background Download Mini Dock */}
      {activeTab !== 'downloads' &&
        (downloadManager.activeItem ||
          (downloadManager.latestReadyHistoryItem && latestReadyFile)) && (
          <div className="sticky bottom-3 z-30 mx-auto w-full max-w-[1440px] px-4 md:px-6 pointer-events-none">
            <div className="pointer-events-auto ml-auto max-w-xl rounded-xl border border-zinc-800 bg-[#111520]/95 backdrop-blur-md p-3.5 shadow-2xl space-y-2">
              {downloadManager.activeItem ? (
                <>
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-500 shrink-0" />
                      <span className="font-mono text-rose-400 font-semibold shrink-0">
                        {downloadManager.activeItem.code}
                      </span>
                      <span className="text-zinc-200 truncate">
                        {downloadManager.activeItem.title}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setActiveTab('downloads')}
                        className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap"
                      >
                        <ListChecks className="w-3 h-3 text-rose-400" />
                        キュー ({downloadManager.queue.length})
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          downloadManager.cancelDownload(downloadManager.activeItem!.id)
                        }
                        aria-label="ダウンロードをキャンセル"
                        className="rounded-md border border-zinc-700 bg-zinc-900 p-1 text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-zinc-400">
                    <span>
                      {downloadManager.activeItem.status === 'resolving' ||
                      downloadManager.activeItem.status === 'preparing'
                        ? '準備中...'
                        : downloadManager.activeItem.status === 'finalizing'
                          ? 'MP4生成中...'
                          : `${downloadManager.activeItem.completedSegments}/${downloadManager.activeItem.totalSegments} (${
                              downloadManager.activeItem.totalSegments > 0
                                ? Math.round(
                                    (downloadManager.activeItem.completedSegments /
                                      downloadManager.activeItem.totalSegments) *
                                      100,
                                  )
                                : 0
                            }%)`}
                    </span>
                    <span>
                      {(downloadManager.activeItem.downloadedBytes / (1024 * 1024)).toFixed(1)} MB
                      {downloadManager.activeItem.bytesPerSec > 0 &&
                        ` • ${(downloadManager.activeItem.bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`}
                    </span>
                  </div>
                  <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className="h-full bg-rose-600 transition-all duration-150"
                      style={{
                        width: `${
                          downloadManager.activeItem.totalSegments > 0
                            ? Math.max(
                                4,
                                Math.round(
                                  (downloadManager.activeItem.completedSegments /
                                    downloadManager.activeItem.totalSegments) *
                                    100,
                                ),
                              )
                            : 6
                        }%`,
                      }}
                    />
                  </div>
                </>
              ) : (
                downloadManager.latestReadyHistoryItem &&
                latestReadyFile && (
                  <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs">
                    <div className="min-w-0 flex-1">
                      <span className="text-emerald-300 font-medium">MP4完了: </span>
                      <span className="text-zinc-200 font-mono truncate">
                        {latestReadyFile.filename}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {latestSavingState?.status === 'saving' ? (
                        <button
                          type="button"
                          disabled
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-700/80 px-3 py-1.5 text-xs font-semibold text-white cursor-wait whitespace-nowrap"
                        >
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          保存中 {latestSavingState.progress}%
                        </button>
                      ) : latestSavingState?.status === 'ready' && latestSavingState.blobUrl ? (
                        <a
                          href={latestSavingState.blobUrl}
                          download={latestReadyFile.filename}
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors whitespace-nowrap"
                        >
                          <Download className="w-3.5 h-3.5" />
                          保存（再実行）
                        </a>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void downloadManager.saveReadyFile(latestReadyFile)}
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors whitespace-nowrap"
                        >
                          <Download className="w-3.5 h-3.5" />
                          {latestSavingState?.status === 'done' ? '保存済み' : '保存'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={latestSavingState?.status === 'saving'}
                        onClick={() => downloadManager.directSaveReadyFile(latestReadyFile)}
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-900/40 transition-colors disabled:opacity-50 whitespace-nowrap"
                      >
                        <Download className="w-3 h-3" />
                        直接保存
                      </button>
                      {downloadManager.canShareFiles && (
                        <button
                          type="button"
                          disabled={latestSavingState?.status === 'saving'}
                          onClick={() => void downloadManager.shareReadyFile(latestReadyFile)}
                          className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-950/30 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-900/40 transition-colors disabled:opacity-50 whitespace-nowrap"
                        >
                          <Share2 className="w-3 h-3" />
                          共有保存
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setActiveTab('downloads')}
                        className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap"
                      >
                        履歴
                      </button>
                      <button
                        type="button"
                        onClick={downloadManager.dismissLatestReady}
                        aria-label="閉じる"
                        className="rounded-md p-1 text-zinc-400 hover:text-white transition-colors"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    {latestSavingState?.status === 'error' && latestSavingState.error && (
                      <p className="w-full text-[11px] text-rose-300">{latestSavingState.error}</p>
                    )}
                  </div>
                )
              )}
            </div>
          </div>
        )}
    </div>
  );
}
