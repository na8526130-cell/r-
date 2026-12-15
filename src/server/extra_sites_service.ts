import type {
  AsmrDetail,
  AsmrWorkItem,
  BooruPostItem,
  ExtractedVideoDetail,
  LongNovelDetail,
  LongNovelItem,
  MangaCardItem,
  MangaDetail,
  PaginationInfo,
  PixivIllustDetail,
  PixivIllustItem,
  RedgifItem,
  VideoCardItem,
} from '../types.ts';
import {
  extractEpornerVidHashFromHtml,
  extractPixivIdsFromYandereJson,
  parseAsmrTracksJson,
  parseAsmrWorksJson,
  parseEhentaiGalleryFromHtml,
  parseEhentaiListFromHtml,
  parseEhentaiPageImageFromHtml,
  parseEpornerListJson,
  parseEpornerXhrJson,
  parseKakuyomuEpisodeFromHtml,
  parseKakuyomuSearchFromHtml,
  parseKakuyomuWorkDetailFromHtml,
  parseNhentaiDetailJson,
  parseNhentaiListJson,
  parsePixivAjaxPagesJson,
  parsePixivArtworksSearchJson,
  parsePixivNovelDetailJson,
  parsePixivNovelSearchJson,
  parsePixivRankingJson,
  parsePixivTouchIllustDetailsJson,
  parsePixivUserIllustsJson,
  parseRedgifsListJson,
  parseRule34VideoDetailFromHtml,
  parseRule34VideoListFromHtml,
  parseTwidougaListFromHtml,
  parseXbooruListJson,
  parseXhamsterDetailFromHtml,
  parseXhamsterListFromHtml,
  parseYandereListJson,
} from './extra_sites_resolver.ts';

export interface ExtraSiteBinaryResponse {
  ok: boolean;
  status: number;
  text?: string;
  buffer: Buffer;
  error?: string;
}

export interface ExtraSitePageResponse {
  ok: boolean;
  status: number;
  html: string;
  finalUrl: string;
  cloudflareBlocked: boolean;
  error?: string;
}

export interface ExtraSiteDeps {
  defaultUserAgent: string;
  fetchBinary: (
    url: string,
    headers: Record<string, string>,
    opts?: { timeoutSec?: number; maxBytes?: number },
  ) => Promise<ExtraSiteBinaryResponse>;
  fetchTargetPage: (
    url: string,
    opts?: {
      allowedHosts?: string[];
      flareSolverrUrl?: string;
      cookie?: string;
      userAgent?: string;
    },
  ) => Promise<ExtraSitePageResponse>;
  attachBase64Thumbnails: <T extends { thumbnail: string }>(
    items: T[],
    concurrency?: number,
    referer?: string,
  ) => Promise<T[]>;
  fetchImageAsBase64: (
    imageUrl: string,
    referer?: string,
    maxBytes?: number,
  ) => Promise<string>;
  fetchImagesAsBase64Batch: (
    urls: string[],
    referer?: string,
    concurrency?: number,
  ) => Promise<Array<{ url: string; base64: string }>>;
}

function getResponseText(res: ExtraSiteBinaryResponse): string {
  if (typeof res.text === 'string' && res.text.length > 0) return res.text;
  return res.buffer ? res.buffer.toString('utf8') : '';
}

// =========================================================================
// 1. ASMR.one
// =========================================================================

const ASMR_API_BASES = ['https://api.asmr-200.com', 'https://api.asmr.one'];

async function fetchAsmrApiJson(
  deps: ExtraSiteDeps,
  apiPath: string,
  ua?: string,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  let lastErr = 'ASMR.one の取得に失敗しました';
  for (const base of ASMR_API_BASES) {
    const res = await deps.fetchBinary(
      `${base}${apiPath}`,
      {
        'User-Agent': ua?.trim() || deps.defaultUserAgent,
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://asmr.one/',
        Origin: 'https://asmr.one',
      },
      { timeoutSec: 15, maxBytes: 6 * 1024 * 1024 },
    );
    if (res.ok) {
      try {
        return { ok: true, data: JSON.parse(getResponseText(res)) };
      } catch {
        lastErr = 'ASMR.one JSON の解析に失敗しました';
      }
    } else {
      lastErr = res.error || `HTTP ${res.status}`;
    }
  }
  return { ok: false, error: lastErr };
}

export async function fetchAsmrList(
  deps: ExtraSiteDeps,
  opts: { q?: string; order?: string; sort?: string; page?: number; ua?: string },
): Promise<{ ok: boolean; works: AsmrWorkItem[]; pagination: PaginationInfo; error?: string }> {
  const page = Math.max(1, opts.page ?? 1);
  const allowedOrders = new Set(['dl_count', 'create_date', 'rate_average_2dp', 'price', 'random', 'release']);
  const order = allowedOrders.has(opts.order || '') ? opts.order! : 'dl_count';
  const sort = opts.sort === 'asc' ? 'asc' : 'desc';
  const q = (opts.q || '').trim();
  const path = q
    ? `/api/search/${encodeURIComponent(q)}?order=${order}&sort=${sort}&page=${page}&subtitle=0`
    : `/api/works?order=${order}&sort=${sort}&page=${page}&subtitle=0`;

  const res = await fetchAsmrApiJson(deps, path, opts.ua);
  if (!res.ok) {
    return {
      ok: false,
      works: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: res.error,
    };
  }
  const parsed = parseAsmrWorksJson(res.data, page);
  const works = await deps.attachBase64Thumbnails(parsed.works, 8, 'https://asmr.one/');
  return { ok: true, works, pagination: parsed.pagination };
}

export async function fetchAsmrDetail(
  deps: ExtraSiteDeps,
  workId: number,
  ua?: string,
): Promise<{ ok: boolean; detail?: AsmrDetail; error?: string }> {
  if (!Number.isFinite(workId) || workId <= 0) {
    return { ok: false, error: '有効な作品IDを指定してください' };
  }
  const [workRes, tracksRes] = await Promise.all([
    fetchAsmrApiJson(deps, `/api/work/${workId}`, ua),
    fetchAsmrApiJson(deps, `/api/tracks/${workId}`, ua),
  ]);

  if (!tracksRes.ok) {
    return { ok: false, error: tracksRes.error || 'トラック一覧の取得に失敗しました' };
  }
  const parsedWorks = workRes.ok
    ? parseAsmrWorksJson({ works: [workRes.data] }, 1).works
    : [];
  let work: AsmrWorkItem = parsedWorks[0] ?? {
    id: workId,
    sourceId: `RJ${workId}`,
    title: `RJ${workId}`,
    circleName: '',
    vas: [],
    tags: [],
    thumbnail: `https://api.asmr-200.com/api/cover/${workId}.jpg?type=main`,
  };
  if (work.thumbnail) {
    const b64 = await deps.fetchImageAsBase64(work.thumbnail, 'https://asmr.one/');
    if (b64) work = { ...work, thumbnail: b64 };
  }
  const tracks = parseAsmrTracksJson(tracksRes.data);
  return { ok: true, detail: { work, tracks } };
}

// =========================================================================
// 2. Eporner
// =========================================================================

export async function fetchEpornerList(
  deps: ExtraSiteDeps,
  opts: { q?: string; order?: string; page?: number; ua?: string },
): Promise<{ ok: boolean; videos: VideoCardItem[]; pagination: PaginationInfo; error?: string }> {
  const page = Math.max(1, opts.page ?? 1);
  const q = (opts.q || '').trim() || 'japanese';
  const allowedOrders = new Set(['top-weekly', 'top-monthly', 'most-popular', 'top-rated', 'latest', 'longest']);
  const order = allowedOrders.has(opts.order || '') ? opts.order! : 'top-weekly';
  const apiUrl = `https://www.eporner.com/api/v2/video/search/?query=${encodeURIComponent(q)}&per_page=24&page=${page}&thumbsize=big&order=${order}&gay=0&lq=1&format=json`;

  const res = await deps.fetchBinary(
    apiUrl,
    {
      'User-Agent': opts.ua?.trim() || deps.defaultUserAgent,
      Accept: 'application/json',
      Referer: 'https://www.eporner.com/',
    },
    { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
  );
  if (!res.ok) {
    return {
      ok: false,
      videos: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: res.error || `Eporner HTTP ${res.status}`,
    };
  }
  try {
    const parsed = parseEpornerListJson(JSON.parse(getResponseText(res)), page);
    const videos = await deps.attachBase64Thumbnails(parsed.videos, 8, 'https://www.eporner.com/');
    return { ok: true, videos, pagination: parsed.pagination };
  } catch {
    return {
      ok: false,
      videos: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: 'Eporner レスポンス解析に失敗しました',
    };
  }
}

export async function fetchEpornerDetail(
  deps: ExtraSiteDeps,
  videoUrlOrSlug: string,
  opts: { flareSolverrUrl?: string; cookie?: string; userAgent?: string } = {},
): Promise<{ ok: boolean; video?: ExtractedVideoDetail; error?: string }> {
  const targetUrl = videoUrlOrSlug.startsWith('http')
    ? videoUrlOrSlug
    : `https://www.eporner.com/embed/${encodeURIComponent(videoUrlOrSlug)}/`;
  const pageRes = await deps.fetchTargetPage(targetUrl, {
    ...opts,
    allowedHosts: ['eporner.com', 'www.eporner.com'],
  });
  if (!pageRes.ok) {
    return { ok: false, error: pageRes.error || 'Eporner 動画取得に失敗しました' };
  }

  const meta = extractEpornerVidHashFromHtml(pageRes.html);
  let streams = [...meta.fallbackMp4s];
  let duration = '';

  if (meta.vid && meta.hashParam) {
    const xhrUrl = `https://www.eporner.com/xhr/video/${encodeURIComponent(meta.vid)}?hash=${encodeURIComponent(meta.hashParam)}&domain=www.eporner.com&fallback=false&embed=true&supportedFormats=hls,mp4`;
    const xhrRes = await deps.fetchBinary(
      xhrUrl,
      {
        'User-Agent': opts.userAgent?.trim() || deps.defaultUserAgent,
        Accept: 'application/json, */*',
        Referer: pageRes.finalUrl || targetUrl,
      },
      { timeoutSec: 12, maxBytes: 2 * 1024 * 1024 },
    );
    if (xhrRes.ok) {
      try {
        const parsedXhr = parseEpornerXhrJson(JSON.parse(getResponseText(xhrRes)));
        if (parsedXhr.streams.length > 0) {
          streams = parsedXhr.streams;
        }
        if (parsedXhr.duration) duration = parsedXhr.duration;
      } catch {
        // fallback to fallbackMp4s
      }
    }
  }

  let poster = meta.poster;
  if (poster) {
    const b64 = await deps.fetchImageAsBase64(poster, 'https://www.eporner.com/');
    if (b64) poster = b64;
  }

  return {
    ok: true,
    video: {
      slug: meta.vid || videoUrlOrSlug,
      code: (meta.vid || 'EPORNER').toUpperCase(),
      title: meta.title,
      poster,
      duration,
      releaseDate: '',
      actresses: [],
      genres: [],
      maker: 'Eporner',
      description: '',
      sourceUrl: pageRes.finalUrl || targetUrl,
      streams,
    },
  };
}

// =========================================================================
// 3. xHamster
// =========================================================================

export async function fetchXhamsterList(
  deps: ExtraSiteDeps,
  opts: { q?: string; cat?: string; page?: number; flareSolverrUrl?: string; cookie?: string; userAgent?: string },
): Promise<{
  ok: boolean;
  videos: VideoCardItem[];
  pagination: PaginationInfo;
  cloudflareBlocked?: boolean;
  error?: string;
}> {
  const page = Math.max(1, opts.page ?? 1);
  const q = (opts.q || '').trim();
  const cat = (opts.cat || 'newest').trim();

  let targetUrl = `https://jp.xhamster.com/newest/${page > 1 ? page : ''}`;
  if (q) {
    targetUrl = `https://jp.xhamster.com/search/${encodeURIComponent(q)}${page > 1 ? `?page=${page}` : ''}`;
  } else if (cat === 'best') {
    targetUrl = `https://jp.xhamster.com/best/weekly/${page > 1 ? page : ''}`;
  } else if (cat === 'japanese') {
    targetUrl = `https://jp.xhamster.com/categories/japanese/${page > 1 ? page : ''}`;
  }

  const pageRes = await deps.fetchTargetPage(targetUrl, {
    flareSolverrUrl: opts.flareSolverrUrl,
    cookie: opts.cookie,
    userAgent: opts.userAgent,
    allowedHosts: ['jp.xhamster.com', 'xhamster.com', 'www.xhamster.com'],
  });
  if (!pageRes.ok) {
    return {
      ok: false,
      videos: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      cloudflareBlocked: pageRes.cloudflareBlocked,
      error: pageRes.error,
    };
  }
  const parsed = parseXhamsterListFromHtml(pageRes.html, page);
  const videos = await deps.attachBase64Thumbnails(parsed.videos, 8, 'https://jp.xhamster.com/');
  return { ok: true, videos, pagination: parsed.pagination };
}

// =========================================================================
// 4. Rule34Video (2D / 3D Hentai Animation)
// =========================================================================

export async function fetchRule34VideoList(
  deps: ExtraSiteDeps,
  opts: { q?: string; sort?: string; page?: number; flareSolverrUrl?: string; cookie?: string; userAgent?: string },
): Promise<{
  ok: boolean;
  videos: VideoCardItem[];
  pagination: PaginationInfo;
  cloudflareBlocked?: boolean;
  error?: string;
}> {
  const page = Math.max(1, opts.page ?? 1);
  const q = (opts.q || '').trim();
  const sort = (opts.sort || 'latest').trim();

  let targetUrl = 'https://rule34video.com/';
  if (q) {
    const slug = q.toLowerCase().replace(/\s+/g, '-');
    targetUrl = `https://rule34video.com/search/${encodeURIComponent(slug)}/${page > 1 ? `${page}/` : ''}`;
  } else if (sort === 'top_rated') {
    targetUrl = `https://rule34video.com/top-rated/${page > 1 ? `${page}/` : ''}`;
  } else if (sort === 'most_popular') {
    targetUrl = `https://rule34video.com/most-popular/${page > 1 ? `${page}/` : ''}`;
  } else if (page > 1) {
    targetUrl = `https://rule34video.com/latest-updates/${page}/`;
  }

  const pageRes = await deps.fetchTargetPage(targetUrl, {
    flareSolverrUrl: opts.flareSolverrUrl,
    cookie: opts.cookie,
    userAgent: opts.userAgent,
    allowedHosts: ['rule34video.com', 'www.rule34video.com'],
  });
  if (!pageRes.ok) {
    return {
      ok: false,
      videos: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      cloudflareBlocked: pageRes.cloudflareBlocked,
      error: pageRes.error,
    };
  }
  const parsed = parseRule34VideoListFromHtml(pageRes.html, page);
  const videos = await deps.attachBase64Thumbnails(parsed.videos, 8, 'https://rule34video.com/');
  return { ok: true, videos, pagination: parsed.pagination };
}

// =========================================================================
// 5. Twidouga
// =========================================================================

export async function fetchTwidougaList(
  deps: ExtraSiteDeps,
  opts: { period?: string; flareSolverrUrl?: string; cookie?: string; userAgent?: string },
): Promise<{
  ok: boolean;
  videos: VideoCardItem[];
  pagination: PaginationInfo;
  error?: string;
}> {
  const period = (opts.period || 'daily').trim();
  const endpointMap: Record<string, string> = {
    daily: 'https://www.twidouga.net/ranking_t.php',
    realtime: 'https://www.twidouga.net/ranking_t2.php',
    weekly: 'https://www.twidouga.net/ranking_w.php',
    monthly: 'https://www.twidouga.net/ranking_m.php',
  };
  const targetUrl = endpointMap[period] || endpointMap.daily;
  const pageRes = await deps.fetchTargetPage(targetUrl, {
    flareSolverrUrl: opts.flareSolverrUrl,
    cookie: opts.cookie,
    userAgent: opts.userAgent,
    allowedHosts: ['twidouga.net', 'www.twidouga.net'],
  });
  if (!pageRes.ok) {
    return {
      ok: false,
      videos: [],
      pagination: { currentPage: 1, hasPrev: false, hasNext: false },
      error: pageRes.error,
    };
  }
  const parsed = parseTwidougaListFromHtml(pageRes.html, 1);
  const videos = await deps.attachBase64Thumbnails(parsed.videos, 8, 'https://www.twidouga.net/');
  return { ok: true, videos, pagination: parsed.pagination };
}

export async function buildTwidougaVideoDetail(
  deps: ExtraSiteDeps,
  rawSlugOrUrl: string,
): Promise<ExtractedVideoDetail> {
  let videoUrl = rawSlugOrUrl;
  let thumb = '';
  let title = 'Twidouga 動画';

  if (!rawSlugOrUrl.startsWith('http')) {
    try {
      const jsonText = rawSlugOrUrl.trim().startsWith('{')
        ? rawSlugOrUrl
        : decodeURIComponent(rawSlugOrUrl);
      const parsed = JSON.parse(jsonText) as {
        videoUrl?: string;
        thumb?: string;
        title?: string;
      };
      if (parsed.videoUrl) videoUrl = parsed.videoUrl;
      if (parsed.thumb) thumb = parsed.thumb;
      if (parsed.title) title = parsed.title;
    } catch {
      // keep raw
    }
  }

  let poster = thumb;
  if (poster) {
    const b64 = await deps.fetchImageAsBase64(poster, 'https://www.twidouga.net/');
    if (b64) poster = b64;
  }

  return {
    slug: rawSlugOrUrl,
    code: 'TWIDOUGA',
    title,
    poster,
    duration: '',
    releaseDate: '',
    actresses: [],
    genres: [],
    maker: 'Twidouga',
    description: '',
    sourceUrl: videoUrl,
    streams: videoUrl
      ? [
          {
            label: 'MP4 (直接再生)',
            quality: 'HD',
            url: videoUrl,
            type: 'mp4',
            sourceType: 'direct',
            referer: 'https://www.twidouga.net/',
          },
        ]
      : [],
  };
}

// =========================================================================
// 6. RedGIFs
// =========================================================================

let redgifsTokenCache: { token: string; expiresAt: number } | null = null;

async function getRedgifsGuestToken(deps: ExtraSiteDeps, ua?: string): Promise<string> {
  if (redgifsTokenCache && Date.now() < redgifsTokenCache.expiresAt) {
    return redgifsTokenCache.token;
  }
  const res = await deps.fetchBinary(
    'https://api.redgifs.com/v2/auth/temporary',
    {
      'User-Agent': ua?.trim() || deps.defaultUserAgent,
      Accept: 'application/json',
    },
    { timeoutSec: 10, maxBytes: 512 * 1024 },
  );
  if (!res.ok) {
    throw new Error(res.error || 'RedGIFs 認証トークンの取得に失敗しました');
  }
  const parsed = JSON.parse(getResponseText(res)) as { token?: string };
  if (!parsed?.token) {
    throw new Error('RedGIFs 認証トークンが空です');
  }
  redgifsTokenCache = {
    token: parsed.token,
    expiresAt: Date.now() + 20 * 60 * 1000,
  };
  return parsed.token;
}

export async function fetchRedgifsList(
  deps: ExtraSiteDeps,
  opts: { q?: string; order?: string; page?: number; ua?: string },
): Promise<{ ok: boolean; items: RedgifItem[]; pagination: PaginationInfo; error?: string }> {
  const page = Math.max(1, opts.page ?? 1);
  const q = (opts.q || '').trim();
  const allowedOrders = new Set(['trending', 'latest', 'top7', 'top28', 'best']);
  const order = allowedOrders.has(opts.order || '') ? opts.order! : 'trending';

  try {
    const token = await getRedgifsGuestToken(deps, opts.ua);
    const params = new URLSearchParams({
      order,
      page: String(page),
      count: '24',
      type: 'g',
    });
    if (q) {
      params.set('tags', q);
    }
    const res = await deps.fetchBinary(
      `https://api.redgifs.com/v2/gifs/search?${params.toString()}`,
      {
        'User-Agent': opts.ua?.trim() || deps.defaultUserAgent,
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        Referer: 'https://www.redgifs.com/',
      },
      { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
    );
    if (!res.ok) {
      return {
        ok: false,
        items: [],
        pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
        error: res.error || `RedGIFs HTTP ${res.status}`,
      };
    }
    const parsed = parseRedgifsListJson(JSON.parse(getResponseText(res)), page);
    const items = await deps.attachBase64Thumbnails(parsed.items, 8, 'https://www.redgifs.com/');
    return { ok: true, items, pagination: parsed.pagination };
  } catch (err) {
    return {
      ok: false,
      items: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: err instanceof Error ? err.message : 'RedGIFs の取得に失敗しました',
    };
  }
}

// =========================================================================
// 7. Booru (Xbooru & Yande.re)
// =========================================================================

export async function fetchBooruList(
  deps: ExtraSiteDeps,
  opts: {
    source?: string;
    tags?: string;
    rating?: string;
    page?: number;
    ua?: string;
  },
): Promise<{ ok: boolean; posts: BooruPostItem[]; pagination: PaginationInfo; error?: string }> {
  const source: 'xbooru' | 'yandere' = opts.source === 'yandere' ? 'yandere' : 'xbooru';
  const page = Math.max(1, opts.page ?? 1);
  const rawTags = (opts.tags || '').trim();
  const tagParts = rawTags ? rawTags.split(/\s+/).filter(Boolean) : [];
  if (opts.rating === 'explicit') tagParts.push('rating:explicit');
  else if (opts.rating === 'questionable') tagParts.push('rating:questionable');
  else if (opts.rating === 'safe') tagParts.push('rating:safe');
  const joinedTags = tagParts.join(' ');

  const targetUrl =
    source === 'yandere'
      ? `https://yande.re/post.json?limit=24&page=${page}${joinedTags ? `&tags=${encodeURIComponent(joinedTags)}` : ''}`
      : `https://xbooru.com/index.php?page=dapi&s=post&q=index&json=1&limit=24&pid=${page - 1}${joinedTags ? `&tags=${encodeURIComponent(joinedTags)}` : ''}`;
  const referer = source === 'yandere' ? 'https://yande.re/' : 'https://xbooru.com/';

  const res = await deps.fetchBinary(
    targetUrl,
    {
      'User-Agent': opts.ua?.trim() || deps.defaultUserAgent,
      Accept: 'application/json',
      Referer: referer,
    },
    { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
  );
  if (!res.ok) {
    return {
      ok: false,
      posts: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: res.error || `${source} HTTP ${res.status}`,
    };
  }
  try {
    const bodyText = getResponseText(res).trim();
    if (!bodyText) {
      return {
        ok: true,
        posts: [],
        pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      };
    }
    const rawJson = JSON.parse(bodyText);
    const parsed =
      source === 'yandere'
        ? parseYandereListJson(rawJson, page)
        : parseXbooruListJson(rawJson, page);
    const posts = await deps.attachBase64Thumbnails(parsed.posts, 8, referer);
    return { ok: true, posts, pagination: parsed.pagination };
  } catch {
    return {
      ok: false,
      posts: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: 'Booru レスポンスの解析に失敗しました',
    };
  }
}

// =========================================================================
// 8. nhentai
// =========================================================================

export async function fetchNhentaiList(
  deps: ExtraSiteDeps,
  opts: { q?: string; sort?: string; page?: number; ua?: string },
): Promise<{ ok: boolean; items: MangaCardItem[]; pagination: PaginationInfo; error?: string }> {
  const page = Math.max(1, opts.page ?? 1);
  const q = (opts.q || '').trim();
  const sort = opts.sort === 'popular' ? 'popular' : 'date';
  const apiUrl = q
    ? `https://nhentai.net/api/v2/search?query=${encodeURIComponent(q)}&sort=${sort}&page=${page}`
    : `https://nhentai.net/api/v2/galleries?page=${page}`;

  const res = await deps.fetchBinary(
    apiUrl,
    {
      'User-Agent': opts.ua?.trim() || deps.defaultUserAgent,
      Accept: 'application/json',
      Referer: 'https://nhentai.net/',
    },
    { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
  );
  if (!res.ok) {
    return {
      ok: false,
      items: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: res.error || `nhentai HTTP ${res.status}`,
    };
  }
  try {
    const parsed = parseNhentaiListJson(JSON.parse(getResponseText(res)), page);
    const items = await deps.attachBase64Thumbnails(parsed.items, 8, 'https://nhentai.net/');
    return { ok: true, items, pagination: parsed.pagination };
  } catch {
    return {
      ok: false,
      items: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: 'nhentai JSON 解析に失敗しました',
    };
  }
}

export async function fetchNhentaiDetail(
  deps: ExtraSiteDeps,
  urlOrId: string,
  opts: { cdnMode?: boolean; ua?: string } = {},
): Promise<{ ok: boolean; manga?: MangaDetail; error?: string }> {
  const m = urlOrId.match(/(\d{3,10})/);
  const id = m?.[1];
  if (!id) {
    return { ok: false, error: 'nhentai 作品IDが不正です' };
  }
  const res = await deps.fetchBinary(
    `https://nhentai.net/api/v2/galleries/${id}`,
    {
      'User-Agent': opts.ua?.trim() || deps.defaultUserAgent,
      Accept: 'application/json',
      Referer: 'https://nhentai.net/',
    },
    { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
  );
  if (!res.ok) {
    return { ok: false, error: res.error || `nhentai HTTP ${res.status}` };
  }
  try {
    const detail = parseNhentaiDetailJson(JSON.parse(getResponseText(res)));
    if (!opts.cdnMode && detail.pageUrls.length > 0) {
      detail.initialImages = await deps.fetchImagesAsBase64Batch(
        detail.pageUrls.slice(0, 12),
        'https://nhentai.net/',
        8,
      );
    }
    return { ok: true, manga: detail };
  } catch {
    return { ok: false, error: 'nhentai 詳細の解析に失敗しました' };
  }
}

// =========================================================================
// 9. E-Hentai
// =========================================================================

export async function fetchEhentaiList(
  deps: ExtraSiteDeps,
  opts: { q?: string; cat?: string; page?: number; flareSolverrUrl?: string; cookie?: string; userAgent?: string },
): Promise<{ ok: boolean; items: MangaCardItem[]; pagination: PaginationInfo; error?: string }> {
  const page = Math.max(1, opts.page ?? 1);
  const q = (opts.q || '').trim();
  const params = new URLSearchParams();
  if (page > 1) params.set('page', String(page - 1));
  if (q) params.set('f_search', q);
  if (opts.cat && /^\d+$/.test(opts.cat)) params.set('f_cats', opts.cat);
  const targetUrl = `https://e-hentai.org/${params.toString() ? `?${params.toString()}` : ''}`;

  const pageRes = await deps.fetchTargetPage(targetUrl, {
    flareSolverrUrl: opts.flareSolverrUrl,
    cookie: opts.cookie ? `${opts.cookie}; nw=1` : 'nw=1',
    userAgent: opts.userAgent,
    allowedHosts: ['e-hentai.org'],
  });
  if (!pageRes.ok) {
    return {
      ok: false,
      items: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: pageRes.error,
    };
  }
  const parsed = parseEhentaiListFromHtml(pageRes.html, page);
  const items = await deps.attachBase64Thumbnails(parsed.items, 8, 'https://e-hentai.org/');
  return { ok: true, items, pagination: parsed.pagination };
}

export async function resolveEhentaiReaderPageToImageUrl(
  deps: ExtraSiteDeps,
  readerPageUrl: string,
  ua?: string,
): Promise<string> {
  if (!readerPageUrl.includes('/s/')) return readerPageUrl;
  const res = await deps.fetchTargetPage(readerPageUrl, {
    cookie: 'nw=1',
    userAgent: ua,
    allowedHosts: ['e-hentai.org'],
  });
  if (!res.ok) return '';
  return parseEhentaiPageImageFromHtml(res.html, res.finalUrl || readerPageUrl);
}

export async function fetchEhentaiDetail(
  deps: ExtraSiteDeps,
  galleryUrl: string,
  opts: { flareSolverrUrl?: string; cookie?: string; userAgent?: string } = {},
): Promise<{ ok: boolean; manga?: MangaDetail; error?: string }> {
  const pageRes = await deps.fetchTargetPage(galleryUrl, {
    flareSolverrUrl: opts.flareSolverrUrl,
    cookie: opts.cookie ? `${opts.cookie}; nw=1` : 'nw=1',
    userAgent: opts.userAgent,
    allowedHosts: ['e-hentai.org'],
  });
  if (!pageRes.ok) {
    return { ok: false, error: pageRes.error || 'E-Hentai ギャラリー取得に失敗しました' };
  }
  const gallery = parseEhentaiGalleryFromHtml(pageRes.html, pageRes.finalUrl || galleryUrl);
  const allReaderUrls = [...gallery.readerPageUrls];
  const seenReader = new Set(allReaderUrls);

  if (gallery.extraGalleryPageUrls.length > 0) {
    const extraPages = await Promise.all(
      gallery.extraGalleryPageUrls.map((pUrl) =>
        deps.fetchTargetPage(pUrl, {
          flareSolverrUrl: opts.flareSolverrUrl,
          cookie: opts.cookie ? `${opts.cookie}; nw=1` : 'nw=1',
          userAgent: opts.userAgent,
          allowedHosts: ['e-hentai.org'],
        }),
      ),
    );
    for (const ep of extraPages) {
      if (!ep.ok) continue;
      const parsedEp = parseEhentaiGalleryFromHtml(ep.html, ep.finalUrl || galleryUrl);
      for (const sUrl of parsedEp.readerPageUrls) {
        if (!seenReader.has(sUrl)) {
          seenReader.add(sUrl);
          allReaderUrls.push(sUrl);
        }
      }
    }
  }

  const firstSlice = allReaderUrls.slice(0, 8);
  const resolvedPairs = await Promise.all(
    firstSlice.map(async (sUrl) => {
      const imgUrl = await resolveEhentaiReaderPageToImageUrl(deps, sUrl, opts.userAgent);
      if (!imgUrl) return { url: sUrl, base64: '' };
      const b64 = await deps.fetchImageAsBase64(imgUrl, sUrl);
      return { url: sUrl, base64: b64 };
    }),
  );

  return {
    ok: true,
    manga: {
      title: gallery.title,
      url: pageRes.finalUrl || galleryUrl,
      artist: gallery.artist,
      tags: gallery.tags,
      pageUrls: allReaderUrls,
      initialImages: resolvedPairs.filter((p) => Boolean(p.base64)),
      referer: 'https://e-hentai.org/',
    },
  };
}

// =========================================================================
// 10. 長編R18小説 (Pixiv小説 & カクヨム)
// =========================================================================

export async function fetchLongNovelList(
  deps: ExtraSiteDeps,
  opts: { source?: string; q?: string; mode?: string; page?: number; ua?: string },
): Promise<{ ok: boolean; items: LongNovelItem[]; pagination: PaginationInfo; error?: string }> {
  const source: 'pixiv' | 'kakuyomu' = opts.source === 'kakuyomu' ? 'kakuyomu' : 'pixiv';
  const page = Math.max(1, opts.page ?? 1);
  const q = (opts.q || '').trim() || (source === 'pixiv' ? 'R-18' : '官能');

  if (source === 'pixiv') {
    const mode = opts.mode === 'all' ? 'all' : 'r18';
    const url = `https://www.pixiv.net/ajax/search/novels/${encodeURIComponent(q)}?word=${encodeURIComponent(q)}&mode=${mode}&p=${page}&lang=ja`;
    const res = await deps.fetchBinary(
      url,
      {
        'User-Agent': opts.ua?.trim() || deps.defaultUserAgent,
        Accept: 'application/json',
        Referer: 'https://www.pixiv.net/',
      },
      { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
    );
    if (!res.ok) {
      return {
        ok: false,
        items: [],
        pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
        error: res.error || `Pixiv小説 HTTP ${res.status}`,
      };
    }
    try {
      const parsed = parsePixivNovelSearchJson(JSON.parse(getResponseText(res)), page);
      return { ok: true, items: parsed.items, pagination: parsed.pagination };
    } catch {
      return {
        ok: false,
        items: [],
        pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
        error: 'Pixiv小説 JSON の解析に失敗しました',
      };
    }
  }

  const kakuyomuUrl = `https://kakuyomu.jp/search?q=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ''}`;
  const pageRes = await deps.fetchTargetPage(kakuyomuUrl, {
    userAgent: opts.ua,
    allowedHosts: ['kakuyomu.jp', 'www.kakuyomu.jp'],
  });
  if (!pageRes.ok) {
    return {
      ok: false,
      items: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      error: pageRes.error || 'カクヨムの取得に失敗しました',
    };
  }
  const parsed = parseKakuyomuSearchFromHtml(pageRes.html, page);
  return { ok: true, items: parsed.items, pagination: parsed.pagination };
}

export async function fetchLongNovelDetail(
  deps: ExtraSiteDeps,
  opts: { source?: string; id: string; chapterId?: string; ua?: string },
): Promise<{ ok: boolean; novel?: LongNovelDetail; error?: string }> {
  const source: 'pixiv' | 'kakuyomu' = opts.source === 'kakuyomu' ? 'kakuyomu' : 'pixiv';
  const id = (opts.id || '').trim();
  if (!id || !/^\d{1,30}$/.test(id)) {
    return { ok: false, error: '有効な作品IDを指定してください' };
  }

  if (source === 'pixiv') {
    const targetNovelId = opts.chapterId && /^\d{1,30}$/.test(opts.chapterId) ? opts.chapterId : id;
    const res = await deps.fetchBinary(
      `https://www.pixiv.net/ajax/novel/${targetNovelId}?lang=ja`,
      {
        'User-Agent': opts.ua?.trim() || deps.defaultUserAgent,
        Accept: 'application/json',
        Referer: `https://www.pixiv.net/novel/show.php?id=${targetNovelId}`,
      },
      { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
    );
    if (!res.ok) {
      return { ok: false, error: res.error || `Pixiv小説 HTTP ${res.status}` };
    }
    try {
      const novelJson = JSON.parse(getResponseText(res)) as {
        error?: boolean;
        message?: string;
        body?: { seriesNavData?: { seriesId?: number | string } };
      };
      if (novelJson.error) {
        return { ok: false, error: novelJson.message || 'Pixiv小説の本文を取得できませんでした' };
      }
      let seriesJson: unknown;
      const seriesId = novelJson.body?.seriesNavData?.seriesId;
      if (seriesId) {
        const sRes = await deps.fetchBinary(
          `https://www.pixiv.net/ajax/novel/series_content/${seriesId}?limit=50&last_order=0&order_by=asc&lang=ja`,
          {
            'User-Agent': opts.ua?.trim() || deps.defaultUserAgent,
            Accept: 'application/json',
            Referer: `https://www.pixiv.net/novel/series/${seriesId}`,
          },
          { timeoutSec: 12, maxBytes: 2 * 1024 * 1024 },
        );
        if (sRes.ok) {
          seriesJson = JSON.parse(getResponseText(sRes));
        }
      }
      const novel = parsePixivNovelDetailJson(novelJson, seriesJson);
      return { ok: true, novel };
    } catch {
      return { ok: false, error: 'Pixiv小説の解析に失敗しました' };
    }
  }

  // Kakuyomu
  const workRes = await deps.fetchTargetPage(`https://kakuyomu.jp/works/${id}`, {
    userAgent: opts.ua,
    allowedHosts: ['kakuyomu.jp', 'www.kakuyomu.jp'],
  });
  if (!workRes.ok) {
    return { ok: false, error: workRes.error || 'カクヨム作品情報の取得に失敗しました' };
  }
  const workInfo = parseKakuyomuWorkDetailFromHtml(workRes.html, id);
  const selectedEpId =
    opts.chapterId && /^\d{1,30}$/.test(opts.chapterId)
      ? opts.chapterId
      : workInfo.chapters[0]?.id || '';
  if (!selectedEpId) {
    return { ok: false, error: '公開中のエピソードが見つかりませんでした' };
  }
  const epRes = await deps.fetchTargetPage(
    `https://kakuyomu.jp/works/${id}/episodes/${selectedEpId}`,
    {
      userAgent: opts.ua,
      allowedHosts: ['kakuyomu.jp', 'www.kakuyomu.jp'],
    },
  );
  if (!epRes.ok) {
    return { ok: false, error: epRes.error || 'カクヨム本文の取得に失敗しました' };
  }
  const epBody = parseKakuyomuEpisodeFromHtml(epRes.html);
  const orderIdx = workInfo.chapters.findIndex((c) => c.id === selectedEpId);

  return {
    ok: true,
    novel: {
      id,
      source: 'kakuyomu',
      title: workInfo.title,
      author: workInfo.author,
      seriesId: id,
      seriesTitle: workInfo.title,
      tags: workInfo.tags,
      url: `https://kakuyomu.jp/works/${id}/episodes/${selectedEpId}`,
      chapterTitle: epBody.chapterTitle,
      chapterOrder: orderIdx >= 0 ? orderIdx + 1 : 1,
      chapters: workInfo.chapters,
      paragraphs: epBody.paragraphs,
    },
  };
}

// =========================================================================
// 11. Pixiv R-18 イラスト・漫画 (Base64対応)
// =========================================================================

function buildPixivRequestHeaders(ua: string, referer: string, cookie?: string): Record<string, string> {
  const hdrs: Record<string, string> = {
    'User-Agent': ua,
    Accept: 'application/json',
    'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    Referer: referer,
  };
  const trimmed = (cookie || '').trim();
  if (trimmed) {
    hdrs.Cookie = trimmed.includes('=') ? trimmed : `PHPSESSID=${trimmed}`;
  }
  return hdrs;
}

export async function fetchPixivList(
  deps: ExtraSiteDeps,
  opts: {
    mode?: string;
    q?: string;
    order?: string;
    restrict?: string;
    type?: string;
    rankMode?: string;
    userId?: string;
    page?: number;
    ua?: string;
    cookie?: string;
  },
): Promise<{
  ok: boolean;
  items: PixivIllustItem[];
  pagination: PaginationInfo;
  hasCookie: boolean;
  error?: string;
}> {
  const mode = (opts.mode || 'pickup').trim().toLowerCase();
  const page = Math.max(1, opts.page ?? 1);
  const ua = opts.ua?.trim() || deps.defaultUserAgent;
  const hasCookie = Boolean((opts.cookie || '').trim());

  if (mode === 'ranking') {
    const rankMode = (opts.rankMode || 'daily_r18').trim();
    const url = `https://www.pixiv.net/ranking.php?mode=${encodeURIComponent(rankMode)}&content=illust&p=${page}&format=json`;
    const res = await deps.fetchBinary(
      url,
      buildPixivRequestHeaders(ua, 'https://www.pixiv.net/ranking.php?mode=daily_r18', opts.cookie),
      { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
    );
    if (!res.ok) {
      const hint =
        !hasCookie && (res.status === 403 || res.status === 401 || res.status === 400)
          ? 'Pixiv R-18ランキングの閲覧にはPHPSESSID設定が必要です（「R-18ピックアップ」や「作品ID/URL直接表示」はログイン不要で利用できます）'
          : res.error || `Pixivランキング HTTP ${res.status}`;
      return {
        ok: false,
        items: [],
        pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
        hasCookie,
        error: hint,
      };
    }
    try {
      const parsed = parsePixivRankingJson(JSON.parse(getResponseText(res)), page, rankMode);
      const items = await deps.attachBase64Thumbnails(parsed.items, 12, 'https://www.pixiv.net/');
      return { ok: true, items, pagination: parsed.pagination, hasCookie };
    } catch {
      return {
        ok: false,
        items: [],
        pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
        hasCookie,
        error: 'Pixivランキング JSON の解析に失敗しました',
      };
    }
  }

  if (mode === 'user') {
    const uid = (opts.userId || '').trim();
    if (!uid || !/^\d{1,20}$/.test(uid)) {
      return {
        ok: false,
        items: [],
        pagination: { currentPage: 1, hasPrev: false, hasNext: false },
        hasCookie,
        error: '有効なPixivユーザーIDを指定してください',
      };
    }
    const url = `https://www.pixiv.net/touch/ajax/user/illusts?id=${encodeURIComponent(uid)}&type=all&p=${page}`;
    const res = await deps.fetchBinary(
      url,
      buildPixivRequestHeaders(ua, `https://www.pixiv.net/users/${uid}`, opts.cookie),
      { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
    );
    if (!res.ok) {
      return {
        ok: false,
        items: [],
        pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
        hasCookie,
        error: res.error || `Pixivユーザー作品 HTTP ${res.status}`,
      };
    }
    try {
      const parsed = parsePixivUserIllustsJson(JSON.parse(getResponseText(res)), page);
      const items = await deps.attachBase64Thumbnails(parsed.items, 12, 'https://www.pixiv.net/');
      return { ok: true, items, pagination: parsed.pagination, hasCookie };
    } catch {
      return {
        ok: false,
        items: [],
        pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
        hasCookie,
        error: 'Pixivユーザー作品 JSON の解析に失敗しました',
      };
    }
  }

  if (mode === 'pickup' && !hasCookie) {
    const rawQ = (opts.q || '').trim();
    const asciiTags = /^[A-Za-z0-9_:\-\s]+$/.test(rawQ)
      ? rawQ.split(/\s+/).filter(Boolean).slice(0, 3)
      : [];
    const yTags = ['rating:explicit', ...asciiTags].join(' ');
    const yRes = await deps.fetchBinary(
      `https://yande.re/post.json?limit=100&page=${page}&tags=${encodeURIComponent(yTags)}`,
      {
        'User-Agent': ua,
        Accept: 'application/json',
        Referer: 'https://yande.re/',
      },
      { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
    );
    if (yRes.ok) {
      try {
        const yJson = JSON.parse(getResponseText(yRes));
        const pixivIds = extractPixivIdsFromYandereJson(yJson).slice(0, 14);
        if (pixivIds.length > 0) {
          const detailResults = await Promise.all(
            pixivIds.map(async (pid) => {
              const dRes = await deps.fetchBinary(
                `https://www.pixiv.net/touch/ajax/illust/details?illust_id=${pid}`,
                buildPixivRequestHeaders(ua, `https://www.pixiv.net/artworks/${pid}`, opts.cookie),
                { timeoutSec: 10, maxBytes: 1024 * 1024 },
              );
              if (!dRes.ok) return null;
              try {
                const parsedDetail = parsePixivTouchIllustDetailsJson(
                  JSON.parse(getResponseText(dRes)),
                  pid,
                );
                return parsedDetail?.item ?? null;
              } catch {
                return null;
              }
            }),
          );
          const validItems = detailResults.filter((it): it is PixivIllustItem => Boolean(it));
          const r18Only = validItems.filter((it) => it.xRestrict >= 1);
          const picked = r18Only.length > 0 ? r18Only : validItems;
          if (picked.length > 0) {
            const items = await deps.attachBase64Thumbnails(picked, 12, 'https://www.pixiv.net/');
            return {
              ok: true,
              items,
              pagination: { currentPage: page, hasPrev: page > 1, hasNext: true },
              hasCookie,
            };
          }
        }
      } catch {
        // fall through to Pixiv search
      }
    }
  }

  // Search mode (also fallback when pickup has no match or when PHPSESSID is set)
  const q = (opts.q || '').trim() || 'R-18';
  const order = opts.order === 'popular_d' ? 'popular_d' : 'date_d';
  const restrict =
    opts.restrict === 'all' || opts.restrict === 'safe' || opts.restrict === 'r18'
      ? opts.restrict
      : 'r18';
  const type = opts.type === 'illust' || opts.type === 'manga' ? opts.type : 'all';
  const searchUrl = `https://www.pixiv.net/ajax/search/artworks/${encodeURIComponent(q)}?word=${encodeURIComponent(q)}&order=${order}&mode=${restrict}&p=${page}&s_mode=s_tag&type=${type}&lang=ja`;

  const res = await deps.fetchBinary(
    searchUrl,
    buildPixivRequestHeaders(ua, 'https://www.pixiv.net/', opts.cookie),
    { timeoutSec: 15, maxBytes: 4 * 1024 * 1024 },
  );
  if (!res.ok) {
    return {
      ok: false,
      items: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      hasCookie,
      error: res.error || `Pixiv検索 HTTP ${res.status}`,
    };
  }
  try {
    const parsed = parsePixivArtworksSearchJson(JSON.parse(getResponseText(res)), page);
    const items = await deps.attachBase64Thumbnails(parsed.items, 12, 'https://www.pixiv.net/');
    return { ok: true, items, pagination: parsed.pagination, hasCookie };
  } catch {
    return {
      ok: false,
      items: [],
      pagination: { currentPage: page, hasPrev: page > 1, hasNext: false },
      hasCookie,
      error: 'Pixiv検索 JSON の解析に失敗しました',
    };
  }
}

export async function fetchPixivDetail(
  deps: ExtraSiteDeps,
  opts: { idOrUrl: string; ua?: string; cookie?: string },
): Promise<{ ok: boolean; detail?: PixivIllustDetail; error?: string }> {
  const m = (opts.idOrUrl || '').trim().match(/(\d{3,15})/);
  const id = m?.[1] || '';
  if (!id) {
    return { ok: false, error: '有効な Pixiv 作品ID または URL を指定してください' };
  }
  const ua = opts.ua?.trim() || deps.defaultUserAgent;

  const res = await deps.fetchBinary(
    `https://www.pixiv.net/touch/ajax/illust/details?illust_id=${id}`,
    buildPixivRequestHeaders(ua, `https://www.pixiv.net/artworks/${id}`, opts.cookie),
    { timeoutSec: 15, maxBytes: 2 * 1024 * 1024 },
  );
  if (!res.ok) {
    return { ok: false, error: res.error || `Pixiv作品詳細 HTTP ${res.status}` };
  }
  try {
    const parsed = parsePixivTouchIllustDetailsJson(JSON.parse(getResponseText(res)), id);
    if (!parsed) {
      return { ok: false, error: 'Pixiv作品が見つからないか非公開です' };
    }
    const detail = parsed.detail;
    if ((opts.cookie || '').trim() && detail.pageCount > 1) {
      const pRes = await deps.fetchBinary(
        `https://www.pixiv.net/ajax/illust/${id}/pages?lang=ja`,
        buildPixivRequestHeaders(ua, `https://www.pixiv.net/artworks/${id}`, opts.cookie),
        { timeoutSec: 12, maxBytes: 2 * 1024 * 1024 },
      );
      if (pRes.ok) {
        try {
          const pages = parsePixivAjaxPagesJson(JSON.parse(getResponseText(pRes)));
          if (pages.length > 0) detail.pages = pages;
        } catch {
          // keep touch pages
        }
      }
    }
    const firstUrl = detail.pages[0]?.regularUrl || detail.pages[0]?.originalUrl || '';
    if (firstUrl) {
      detail.initialBase64 = await deps.fetchImageAsBase64(firstUrl, `https://www.pixiv.net/artworks/${id}`);
    }
    return { ok: true, detail };
  } catch {
    return { ok: false, error: 'Pixiv作品詳細 JSON の解析に失敗しました' };
  }
}

