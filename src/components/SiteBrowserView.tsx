import {
  ArrowLeft,
  BookOpen,
  BookOpenText,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  FolderSearch,
  ImageIcon,
  Loader2,
  RefreshCw,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { EnqueueDownloadInput } from '../hooks/useDownloadManager';
import type {
  ActiveTab,
  DownloadQueueItem,
  ExtractedVideoDetail,
  GenreItem,
  MangaCardItem,
  MangarawGenre,
  MangarawMangaInfo,
  NovelCardItem,
  PaginationInfo,
  PokakitoArticleItem,
  SiteId,
  VideoCardItem,
} from '../types';
import { buildCdnImageUrl, DEFAULT_CDN_BASE } from '../utils/apiBase';
import { gasProxyImageDataUrl, isGasRuntime } from '../utils/gasTransport';
import { CloudflareNotice } from './CloudflareNotice';
import { PokakitoView } from './PokakitoView';
import { AsmrView } from './AsmrView';
import { RedgifsView } from './RedgifsView';
import { BooruView } from './BooruView';
import { LongNovelView } from './LongNovelView';
import { PixivView } from './PixivView';

const SAFE_BASE64_IMAGE_RE =
  /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

function resolveThumbnailSrc(
  src: string,
  apiBaseUrl: string,
  cdnBaseUrl = DEFAULT_CDN_BASE,
): string {
  if (!src) return '';
  if (SAFE_BASE64_IMAGE_RE.test(src)) return src;
  if (src.startsWith('https://') || src.startsWith('http://')) {
    if (isGasRuntime(apiBaseUrl)) return '';
    return buildCdnImageUrl(src, { apiBaseUrl, cdnBaseUrl, kind: 'image' });
  }
  return '';
}

function MediaThumbnail({
  src,
  alt,
  code,
  portrait = false,
  apiBaseUrl,
  cdnBaseUrl = DEFAULT_CDN_BASE,
}: {
  src: string;
  alt: string;
  code: string;
  portrait?: boolean;
  apiBaseUrl: string;
  cdnBaseUrl?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [gasSrc, setGasSrc] = useState('');
  const [isNearViewport, setIsNearViewport] = useState(false);

  const needsGasProxy =
    Boolean(src) &&
    !SAFE_BASE64_IMAGE_RE.test(src) &&
    isGasRuntime(apiBaseUrl) &&
    (src.startsWith('https://') || src.startsWith('http://'));

  useEffect(() => {
    setFailed(false);
    setGasSrc('');
    setIsNearViewport(false);
    if (!needsGasProxy) return;

    if (typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }
    const el = containerRef.current;
    if (!el) {
      setIsNearViewport(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setIsNearViewport(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin: '240px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [src, apiBaseUrl, needsGasProxy]);

  useEffect(() => {
    if (!needsGasProxy || !isNearViewport) return;

    let cancelled = false;
    void gasProxyImageDataUrl(src).then((dataUrl) => {
      if (cancelled) return;
      if (dataUrl && SAFE_BASE64_IMAGE_RE.test(dataUrl)) {
        setGasSrc(dataUrl);
      } else {
        setFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [src, needsGasProxy, isNearViewport]);

  const resolvedSrc = SAFE_BASE64_IMAGE_RE.test(src)
    ? src
    : isGasRuntime(apiBaseUrl)
      ? gasSrc
      : resolveThumbnailSrc(src, apiBaseUrl, cdnBaseUrl);

  if (!resolvedSrc || failed) {
    return (
      <div
        ref={containerRef}
        className={`${
          portrait ? 'aspect-[3/4]' : 'aspect-video'
        } w-full rounded-lg bg-[#16161C] border border-zinc-800/80 flex flex-col items-center justify-center p-4 text-center`}
      >
        {portrait ? (
          <BookOpen className="w-7 h-7 text-zinc-600 mb-2" />
        ) : (
          <Film className="w-7 h-7 text-zinc-600 mb-2" />
        )}
        <span className="text-xs font-mono text-zinc-400">{code}</span>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`${
        portrait ? 'aspect-[3/4]' : 'aspect-video'
      } w-full overflow-hidden rounded-lg bg-[#121216] border border-zinc-800/80`}
    >
      <img
        src={resolvedSrc}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
      />
    </div>
  );
}

const NJAV_SORT_OPTIONS = [
  { value: '', label: '標準 / 新着' },
  { value: 'released_at', label: '配信日順' },
  { value: 'today_views', label: '今日の人気' },
  { value: 'weekly_views', label: '週間人気' },
  { value: 'monthly_views', label: '月間人気' },
  { value: 'saved', label: 'お気に入り数' },
];

const PORNHUB_SORT_OPTIONS = [
  { value: '', label: 'おすすめ / トップ' },
  { value: 'ht', label: '人気上昇' },
  { value: 'mv', label: '再生数順' },
  { value: 'tr', label: '高評価' },
  { value: 'cm', label: '最新' },
];

const TWRANK_PERIODS = [
  { value: 'daily', label: '日間ランキング' },
  { value: 'weekly', label: '週間ランキング' },
  { value: 'monthly', label: '月間ランキング' },
  { value: 'new', label: '新着動画' },
];

const STRIPCHAT_CATEGORIES = [
  { value: 'girls', label: '女性' },
  { value: 'japanese', label: '日本語' },
  { value: 'asian', label: 'アジア' },
  { value: 'couples', label: 'カップル' },
  { value: 'trans', label: 'トランス' },
  { value: 'men', label: '男性' },
  { value: 'teen', label: '18-21' },
  { value: 'milf', label: '人妻・熟女' },
  { value: 'vr', label: 'VR' },
  { value: 'new', label: '新着' },
];

const MOMONGA_CATEGORIES = [
  { value: 'latest', label: '新着' },
  { value: 'fanzine', label: '同人誌' },
  { value: 'magazine', label: '商業誌' },
  { value: 'trend', label: '急上昇' },
  { value: 'popularity', label: '人気' },
  { value: 'rated', label: '高評価' },
  { value: 'chin', label: '作家: chin' },
];

const HITOMI_CATEGORIES = [
  { value: 'index', label: '新着 (日本語)' },
  { value: 'popular_today', label: '今日人気' },
  { value: 'popular_week', label: '週間人気' },
  { value: 'popular_month', label: '月間人気' },
  { value: 'doujinshi', label: '同人誌' },
  { value: 'manga', label: '商業漫画' },
  { value: 'artistcg', label: 'CG集' },
];

const NUKIBOOKS_CATEGORIES = [
  { value: '', label: 'ホーム' },
  { value: '4', label: 'エロ漫画' },
  { value: '2', label: '同人誌' },
  { value: '1', label: 'アーティストCG' },
  { value: 'trend', label: 'トレンドTOP100' },
  { value: 'rank', label: '人気TOP100' },
];

const NUKIBOOKS_SORTS = [
  { value: '', label: '新着順' },
  { value: 'popular', label: '人気順' },
];

const MANGARAW_SORTS = [
  { value: 'latest', label: '最新更新' },
  { value: 'views_day', label: '日間人気' },
  { value: 'views_week', label: '週間人気' },
  { value: 'views_month', label: '月間人気' },
];

const PASHALISM_CATEGORIES = [
  { value: '', label: '新着' },
  { value: 'oppai', label: 'おっぱい' },
  { value: 'manko', label: 'まんこ' },
  { value: 'sirigazou', label: 'お尻' },
  { value: 'hutomomo', label: '太もも' },
  { value: 'tousatsugazou/munechira', label: '胸チラ' },
  { value: 'tousatsugazou/panchira', label: 'パンチラ' },
  { value: 'cosplay', label: 'コスプレ' },
];

const EROPURU_GENRES = [
  { path: '/', label: 'オススメ特集' },
  { path: '/janru/mature.html', label: '熟女' },
  { path: '/janru/boobs.html', label: '巨乳' },
  { path: '/janru/creampie.html', label: '中出し' },
  { path: '/janru/housewife.html', label: '人妻' },
  { path: '/janru/amateur.html', label: '素人' },
  { path: '/janru/lolita.html', label: '美少女' },
  { path: '/janru/jk.html', label: 'JK' },
  { path: '/janru/fetish.html', label: 'フェチ' },
  { path: '/janru/slender.html', label: 'スレンダー' },
  { path: '/janru/fellatio.html', label: 'フェラ' },
  { path: '/janru/sm.html', label: 'SM' },
];

const EROPURU_SORTS = [
  { value: '', label: 'おすすめ新着' },
  { value: '2', label: '月間ランキング' },
  { value: '3', label: '年間ランキング' },
  { value: '4', label: '全期間ランキング' },
];

const HKEN_MODES = [
  { value: 'new', label: '新着・TOP' },
  { value: 'ranking', label: '人気ランキング' },
  { value: 'yesterday', label: '昨日ランキング' },
];

const MINH_CATEGORIES = [
  { value: '', label: 'すべて' },
  { value: 'hitoduma', label: '人妻・熟女' },
  { value: 'hurin', label: '不倫・浮気' },
  { value: 'chikan', label: '痴漢・露出' },
  { value: 'jk', label: '学生・JK' },
  { value: 'lewd', label: '淫乱・ハード' },
];

const EPORNER_ORDERS = [
  { value: 'top-weekly', label: '週間TOP' },
  { value: 'top-monthly', label: '月間TOP' },
  { value: 'most-popular', label: '人気順' },
  { value: 'top-rated', label: '高評価' },
  { value: 'latest', label: '新着' },
  { value: 'longest', label: '長尺順' },
];

const XHAMSTER_CATS = [
  { value: 'newest', label: '新着' },
  { value: 'best', label: '週間人気' },
  { value: 'japanese', label: '日本人' },
];

const RULE34VIDEO_SORTS = [
  { value: 'latest', label: '新着アニメ' },
  { value: 'most_popular', label: '人気順' },
  { value: 'top_rated', label: '高評価' },
];

const TWIDOUGA_PERIODS = [
  { value: 'daily', label: '24時間ランキング' },
  { value: 'realtime', label: 'リアルタイム' },
  { value: 'weekly', label: '週間ランキング' },
  { value: 'monthly', label: '月間ランキング' },
];

const NHENTAI_SORTS = [
  { value: 'date', label: '新着順' },
  { value: 'popular', label: '人気順' },
];

const EHENTAI_CATS = [
  { value: '', label: 'すべて' },
  { value: '1021', label: '同人誌' },
  { value: '1019', label: '商業漫画' },
  { value: '1015', label: 'Artist CG' },
  { value: '1007', label: 'Game CG' },
  { value: '991', label: 'Image Set' },
];

const SITE_TABS: Array<{ id: SiteId; label: string }> = [
  { id: 'missav', label: 'MissAV' },
  { id: 'xvideos', label: 'XVideos' },
  { id: 'jable', label: 'Jable.tv' },
  { id: 'xszav', label: 'XSZ-AV' },
  { id: 'eporner', label: 'Eporner' },
  { id: 'xhamster', label: 'xHamster' },
  { id: 'rule34video', label: 'Rule34Video' },
  { id: 'twrank', label: 'Twrank' },
  { id: 'twidouga', label: 'Twidouga' },
  { id: 'redgifs', label: 'RedGIFs' },
  { id: 'stripchat', label: 'Stripchat' },
  { id: 'asmr', label: 'ASMR.one' },
  { id: 'momonga', label: 'momon-ga' },
  { id: 'hitomi', label: 'Hitomi.la' },
  { id: 'nhentai', label: 'nhentai' },
  { id: 'ehentai', label: 'E-Hentai' },
  { id: 'nukibooks', label: 'NukiBooks' },
  { id: 'mangaraw', label: 'MangaRaw' },
  { id: 'booru', label: 'Booru' },
  { id: 'pixiv', label: 'Pixiv R-18' },
  { id: 'pashalism', label: 'ぱしゃりずむ' },
  { id: 'eropuru', label: 'エロプル' },
  { id: 'pokakito', label: 'ポッカキット' },
  { id: 'longnovel', label: '長編R18小説' },
  { id: 'hken', label: 'エチケン' },
  { id: 'minh', label: 'min-h' },
  { id: 'pornhub', label: 'Pornhub' },
  { id: 'njavtv', label: 'njavtv' },
];

interface SiteBrowserViewProps {
  activeSite: SiteId;
  onSelectSite: (site: SiteId) => void;
  apiBaseUrl: string;
  cdnBaseUrl?: string;
  // Shared
  queue: DownloadQueueItem[];
  onPlayVideo: (site: SiteId, video: VideoCardItem) => void;
  onEnqueueVideo: (site: SiteId, video: VideoCardItem) => void;
  // MissAV
  missavGenres: GenreItem[];
  missavSelectedGenre: GenreItem | null;
  missavVideos: VideoCardItem[];
  missavPagination: PaginationInfo;
  missavSort: string;
  missavQuery: string;
  loadingMissav: boolean;
  onLoadMissav: (opts: {
    mode?: 'genres' | 'genre' | 'search';
    genre?: GenreItem | null;
    q?: string;
    page?: number;
    sort?: string;
    refresh?: boolean;
  }) => void;
  // njavtv
  njavGenres: GenreItem[];
  njavSelectedGenre: GenreItem | null;
  njavVideos: VideoCardItem[];
  njavPagination: PaginationInfo;
  njavSort: string;
  njavQuery: string;
  loadingNjavGenres: boolean;
  loadingNjavVideos: boolean;
  onRefreshNjavGenres: (refresh?: boolean) => void;
  onLoadNjavGenreVideos: (genre: GenreItem, page?: number, sort?: string, refresh?: boolean) => void;
  onSearchNjav: (q: string, page?: number, sort?: string, refresh?: boolean) => void;
  // Twrank
  twrankPeriod: string;
  twrankVideos: VideoCardItem[];
  twrankPagination: PaginationInfo;
  loadingTwrank: boolean;
  onLoadTwrank: (period: string, page?: number, refresh?: boolean) => void;
  // Stripchat
  stripchatCategory: string;
  stripchatQuery: string;
  stripchatVideos: VideoCardItem[];
  stripchatPagination: PaginationInfo;
  loadingStripchat: boolean;
  onLoadStripchat: (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // Pornhub
  pornhubSort: string;
  pornhubQuery: string;
  pornhubVideos: VideoCardItem[];
  pornhubPagination: PaginationInfo;
  loadingPornhub: boolean;
  onLoadPornhub: (opts: { q?: string; sort?: string; page?: number; refresh?: boolean }) => void;
  // momon-ga
  momongaCategory: string;
  momongaQuery: string;
  momongaItems: MangaCardItem[];
  momongaPagination: PaginationInfo;
  loadingMomonga: boolean;
  onLoadMomonga: (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // hitomi
  hitomiCategory: string;
  hitomiQuery: string;
  hitomiItems: MangaCardItem[];
  hitomiPagination: PaginationInfo;
  loadingHitomi: boolean;
  onLoadHitomi: (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // nukibooks
  nukibooksCategory: string;
  nukibooksType: string;
  nukibooksQuery: string;
  nukibooksItems: MangaCardItem[];
  nukibooksPagination: PaginationInfo;
  loadingNukibooks: boolean;
  onLoadNukibooks: (opts: {
    category?: string;
    type?: string;
    q?: string;
    page?: number;
    refresh?: boolean;
  }) => void;
  // mangaraw
  mangarawSort: string;
  mangarawGenre: string;
  mangarawGenres: MangarawGenre[];
  mangarawQuery: string;
  mangarawItems: MangaCardItem[];
  mangarawPagination: PaginationInfo;
  loadingMangaraw: boolean;
  mangarawSelectedManga: MangarawMangaInfo | null;
  loadingMangarawManga: boolean;
  onLoadMangaraw: (opts: {
    sort?: string;
    genre?: string;
    q?: string;
    page?: number;
    refresh?: boolean;
  }) => void;
  onSelectMangarawManga: (mangaId: string) => void;
  onBackMangarawList: () => void;
  onOpenMangarawChapter: (chapterId: number) => void;
  // pashalism
  pashalismCategory: string;
  pashalismQuery: string;
  pashalismItems: MangaCardItem[];
  pashalismPagination: PaginationInfo;
  loadingPashalism: boolean;
  onLoadPashalism: (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // eropuru
  eropuruPath: string;
  eropuruTitle: string;
  eropuruSort: string;
  eropuruCollections: MangaCardItem[];
  eropuruItems: MangaCardItem[];
  eropuruPagination: PaginationInfo;
  loadingEropuru: boolean;
  onLoadEropuru: (opts: { path?: string; p?: number; s?: string; refresh?: boolean }) => void;
  // Shared Base64 gallery opener
  onOpenGallery: (
    site: 'momonga' | 'hitomi' | 'nukibooks' | 'pashalism' | 'eropuru' | 'nhentai' | 'ehentai',
    item: MangaCardItem,
  ) => void;
  // xvideos
  xvideosQuery: string;
  xvideosVideos: VideoCardItem[];
  xvideosPagination: PaginationInfo;
  loadingXvideos: boolean;
  onLoadXvideos: (opts: { q?: string; page?: number; refresh?: boolean }) => void;
  // jable
  jableQuery: string;
  jableVideos: VideoCardItem[];
  jablePagination: PaginationInfo;
  loadingJable: boolean;
  onLoadJable: (opts: { q?: string; page?: number; refresh?: boolean }) => void;
  // xszav
  xszavQuery: string;
  xszavVideos: VideoCardItem[];
  xszavPagination: PaginationInfo;
  loadingXszav: boolean;
  onLoadXszav: (opts: { q?: string; page?: number; refresh?: boolean }) => void;
  // eporner
  epornerOrder: string;
  epornerQuery: string;
  epornerVideos: VideoCardItem[];
  epornerPagination: PaginationInfo;
  loadingEporner: boolean;
  onLoadEporner: (opts: { order?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // xhamster
  xhamsterCat: string;
  xhamsterQuery: string;
  xhamsterVideos: VideoCardItem[];
  xhamsterPagination: PaginationInfo;
  loadingXhamster: boolean;
  onLoadXhamster: (opts: { cat?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // rule34video
  rule34videoSort: string;
  rule34videoQuery: string;
  rule34videoVideos: VideoCardItem[];
  rule34videoPagination: PaginationInfo;
  loadingRule34video: boolean;
  onLoadRule34video: (opts: { sort?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // twidouga
  twidougaPeriod: string;
  twidougaVideos: VideoCardItem[];
  twidougaPagination: PaginationInfo;
  loadingTwidouga: boolean;
  onLoadTwidouga: (period: string, refresh?: boolean) => void;
  // nhentai
  nhentaiSort: string;
  nhentaiQuery: string;
  nhentaiItems: MangaCardItem[];
  nhentaiPagination: PaginationInfo;
  loadingNhentai: boolean;
  onLoadNhentai: (opts: { sort?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // ehentai
  ehentaiCat: string;
  ehentaiQuery: string;
  ehentaiItems: MangaCardItem[];
  ehentaiPagination: PaginationInfo;
  loadingEhentai: boolean;
  onLoadEhentai: (opts: { cat?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // hken
  hkenMode: string;
  hkenQuery: string;
  hkenItems: NovelCardItem[];
  hkenPagination: PaginationInfo;
  loadingHken: boolean;
  onLoadHken: (opts: { mode?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // minh
  minhCategory: string;
  minhQuery: string;
  minhItems: NovelCardItem[];
  minhPagination: PaginationInfo;
  loadingMinh: boolean;
  onLoadMinh: (opts: { category?: string; q?: string; page?: number; refresh?: boolean }) => void;
  // Shared Novel opener
  onOpenNovel: (site: 'hken' | 'minh', item: NovelCardItem) => void;
  // pokakito
  pokakitoCategory: string;
  pokakitoTag: string;
  pokakitoQuery: string;
  pokakitoItems: PokakitoArticleItem[];
  pokakitoPagination: PaginationInfo;
  loadingPokakito: boolean;
  onLoadPokakito: (opts: {
    category?: string;
    tag?: string;
    q?: string;
    page?: number;
    refresh?: boolean;
  }) => void;
  buildHeaders: () => Record<string, string>;
  onEnqueueDownload: (input: EnqueueDownloadInput) => void;
  onOpenInMainPlayer: (detail: ExtractedVideoDetail) => void;
  // Inline Cloudflare / error notice inside the active browser view
  cfBlock?: { message: string; targetUrl?: string } | null;
  errorMessage?: string;
  onNavigateTab?: (tab: ActiveTab) => void;
  onRetryActiveSite?: () => void;
  onClearError?: () => void;
}

export function SiteBrowserView({
  activeSite,
  onSelectSite,
  apiBaseUrl,
  cdnBaseUrl = DEFAULT_CDN_BASE,
  queue,
  onPlayVideo,
  onEnqueueVideo,
  missavGenres,
  missavSelectedGenre,
  missavVideos,
  missavPagination,
  missavSort,
  missavQuery,
  loadingMissav,
  onLoadMissav,
  njavGenres,
  njavSelectedGenre,
  njavVideos,
  njavPagination,
  njavSort,
  njavQuery,
  loadingNjavGenres,
  loadingNjavVideos,
  onRefreshNjavGenres,
  onLoadNjavGenreVideos,
  onSearchNjav,
  twrankPeriod,
  twrankVideos,
  twrankPagination,
  loadingTwrank,
  onLoadTwrank,
  stripchatCategory,
  stripchatQuery,
  stripchatVideos,
  stripchatPagination,
  loadingStripchat,
  onLoadStripchat,
  pornhubSort,
  pornhubQuery,
  pornhubVideos,
  pornhubPagination,
  loadingPornhub,
  onLoadPornhub,
  momongaCategory,
  momongaQuery,
  momongaItems,
  momongaPagination,
  loadingMomonga,
  onLoadMomonga,
  hitomiCategory,
  hitomiQuery,
  hitomiItems,
  hitomiPagination,
  loadingHitomi,
  onLoadHitomi,
  nukibooksCategory,
  nukibooksType,
  nukibooksQuery,
  nukibooksItems,
  nukibooksPagination,
  loadingNukibooks,
  onLoadNukibooks,
  mangarawSort,
  mangarawGenre,
  mangarawGenres,
  mangarawQuery,
  mangarawItems,
  mangarawPagination,
  loadingMangaraw,
  mangarawSelectedManga,
  loadingMangarawManga,
  onLoadMangaraw,
  onSelectMangarawManga,
  onBackMangarawList,
  onOpenMangarawChapter,
  pashalismCategory,
  pashalismQuery,
  pashalismItems,
  pashalismPagination,
  loadingPashalism,
  onLoadPashalism,
  eropuruPath,
  eropuruTitle,
  eropuruSort,
  eropuruCollections,
  eropuruItems,
  eropuruPagination,
  loadingEropuru,
  onLoadEropuru,
  onOpenGallery,
  xvideosQuery,
  xvideosVideos,
  xvideosPagination,
  loadingXvideos,
  onLoadXvideos,
  jableQuery,
  jableVideos,
  jablePagination,
  loadingJable,
  onLoadJable,
  xszavQuery,
  xszavVideos,
  xszavPagination,
  loadingXszav,
  onLoadXszav,
  epornerOrder,
  epornerQuery,
  epornerVideos,
  epornerPagination,
  loadingEporner,
  onLoadEporner,
  xhamsterCat,
  xhamsterQuery,
  xhamsterVideos,
  xhamsterPagination,
  loadingXhamster,
  onLoadXhamster,
  rule34videoSort,
  rule34videoQuery,
  rule34videoVideos,
  rule34videoPagination,
  loadingRule34video,
  onLoadRule34video,
  twidougaPeriod,
  twidougaVideos,
  twidougaPagination,
  loadingTwidouga,
  onLoadTwidouga,
  nhentaiSort,
  nhentaiQuery,
  nhentaiItems,
  nhentaiPagination,
  loadingNhentai,
  onLoadNhentai,
  ehentaiCat,
  ehentaiQuery,
  ehentaiItems,
  ehentaiPagination,
  loadingEhentai,
  onLoadEhentai,
  hkenMode,
  hkenQuery,
  hkenItems,
  hkenPagination,
  loadingHken,
  onLoadHken,
  minhCategory,
  minhQuery,
  minhItems,
  minhPagination,
  loadingMinh,
  onLoadMinh,
  onOpenNovel,
  pokakitoCategory,
  pokakitoTag,
  pokakitoQuery,
  pokakitoItems,
  pokakitoPagination,
  loadingPokakito,
  onLoadPokakito,
  buildHeaders,
  onEnqueueDownload,
  onOpenInMainPlayer,
  cfBlock = null,
  errorMessage = '',
  onNavigateTab,
  onRetryActiveSite,
  onClearError,
}: SiteBrowserViewProps) {
  const [genreFilter, setGenreFilter] = useState('');
  const [searchDraft, setSearchDraft] = useState('');
  const [mangarawChapterOrder, setMangarawChapterOrder] = useState<'desc' | 'asc'>('desc');

  const hasInlineNotice = Boolean(cfBlock || errorMessage);
  const activeSiteEmptyHandled =
    (activeSite === 'missav' && !loadingMissav && missavVideos.length === 0) ||
    (activeSite === 'xvideos' && !loadingXvideos && xvideosVideos.length === 0) ||
    (activeSite === 'jable' && !loadingJable && jableVideos.length === 0) ||
    (activeSite === 'xszav' && !loadingXszav && xszavVideos.length === 0) ||
    (activeSite === 'eporner' && !loadingEporner && epornerVideos.length === 0) ||
    (activeSite === 'xhamster' && !loadingXhamster && xhamsterVideos.length === 0) ||
    (activeSite === 'rule34video' && !loadingRule34video && rule34videoVideos.length === 0) ||
    (activeSite === 'twrank' && !loadingTwrank && twrankVideos.length === 0) ||
    (activeSite === 'twidouga' && !loadingTwidouga && twidougaVideos.length === 0) ||
    (activeSite === 'stripchat' && !loadingStripchat && stripchatVideos.length === 0) ||
    (activeSite === 'pornhub' && !loadingPornhub && pornhubVideos.length === 0) ||
    (activeSite === 'momonga' && !loadingMomonga && momongaItems.length === 0) ||
    (activeSite === 'hitomi' && !loadingHitomi && hitomiItems.length === 0) ||
    (activeSite === 'nhentai' && !loadingNhentai && nhentaiItems.length === 0) ||
    (activeSite === 'ehentai' && !loadingEhentai && ehentaiItems.length === 0) ||
    (activeSite === 'nukibooks' && !loadingNukibooks && nukibooksItems.length === 0) ||
    (activeSite === 'mangaraw' && !mangarawSelectedManga && !loadingMangaraw && mangarawItems.length === 0) ||
    (activeSite === 'pashalism' && !loadingPashalism && pashalismItems.length === 0) ||
    (activeSite === 'pokakito' && !loadingPokakito && pokakitoItems.length === 0) ||
    (activeSite === 'eropuru' &&
      !loadingEropuru &&
      eropuruCollections.length === 0 &&
      eropuruItems.length === 0) ||
    (activeSite === 'hken' && !loadingHken && hkenItems.length === 0) ||
    (activeSite === 'minh' && !loadingMinh && minhItems.length === 0) ||
    (activeSite === 'njavtv' &&
      ((njavSelectedGenre || njavQuery || njavVideos.length > 0)
        ? !loadingNjavVideos && njavVideos.length === 0
        : !loadingNjavGenres && njavGenres.length === 0));

  const renderInlineNotice = () => (
    <div className="space-y-3">
      {cfBlock && (
        <CloudflareNotice
          message={cfBlock.message}
          targetUrl={cfBlock.targetUrl}
          onNavigate={(tab) => onNavigateTab?.(tab)}
          onRetry={onRetryActiveSite}
        />
      )}
      {errorMessage && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/25 px-5 py-3.5 text-sm text-rose-200 flex items-center justify-between gap-4">
          <span>{errorMessage}</span>
          {onClearError && (
            <button
              type="button"
              onClick={onClearError}
              className="text-xs text-rose-300 hover:text-white whitespace-nowrap shrink-0"
            >
              閉じる
            </button>
          )}
        </div>
      )}
    </div>
  );

  useEffect(() => {
    if (activeSite === 'missav') setSearchDraft(missavQuery);
    else if (activeSite === 'njavtv') setSearchDraft(njavQuery);
    else if (activeSite === 'xvideos') setSearchDraft(xvideosQuery);
    else if (activeSite === 'jable') setSearchDraft(jableQuery);
    else if (activeSite === 'xszav') setSearchDraft(xszavQuery);
    else if (activeSite === 'eporner') setSearchDraft(epornerQuery);
    else if (activeSite === 'xhamster') setSearchDraft(xhamsterQuery);
    else if (activeSite === 'rule34video') setSearchDraft(rule34videoQuery);
    else if (activeSite === 'stripchat') setSearchDraft(stripchatQuery);
    else if (activeSite === 'pornhub') setSearchDraft(pornhubQuery);
    else if (activeSite === 'momonga') setSearchDraft(momongaQuery);
    else if (activeSite === 'hitomi') setSearchDraft(hitomiQuery);
    else if (activeSite === 'nhentai') setSearchDraft(nhentaiQuery);
    else if (activeSite === 'ehentai') setSearchDraft(ehentaiQuery);
    else if (activeSite === 'nukibooks') setSearchDraft(nukibooksQuery);
    else if (activeSite === 'mangaraw') setSearchDraft(mangarawQuery);
    else if (activeSite === 'pashalism') setSearchDraft(pashalismQuery);
    else if (activeSite === 'pokakito') setSearchDraft(pokakitoQuery);
    else if (activeSite === 'hken') setSearchDraft(hkenQuery);
    else if (activeSite === 'minh') setSearchDraft(minhQuery);
    else setSearchDraft('');
  }, [
    activeSite,
    missavQuery,
    njavQuery,
    xvideosQuery,
    jableQuery,
    xszavQuery,
    epornerQuery,
    xhamsterQuery,
    rule34videoQuery,
    stripchatQuery,
    pornhubQuery,
    momongaQuery,
    hitomiQuery,
    nhentaiQuery,
    ehentaiQuery,
    nukibooksQuery,
    mangarawQuery,
    pashalismQuery,
    pokakitoQuery,
    hkenQuery,
    minhQuery,
  ]);

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    const q = searchDraft.trim();
    if (activeSite === 'missav') {
      if (q) onLoadMissav({ mode: 'search', q, page: 1, sort: missavSort });
      else onLoadMissav({ mode: 'genres', page: 2, sort: missavSort });
    } else if (activeSite === 'njavtv') {
      onSearchNjav(q, 1, njavSort);
    } else if (activeSite === 'xvideos') {
      onLoadXvideos({ q, page: 1 });
    } else if (activeSite === 'jable') {
      onLoadJable({ q, page: 1 });
    } else if (activeSite === 'xszav') {
      onLoadXszav({ q, page: 1 });
    } else if (activeSite === 'eporner') {
      onLoadEporner({ order: epornerOrder, q, page: 1 });
    } else if (activeSite === 'xhamster') {
      onLoadXhamster({ cat: xhamsterCat, q, page: 1 });
    } else if (activeSite === 'rule34video') {
      onLoadRule34video({ sort: rule34videoSort, q, page: 1 });
    } else if (activeSite === 'stripchat') {
      onLoadStripchat({ category: stripchatCategory, q, page: 1 });
    } else if (activeSite === 'pornhub') {
      onLoadPornhub({ q, sort: pornhubSort, page: 1 });
    } else if (activeSite === 'momonga') {
      onLoadMomonga({ category: momongaCategory, q, page: 1 });
    } else if (activeSite === 'hitomi') {
      onLoadHitomi({ category: hitomiCategory, q, page: 1 });
    } else if (activeSite === 'nhentai') {
      onLoadNhentai({ sort: nhentaiSort, q, page: 1 });
    } else if (activeSite === 'ehentai') {
      onLoadEhentai({ cat: ehentaiCat, q, page: 1 });
    } else if (activeSite === 'nukibooks') {
      onLoadNukibooks({ category: nukibooksCategory, type: nukibooksType, q, page: 1 });
    } else if (activeSite === 'mangaraw') {
      onLoadMangaraw({ sort: mangarawSort, genre: mangarawGenre, q, page: 1 });
    } else if (activeSite === 'pashalism') {
      onLoadPashalism({ category: pashalismCategory, q, page: 1 });
    } else if (activeSite === 'pokakito') {
      onLoadPokakito({ category: '', tag: '', q, page: 1 });
    } else if (activeSite === 'hken') {
      onLoadHken({ mode: hkenMode, q, page: 1 });
    } else if (activeSite === 'minh') {
      onLoadMinh({ category: minhCategory, q, page: 1 });
    }
  };

  const renderPagination = (pagination: PaginationInfo, onPageChange: (nextPage: number) => void) => {
    if (!pagination.hasPrev && !pagination.hasNext) return null;
    return (
      <div className="flex items-center justify-center gap-3 pt-2">
        <button
          type="button"
          disabled={!pagination.hasPrev}
          onClick={() => onPageChange(Math.max(1, pagination.currentPage - 1))}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
        >
          <ChevronLeft className="w-4 h-4" />
          前へ
        </button>
        <span className="text-xs font-mono tabular-nums text-zinc-400">
          {pagination.currentPage}
          {pagination.totalPages ? ` / ${pagination.totalPages}` : ''}
        </span>
        <button
          type="button"
          disabled={!pagination.hasNext}
          onClick={() => onPageChange(pagination.currentPage + 1)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
        >
          次へ
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>
    );
  };

  const renderVideoGrid = (
    site: SiteId,
    videos: VideoCardItem[],
    loading: boolean,
    pagination: PaginationInfo,
    onPageChange: (nextPage: number) => void,
    emptyText: string,
  ) => {
    if (loading) {
      return (
        <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
          <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
          <span className="text-sm">動画リストを取得中...</span>
        </div>
      );
    }
    if (videos.length === 0) {
      if (hasInlineNotice) return renderInlineNotice();
      return (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
          <FolderSearch className="w-8 h-8 text-zinc-600 mx-auto" />
          <p className="text-sm text-zinc-300">{emptyText}</p>
        </div>
      );
    }

    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
          {videos.map((video) => {
            const queuedItem = queue.find(
              (q) =>
                (video.url && q.pageUrl === video.url) ||
                q.slug === video.slug ||
                (video.code && q.code === video.code && q.slug === video.slug),
            );
            return (
              <div key={`${site}-${video.slug}-${video.url}`} className="group space-y-2">
                <button
                  type="button"
                  onClick={() => onPlayVideo(site, video)}
                  className="w-full text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                >
                  <MediaThumbnail
                    src={video.thumbnail}
                    alt={video.title}
                    code={video.code}
                    apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                  />
                  <h3 className="px-0.5 text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                    {video.title}
                  </h3>
                </button>
                <div className="flex items-center justify-between gap-2 px-0.5 text-xs font-mono tabular-nums">
                  <div className="flex items-center gap-1.5 text-zinc-400 min-w-0 truncate">
                    <span className="text-rose-400 font-medium">{video.code}</span>
                    {video.duration && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{video.duration}</span>
                      </>
                    )}
                    {video.badge && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{video.badge}</span>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(queuedItem)}
                    onClick={() => onEnqueueVideo(site, video)}
                    className={`inline-flex items-center gap-1 font-sans text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                      queuedItem
                        ? 'text-emerald-400 cursor-default'
                        : 'text-zinc-400 hover:text-rose-400'
                    }`}
                  >
                    {queuedItem ? (
                      <>
                        <Check className="w-3 h-3" />
                        {queuedItem.status === 'queued'
                          ? '待機中'
                          : `${queuedItem.totalSegments > 0 ? Math.round((queuedItem.completedSegments / queuedItem.totalSegments) * 100) : 0}%`}
                      </>
                    ) : (
                      <>
                        <Download className="w-3 h-3" />
                        MP4キュー
                      </>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {renderPagination(pagination, onPageChange)}
      </div>
    );
  };

  const renderNovelGrid = (
    site: 'hken' | 'minh',
    items: NovelCardItem[],
    loading: boolean,
    pagination: PaginationInfo,
    onPageChange: (nextPage: number) => void,
    emptyText: string,
  ) => {
    if (loading) {
      return (
        <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
          <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
          <span className="text-sm">小説・体験談一覧を取得中...</span>
        </div>
      );
    }
    if (items.length === 0) {
      if (hasInlineNotice) return renderInlineNotice();
      return (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
          <BookOpenText className="w-8 h-8 text-zinc-600 mx-auto" />
          <p className="text-sm text-zinc-300">{emptyText}</p>
        </div>
      );
    }

    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {items.map((item) => (
            <button
              key={`${site}-${item.id}-${item.url}`}
              type="button"
              onClick={() => onOpenNovel(site, item)}
              className="group text-left rounded-xl border border-zinc-800/80 bg-[#111520] p-5 flex flex-col justify-between gap-3 transition-colors hover:border-zinc-600 hover:bg-[#151A28] focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
            >
              <div className="space-y-2.5">
                {item.thumbnail && (
                  <MediaThumbnail
                    src={item.thumbnail}
                    alt={item.title}
                    code={item.id}
                    apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                  />
                )}
                <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-zinc-400">
                  {item.category && (
                    <span className="text-rose-400 font-medium">{item.category}</span>
                  )}
                  {item.date && <span>{item.date}</span>}
                  {item.readTime && <span>{item.readTime}</span>}
                </div>
                <h3 className="text-sm sm:text-base font-semibold text-zinc-100 group-hover:text-rose-300 line-clamp-2 leading-snug">
                  {item.title}
                </h3>
                {item.excerpt && (
                  <p className="text-xs text-zinc-400 line-clamp-3 leading-relaxed">
                    {item.excerpt}
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-zinc-800/70 pt-2.5 text-xs text-zinc-400">
                <span className="truncate">{item.author ? `作者: ${item.author}` : site === 'hken' ? 'エチケン' : 'min-h'}</span>
                <span className="text-rose-400 font-medium shrink-0">本文を読む / DL</span>
              </div>
            </button>
          ))}
        </div>

        {renderPagination(pagination, onPageChange)}
      </div>
    );
  };

  return (
    <section className="space-y-6">
      {/* Site Switcher Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800/80 pb-5">
        <div className="inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-zinc-800/90 bg-[#111520] p-1">
          {SITE_TABS.map((tab) => {
            const isActive = activeSite === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setSearchDraft('');
                  onSelectSite(tab.id);
                }}
                className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'bg-rose-600 text-white'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {activeSite !== 'twrank' &&
          activeSite !== 'twidouga' &&
          activeSite !== 'eropuru' &&
          activeSite !== 'asmr' &&
          activeSite !== 'redgifs' &&
          activeSite !== 'booru' &&
          activeSite !== 'pixiv' &&
          activeSite !== 'longnovel' && (
          <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
            <div className="relative">
              <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchDraft}
                onChange={(e) => setSearchDraft(e.target.value)}
                placeholder={
                  activeSite === 'momonga'
                    ? '漫画・作家を検索...'
                    : activeSite === 'hitomi'
                      ? 'Hitomi.la を検索 (タグ/作家)...'
                      : activeSite === 'nhentai'
                        ? 'nhentai を検索 (japanese / タイトル)...'
                        : activeSite === 'ehentai'
                          ? 'E-Hentai を検索 (タグ/作品)...'
                          : activeSite === 'nukibooks'
                            ? 'NukiBooks を検索...'
                            : activeSite === 'mangaraw'
                              ? 'MangaRaw を検索 (2文字以上)...'
                              : activeSite === 'pashalism'
                                ? 'ぱしゃりずむを検索...'
                                : activeSite === 'pokakito'
                                  ? 'ポッカキットを検索 (キーワード)...'
                                  : activeSite === 'hken' || activeSite === 'minh'
                                    ? '小説・体験談を検索...'
                                    : activeSite === 'stripchat'
                                      ? '配信者名・キーワードを検索...'
                                      : activeSite === 'rule34video'
                                        ? 'Rule34Video タグ検索 (例: genshin, 3d)...'
                                        : '動画を検索（キーワード・品番）...'
                }
                className="w-56 sm:w-64 rounded-lg border border-zinc-800 bg-[#111520] pl-9 pr-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              />
            </div>
            <button
              type="submit"
              className="rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap shrink-0"
            >
              検索
            </button>
          </form>
        )}
      </div>

      {hasInlineNotice && !activeSiteEmptyHandled && renderInlineNotice()}

      {/* MISSAV VIEW */}
      {activeSite === 'missav' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {missavQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onLoadMissav({ mode: 'genres', page: 2, sort: missavSort });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    ジャンル一覧へ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  MissAV
                  {missavSelectedGenre ? ` · ${missavSelectedGenre.name}` : ''}
                  {missavQuery ? ` · 検索: ${missavQuery}` : ''}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                MissAV（自動ミラー切替・Recombee検索対応）からジャンル・動画を取得してHLS/HTML5再生します。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-zinc-500" />
              <select
                value={missavSort}
                onChange={(e) => {
                  const nextSort = e.target.value;
                  onLoadMissav({
                    mode: missavQuery ? 'search' : missavSelectedGenre ? 'genre' : 'genres',
                    genre: missavSelectedGenre,
                    q: missavQuery,
                    page: 1,
                    sort: nextSort,
                  });
                }}
                className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                {NJAV_SORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() =>
                  onLoadMissav({
                    mode: missavQuery ? 'search' : missavSelectedGenre ? 'genre' : 'genres',
                    genre: missavSelectedGenre,
                    q: missavQuery,
                    page: missavPagination.currentPage || (missavQuery ? 1 : 2),
                    sort: missavSort,
                    refresh: true,
                  })
                }
                disabled={loadingMissav}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingMissav ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {!missavQuery && missavGenres.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2.5">
              {missavGenres.slice(0, 36).map((genre) => {
                const isSelected = missavSelectedGenre?.slug === genre.slug;
                return (
                  <button
                    key={genre.slug}
                    type="button"
                    onClick={() =>
                      onLoadMissav({
                        mode: 'genre',
                        genre,
                        page: 1,
                        sort: missavSort,
                      })
                    }
                    className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-colors ${
                      isSelected
                        ? 'border-rose-500 bg-rose-600/15 text-white'
                        : 'border-zinc-800/90 bg-[#111520] text-zinc-300 hover:border-zinc-700 hover:text-white'
                    }`}
                  >
                    <span className="text-xs font-medium truncate">{genre.name}</span>
                    {genre.count && (
                      <span className="text-[11px] font-mono tabular-nums text-zinc-500 shrink-0">
                        {genre.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {renderVideoGrid(
            'missav',
            missavVideos,
            loadingMissav,
            missavPagination,
            (nextPage) =>
              onLoadMissav({
                mode: missavQuery ? 'search' : missavSelectedGenre ? 'genre' : 'genres',
                genre: missavSelectedGenre,
                q: missavQuery,
                page: nextPage,
                sort: missavSort,
              }),
            missavQuery
              ? `「${missavQuery}」に一致する動画が見つかりませんでした。別のキーワードや品番でお試しください。`
              : '表示できる動画がありません。Cloudflare ブロック時は「接続設定」の FlareSolverr 設定をご確認ください。',
          )}
        </div>
      )}

      {/* XVIDEOS VIEW */}
      {activeSite === 'xvideos' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {xvideosQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onLoadXvideos({ q: '', page: 1 });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    トップへ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  XVideos
                  {xvideosQuery ? ` · 検索: ${xvideosQuery}` : ''}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                xvideos.com の動画一覧・検索結果から HLS / 高画質 MP4 を抽出して再生・保存できます。
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                onLoadXvideos({ q: xvideosQuery, page: xvideosPagination.currentPage, refresh: true })
              }
              disabled={loadingXvideos}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingXvideos ? 'animate-spin' : ''}`} />
              再取得
            </button>
          </div>

          {renderVideoGrid(
            'xvideos',
            xvideosVideos,
            loadingXvideos,
            xvideosPagination,
            (nextPage) => onLoadXvideos({ q: xvideosQuery, page: nextPage }),
            xvideosQuery
              ? `「${xvideosQuery}」に一致する動画が見つかりませんでした。`
              : '動画一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* JABLE.TV VIEW */}
      {activeSite === 'jable' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {jableQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onLoadJable({ q: '', page: 1 });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    最新へ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  Jable.tv
                  {jableQuery ? ` · 検索: ${jableQuery}` : ' · 最新アップデート'}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                jable.tv の最新作品・検索から HLS ストリーム（およびミラーフォールバック）を再生・保存できます。
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                onLoadJable({ q: jableQuery, page: jablePagination.currentPage, refresh: true })
              }
              disabled={loadingJable}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingJable ? 'animate-spin' : ''}`} />
              再取得
            </button>
          </div>

          {renderVideoGrid(
            'jable',
            jableVideos,
            loadingJable,
            jablePagination,
            (nextPage) => onLoadJable({ q: jableQuery, page: nextPage }),
            jableQuery
              ? `「${jableQuery}」に一致する動画が見つかりませんでした。`
              : '動画一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* XSZ-AV VIEW */}
      {activeSite === 'xszav' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {xszavQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onLoadXszav({ q: '', page: 1 });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    一覧へ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  XSZ-AV (jp.xsz-av.com)
                  {xszavQuery ? ` · 検索: ${xszavQuery}` : ''}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                jp.xsz-av.com の作品一覧・検索からストリームを抽出して HLS / MP4 再生・保存できます。
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                onLoadXszav({ q: xszavQuery, page: xszavPagination.currentPage, refresh: true })
              }
              disabled={loadingXszav}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingXszav ? 'animate-spin' : ''}`} />
              再取得
            </button>
          </div>

          {renderVideoGrid(
            'xszav',
            xszavVideos,
            loadingXszav,
            xszavPagination,
            (nextPage) => onLoadXszav({ q: xszavQuery, page: nextPage }),
            xszavQuery
              ? `「${xszavQuery}」に一致する動画が見つかりませんでした。`
              : '動画一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* TWRANK VIEW */}
      {activeSite === 'twrank' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">Twrank · Twitter動画保存ランキング</h1>
              <p className="text-xs text-zinc-400">
                twrank.net の動画をクリックすると HTML5 / プロキシ再生および MP4 保存ができます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {TWRANK_PERIODS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => onLoadTwrank(p.value, 1)}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      twrankPeriod === p.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => onLoadTwrank(twrankPeriod, twrankPagination.currentPage, true)}
                disabled={loadingTwrank}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingTwrank ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderVideoGrid(
            'twrank',
            twrankVideos,
            loadingTwrank,
            twrankPagination,
            (nextPage) => onLoadTwrank(twrankPeriod, nextPage),
            '動画ランキングを取得できませんでした。',
          )}
        </div>
      )}

      {/* TWIDOUGA BACKUP VIEW */}
      {activeSite === 'twidouga' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">Twidouga · Twitter保存ランキング予備</h1>
              <p className="text-xs text-zinc-400">
                twidouga.net の動画をクリックすると直接 MP4 ストリーム再生および保存ができます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {TWIDOUGA_PERIODS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => onLoadTwidouga(p.value)}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      twidougaPeriod === p.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => onLoadTwidouga(twidougaPeriod, true)}
                disabled={loadingTwidouga}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingTwidouga ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderVideoGrid(
            'twidouga',
            twidougaVideos,
            loadingTwidouga,
            twidougaPagination,
            () => onLoadTwidouga(twidougaPeriod),
            'Twidouga からランキングを取得できませんでした。',
          )}
        </div>
      )}

      {/* EPORNER VIEW */}
      {activeSite === 'eporner' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {epornerQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onLoadEporner({ order: epornerOrder, q: '', page: 1 });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    一覧へ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  Eporner · 海外高画質 / 4K / 長尺
                  {epornerQuery ? ` · 検索: ${epornerQuery}` : ''}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                eporner.com から最大 1080p MP4 / HLS ストリームを抽出して再生・保存できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-zinc-500" />
              <select
                value={epornerOrder}
                onChange={(e) =>
                  onLoadEporner({ order: e.target.value, q: epornerQuery, page: 1 })
                }
                className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                {EPORNER_ORDERS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() =>
                  onLoadEporner({
                    order: epornerOrder,
                    q: epornerQuery,
                    page: epornerPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingEporner}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingEporner ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderVideoGrid(
            'eporner',
            epornerVideos,
            loadingEporner,
            epornerPagination,
            (nextPage) => onLoadEporner({ order: epornerOrder, q: epornerQuery, page: nextPage }),
            epornerQuery
              ? `「${epornerQuery}」に一致する動画が見つかりませんでした。`
              : 'Eporner の動画一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* XHAMSTER VIEW */}
      {activeSite === 'xhamster' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {xhamsterQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onLoadXhamster({ cat: xhamsterCat, q: '', page: 1 });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    一覧へ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  xHamster · 素人 / 個人撮影 / 人気動画
                  {xhamsterQuery ? ` · 検索: ${xhamsterQuery}` : ''}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                jp.xhamster.com の動画一覧・検索から HLS / MP4 ストリームを抽出して再生できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {XHAMSTER_CATS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => onLoadXhamster({ cat: c.value, q: '', page: 1 })}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !xhamsterQuery && xhamsterCat === c.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadXhamster({
                    cat: xhamsterCat,
                    q: xhamsterQuery,
                    page: xhamsterPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingXhamster}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingXhamster ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderVideoGrid(
            'xhamster',
            xhamsterVideos,
            loadingXhamster,
            xhamsterPagination,
            (nextPage) => onLoadXhamster({ cat: xhamsterCat, q: xhamsterQuery, page: nextPage }),
            xhamsterQuery
              ? `「${xhamsterQuery}」に一致する動画が見つかりませんでした。`
              : 'xHamster の動画一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* RULE34VIDEO (2D / 3D ANIME) VIEW */}
      {activeSite === 'rule34video' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {rule34videoQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onLoadRule34video({ sort: rule34videoSort, q: '', page: 1 });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    一覧へ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  Rule34Video · アダルトアニメ / 3Dアニメ特化
                  {rule34videoQuery ? ` · 検索: ${rule34videoQuery}` : ''}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                2D・3Dエロアニメ動画をタグ・作品名検索から高画質 MP4 で再生・保存できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {RULE34VIDEO_SORTS.map((s) => (
                  <button
                    key={s.value}
                    type="button"
                    onClick={() => onLoadRule34video({ sort: s.value, q: '', page: 1 })}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !rule34videoQuery && rule34videoSort === s.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadRule34video({
                    sort: rule34videoSort,
                    q: rule34videoQuery,
                    page: rule34videoPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingRule34video}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingRule34video ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderVideoGrid(
            'rule34video',
            rule34videoVideos,
            loadingRule34video,
            rule34videoPagination,
            (nextPage) =>
              onLoadRule34video({ sort: rule34videoSort, q: rule34videoQuery, page: nextPage }),
            rule34videoQuery
              ? `「${rule34videoQuery}」に一致するアニメが見つかりませんでした。`
              : 'Rule34Video の動画一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* STRIPCHAT LIVE VIEW */}
      {activeSite === 'stripchat' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {stripchatQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onLoadStripchat({ category: stripchatCategory, q: '', page: 1 });
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    配信一覧へ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  Stripchat · ライブ配信
                  {stripchatQuery ? ` · 検索: ${stripchatQuery}` : ''}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                stripchat.app のライブ配信をクリックすると HLS / HTML5 ストリームで再生できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {STRIPCHAT_CATEGORIES.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() =>
                      onLoadStripchat({ category: c.value, q: '', page: 1 })
                    }
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !stripchatQuery && stripchatCategory === c.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadStripchat({
                    category: stripchatCategory,
                    q: stripchatQuery,
                    page: stripchatPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingStripchat}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingStripchat ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderVideoGrid(
            'stripchat',
            stripchatVideos,
            loadingStripchat,
            stripchatPagination,
            (nextPage) =>
              onLoadStripchat({
                category: stripchatCategory,
                q: stripchatQuery,
                page: nextPage,
              }),
            stripchatQuery
              ? `「${stripchatQuery}」に一致する配信が見つかりませんでした。`
              : '配信一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* PORNHUB VIEW */}
      {activeSite === 'pornhub' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                Pornhub
                {pornhubQuery ? ` · 検索: ${pornhubQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                jp.pornhub.com の動画一覧・検索から HLS ストリームを抽出して再生できます。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-zinc-500" />
              <select
                value={pornhubSort}
                onChange={(e) =>
                  onLoadPornhub({ q: pornhubQuery, sort: e.target.value, page: 1 })
                }
                className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                {PORNHUB_SORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() =>
                  onLoadPornhub({
                    q: pornhubQuery,
                    sort: pornhubSort,
                    page: pornhubPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingPornhub}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingPornhub ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderVideoGrid(
            'pornhub',
            pornhubVideos,
            loadingPornhub,
            pornhubPagination,
            (nextPage) =>
              onLoadPornhub({ q: pornhubQuery, sort: pornhubSort, page: nextPage }),
            '動画一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* MOMON-GA MANGA VIEW */}
      {activeSite === 'momonga' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                momon-ga · 漫画リーダー（Base64変換）
                {momongaQuery ? ` · 検索: ${momongaQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                momon-ga.la のサムネイルと漫画ページ画像をサーバー側で Base64 に変換して表示・保存します。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {MOMONGA_CATEGORIES.map((cat) => (
                  <button
                    key={cat.value}
                    type="button"
                    onClick={() =>
                      onLoadMomonga({ category: cat.value, q: '', page: 1 })
                    }
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !momongaQuery && momongaCategory === cat.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadMomonga({
                    category: momongaCategory,
                    q: momongaQuery,
                    page: momongaPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingMomonga}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingMomonga ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {loadingMomonga ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-sm">漫画一覧を取得しサムネイルを Base64 変換中...</span>
            </div>
          ) : momongaItems.length === 0 ? (
            hasInlineNotice ? (
              renderInlineNotice()
            ) : (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
                <BookOpen className="w-8 h-8 text-zinc-600 mx-auto" />
                <p className="text-sm text-zinc-300">漫画作品が見つかりませんでした。</p>
              </div>
            )
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                {momongaItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onOpenGallery('momonga', item)}
                    className="group text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                  >
                    <MediaThumbnail
                      src={item.thumbnail}
                      alt={item.title}
                      code={item.id}
                      portrait
                      apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                    />
                    <div className="space-y-1 px-0.5">
                      <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                        {item.title}
                      </h3>
                      {(item.date || item.likes) && (
                        <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-zinc-500">
                          {item.date && <span>{item.date}</span>}
                          {item.date && item.likes && <span aria-hidden="true">·</span>}
                          {item.likes && <span>{item.likes}</span>}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>

              {renderPagination(momongaPagination, (nextPage) =>
                onLoadMomonga({
                  category: momongaCategory,
                  q: momongaQuery,
                  page: nextPage,
                }),
              )}
            </div>
          )}
        </div>
      )}

      {/* HITOMI.LA MANGA VIEW */}
      {activeSite === 'hitomi' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                Hitomi.la · 日本語ギャラリー（Base64変換）
                {hitomiQuery ? ` · 検索: ${hitomiQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                hitomi.la の作品画像・サムネイルをサーバー経由で Base64 変換して安全に表示・CBZ/PDF/EPUB保存します。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {HITOMI_CATEGORIES.map((cat) => (
                  <button
                    key={cat.value}
                    type="button"
                    onClick={() => onLoadHitomi({ category: cat.value, q: '', page: 1 })}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !hitomiQuery && hitomiCategory === cat.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadHitomi({
                    category: hitomiCategory,
                    q: hitomiQuery,
                    page: hitomiPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingHitomi}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingHitomi ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {loadingHitomi ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-sm">Hitomi.la 一覧を取得しサムネイルを Base64 変換中...</span>
            </div>
          ) : hitomiItems.length === 0 ? (
            hasInlineNotice ? (
              renderInlineNotice()
            ) : (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
                <BookOpen className="w-8 h-8 text-zinc-600 mx-auto" />
                <p className="text-sm text-zinc-300">作品が見つかりませんでした。</p>
              </div>
            )
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                {hitomiItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onOpenGallery('hitomi', item)}
                    className="group text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                  >
                    <MediaThumbnail
                      src={item.thumbnail}
                      alt={item.title}
                      code={item.id}
                      portrait
                      apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                    />
                    <div className="space-y-1 px-0.5">
                      <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                        {item.title}
                      </h3>
                      {(item.label || item.date || item.countText) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-zinc-500">
                          {item.label && <span className="text-rose-400 truncate max-w-[140px]">{item.label}</span>}
                          {item.countText && <span>{item.countText}</span>}
                          {item.date && <span>{item.date}</span>}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>

              {renderPagination(hitomiPagination, (nextPage) =>
                onLoadHitomi({
                  category: hitomiCategory,
                  q: hitomiQuery,
                  page: nextPage,
                }),
              )}
            </div>
          )}
        </div>
      )}

      {/* NHENTAI MANGA VIEW */}
      {activeSite === 'nhentai' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                nhentai · 漫画・同人誌（Base64変換）
                {nhentaiQuery ? ` · 検索: ${nhentaiQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                nhentai.net の同人誌・CG集をサムネイル付きで探し、Base64 画像リーダーで閲覧・CBZ/PDF保存できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {nhentaiQuery && (
                <div className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                  {NHENTAI_SORTS.map((s) => (
                    <button
                      key={s.value}
                      type="button"
                      onClick={() => onLoadNhentai({ sort: s.value, q: nhentaiQuery, page: 1 })}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                        nhentaiSort === s.value
                          ? 'bg-rose-600 text-white'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                onClick={() =>
                  onLoadNhentai({
                    sort: nhentaiSort,
                    q: nhentaiQuery,
                    page: nhentaiPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingNhentai}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingNhentai ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {loadingNhentai ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-sm">nhentai 一覧を取得しサムネイルを Base64 変換中...</span>
            </div>
          ) : nhentaiItems.length === 0 ? (
            hasInlineNotice ? (
              renderInlineNotice()
            ) : (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
                <BookOpen className="w-8 h-8 text-zinc-600 mx-auto" />
                <p className="text-sm text-zinc-300">作品が見つかりませんでした。</p>
              </div>
            )
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                {nhentaiItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onOpenGallery('nhentai', item)}
                    className="group text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                  >
                    <MediaThumbnail
                      src={item.thumbnail}
                      alt={item.title}
                      code={item.id}
                      portrait
                      apiBaseUrl={apiBaseUrl}
                      cdnBaseUrl={cdnBaseUrl}
                    />
                    <div className="space-y-1 px-0.5">
                      <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                        {item.title}
                      </h3>
                      {(item.label || item.countText) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-zinc-500">
                          {item.label && <span className="text-rose-400 truncate max-w-[140px]">{item.label}</span>}
                          {item.countText && <span>{item.countText}</span>}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>

              {renderPagination(nhentaiPagination, (nextPage) =>
                onLoadNhentai({
                  sort: nhentaiSort,
                  q: nhentaiQuery,
                  page: nextPage,
                }),
              )}
            </div>
          )}
        </div>
      )}

      {/* E-HENTAI MANGA / CG VIEW */}
      {activeSite === 'ehentai' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                E-Hentai · CG集 / 同人誌（Base64変換）
                {ehentaiQuery ? ` · 検索: ${ehentaiQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                e-hentai.org のフルカラーCG集・同人誌・漫画を検索し、全ページ Base64 変換で閲覧・保存できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {EHENTAI_CATS.map((cat) => (
                  <button
                    key={cat.value || 'all'}
                    type="button"
                    onClick={() => onLoadEhentai({ cat: cat.value, q: ehentaiQuery, page: 1 })}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      ehentaiCat === cat.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadEhentai({
                    cat: ehentaiCat,
                    q: ehentaiQuery,
                    page: ehentaiPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingEhentai}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingEhentai ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {loadingEhentai ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-sm">E-Hentai 一覧を取得しサムネイルを Base64 変換中...</span>
            </div>
          ) : ehentaiItems.length === 0 ? (
            hasInlineNotice ? (
              renderInlineNotice()
            ) : (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
                <BookOpen className="w-8 h-8 text-zinc-600 mx-auto" />
                <p className="text-sm text-zinc-300">作品が見つかりませんでした。</p>
              </div>
            )
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                {ehentaiItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onOpenGallery('ehentai', item)}
                    className="group text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                  >
                    <MediaThumbnail
                      src={item.thumbnail}
                      alt={item.title}
                      code={item.id}
                      portrait
                      apiBaseUrl={apiBaseUrl}
                      cdnBaseUrl={cdnBaseUrl}
                    />
                    <div className="space-y-1 px-0.5">
                      <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                        {item.title}
                      </h3>
                      {(item.label || item.countText || item.date) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-zinc-500">
                          {item.label && <span className="text-rose-400 truncate max-w-[140px]">{item.label}</span>}
                          {item.countText && <span>{item.countText}</span>}
                          {item.date && <span>{item.date}</span>}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>

              {renderPagination(ehentaiPagination, (nextPage) =>
                onLoadEhentai({
                  cat: ehentaiCat,
                  q: ehentaiQuery,
                  page: nextPage,
                }),
              )}
            </div>
          )}
        </div>
      )}

      {/* NUKIBOOKS MANGA VIEW */}
      {activeSite === 'nukibooks' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                NukiBooks · 漫画リーダー（Base64変換）
                {nukibooksQuery ? ` · 検索: ${nukibooksQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                nukibooks.com の作品・ページ画像をすべて Base64 に変換して閲覧・保存できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {NUKIBOOKS_CATEGORIES.map((cat) => (
                  <button
                    key={cat.value || 'home'}
                    type="button"
                    onClick={() =>
                      onLoadNukibooks({
                        category: cat.value,
                        type: nukibooksType,
                        q: '',
                        page: 1,
                      })
                    }
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !nukibooksQuery && nukibooksCategory === cat.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              {!nukibooksQuery && /^[124]$/.test(nukibooksCategory) && (
                <select
                  value={nukibooksType}
                  onChange={(e) =>
                    onLoadNukibooks({
                      category: nukibooksCategory,
                      type: e.target.value,
                      q: '',
                      page: 1,
                    })
                  }
                  className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                >
                  {NUKIBOOKS_SORTS.map((s) => (
                    <option key={s.value || 'latest'} value={s.value}>
                      {s.label}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                onClick={() =>
                  onLoadNukibooks({
                    category: nukibooksCategory,
                    type: nukibooksType,
                    q: nukibooksQuery,
                    page: nukibooksPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingNukibooks}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingNukibooks ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {loadingNukibooks ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-sm">NukiBooks 一覧を取得しサムネイルを Base64 変換中...</span>
            </div>
          ) : nukibooksItems.length === 0 ? (
            hasInlineNotice ? (
              renderInlineNotice()
            ) : (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
                <BookOpen className="w-8 h-8 text-zinc-600 mx-auto" />
                <p className="text-sm text-zinc-300">作品が見つかりませんでした。</p>
              </div>
            )
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                {nukibooksItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onOpenGallery('nukibooks', item)}
                    className="group text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                  >
                    <MediaThumbnail
                      src={item.thumbnail}
                      alt={item.title}
                      code={item.id}
                      portrait
                      apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                    />
                    <div className="space-y-1 px-0.5">
                      <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                        {item.title}
                      </h3>
                      {(item.label || item.date || item.countText) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-zinc-500">
                          {item.label && <span className="text-rose-400 truncate max-w-[140px]">{item.label}</span>}
                          {item.countText && <span>{item.countText}</span>}
                          {item.date && <span>{item.date}</span>}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>

              {renderPagination(nukibooksPagination, (nextPage) =>
                onLoadNukibooks({
                  category: nukibooksCategory,
                  type: nukibooksType,
                  q: nukibooksQuery,
                  page: nextPage,
                }),
              )}
            </div>
          )}
        </div>
      )}

      {/* MANGARAW MANGA VIEW */}
      {activeSite === 'mangaraw' && (
        <div className="space-y-6">
          {loadingMangarawManga ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-sm">MangaRaw 作品情報とチャプター一覧を取得中...</span>
            </div>
          ) : mangarawSelectedManga ? (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={onBackMangarawList}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  作品一覧へ戻る
                </button>
                {mangarawSelectedManga.chapters.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {mangarawSelectedManga.chapters.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenMangarawChapter(
                            mangarawSelectedManga.chapters[
                              mangarawSelectedManga.chapters.length - 1
                            ].id,
                          )
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-[#111520] px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors"
                      >
                        <BookOpen className="w-3.5 h-3.5" />
                        最初から読む (
                        {
                          mangarawSelectedManga.chapters[
                            mangarawSelectedManga.chapters.length - 1
                          ].title
                        }
                        )
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenMangarawChapter(mangarawSelectedManga.chapters[0].id)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
                    >
                      <BookOpen className="w-3.5 h-3.5" />
                      最新話を読む ({mangarawSelectedManga.chapters[0].title})
                    </button>
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-5 flex flex-col sm:flex-row gap-6">
                <div className="w-40 sm:w-44 shrink-0 mx-auto sm:mx-0">
                  <MediaThumbnail
                    src={mangarawSelectedManga.thumbnail}
                    alt={mangarawSelectedManga.title}
                    code={String(mangarawSelectedManga.id)}
                    portrait
                    apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                  />
                </div>
                <div className="space-y-3 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                    {mangarawSelectedManga.status && (
                      <span className="rounded-md border border-zinc-700 bg-[#0A0D14] px-2 py-0.5 text-emerald-400">
                        {mangarawSelectedManga.status}
                      </span>
                    )}
                    <span className="text-zinc-400">
                      全 {mangarawSelectedManga.chapterCount ?? mangarawSelectedManga.chapters.length} 話
                    </span>
                  </div>
                  <h2 className="text-xl font-bold text-white leading-snug">
                    {mangarawSelectedManga.title}
                  </h2>
                  {mangarawSelectedManga.alternative && (
                    <p className="text-xs text-zinc-400 line-clamp-2">
                      {mangarawSelectedManga.alternative}
                    </p>
                  )}
                  {mangarawSelectedManga.genres.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {mangarawSelectedManga.genres.map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => {
                            onBackMangarawList();
                            onLoadMangaraw({ sort: mangarawSort, genre: String(g.id), q: '', page: 1 });
                          }}
                          className="rounded-md border border-zinc-800 bg-[#0A0D14] px-2.5 py-1 text-[11px] text-zinc-300 hover:border-rose-500 hover:text-white transition-colors"
                        >
                          {g.name}
                        </button>
                      ))}
                    </div>
                  )}
                  {mangarawSelectedManga.description && (
                    <p className="text-xs text-zinc-300 leading-relaxed whitespace-pre-line">
                      {mangarawSelectedManga.description}
                    </p>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-5 space-y-4">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold text-white">
                    チャプター一覧（クリックで全ページ Base64 変換して表示）
                  </h3>
                  <button
                    type="button"
                    onClick={() =>
                      setMangarawChapterOrder((o) => (o === 'desc' ? 'asc' : 'desc'))
                    }
                    className="rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-300 hover:text-white hover:border-zinc-700 transition-colors"
                  >
                    {mangarawChapterOrder === 'desc' ? '新しい順' : '古い順'}
                  </button>
                </div>

                {mangarawSelectedManga.chapters.length === 0 ? (
                  <p className="text-sm text-zinc-400">チャプターが見つかりませんでした。</p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {(mangarawChapterOrder === 'desc'
                      ? mangarawSelectedManga.chapters
                      : [...mangarawSelectedManga.chapters].reverse()
                    ).map((ch) => (
                      <button
                        key={ch.id}
                        type="button"
                        onClick={() => onOpenMangarawChapter(ch.id)}
                        className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-[#0A0D14] px-3.5 py-2.5 text-left hover:border-rose-500/70 hover:bg-zinc-900 transition-colors"
                      >
                        <span className="text-xs font-medium text-zinc-200 truncate">
                          {ch.title}
                        </span>
                        {ch.createdAt && (
                          <span className="text-[11px] font-mono text-zinc-500 shrink-0">
                            {ch.createdAt}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    {(mangarawQuery || mangarawGenre) && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchDraft('');
                          onLoadMangaraw({ sort: mangarawSort, genre: '', q: '', page: 1 });
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                      >
                        <ArrowLeft className="w-3.5 h-3.5" />
                        全作品へ
                      </button>
                    )}
                    <h1 className="text-xl font-bold text-white">
                      MangaRaw · 漫画リーダー（Base64変換）
                      {mangarawQuery ? ` · 検索: ${mangarawQuery}` : ''}
                    </h1>
                  </div>
                  <p className="text-xs text-zinc-400">
                    mangaraw.co.uk の表紙・チャプター画像をすべてサーバー経由で Base64 変換して安全に表示・保存します。
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!mangarawQuery && (
                    <div className="flex items-center gap-1.5">
                      <SlidersHorizontal className="w-4 h-4 text-zinc-500" />
                      <select
                        value={mangarawSort}
                        onChange={(e) =>
                          onLoadMangaraw({
                            sort: e.target.value,
                            genre: mangarawGenre,
                            q: '',
                            page: 1,
                          })
                        }
                        className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                      >
                        {MANGARAW_SORTS.map((s) => (
                          <option key={s.value} value={s.value}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      onLoadMangaraw({
                        sort: mangarawSort,
                        genre: mangarawGenre,
                        q: mangarawQuery,
                        page: mangarawPagination.currentPage,
                        refresh: true,
                      })
                    }
                    disabled={loadingMangaraw}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingMangaraw ? 'animate-spin' : ''}`} />
                    再取得
                  </button>
                </div>
              </div>

              {!mangarawQuery && mangarawGenres.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      onLoadMangaraw({ sort: mangarawSort, genre: '', q: '', page: 1 })
                    }
                    className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                      !mangarawGenre
                        ? 'border-rose-500 bg-rose-600/20 text-white'
                        : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:border-zinc-700 hover:text-white'
                    }`}
                  >
                    すべて
                  </button>
                  {mangarawGenres.map((g) => {
                    const isSelected = mangarawGenre === String(g.id);
                    return (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() =>
                          onLoadMangaraw({
                            sort: mangarawSort,
                            genre: String(g.id),
                            q: '',
                            page: 1,
                          })
                        }
                        className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                          isSelected
                            ? 'border-rose-500 bg-rose-600/20 text-white'
                            : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:border-zinc-700 hover:text-white'
                        }`}
                      >
                        {g.name}
                      </button>
                    );
                  })}
                </div>
              )}

              {loadingMangaraw ? (
                <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
                  <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
                  <span className="text-sm">MangaRaw 一覧を取得しサムネイルを Base64 変換中...</span>
                </div>
              ) : mangarawItems.length === 0 ? (
                hasInlineNotice ? (
                  renderInlineNotice()
                ) : (
                  <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
                    <BookOpen className="w-8 h-8 text-zinc-600 mx-auto" />
                    <p className="text-sm text-zinc-300">作品が見つかりませんでした。</p>
                  </div>
                )
              ) : (
                <div className="space-y-6">
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                    {mangarawItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onSelectMangarawManga(item.id)}
                        className="group text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                      >
                        <MediaThumbnail
                          src={item.thumbnail}
                          alt={item.title}
                          code={item.id}
                          portrait
                          apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                        />
                        <div className="space-y-1 px-0.5">
                          <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                            {item.title}
                          </h3>
                          {(item.label || item.date) && (
                            <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-zinc-500">
                              {item.label && (
                                <span className="text-rose-400 truncate max-w-[140px]">
                                  {item.label}
                                </span>
                              )}
                              {item.date && <span>{item.date}</span>}
                            </div>
                          )}
                        </div>
                      </button>
                    ))}
                  </div>

                  {renderPagination(mangarawPagination, (nextPage) =>
                    onLoadMangaraw({
                      sort: mangarawSort,
                      genre: mangarawGenre,
                      q: mangarawQuery,
                      page: nextPage,
                    }),
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* PASHALISM IMAGE VIEW */}
      {activeSite === 'pashalism' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                ぱしゃりずむ · 画像まとめ（Base64変換）
                {pashalismQuery ? ` · 検索: ${pashalismQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                pashalism.com のまとめ記事を開くと、すべての画像を Base64 に変換して表示します。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {PASHALISM_CATEGORIES.map((cat) => (
                  <button
                    key={cat.value || 'all'}
                    type="button"
                    onClick={() =>
                      onLoadPashalism({ category: cat.value, q: '', page: 1 })
                    }
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !pashalismQuery && pashalismCategory === cat.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadPashalism({
                    category: pashalismCategory,
                    q: pashalismQuery,
                    page: pashalismPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingPashalism}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingPashalism ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {loadingPashalism ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-sm">記事一覧を取得しサムネイルを Base64 変換中...</span>
            </div>
          ) : pashalismItems.length === 0 ? (
            hasInlineNotice ? (
              renderInlineNotice()
            ) : (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
                <ImageIcon className="w-8 h-8 text-zinc-600 mx-auto" />
                <p className="text-sm text-zinc-300">記事が見つかりませんでした。</p>
              </div>
            )
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
                {pashalismItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onOpenGallery('pashalism', item)}
                    className="group text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                  >
                    <MediaThumbnail
                      src={item.thumbnail}
                      alt={item.title}
                      code={item.id}
                      apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                    />
                    <div className="space-y-1 px-0.5">
                      <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                        {item.title}
                      </h3>
                      {(item.label || item.date) && (
                        <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-zinc-500">
                          {item.label && <span className="text-rose-400">{item.label}</span>}
                          {item.label && item.date && <span aria-hidden="true">·</span>}
                          {item.date && <span>{item.date}</span>}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>

              {renderPagination(pashalismPagination, (nextPage) =>
                onLoadPashalism({
                  category: pashalismCategory,
                  q: pashalismQuery,
                  page: nextPage,
                }),
              )}
            </div>
          )}
        </div>
      )}

      {/* EROPURU IMAGE VIEW */}
      {activeSite === 'eropuru' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {eropuruPath !== '/' && (
                  <button
                    type="button"
                    onClick={() => onLoadEropuru({ path: '/', p: 1, s: '' })}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    トップへ
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  {eropuruTitle || 'エロプル · 画像ギャラリー（Base64変換）'}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                eropuru.com の特集・ジャンルから作品ギャラリーを開き、すべての画像を Base64 変換して表示します。
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {eropuruItems.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <SlidersHorizontal className="w-4 h-4 text-zinc-500" />
                  <select
                    value={eropuruSort}
                    onChange={(e) =>
                      onLoadEropuru({ path: eropuruPath, p: 1, s: e.target.value })
                    }
                    className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  >
                    {EROPURU_SORTS.map((o) => (
                      <option key={o.value || 'default'} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <button
                type="button"
                onClick={() =>
                  onLoadEropuru({
                    path: eropuruPath,
                    p: eropuruPagination.currentPage,
                    s: eropuruSort,
                    refresh: true,
                  })
                }
                disabled={loadingEropuru}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingEropuru ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {EROPURU_GENRES.map((g) => {
              const isSelected = eropuruPath === g.path;
              return (
                <button
                  key={g.path}
                  type="button"
                  onClick={() => onLoadEropuru({ path: g.path, p: 1, s: '' })}
                  className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    isSelected
                      ? 'border-rose-500 bg-rose-600/20 text-white'
                      : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:border-zinc-700 hover:text-white'
                  }`}
                >
                  {g.label}
                </button>
              );
            })}
          </div>

          {loadingEropuru ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-sm">エロプルを取得しサムネイルを Base64 変換中...</span>
            </div>
          ) : eropuruCollections.length === 0 && eropuruItems.length === 0 ? (
            hasInlineNotice ? (
              renderInlineNotice()
            ) : (
              <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-2">
                <ImageIcon className="w-8 h-8 text-zinc-600 mx-auto" />
                <p className="text-sm text-zinc-300">ギャラリー項目を取得できませんでした。</p>
              </div>
            )
          ) : (
            <div className="space-y-8">
              {eropuruCollections.length > 0 && (
                <div className="space-y-3">
                  <h2 className="text-sm font-semibold text-zinc-300">特集・ジャンル一覧</h2>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
                    {eropuruCollections.map((col) => (
                      <button
                        key={col.url}
                        type="button"
                        onClick={() => {
                          try {
                            const pathname = new URL(col.url).pathname;
                            onLoadEropuru({ path: pathname, p: 1, s: '' });
                          } catch {
                            onLoadEropuru({ path: col.url, p: 1, s: '' });
                          }
                        }}
                        className="group text-left space-y-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                      >
                        <MediaThumbnail
                          src={col.thumbnail}
                          alt={col.title}
                          code={col.id}
                          apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                        />
                        <h3 className="px-0.5 text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                          {col.title}
                        </h3>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {eropuruItems.length > 0 && (
                <div className="space-y-4">
                  <h2 className="text-sm font-semibold text-zinc-300">
                    作品ギャラリー（クリックでサンプル画像を Base64 表示）
                  </h2>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                    {eropuruItems.map((item) => (
                      <button
                        key={item.url}
                        type="button"
                        onClick={() => onOpenGallery('eropuru', item)}
                        className="group text-left space-y-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-lg"
                      >
                        <MediaThumbnail
                          src={item.thumbnail}
                          alt={item.title}
                          code={item.id}
                          portrait
                          apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                        />
                        <div className="space-y-1 px-0.5">
                          <h3 className="text-sm font-medium text-zinc-200 group-hover:text-white line-clamp-2 leading-snug">
                            {item.title}
                          </h3>
                          {(item.label || item.date) && (
                            <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-zinc-500 truncate">
                              {item.label && <span className="truncate">{item.label}</span>}
                              {item.label && item.date && <span aria-hidden="true">·</span>}
                              {item.date && <span className="shrink-0">{item.date}</span>}
                            </div>
                          )}
                        </div>
                      </button>
                    ))}
                  </div>

                  {renderPagination(eropuruPagination, (nextPage) =>
                    onLoadEropuru({
                      path: eropuruPath,
                      p: nextPage,
                      s: eropuruSort,
                    }),
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* HKEN NOVEL VIEW */}
      {activeSite === 'hken' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                エチケン (h-ken.net/txt) · 小説検索・保存
                {hkenQuery ? ` · 検索: ${hkenQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                官能小説を検索・全文読込（複数ページ連結・挿絵Base64対応）し、TXT / HTML / EPUB / Markdown で保存できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {HKEN_MODES.map((m) => (
                  <button
                    key={m.value}
                    type="button"
                    onClick={() => onLoadHken({ mode: m.value, q: '', page: 1 })}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !hkenQuery && hkenMode === m.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadHken({
                    mode: hkenMode,
                    q: hkenQuery,
                    page: hkenPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingHken}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingHken ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderNovelGrid(
            'hken',
            hkenItems,
            loadingHken,
            hkenPagination,
            (nextPage) => onLoadHken({ mode: hkenMode, q: hkenQuery, page: nextPage }),
            hkenQuery
              ? `「${hkenQuery}」に一致する作品が見つかりませんでした。`
              : '作品一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* MIN-H NOVEL VIEW */}
      {activeSite === 'minh' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-white">
                みんなのエッチ体験 (min-h.com) · 検索・保存
                {minhQuery ? ` · 検索: ${minhQuery}` : ''}
              </h1>
              <p className="text-xs text-zinc-400">
                体験談をカテゴリー・検索から開き、記事内画像を Base64 埋め込み済みで TXT / HTML / EPUB / Markdown 保存できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] p-1">
                {MINH_CATEGORIES.map((cat) => (
                  <button
                    key={cat.value || 'all'}
                    type="button"
                    onClick={() => onLoadMinh({ category: cat.value, q: '', page: 1 })}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      !minhQuery && minhCategory === cat.value
                        ? 'bg-rose-600 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() =>
                  onLoadMinh({
                    category: minhCategory,
                    q: minhQuery,
                    page: minhPagination.currentPage,
                    refresh: true,
                  })
                }
                disabled={loadingMinh}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingMinh ? 'animate-spin' : ''}`} />
                再取得
              </button>
            </div>
          </div>

          {renderNovelGrid(
            'minh',
            minhItems,
            loadingMinh,
            minhPagination,
            (nextPage) =>
              onLoadMinh({ category: minhCategory, q: minhQuery, page: nextPage }),
            minhQuery
              ? `「${minhQuery}」に一致する体験談が見つかりませんでした。`
              : '記事一覧を取得できませんでした。',
          )}
        </div>
      )}

      {/* NJAVTV VIEW */}
      {activeSite === 'njavtv' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {njavQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      onSearchNjav('', 1, njavSort);
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-[#111520] px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    ジャンル一覧へ戻る
                  </button>
                )}
                <h1 className="text-xl font-bold text-white">
                  njavtv
                  {njavSelectedGenre ? ` · ${njavSelectedGenre.name}` : ''}
                  {njavQuery ? ` · 検索: ${njavQuery}` : ''}
                </h1>
              </div>
              <p className="text-xs text-zinc-400">
                njavtv.com のジャンル一覧・作品検索から HLS ストリームを抽出して再生・MP4保存できます。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!njavQuery && (
                <input
                  type="text"
                  value={genreFilter}
                  onChange={(e) => setGenreFilter(e.target.value)}
                  placeholder="ジャンル名で絞り込み..."
                  className="w-44 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                />
              )}
              <select
                value={njavSort}
                onChange={(e) => {
                  const nextSort = e.target.value;
                  if (njavQuery) onSearchNjav(njavQuery, 1, nextSort);
                  else if (njavSelectedGenre)
                    onLoadNjavGenreVideos(njavSelectedGenre, 1, nextSort);
                }}
                className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                {NJAV_SORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => {
                  if (njavQuery) onSearchNjav(njavQuery, njavPagination.currentPage, njavSort, true);
                  else if (njavSelectedGenre)
                    onLoadNjavGenreVideos(njavSelectedGenre, njavPagination.currentPage, njavSort, true);
                  else onRefreshNjavGenres(true);
                }}
                disabled={loadingNjavGenres || loadingNjavVideos}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    loadingNjavGenres || loadingNjavVideos ? 'animate-spin' : ''
                  }`}
                />
                {njavQuery ? '再検索' : 'ジャンル再取得'}
              </button>
            </div>
          </div>

          {!njavQuery &&
            (loadingNjavGenres ? (
              <div className="py-12 flex flex-col items-center justify-center gap-3 text-zinc-400">
                <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
                <span className="text-sm">ジャンル一覧を取得中...</span>
              </div>
            ) : njavGenres.length > 0 ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2.5">
                {njavGenres
                  .filter((g) => {
                    const q = genreFilter.trim().toLowerCase();
                    return !q || g.name.toLowerCase().includes(q) || g.slug.toLowerCase().includes(q);
                  })
                  .map((genre) => {
                    const isSelected = njavSelectedGenre?.slug === genre.slug;
                    return (
                      <button
                        key={genre.slug}
                        type="button"
                        onClick={() => onLoadNjavGenreVideos(genre, 1, njavSort)}
                        className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-colors ${
                          isSelected
                            ? 'border-rose-500 bg-rose-600/15 text-white'
                            : 'border-zinc-800/90 bg-[#111520] text-zinc-300 hover:border-zinc-700 hover:text-white'
                        }`}
                      >
                        <span className="text-xs font-medium truncate">{genre.name}</span>
                        {genre.count && (
                          <span className="text-[11px] font-mono tabular-nums text-zinc-500 shrink-0">
                            {genre.count}
                          </span>
                        )}
                      </button>
                    );
                  })}
              </div>
            ) : !njavSelectedGenre && !njavVideos.length && hasInlineNotice ? (
              renderInlineNotice()
            ) : null)}

          {(njavSelectedGenre || njavQuery || njavVideos.length > 0) &&
            renderVideoGrid(
              'njavtv',
              njavVideos,
              loadingNjavVideos,
              njavPagination,
              (nextPage) => {
                if (njavQuery) onSearchNjav(njavQuery, nextPage, njavSort);
                else if (njavSelectedGenre)
                  onLoadNjavGenreVideos(njavSelectedGenre, nextPage, njavSort);
              },
              njavQuery
                ? `「${njavQuery}」に一致する動画が見つかりませんでした。別のキーワードや品番でお試しください。`
                : '表示できる動画がありません。',
            )}
        </div>
      )}
      {/* POKAKITO VIEW */}
      {activeSite === 'pokakito' && (
        <PokakitoView
          apiBaseUrl={apiBaseUrl}
          cdnBaseUrl={cdnBaseUrl}
          buildHeaders={buildHeaders}
          category={pokakitoCategory}
          tag={pokakitoTag}
          query={pokakitoQuery}
          items={pokakitoItems}
          pagination={pokakitoPagination}
          loading={loadingPokakito}
          onLoadList={onLoadPokakito}
          queue={queue}
          onEnqueueDownload={onEnqueueDownload}
          onOpenInMainPlayer={onOpenInMainPlayer}
        />
      )}
      {/* ASMR.ONE VIEW */}
      {activeSite === 'asmr' && (
        <AsmrView
          apiBaseUrl={apiBaseUrl}
          cdnBaseUrl={cdnBaseUrl}
          buildHeaders={buildHeaders}
        />
      )}
      {/* REDGIFS SHORTS VIEW */}
      {activeSite === 'redgifs' && (
        <RedgifsView
          apiBaseUrl={apiBaseUrl}
          cdnBaseUrl={cdnBaseUrl}
          buildHeaders={buildHeaders}
        />
      )}
      {/* BOORU TAG IMAGE VIEW */}
      {activeSite === 'booru' && (
        <BooruView
          apiBaseUrl={apiBaseUrl}
          cdnBaseUrl={cdnBaseUrl}
          buildHeaders={buildHeaders}
        />
      )}
      {/* PIXIV R-18 IMAGE VIEW */}
      {activeSite === 'pixiv' && (
        <PixivView
          apiBaseUrl={apiBaseUrl}
          buildHeaders={buildHeaders}
        />
      )}
      {/* LONG R18 NOVEL SERIES VIEW */}
      {activeSite === 'longnovel' && (
        <LongNovelView
          apiBaseUrl={apiBaseUrl}
          buildHeaders={buildHeaders}
        />
      )}
    </section>
  );
}
