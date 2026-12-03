import { load } from 'cheerio';
import type {
  MangaCardItem,
  MangaDetail,
  MangarawChapter,
  MangarawGenre,
  MangarawMangaInfo,
  PaginationInfo,
} from '../types.ts';
import {
  attachBase64Thumbnails,
  bridgeFetchBinary,
  DEFAULT_USER_AGENT,
  fetchImageAsBase64,
  fetchImagesAsBase64Batch,
} from './fetcher.ts';
import { validateExternalUrl } from './security.ts';
import { MemoryLruCache } from './cache.ts';

const MANGARAW_API_ORIGIN = 'https://api.mangarw.com';
const MANGARAW_SITE_REFERER = 'https://mangaraw.co.uk/';

const DEFAULT_MIRROR_WORKERS = [
  'https://api-nemu.myproxy0108.workers.dev',
  'https://tuneninemui.nemu0001.workers.dev',
];

const VALID_SORTS = new Set(['latest', 'views_day', 'views_week', 'views_month']);

const API_429_COOLDOWN_MS = 90 * 1000;
const WORKER_ISOLATION_MS = 60 * 1000;

interface CachedListValue {
  items: MangaCardItem[];
  pagination: PaginationInfo;
}

const mangarawGenreCache = new MemoryLruCache<MangarawGenre[]>({
  maxEntries: 12,
  maxTotalBytes: 1024 * 1024,
  maxSingleEntryBytes: 512 * 1024,
  persistNamespace: 'mangaraw_genres_v2',
});

const mangarawListCache = new MemoryLruCache<CachedListValue>({
  maxEntries: 64,
  maxTotalBytes: 4 * 1024 * 1024,
  maxSingleEntryBytes: 512 * 1024,
  persistNamespace: 'mangaraw_list_v2',
});

const mangarawMangaCache = new MemoryLruCache<MangarawMangaInfo>({
  maxEntries: 48,
  maxTotalBytes: 6 * 1024 * 1024,
  maxSingleEntryBytes: 1024 * 1024,
  persistNamespace: 'mangaraw_manga_v2',
});

const mangarawChapterCache = new MemoryLruCache<Omit<MangaDetail, 'initialImages'>>({
  maxEntries: 64,
  maxTotalBytes: 4 * 1024 * 1024,
  maxSingleEntryBytes: 512 * 1024,
  persistNamespace: 'mangaraw_chapter_v2',
});

const mangarawCooldownCache = new MemoryLruCache<number>({
  maxEntries: 16,
  maxTotalBytes: 256 * 1024,
  maxSingleEntryBytes: 32 * 1024,
  persistNamespace: 'mangaraw_rl_v2',
});

interface MirrorWorkerState {
  url: string;
  host: string;
  isAlive: boolean;
  failCount: number;
  isolatedUntil: number;
}

let mirrorPoolCacheKey = '';
let mirrorPool: MirrorWorkerState[] = [];
let mirrorRrIndex = 0;

function readConfiguredMirrorUrlsRaw(): string {
  try {
    if (typeof process !== 'undefined' && process.env && typeof process.env.MANGARAW_MIRROR_URLS === 'string') {
      const envVal = process.env.MANGARAW_MIRROR_URLS.trim();
      if (envVal) return envVal;
    }
  } catch {
    // ignore process access error
  }
  try {
    const g = globalThis as unknown as {
      PropertiesService?: {
        getScriptProperties?: () => { getProperty?: (k: string) => string | null };
      };
    };
    const prop = g.PropertiesService?.getScriptProperties?.()?.getProperty?.('MANGARAW_MIRROR_URLS');
    if (typeof prop === 'string' && prop.trim()) return prop.trim();
  } catch {
    // ignore PropertiesService access error
  }
  return '';
}

function getMirrorPool(): MirrorWorkerState[] {
  const customRaw = readConfiguredMirrorUrlsRaw();
  if (mirrorPool.length > 0 && mirrorPoolCacheKey === customRaw) {
    return mirrorPool;
  }

  const candidates: string[] = [];
  if (customRaw) {
    for (const part of customRaw.split(',')) {
      const clean = part.trim().replace(/\/+$/, '');
      if (clean.startsWith('https://') && !candidates.includes(clean)) {
        candidates.push(clean);
      }
    }
  }
  for (const defUrl of DEFAULT_MIRROR_WORKERS) {
    const clean = defUrl.replace(/\/+$/, '');
    if (!candidates.includes(clean)) {
      candidates.push(clean);
    }
  }

  const nextPool: MirrorWorkerState[] = [];
  for (const urlStr of candidates) {
    try {
      const parsed = new URL(urlStr);
      if (parsed.protocol === 'https:' && parsed.hostname) {
        nextPool.push({
          url: parsed.origin,
          host: parsed.hostname.toLowerCase(),
          isAlive: true,
          failCount: 0,
          isolatedUntil: 0,
        });
      }
    } catch {
      // ignore invalid URL
    }
  }

  mirrorPoolCacheKey = customRaw;
  mirrorPool = nextPool;
  mirrorRrIndex = 0;
  return mirrorPool;
}

function getActiveMirrorWorker(): MirrorWorkerState | null {
  const pool = getMirrorPool();
  if (pool.length === 0) return null;
  const now = Date.now();
  for (const w of pool) {
    if (!w.isAlive && w.isolatedUntil > 0 && now >= w.isolatedUntil) {
      w.isAlive = true;
      w.failCount = 0;
      w.isolatedUntil = 0;
    }
  }
  const active = pool.filter((w) => w.isAlive);
  if (active.length === 0) {
    for (const w of pool) {
      w.isAlive = true;
      w.failCount = 0;
      w.isolatedUntil = 0;
    }
    return pool[0];
  }
  const selected = active[mirrorRrIndex % active.length];
  mirrorRrIndex = (mirrorRrIndex + 1) % 1000000;
  return selected;
}

function markMirrorFailure(worker: MirrorWorkerState): void {
  worker.failCount++;
  if (worker.failCount >= 3) {
    worker.isAlive = false;
    worker.isolatedUntil = Date.now() + WORKER_ISOLATION_MS;
  }
}

function markMirrorSuccess(worker: MirrorWorkerState): void {
  worker.failCount = 0;
  worker.isAlive = true;
  worker.isolatedUntil = 0;
}

function isApiRateLimitCooldown(): boolean {
  const hit = mangarawCooldownCache.get('api_429_until');
  return Boolean(hit?.fresh && hit.value > Date.now());
}

function tripApiRateLimitCooldown(): void {
  const until = Date.now() + API_429_COOLDOWN_MS;
  mangarawCooldownCache.set('api_429_until', until, API_429_COOLDOWN_MS, API_429_COOLDOWN_MS);
}

async function sleepMs(ms: number): Promise<void> {
  const clamped = Math.max(0, Math.min(ms, 2500));
  if (clamped <= 0) return;
  const g = globalThis as unknown as {
    Utilities?: { sleep?: (waitMs: number) => void };
    UrlFetchApp?: unknown;
  };
  if (g.UrlFetchApp && typeof g.Utilities?.sleep === 'function') {
    g.Utilities.sleep(clamped);
    return;
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, clamped);
  });
}

class MangarawHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface ApiGenreItem {
  id?: number;
  name?: string;
  mangaCount?: number;
}

interface ApiMangaListItem {
  id?: number;
  title?: string;
  image?: string | null;
  status?: string;
  updatedAt?: string;
  latestChapter?: {
    id?: number;
    title?: string;
  } | null;
}

interface ApiBrowseResponse {
  data?: ApiMangaListItem[];
  pagination?: {
    page?: number;
    hasMore?: boolean;
  };
}

interface ApiSearchResponse {
  data?: ApiMangaListItem[];
}

interface ApiGenresResponse {
  data?: ApiGenreItem[];
}

interface ApiMangaDetailResponse {
  data?: {
    id?: number;
    title?: string;
    alternative?: string;
    description?: string;
    image?: string | null;
    status?: string;
    genres?: Array<{ id?: number; name?: string }>;
    chapterCount?: number;
  };
}

interface ApiChaptersResponse {
  data?: Array<{
    id?: number;
    title?: string;
    index?: number;
    createdAt?: string;
  }>;
}

type ChapterContentBlock =
  | {
      type: 'selfhosted';
      data?: {
        from?: number;
        to?: number;
        url?: string;
      };
    }
  | {
      type: 'hotlink';
      data?: string[];
    }
  | {
      type: 'external';
      data?: string[];
    };

interface ApiChapterDetailResponse {
  data?: {
    id?: number;
    title?: string;
    mangaId?: number;
    manga?: {
      id?: number;
      title?: string;
      image?: string | null;
    };
    storageUrl?: string;
    content?: ChapterContentBlock[];
  };
}

function formatIsoDate(raw?: string): string {
  if (!raw) return '';
  const jpMatch = raw.trim().match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  if (jpMatch) {
    return `${jpMatch[1]}-${jpMatch[2].padStart(2, '0')}-${jpMatch[3].padStart(2, '0')}`;
  }
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function unwrapMirrorImageUrl(raw: string, mirrorOrigin: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:')) return '';

  let abs = trimmed;
  if (abs.startsWith('//')) {
    abs = `https:${abs}`;
  } else if (abs.startsWith('http://')) {
    abs = `https://${abs.slice(7)}`;
  } else if (!abs.startsWith('https://')) {
    try {
      abs = new URL(abs, mirrorOrigin).toString();
    } catch {
      return '';
    }
  }

  try {
    const u = new URL(abs);
    if (u.pathname.startsWith('/_img_proxy_/')) {
      const rest = u.pathname.slice('/_img_proxy_/'.length) + (u.search || '');
      if (/^https?:\/\//i.test(rest)) {
        return rest.startsWith('http://') ? `https://${rest.slice(7)}` : rest;
      }
      if (/^[a-z0-9.-]+\.[a-z]{2,}\//i.test(rest)) {
        return `https://${rest}`;
      }
    }
    return abs;
  } catch {
    return '';
  }
}

async function fetchMangarawApiJson<T>(pathAndQuery: string): Promise<T> {
  if (isApiRateLimitCooldown()) {
    throw new MangarawHttpError(429, 'MangaRaw API エラー (HTTP 429)');
  }

  const targetUrl = `${MANGARAW_API_ORIGIN}${pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`}`;
  const validated = await validateExternalUrl(targetUrl, {
    allowedHosts: ['api.mangarw.com'],
    requireHttps: true,
  });

  const headers = {
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: 'application/json',
    Origin: 'https://mangaraw.co.uk',
    Referer: MANGARAW_SITE_REFERER,
  };

  let res = await bridgeFetchBinary(validated.toString(), headers, {
    timeoutSec: 12,
    maxBytes: 8 * 1024 * 1024,
  });

  if (!res.ok && (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504)) {
    await sleepMs(res.status === 429 ? 350 : 250);
    res = await bridgeFetchBinary(validated.toString(), headers, {
      timeoutSec: 12,
      maxBytes: 8 * 1024 * 1024,
    });
  }

  if (!res.ok) {
    if (res.status === 429 || res.status === 503) {
      tripApiRateLimitCooldown();
    }
    let msg = `MangaRaw API エラー (HTTP ${res.status})`;
    try {
      const errJson = JSON.parse(res.buffer.toString('utf8')) as {
        error?: { message?: string };
      };
      if (errJson?.error?.message) {
        msg = `${msg}: ${errJson.error.message}`;
      }
    } catch {
      // ignore non-json error body
    }
    throw new MangarawHttpError(res.status, msg);
  }

  return JSON.parse(res.buffer.toString('utf8')) as T;
}

async function fetchMirrorHtmlCluster(pathAndQuery: string): Promise<{
  html: string;
  mirrorOrigin: string;
}> {
  const pool = getMirrorPool();
  if (pool.length === 0) {
    throw new Error('MangaRaw ミラープールが利用できません');
  }
  const cleanPath = pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`;
  const allowedMirrorHosts = pool.map((w) => w.host);
  let lastError = 'MangaRaw ミラーへの接続に失敗しました';

  for (let attempt = 0; attempt < pool.length; attempt++) {
    const worker = getActiveMirrorWorker();
    if (!worker) break;
    const targetUrl = `${worker.url}${cleanPath}`;
    try {
      const validated = await validateExternalUrl(targetUrl, {
        allowedHosts: allowedMirrorHosts,
        requireHttps: true,
      });
      const res = await bridgeFetchBinary(
        validated.toString(),
        {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
          Referer: `${worker.url}/`,
        },
        { timeoutSec: 14, maxBytes: 8 * 1024 * 1024 },
      );

      if (!res.ok || res.buffer.length === 0) {
        markMirrorFailure(worker);
        lastError = res.error || `Mirror HTTP ${res.status}`;
        continue;
      }

      const html = res.buffer.toString('utf8');
      if (
        res.status === 404 ||
        html.includes('<title>404 -') ||
        !html.includes('<html')
      ) {
        lastError = 'Mirror returned 404 or non-HTML page';
        continue;
      }

      markMirrorSuccess(worker);
      return { html, mirrorOrigin: worker.url };
    } catch (err) {
      markMirrorFailure(worker);
      lastError = err instanceof Error ? err.message : 'Mirror fetch error';
    }
  }

  throw new Error(lastError);
}

function parseGenresFromMirrorHtml(html: string): MangarawGenre[] {
  const $ = load(html);
  const genres: MangarawGenre[] = [];
  const seen = new Set<number>();

  $('a[href*="/browse?genres="]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/genres=(\d+)/);
    if (!m) return;
    const id = Number.parseInt(m[1], 10);
    if (!Number.isFinite(id) || seen.has(id)) return;
    const name = $(el).text().replace(/\s+/g, ' ').trim();
    if (!name || /\braw$/i.test(name)) return;
    seen.add(id);
    genres.push({ id, name });
  });

  return genres;
}

function parseBrowseCardsFromMirrorHtml(
  html: string,
  mirrorOrigin: string,
  page: number,
): CachedListValue {
  const $ = load(html);
  const items: MangaCardItem[] = [];
  const seenIds = new Set<string>();

  $('ul.grid > li').each((_, li) => {
    const $li = $(li);
    const mangaAnchor = $li.find('a[href*="/manga/"]').first();
    const href = mangaAnchor.attr('href') || '';
    const idMatch = href.match(/\/manga\/[^?#]+\/(\d+)(?:[/?#]|$)/);
    if (!idMatch) return;
    const id = idMatch[1];
    if (seenIds.has(id)) return;

    const rawCardTitle =
      $li.find('h3').first().text() ||
      mangaAnchor.attr('title') ||
      '';
    const title = rawCardTitle
      .replace(/\s+/g, ' ')
      .replace(/\s+Raw(?:\s+Free)?$/i, '')
      .trim();
    if (!title) return;

    const $img = $li.find('img').first();
    const rawThumb =
      $img.attr('data-src') ||
      $img.attr('data-original') ||
      $img.attr('data-lazy-src') ||
      $img.attr('src') ||
      '';
    const thumbnail = unwrapMirrorImageUrl(rawThumb, mirrorOrigin);

    const $chLink = $li.find('a[href*="/read?id="]').first();
    const labelText = $chLink.find('span').first().text().replace(/\s+/g, ' ').trim();
    const dateRaw = $chLink.find('span').eq(1).text().replace(/\s+/g, ' ').trim();

    seenIds.add(id);
    items.push({
      id,
      title,
      thumbnail,
      url: `https://mangaraw.co.uk/manga/${id}`,
      label: labelText || undefined,
      date: formatIsoDate(dateRaw) || undefined,
    });
  });

  const nextPage = page + 1;
  let hasNext = false;
  $(`a[href*="page=${nextPage}"]`).each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/[?&]page=(\d+)/);
    if (m && Number.parseInt(m[1], 10) === nextPage) {
      hasNext = true;
    }
  });

  return {
    items,
    pagination: {
      currentPage: page,
      hasNext,
      hasPrev: page > 1,
    },
  };
}

function parseMangaInfoFromMirrorHtml(
  html: string,
  mangaIdNum: number,
  mirrorOrigin: string,
): MangarawMangaInfo {
  const $ = load(html);

  const rawTitle =
    $('h1').first().text().replace(/\s+/g, ' ').trim() ||
    $('meta[property="og:title"]').attr('content')?.trim() ||
    `Manga #${mangaIdNum}`;
  const title = rawTitle.replace(/\s*Raw\s*Free\s*$/i, '').trim() || `Manga #${mangaIdNum}`;

  const rawCover =
    $('meta[property="og:image"]').attr('content') ||
    $('img[src*="covers/"], img[data-src*="covers/"]').first().attr('data-src') ||
    $('img[src*="covers/"], img[data-src*="covers/"]').first().attr('src') ||
    '';
  const thumbnail = unwrapMirrorImageUrl(rawCover, mirrorOrigin);

  const description = (
    $('p.leading-relaxed, p[class*="description"], p[class*="summary"]').first().text() || ''
  )
    .replace(/\s+/g, ' ')
    .trim();

  let status = '';
  $('span, div').each((_, el) => {
    if (status) return;
    const t = $(el).children().length === 0 ? $(el).text().trim() : '';
    if (t === '進行中' || t === '完結' || t === '連載中' || t === '休載中') {
      status = t;
    }
  });

  const genres: MangarawGenre[] = [];
  const seenGenreIds = new Set<number>();
  $('a[href^="/browse?genres="]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/genres=(\d+)/);
    if (!m) return;
    const id = Number.parseInt(m[1], 10);
    const name = $(el).text().replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(id) || !name || /\braw$/i.test(name) || seenGenreIds.has(id)) return;
    seenGenreIds.add(id);
    genres.push({ id, name });
  });

  const chapters: MangarawChapter[] = [];
  const seenChapIds = new Set<number>();
  $('a[href*="/read?id="]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/id=(\d+)/);
    if (!m) return;
    const cid = Number.parseInt(m[1], 10);
    if (!Number.isFinite(cid) || seenChapIds.has(cid)) return;
    const chTitle = $(el).find('h4').first().text().replace(/\s+/g, ' ').trim();
    if (!chTitle) return;
    seenChapIds.add(cid);
    const idxRaw = $(el).find('span').first().text().trim();
    const idxNum = /^\d+$/.test(idxRaw) ? Number.parseInt(idxRaw, 10) : undefined;
    const dateRaw = $(el).find('span').last().text().trim();
    chapters.push({
      id: cid,
      title: chTitle,
      index: idxNum,
      createdAt: formatIsoDate(dateRaw) || undefined,
    });
  });

  return {
    id: mangaIdNum,
    title,
    description: description || undefined,
    thumbnail,
    status: status || undefined,
    genres,
    chapterCount: chapters.length,
    chapters,
  };
}

function parseChapterDetailFromMirrorHtml(
  html: string,
  chapterIdNum: number,
  mirrorOrigin: string,
): Omit<MangaDetail, 'initialImages'> {
  const $ = load(html);
  let mangaTitle = '';
  let chapterTitle = '';

  const stateMatch = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[^\n<]*?\});/);
  if (stateMatch) {
    try {
      const parsed = JSON.parse(stateMatch[1]) as {
        mangaTitle?: string;
        chapterTitle?: string;
      };
      if (typeof parsed.mangaTitle === 'string') mangaTitle = parsed.mangaTitle.trim();
      if (typeof parsed.chapterTitle === 'string') chapterTitle = parsed.chapterTitle.trim();
    } catch {
      // ignore invalid initial state JSON
    }
  }

  if (!chapterTitle) {
    chapterTitle = $('h1').first().text().replace(/\s+/g, ' ').trim() || `Chapter ${chapterIdNum}`;
  }

  const pageUrls: string[] = [];
  const seenUrls = new Set<string>();
  const $readerImgs = $('img.page-img');
  const $imgs = $readerImgs.length > 0 ? $readerImgs : $('img[alt^="Page "]');

  $imgs.each((_, img) => {
    const raw =
      $(img).attr('src') ||
      $(img).attr('data-src') ||
      $(img).attr('data-original') ||
      '';
    const unwrapped = unwrapMirrorImageUrl(raw, mirrorOrigin);
    if (!unwrapped || !unwrapped.startsWith('https://')) return;
    if (!seenUrls.has(unwrapped)) {
      seenUrls.add(unwrapped);
      pageUrls.push(unwrapped);
    }
  });

  const fullTitle = mangaTitle ? `${mangaTitle} — ${chapterTitle}` : chapterTitle;

  return {
    title: fullTitle,
    url: `https://mangaraw.co.uk/chapter/${chapterIdNum}`,
    artist: mangaTitle || undefined,
    tags: [],
    pageUrls,
    referer: MANGARAW_SITE_REFERER,
  };
}

function mapMangaListItems(items: ApiMangaListItem[]): MangaCardItem[] {
  const out: MangaCardItem[] = [];
  for (const item of items) {
    if (typeof item.id !== 'number' || !item.title) continue;
    const rawThumb = typeof item.image === 'string' ? item.image.trim() : '';
    out.push({
      id: String(item.id),
      title: item.title,
      thumbnail: rawThumb,
      url: `https://mangaraw.co.uk/manga/${item.id}`,
      label: item.latestChapter?.title || undefined,
      date: formatIsoDate(item.updatedAt) || undefined,
    });
  }
  return out;
}

export async function fetchMangarawGenres(forceRefresh = false): Promise<MangarawGenre[]> {
  const existing = mangarawGenreCache.get('genres');
  if (!forceRefresh && existing?.fresh) {
    return existing.value;
  }

  try {
    return await mangarawGenreCache.coalesce('genres', async () => {
      let parsed: MangarawGenre[] = [];
      let primaryErr: unknown = null;

      try {
        const json = await fetchMangarawApiJson<ApiGenresResponse>('/api/v1/genres/?sort=name');
        const raw = Array.isArray(json.data) ? json.data : [];
        parsed = raw
          .filter((g): g is { id: number; name: string; mangaCount?: number } =>
            typeof g.id === 'number' && typeof g.name === 'string' && g.name.trim().length > 0,
          )
          .map((g) => ({
            id: g.id,
            name: g.name.trim(),
            mangaCount: typeof g.mangaCount === 'number' ? g.mangaCount : undefined,
          }));
      } catch (err) {
        primaryErr = err;
      }

      if (parsed.length === 0) {
        try {
          const mirrorRes = await fetchMirrorHtmlCluster('/browse?page=1&sort=latest');
          parsed = parseGenresFromMirrorHtml(mirrorRes.html);
        } catch (mirrorErr) {
          if (primaryErr) throw primaryErr;
          throw mirrorErr;
        }
      }

      if (parsed.length > 0) {
        mangarawGenreCache.set('genres', parsed, 30 * 60 * 1000, 12 * 60 * 60 * 1000);
      }
      return parsed;
    });
  } catch (err) {
    if (existing) return existing.value;
    throw err;
  }
}

export async function browseMangaraw(opts: {
  sort?: string;
  genre?: string;
  q?: string;
  page?: number;
}): Promise<{
  items: MangaCardItem[];
  pagination: PaginationInfo;
}> {
  const q = (opts.q ?? '').trim();
  const page = Math.max(1, opts.page ?? 1);

  if (q && q.length < 2) {
    throw new Error('MangaRaw の検索キーワードは2文字以上で入力してください');
  }

  const sort = VALID_SORTS.has(opts.sort ?? '') ? (opts.sort as string) : 'latest';
  const genreRaw = (opts.genre ?? '').trim();
  const validGenre = genreRaw && /^\d+(?:,\d+)*$/.test(genreRaw) ? genreRaw : '';
  const cacheKey = q ? `q=${q}:p=${page}` : `s=${sort}:g=${validGenre}:p=${page}`;

  const existing = mangarawListCache.get(cacheKey);
  let resolvedList: CachedListValue;

  if (existing?.fresh) {
    resolvedList = existing.value;
  } else {
    try {
      resolvedList = await mangarawListCache.coalesce(cacheKey, async () => {
        let primaryErr: unknown = null;
        let result: CachedListValue | null = null;

        try {
          if (q) {
            const json = await fetchMangarawApiJson<ApiSearchResponse>(
              `/api/v1/search/?keyword=${encodeURIComponent(q)}`,
            );
            result = {
              items: mapMangaListItems(Array.isArray(json.data) ? json.data : []),
              pagination: {
                currentPage: 1,
                hasNext: false,
                hasPrev: false,
              },
            };
          } else {
            const params = new URLSearchParams({
              page: String(page),
              limit: '24',
              sort,
            });
            if (validGenre) {
              params.set('genres', validGenre);
            }
            const json = await fetchMangarawApiJson<ApiBrowseResponse>(
              `/api/v1/browse/?${params.toString()}`,
            );
            result = {
              items: mapMangaListItems(Array.isArray(json.data) ? json.data : []),
              pagination: {
                currentPage: page,
                hasNext: Boolean(json.pagination?.hasMore),
                hasPrev: page > 1,
              },
            };
          }
        } catch (err) {
          primaryErr = err;
        }

        if (!result) {
          try {
            let mirrorPath: string;
            if (q) {
              const qp = new URLSearchParams({ q });
              if (page > 1) qp.set('page', String(page));
              mirrorPath = `/browse?${qp.toString()}`;
            } else {
              const bp = new URLSearchParams({
                page: String(page),
                sort,
              });
              if (validGenre) {
                bp.set('genres', validGenre.split(',')[0]);
              }
              mirrorPath = `/browse?${bp.toString()}`;
            }
            const mirrorRes = await fetchMirrorHtmlCluster(mirrorPath);
            result = parseBrowseCardsFromMirrorHtml(mirrorRes.html, mirrorRes.mirrorOrigin, q ? 1 : page);
          } catch {
            throw primaryErr ?? new Error('MangaRaw の取得に失敗しました');
          }
        }

        if (result.items.length > 0 || q) {
          mangarawListCache.set(cacheKey, result, 15 * 60 * 1000, 6 * 60 * 60 * 1000);
        }
        return result;
      });
    } catch (err) {
      if (existing) {
        resolvedList = existing.value;
      } else {
        throw err;
      }
    }
  }

  const itemsWithB64 = await attachBase64Thumbnails(resolvedList.items, 8, MANGARAW_SITE_REFERER);
  return {
    items: itemsWithB64,
    pagination: resolvedList.pagination,
  };
}

export async function fetchMangarawMangaInfo(mangaIdRaw: string): Promise<MangarawMangaInfo> {
  const cleanId = mangaIdRaw.trim();
  if (!/^\d+$/.test(cleanId)) {
    throw new Error('無効な作品IDです');
  }
  const mangaIdNum = Number.parseInt(cleanId, 10);
  const existing = mangarawMangaCache.get(cleanId);
  let info: MangarawMangaInfo;

  if (existing?.fresh) {
    info = { ...existing.value };
  } else {
    try {
      info = await mangarawMangaCache.coalesce(cleanId, async () => {
        let primaryErr: unknown = null;
        let parsed: MangarawMangaInfo | null = null;

        try {
          // Sequential calls prevent burst 429 on api.mangarw.com
          const detailRes = await fetchMangarawApiJson<ApiMangaDetailResponse>(
            `/api/v1/manga/${cleanId}`,
          );
          const chaptersRes = await fetchMangarawApiJson<ApiChaptersResponse>(
            `/api/v1/manga/${cleanId}/chapters?order=desc`,
          );

          const data = detailRes.data;
          if (!data || typeof data.id !== 'number') {
            throw new Error('作品詳細を取得できませんでした');
          }

          const genres: MangarawGenre[] = Array.isArray(data.genres)
            ? data.genres
                .filter(
                  (g): g is { id: number; name: string } =>
                    typeof g.id === 'number' && typeof g.name === 'string',
                )
                .map((g) => ({ id: g.id, name: g.name }))
            : [];

          const chapters: MangarawChapter[] = Array.isArray(chaptersRes.data)
            ? chaptersRes.data
                .filter(
                  (c): c is { id: number; title?: string; index?: number; createdAt?: string } =>
                    typeof c.id === 'number',
                )
                .map((c) => ({
                  id: c.id,
                  title: c.title?.trim() || `第${c.index ?? c.id}話`,
                  index: typeof c.index === 'number' ? c.index : undefined,
                  createdAt: formatIsoDate(c.createdAt) || undefined,
                }))
            : [];

          parsed = {
            id: data.id,
            title: data.title || `Manga #${data.id}`,
            alternative: data.alternative?.trim() || undefined,
            description: data.description?.trim() || undefined,
            thumbnail: typeof data.image === 'string' ? data.image.trim() : '',
            status: data.status?.trim() || undefined,
            genres,
            chapterCount:
              typeof data.chapterCount === 'number' ? data.chapterCount : chapters.length,
            chapters,
          };
        } catch (err) {
          primaryErr = err;
        }

        if (!parsed) {
          try {
            const mirrorRes = await fetchMirrorHtmlCluster(`/manga/m/${cleanId}`);
            parsed = parseMangaInfoFromMirrorHtml(
              mirrorRes.html,
              mangaIdNum,
              mirrorRes.mirrorOrigin,
            );
          } catch {
            throw primaryErr ?? new Error('作品詳細を取得できませんでした');
          }
        }

        if (parsed.chapters.length > 0 || parsed.title) {
          mangarawMangaCache.set(cleanId, parsed, 20 * 60 * 1000, 12 * 60 * 60 * 1000);
        }
        return parsed;
      });
    } catch (err) {
      if (existing) {
        info = { ...existing.value };
      } else {
        throw err;
      }
    }
  }

  let thumbnail = info.thumbnail;
  if (thumbnail && !thumbnail.startsWith('data:image/')) {
    const b64 = await fetchImageAsBase64(thumbnail, MANGARAW_SITE_REFERER);
    if (b64) thumbnail = b64;
  }

  return {
    ...info,
    thumbnail,
  };
}

function normalizeImageUrl(raw: string, storageUrl: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('https://')) return trimmed;
  if (trimmed.startsWith('http://')) return `https://${trimmed.slice(7)}`;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (storageUrl) {
    const base = storageUrl.replace(/\/+$/, '');
    const rel = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    return `${base}${rel}`;
  }
  return '';
}

function resolveChapterPageUrls(
  blocks: ChapterContentBlock[],
  storageUrl: string,
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const pushUrl = (candidate: string) => {
    if (!candidate.startsWith('https://')) return;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      urls.push(candidate);
    }
  };

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'selfhosted' && block.data) {
      const from = Number.isFinite(block.data.from) ? (block.data.from as number) : 0;
      const to = Number.isFinite(block.data.to) ? (block.data.to as number) : -1;
      const tpl = typeof block.data.url === 'string' ? block.data.url : '';
      if (!tpl || to < from || to - from > 500) continue;
      for (let page = from; page <= to; page++) {
        const path = tpl.replace('{page}', String(page));
        pushUrl(normalizeImageUrl(path, storageUrl));
      }
    } else if (block.type === 'hotlink' && Array.isArray(block.data)) {
      for (const rawUrl of block.data) {
        if (typeof rawUrl === 'string') {
          pushUrl(normalizeImageUrl(rawUrl, ''));
        }
      }
    } else if (block.type === 'external' && Array.isArray(block.data)) {
      for (const relPath of block.data) {
        if (typeof relPath === 'string') {
          pushUrl(normalizeImageUrl(relPath, storageUrl));
        }
      }
    }
  }

  return urls;
}

export async function fetchMangarawChapterDetail(
  chapterIdRaw: string,
  options?: { skipInitialImages?: boolean },
): Promise<MangaDetail> {
  const cleanId = chapterIdRaw.trim();
  if (!/^\d+$/.test(cleanId)) {
    throw new Error('無効なチャプターIDです');
  }
  const chapterIdNum = Number.parseInt(cleanId, 10);
  const existing = mangarawChapterCache.get(cleanId);
  let detailBase: Omit<MangaDetail, 'initialImages'>;

  if (existing?.fresh) {
    detailBase = existing.value;
  } else {
    try {
      detailBase = await mangarawChapterCache.coalesce(cleanId, async () => {
        let primaryErr: unknown = null;
        let parsed: Omit<MangaDetail, 'initialImages'> | null = null;

        try {
          const json = await fetchMangarawApiJson<ApiChapterDetailResponse>(
            `/api/v1/chapter/${cleanId}`,
          );
          const data = json.data;
          if (!data || typeof data.id !== 'number') {
            throw new Error('チャプター画像を読み込めませんでした');
          }

          const storageUrl = typeof data.storageUrl === 'string' ? data.storageUrl.trim() : '';
          const blocks = Array.isArray(data.content) ? data.content : [];
          const pageUrls = resolveChapterPageUrls(blocks, storageUrl);
          const mangaTitle = data.manga?.title?.trim() || '';
          const chapterTitle = data.title?.trim() || `Chapter ${data.id}`;
          const fullTitle = mangaTitle ? `${mangaTitle} — ${chapterTitle}` : chapterTitle;

          parsed = {
            title: fullTitle,
            url: `https://mangaraw.co.uk/chapter/${data.id}`,
            artist: mangaTitle || undefined,
            tags: [],
            pageUrls,
            referer: MANGARAW_SITE_REFERER,
          };
        } catch (err) {
          primaryErr = err;
        }

        if (!parsed || parsed.pageUrls.length === 0) {
          try {
            const mirrorRes = await fetchMirrorHtmlCluster(`/read?id=${cleanId}`);
            const fromMirror = parseChapterDetailFromMirrorHtml(
              mirrorRes.html,
              chapterIdNum,
              mirrorRes.mirrorOrigin,
            );
            if (fromMirror.pageUrls.length > 0) {
              parsed = fromMirror;
            }
          } catch {
            if (!parsed) {
              throw primaryErr ?? new Error('チャプター画像を読み込めませんでした');
            }
          }
        }

        if (!parsed) {
          throw primaryErr ?? new Error('チャプター画像を読み込めませんでした');
        }

        if (parsed.pageUrls.length > 0) {
          mangarawChapterCache.set(cleanId, parsed, 60 * 60 * 1000, 12 * 60 * 60 * 1000);
        }
        return parsed;
      });
    } catch (err) {
      if (existing) {
        detailBase = existing.value;
      } else {
        throw err;
      }
    }
  }

  const initialImages = options?.skipInitialImages
    ? []
    : await fetchImagesAsBase64Batch(
        detailBase.pageUrls.slice(0, 10),
        MANGARAW_SITE_REFERER,
        8,
      );

  return {
    ...detailBase,
    initialImages,
  };
}
