import 'dotenv/config';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import fs from 'node:fs';
import {
  extractStreamsFromHtml,
  parseGenresFromHtml,
  parseVideosFromHtml,
} from './extractor.ts';
import {
  attachBase64Thumbnails,
  bridgeFetchBinary,
  DEFAULT_USER_AGENT,
  fetchAudioBase64Chunk,
  fetchDecompressedBinary,
  fetchHkenPage,
  fetchImageAsBase64,
  fetchImagesAsBase64Batch,
  fetchTargetPage,
  getCfSessionForHost,
} from './fetcher.ts';
import {
  parseRule34VideoDetailFromHtml,
  parseXhamsterDetailFromHtml,
} from './extra_sites_resolver.ts';
import {
  buildTwidougaVideoDetail,
  fetchAsmrDetail,
  fetchAsmrList,
  fetchBooruList,
  fetchEhentaiDetail,
  fetchEhentaiList,
  fetchEpornerDetail,
  fetchEpornerList,
  fetchLongNovelDetail,
  fetchLongNovelList,
  fetchNhentaiDetail,
  fetchNhentaiList,
  fetchPixivDetail,
  fetchPixivList,
  fetchRedgifsList,
  fetchRule34VideoList,
  fetchTwidougaList,
  fetchXhamsterList,
  resolveEhentaiReaderPageToImageUrl,
  type ExtraSiteDeps,
} from './extra_sites_service.ts';
import type { FetchPageOptions } from './fetcher.ts';
import { MemoryLruCache } from './cache.ts';
import type { ExtractedStream, ExtractedVideoDetail } from '../types.ts';
import {
  extractPornhubGetMediaUrls,
  parseEropuruDetailFromHtml,
  parseEropuruPageFromHtml,
  parseHkenDetailPageFromHtml,
  parseHkenListFromHtml,
  parseJableDetailFromHtml,
  parseJableListFromHtml,
  parseJableRssFromXml,
  parseMinhDetailFromHtml,
  parseMinhListFromHtml,
  parseMomongaDetailFromHtml,
  parseMomongaListFromHtml,
  parseNukibooksDetailFromHtml,
  parseNukibooksListFromHtml,
  parsePashalismDetailFromHtml,
  parsePashalismListFromHtml,
  parsePornhubDetailFromHtml,
  parsePornhubListFromHtml,
  parseTwrankDetailFromHtml,
  parseTwrankListFromHtml,
  parseXszavDetailFromHtml,
  parseXszavListFromHtml,
  parseXvideosDetailFromHtml,
  parseXvideosListFromHtml,
} from './site_parsers.ts';
import {
  cancelOrDeleteDownloadJob,
  clearFinishedDownloadJobs,
  createDownloadJob,
  getCompletedJobFile,
  listDownloadJobs,
} from './download_jobs.ts';
import {
  parseHlsMasterVariants,
  streamHlsDownload,
} from './hls_downloader.ts';
import { sanitizeSlug, validateExternalUrl } from './security.ts';
import {
  browseMissavViaRecombee,
  extractVideoCode,
  lookupMissavMetaViaRecombee,
  MISSAV_CURATED_GENRES,
  parse123avDetailFromHtml,
  parse123avGenresFromHtml,
  parse123avListFromHtml,
  parseJavggGenresFromHtml,
  parseJavggListFromHtml,
  resolve123avGenreSlug,
  resolve123avSort,
  resolveStreamsVia123av,
  resolveStreamsViaJavgg,
  stripDisguisedPngHeader,
} from './missav_resolver.ts';
import {
  browseHitomi,
  fetchHitomiDetail,
  HITOMI_REFERER,
} from './hitomi_resolver.ts';
import {
  browseMangaraw,
  fetchMangarawChapterDetail,
  fetchMangarawGenres,
  fetchMangarawMangaInfo,
} from './mangaraw_resolver.ts';
import {
  abortOkazuUpload,
  addOkazuCommentInStore,
  appendOkazuUploadChunk,
  beginOkazuUpload,
  completeOkazuUpload,
  createOkazuPostInStore,
  getOkazuFileForServing,
  getOkazuPostFromStore,
  listOkazuPostsFromStore,
} from './okazu_store.ts';
import {
  browseStripchat,
  fetchStripchatDetail,
  preprocessStripchatM3u8,
  streamStripchatLiveMp4,
} from './stripchat_resolver.ts';
import {
  parsePokakitoDetailFromHtml,
  parsePokakitoListFromHtml,
  parsePokakitoMoviePhpStreams,
  parsePokakitoTagsFromHtml,
  POKAKITO_ORIGIN,
} from './pokakito_resolver.ts';
import {
  createBunseRoomInStore,
  getBunseMatchStatusFromStore,
  getBunseRoomDetailFromStore,
  joinBunseMatchQueueInStore,
  joinBunseRoomInStore,
  leaveBunseMatchQueueInStore,
  leaveBunseRoomInStore,
  listBunseRoomsFromStore,
  postBunseMessageInStore,
} from './bunse_store.ts';
import {
  broadcastCurrentLobbyState,
  notifyBunseMatchFound,
  notifyBunseRoomMessage,
  notifyBunseRoomUpdate,
} from './bunse_ws.ts';
import {
  ensureMp4HlsPlaylist,
  resolveMp4HlsSegmentPath,
} from './mp4_hls_converter.ts';

const DEFAULT_PASSWORD_HASH =
  'pbkdf2$10000$0f7087c41865c3fd0a1f2cc71db094c8$e36f11398ad5e3153e16e6e6d0485cf3c4c37a93f7d612c64afe8a992058a02a';
function getActivePasswordHash(): string {
  return (process.env.APP_PASSWORD_HASH || '').trim() || DEFAULT_PASSWORD_HASH;
}
const SESSION_SECRET =
  (process.env.SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS_PER_WINDOW = 12;
const loginAttempts = new Map<string, number[]>();

function pruneLoginAttempts(now: number): void {
  if (loginAttempts.size <= 2000) return;
  for (const [key, timestamps] of loginAttempts.entries()) {
    const active = timestamps.filter((ts) => now - ts < LOGIN_WINDOW_MS);
    if (active.length === 0) {
      loginAttempts.delete(key);
    } else {
      loginAttempts.set(key, active);
    }
  }
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (loginAttempts.get(ip) ?? []).filter((ts) => now - ts < LOGIN_WINDOW_MS);
  if (recent.length > 0) {
    loginAttempts.set(ip, recent);
  } else {
    loginAttempts.delete(ip);
  }
  return recent.length >= MAX_LOGIN_ATTEMPTS_PER_WINDOW;
}

function recordFailedLogin(ip: string): void {
  const now = Date.now();
  pruneLoginAttempts(now);
  const recent = (loginAttempts.get(ip) ?? []).filter((ts) => now - ts < LOGIN_WINDOW_MS);
  recent.push(now);
  loginAttempts.set(ip, recent);
}

function verifyPasswordHash(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number.parseInt(parts[1], 10);
  const saltHex = parts[2];
  const expectedHex = parts[3];
  if (!Number.isFinite(iterations) || iterations < 1000 || !saltHex || !expectedHex) return false;
  try {
    const derived = crypto.pbkdf2Sync(
      password,
      Buffer.from(saltHex, 'hex'),
      iterations,
      32,
      'sha256',
    );
    const expected = Buffer.from(expectedHex, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function issueAuthToken(): string {
  const exp = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = Buffer.from(JSON.stringify({ exp, nonce }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyAuthToken(token: string): boolean {
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return false;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  try {
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      exp?: number;
    };
    return typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function extractTokenFromReq(req: Request): string {
  const auth = req.header('authorization') ?? '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    req.path.startsWith('/okazu/files/') &&
    typeof req.query.token === 'string'
  ) {
    return req.query.token.trim();
  }
  return '';
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractTokenFromReq(req);
  if (!token || !verifyAuthToken(token)) {
    res.status(401).json({ ok: false, error: '認証が必要です' });
    return;
  }
  next();
}

function applyStreamHostHeaders(
  headers: Record<string, string>,
  rawUrl: string,
  explicitReferer?: string,
): void {
  try {
    if (explicitReferer) {
      const refUrl = new URL(explicitReferer);
      if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
        headers.Referer = `${refUrl.origin}/`;
        headers.Origin = refUrl.origin;
        return;
      }
    }
  } catch {
    // fallback to host detection
  }
  try {
    const targetHost = new URL(rawUrl).hostname.toLowerCase();
    if (
      targetHost.includes('surrit.com') ||
      targetHost.includes('nineyu.com') ||
      targetHost.includes('njavtv.com')
    ) {
      headers.Referer = 'https://njavtv.com/';
      headers.Origin = 'https://njavtv.com';
    } else if (targetHost.includes('missav')) {
      headers.Referer = 'https://missav.ws/';
      headers.Origin = 'https://missav.ws';
    } else if (targetHost.includes('xvideos')) {
      headers.Referer = 'https://www.xvideos.com/';
      headers.Origin = 'https://www.xvideos.com';
    } else if (targetHost.includes('jable.tv')) {
      headers.Referer = 'https://jable.tv/';
      headers.Origin = 'https://jable.tv';
    } else if (targetHost.includes('xsz-av.com')) {
      headers.Referer = 'https://jp.xsz-av.com/';
      headers.Origin = 'https://jp.xsz-av.com';
    } else if (
      targetHost.includes('f4splay') ||
      targetHost.includes('f4stream') ||
      targetHost.includes('f4jav') ||
      targetHost.includes('.f4s.') ||
      targetHost.endsWith('.f4s.top') ||
      targetHost === 'f4s.top'
    ) {
      headers.Referer = 'https://f4jav.xyz/';
      headers.Origin = 'https://f4jav.xyz';
    } else if (targetHost.includes('earnvid') || targetHost.includes('streamhg')) {
      headers.Referer = `https://${targetHost}/`;
      headers.Origin = `https://${targetHost}`;
    } else if (
      targetHost.includes('sadie-shop') ||
      targetHost.includes('skylar-shop') ||
      targetHost.includes('wildfreespirit') ||
      targetHost.includes('deepfreespace') ||
      targetHost.includes('parker-shop') ||
      targetHost.includes('hannah-store') ||
      targetHost.includes('strongtrueheart') ||
      /\/oo\d+\//i.test(rawUrl)
    ) {
      headers.Referer = 'https://sadie-shop.site/';
      headers.Origin = 'https://sadie-shop.site';
    } else if (
      targetHost.includes('doppiocdn.') ||
      targetHost.includes('stripchat.') ||
      targetHost.includes('strpst.com')
    ) {
      headers.Referer = 'https://stripchat.com/';
      headers.Origin = 'https://stripchat.com';
    } else if (targetHost.includes('phncdn') || targetHost.includes('pornhub')) {
      headers.Referer = 'https://jp.pornhub.com/';
      headers.Origin = 'https://jp.pornhub.com';
    } else if (targetHost.includes('twimg') || targetHost.includes('twrank')) {
      headers.Referer = 'https://twrank.net/';
      headers.Origin = 'https://twrank.net';
    } else if (targetHost.includes('po-kaki-to.com')) {
      headers.Referer = 'https://www.po-kaki-to.com/';
      headers.Origin = 'https://www.po-kaki-to.com';
    } else if (targetHost.includes('eporner.com')) {
      headers.Referer = 'https://www.eporner.com/';
      headers.Origin = 'https://www.eporner.com';
    } else if (targetHost.includes('xhamster') || targetHost.includes('xhcdn')) {
      headers.Referer = 'https://jp.xhamster.com/';
      headers.Origin = 'https://jp.xhamster.com';
    } else if (targetHost.includes('rule34video.com')) {
      headers.Referer = 'https://rule34video.com/';
      headers.Origin = 'https://rule34video.com';
    } else if (targetHost.includes('twidouga.net')) {
      headers.Referer = 'https://www.twidouga.net/';
      headers.Origin = 'https://www.twidouga.net';
    } else if (targetHost.includes('redgifs.com')) {
      headers.Referer = 'https://www.redgifs.com/';
      headers.Origin = 'https://www.redgifs.com';
    }
  } catch {
    // ignore malformed URL
  }
}

async function bridgeFetchText(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ ok: boolean; status: number; text: string; finalUrl?: string }> {
  const res = await bridgeFetchBinary(
    url,
    { 'User-Agent': DEFAULT_USER_AGENT, Accept: '*/*', ...headers },
    { timeoutSec: 12, maxBytes: 4 * 1024 * 1024 },
  );
  return {
    ok: res.ok,
    status: res.status,
    text: res.buffer.toString('utf8'),
    finalUrl: res.finalUrl,
  };
}


function mergeCookieStrings(baseCookie?: string, setCookie?: string): string {
  const parts: string[] = [];
  const seenKeys = new Set<string>();
  const addCookieText = (raw?: string) => {
    if (!raw) return;
    for (const seg of raw.split(';')) {
      const trimmed = seg.trim();
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const lowerKey = key.toLowerCase();
      if (
        lowerKey === 'path' ||
        lowerKey === 'domain' ||
        lowerKey === 'expires' ||
        lowerKey === 'max-age' ||
        lowerKey === 'samesite'
      ) {
        continue;
      }
      if (!seenKeys.has(lowerKey)) {
        seenKeys.add(lowerKey);
        parts.push(trimmed);
      } else {
        const idx = parts.findIndex((p) => p.slice(0, p.indexOf('=')).trim().toLowerCase() === lowerKey);
        if (idx >= 0) parts[idx] = trimmed;
      }
    }
  };
  addCookieText(baseCookie);
  addCookieText(setCookie);
  return parts.join('; ');
}

async function resolvePornhubDetailWithFallback(
  targetUrl: string,
  initialHtml: string,
  finalUrl: string,
  opts: FetchPageOptions,
  initialSetCookie?: string,
) {
  let currentHtml = initialHtml;
  let currentFinalUrl = finalUrl;
  let mergedCookie = mergeCookieStrings(opts.cookie, initialSetCookie);
  let detail = parsePornhubDetailFromHtml(currentHtml, currentFinalUrl);
  const ua = opts.userAgent?.trim() || DEFAULT_USER_AGENT;
  const deadUrls = new Set<string>();
  let needsGetMedia = detail.streams.length === 0;

  for (let attempt = 0; attempt < 3; attempt++) {
    const candidateStreams = detail.streams.filter((s) => !deadUrls.has(s.url));
    const primary = candidateStreams[0];
    if (!primary) {
      needsGetMedia = true;
      break;
    }
    if (!primary.url.includes('hv-h.phncdn.com')) break;
    const probe = await bridgeFetchBinary(
      primary.url,
      {
        'User-Agent': ua,
        Referer: 'https://jp.pornhub.com/',
        Origin: 'https://jp.pornhub.com',
        Accept: '*/*',
      },
      { timeoutSec: 6, maxBytes: 512 * 1024 },
    );
    if (probe.ok) break;
    deadUrls.add(primary.url);
    needsGetMedia = true;
    if (attempt === 2) break;
    const retryRes = await fetchTargetPage(targetUrl, opts);
    if (!retryRes.ok) break;
    currentHtml = retryRes.html;
    currentFinalUrl = retryRes.finalUrl;
    mergedCookie = mergeCookieStrings(mergedCookie, retryRes.setCookie);
    detail = parsePornhubDetailFromHtml(currentHtml, currentFinalUrl);
  }

  // Probe remaining hv-h streams briefly so confirmed-dead 410 HLS variants aren't ranked above working MP4/HLS
  const resolvedStreams: ExtractedStream[] = [];
  for (const s of detail.streams) {
    if (deadUrls.has(s.url)) continue;
    if (s.url.includes('hv-h.phncdn.com')) {
      const probe = await bridgeFetchBinary(
        s.url,
        {
          'User-Agent': ua,
          Referer: 'https://jp.pornhub.com/',
          Origin: 'https://jp.pornhub.com',
          Accept: '*/*',
        },
        { timeoutSec: 5, maxBytes: 256 * 1024 },
      );
      if (!probe.ok) {
        deadUrls.add(s.url);
        needsGetMedia = true;
        continue;
      }
    }
    resolvedStreams.push(s);
  }

  if (needsGetMedia || resolvedStreams.length === 0) {
    const getMediaUrls = extractPornhubGetMediaUrls(currentHtml);
    for (const gmUrl of getMediaUrls.slice(0, 2)) {
      try {
        const gmHeaders: Record<string, string> = {
          'User-Agent': ua,
          Referer: currentFinalUrl || 'https://jp.pornhub.com/',
          Origin: 'https://jp.pornhub.com',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
        };
        if (mergedCookie) {
          gmHeaders.Cookie = mergedCookie;
        }
        const gmRes = await bridgeFetchBinary(gmUrl, gmHeaders, {
          timeoutSec: 10,
          maxBytes: 1024 * 1024,
        });
        if (!gmRes.ok) continue;
        const parsedList = JSON.parse(gmRes.buffer.toString('utf8')) as Array<{
          format?: string;
          videoUrl?: string;
          quality?: string | number | string[];
          height?: number;
        }>;
        if (!Array.isArray(parsedList)) continue;
        for (const item of parsedList) {
          const videoUrl = (item.videoUrl ?? '').trim();
          if (!videoUrl || (!videoUrl.startsWith('https://') && !videoUrl.startsWith('http://'))) {
            continue;
          }
          if (resolvedStreams.some((s) => s.url === videoUrl)) continue;
          const format = (item.format ?? '').toLowerCase();
          const isHls = format === 'hls' || videoUrl.includes('.m3u8');
          const qStr = Array.isArray(item.quality)
            ? String(item.quality[0] ?? '')
            : String(item.quality ?? item.height ?? 'auto');
          const qLabel = /^\d+$/.test(qStr) ? `${qStr}p` : qStr || 'auto';
          resolvedStreams.push({
            label: `${qLabel} (${isHls ? 'HLS' : 'MP4'})`,
            quality: qLabel,
            url: videoUrl,
            type: isHls ? 'hls' : 'mp4',
            sourceType: videoUrl.includes('master.m3u8') ? 'master' : isHls ? 'variant' : 'direct',
          });
        }
      } catch {
        // Ignore individual get_media failure
      }
    }
  }

  if (resolvedStreams.length > 0) {
    const scoreStream = (s: ExtractedStream): number => {
      const qNum = Number.parseInt(s.quality.replace(/\D/g, ''), 10) || 0;
      const hlsBonus = s.type === 'hls' ? 10000 : 0;
      const hostBonus = s.url.includes('ev-h.phncdn.com') ? 20000 : 0;
      return hostBonus + hlsBonus + qNum;
    };
    detail.streams = resolvedStreams.sort((a, b) => scoreStream(b) - scoreStream(a));
  }
  return detail;
}

const siteResponseCache = new MemoryLruCache<Record<string, unknown>>({
  maxEntries: 320,
  maxTotalBytes: 120 * 1024 * 1024,
  maxSingleEntryBytes: 16 * 1024 * 1024,
});

const imageBinaryCache = new MemoryLruCache<{
  contentType: string;
  buffer: Buffer;
}>({
  maxEntries: 250,
  maxTotalBytes: 40 * 1024 * 1024,
  maxSingleEntryBytes: 8 * 1024 * 1024,
});

type CachedOutcome =
  | { ok: true; payload: Record<string, unknown>; skipCache?: boolean }
  | { ok: false; status?: number; payload: Record<string, unknown> };

async function respondWithSiteCache(
  req: Request,
  res: Response,
  opts: {
    cacheKey: string;
    ttlMs: number;
    staleGraceMs?: number;
    errorStatus?: number;
    defaultError?: string;
  },
  loader: () => Promise<CachedOutcome>,
): Promise<void> {
  const forceRefresh = String(req.query.refresh ?? '') === '1';
  const existing = siteResponseCache.get(opts.cacheKey);

  if (!forceRefresh && existing?.fresh) {
    res.json({
      ...existing.value,
      cached: true,
      cachedAt: existing.cachedAt,
    });
    return;
  }

  try {
    const outcome = await siteResponseCache.coalesce(opts.cacheKey, loader);
    if (outcome.ok) {
      if (!outcome.skipCache) {
        siteResponseCache.set(
          opts.cacheKey,
          outcome.payload,
          opts.ttlMs,
          opts.staleGraceMs ?? opts.ttlMs * 6,
        );
      }
      res.json({
        ...outcome.payload,
        cached: false,
      });
      return;
    }

    if (existing) {
      res.json({
        ...existing.value,
        cached: true,
        stale: true,
        cachedAt: existing.cachedAt,
      });
      return;
    }

    res.status(outcome.status ?? 200).json(outcome.payload);
  } catch (err) {
    if (existing) {
      res.json({
        ...existing.value,
        cached: true,
        stale: true,
        cachedAt: existing.cachedAt,
      });
      return;
    }
    res.status(opts.errorStatus ?? 400).json({
      ok: false,
      error: err instanceof Error ? err.message : (opts.defaultError ?? '取得に失敗しました'),
    });
  }
}

function isCdnModeRequest(req: Request): boolean {
  return String(req.query.cdn ?? '') === '1';
}

const DEFAULT_NUKIBOOKS_WORKER_URL = 'https://nuki.a226219171717.workers.dev';

function normalizeCdnBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return trimmed;
  }
  return '';
}

function resolveNukibooksWorkerBase(): string {
  const raw = (process.env.NUKIBOOKS_WORKER_URL || '').trim();
  return normalizeCdnBaseUrl(raw || DEFAULT_NUKIBOOKS_WORKER_URL);
}

function buildWorkerForwardHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  const solver = req.header('x-flaresolverr-url');
  const ua = req.header('x-custom-ua');
  const cookie = req.header('x-custom-cookie');
  if (solver && solver.trim()) headers['x-flaresolverr-url'] = solver.trim();
  if (ua && ua.trim()) headers['x-custom-ua'] = ua.trim();
  if (cookie && cookie.trim()) headers['x-custom-cookie'] = cookie.trim();
  return headers;
}

function buildWeakEtag(seed: string): string {
  return `"${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24)}"`;
}

function matchesIfNoneMatch(req: Request, etag: string): boolean {
  const raw = req.header('if-none-match');
  if (!raw) return false;
  if (raw.trim() === '*') return true;
  const cleanTarget = etag.replace(/^W\//i, '').trim();
  return raw
    .split(',')
    .some((part) => part.trim().replace(/^W\//i, '').trim() === cleanTarget);
}

function setPublicCdnHeaders(
  res: Response,
  opts?: {
    maxAge?: number;
    sMaxAge?: number;
    immutable?: boolean;
    etag?: string;
    exposeHeaders?: string;
  },
): void {
  const maxAge = opts?.maxAge ?? 86400;
  const sMaxAge = opts?.sMaxAge ?? 604800;
  const cacheControl = opts?.immutable
    ? `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=86400, immutable`
    : `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=86400`;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Expose-Headers',
    opts?.exposeHeaders ??
      'Content-Type, Content-Length, ETag, CF-Cache-Status, X-StreamLens-Cache',
  );
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('CDN-Cache-Control', `public, max-age=${sMaxAge}`);
  res.setHeader('Cloudflare-CDN-Cache-Control', `public, max-age=${sMaxAge}`);
  if (opts?.etag) {
    res.setHeader('ETag', opts.etag);
  }
}

function detectImageMimeFromBytes(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString('ascii') === 'ftyp' &&
    /^(avif|avis)/i.test(buf.subarray(8, 12).toString('ascii'))
  ) {
    return 'image/avif';
  }
  return null;
}

function readFetcherOptions(req: Request): FetchPageOptions {
  const flareSolverrUrl = req.header('x-flaresolverr-url') ?? undefined;
  const cookie = req.header('x-custom-cookie') ?? undefined;
  const userAgent = req.header('x-custom-ua') ?? undefined;
  return { flareSolverrUrl, cookie, userAgent };
}

function rewriteM3u8Manifest(
  manifestText: string,
  baseUrl: string,
  explicitReferer?: string,
): string {
  const refSuffix = explicitReferer ? `&ref=${encodeURIComponent(explicitReferer)}` : '';
  const toProxyUrl = (rawRef: string, isAttributeUri = false): string => {
    try {
      const abs = new URL(rawRef.trim(), baseUrl).toString();
      const lower = abs.toLowerCase();
      if (!isAttributeUri && lower.includes('.m3u8')) {
        return `/api/hls-proxy?url=${encodeURIComponent(abs)}&ext=.m3u8${refSuffix}`;
      }
      if (lower.includes('.m3u8')) {
        return `/api/hls-proxy?url=${encodeURIComponent(abs)}${refSuffix}`;
      }
      const mediaFile = lower.includes('.mp4')
        ? 'seg.mp4'
        : lower.includes('.m4s')
          ? 'seg.m4s'
          : lower.includes('.aac')
            ? 'seg.aac'
            : lower.includes('.key') || isAttributeUri
              ? 'key.bin'
              : 'seg.ts';
      return `/api/cdn/media/${mediaFile}?url=${encodeURIComponent(abs)}${refSuffix}`;
    } catch {
      return rawRef;
    }
  };

  const normalizedManifest = preprocessStripchatM3u8(manifestText, baseUrl);

  return normalizedManifest
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_m, uriValue: string) => {
          return `URI="${toProxyUrl(uriValue, true)}"`;
        });
      }

      return toProxyUrl(trimmed, false);
    })
    .join('\n');
}

function sanitizeDownloadFilename(
  raw: string,
  ext: 'mp4' | 'ts',
): { ascii: string; utf8: string } {
  const base =
    raw
      .replace(/[\r\n"/\\<>:*?|]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90) || 'stream_video';

  const stripped = base.replace(/\.(mp4|ts|m3u8)$/i, '');
  const full = `${stripped}.${ext}`;
  const asciiFallback = `${stripped.replace(/[^\x20-\x7E]/g, '_') || 'video'}.${ext}`;
  return { ascii: asciiFallback, utf8: full };
}

export function createApiApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      hasServerFlareSolverr: Boolean(process.env.FLARESOLVERR_URL?.trim()),
      cdnBaseUrl: normalizeCdnBaseUrl(process.env.CDN_BASE_URL || ''),
      nukibooksWorkerUrl: resolveNukibooksWorkerBase(),
      isRender: Boolean(process.env.RENDER),
    });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const ip = req.ip || 'unknown';
    if (isRateLimited(ip)) {
      res
        .status(429)
        .json({ ok: false, error: '試行回数が上限に達しました。しばらくしてからお試しください。' });
      return;
    }
    const password =
      typeof (req.body as { password?: unknown })?.password === 'string'
        ? (req.body as { password: string }).password
        : '';
    if (!password || !verifyPasswordHash(password, getActivePasswordHash())) {
      recordFailedLogin(ip);
      res.status(401).json({ ok: false, error: 'パスワードが正しくありません。' });
      return;
    }
    const token = issueAuthToken();
    res.json({ ok: true, token });
  });

  app.get('/api/auth/verify', (req: Request, res: Response) => {
    const token = extractTokenFromReq(req);
    const valid = Boolean(token && verifyAuthToken(token));
    if (!valid) {
      res.status(401).json({ ok: false });
      return;
    }
    res.json({ ok: true });
  });

  // Protect API routes with Bearer token authentication while allowing public CDN media routes
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (
      req.method === 'OPTIONS' &&
      (req.path.startsWith('/cdn/') ||
        req.path.startsWith('/mp4-hls/') ||
        req.path === '/image-proxy' ||
        req.path === '/hls-proxy' ||
        /^\/download-jobs\/[^/]+\/(file|[^/]+\.mp4)$/.test(req.path))
    ) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Range, If-None-Match, Content-Type');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.status(204).end();
      return;
    }

    if (
      req.path === '/health' ||
      req.path.startsWith('/auth/') ||
      req.path === '/hls-proxy' ||
      req.path === '/image-proxy' ||
      req.path.startsWith('/cdn/') ||
      req.path.startsWith('/mp4-hls/') ||
      /^\/download-jobs\/[^/]+\/(file|[^/]+\.mp4)$/.test(req.path)
    ) {
      next();
      return;
    }
    requireAuth(req, res, next);
  });

  app.get('/api/genres', async (req: Request, res: Response) => {
    await respondWithSiteCache(
      req,
      res,
      {
        cacheKey: 'njavtv:genres',
        ttlMs: 20 * 60 * 1000,
        staleGraceMs: 2 * 60 * 60 * 1000,
        defaultError: 'ジャンルの取得に失敗しました',
      },
      async () => {
        const opts = readFetcherOptions(req);
        const result = await fetchTargetPage('https://njavtv.com/ja/genres', opts);

        if (!result.ok) {
          const avRes = await fetchTargetPage('https://123av.com/ja/genres', {
            ...opts,
            allowedHosts: ['123av.com', 'www.123av.com'],
          });
          if (avRes.ok) {
            const genres = parse123avGenresFromHtml(avRes.html);
            if (genres.length > 0) {
              return { ok: true, payload: { ok: true, viaFlareSolverr: false, genres } };
            }
          }
          const javggRes = await fetchTargetPage('https://javgg.net/jav/', {
            ...opts,
            allowedHosts: ['javgg.net', 'www.javgg.net'],
          });
          if (javggRes.ok) {
            const genres = parseJavggGenresFromHtml(javggRes.html);
            return {
              ok: true,
              skipCache: genres.length === 0,
              payload: { ok: true, viaFlareSolverr: false, genres },
            };
          }
          return {
            ok: true,
            payload: { ok: true, viaFlareSolverr: false, genres: MISSAV_CURATED_GENRES },
          };
        }

        const genres = parseGenresFromHtml(result.html);
        return {
          ok: true,
          skipCache: genres.length === 0,
          payload: {
            ok: true,
            viaFlareSolverr: result.viaFlareSolverr,
            genres,
          },
        };
      },
    );
  });

  app.get('/api/genres/:slug', async (req: Request, res: Response) => {
    try {
      const rawSlug = String(req.params.slug ?? '');
      const slug = sanitizeSlug(rawSlug);
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const sort = String(req.query.sort ?? '').trim();
      const cdnMode = isCdnModeRequest(req);

      const target = new URL(`https://njavtv.com/ja/genres/${encodeURIComponent(slug)}`);
      if (page > 1) target.searchParams.set('page', String(page));
      if (sort && /^[a-zA-Z0-9_-]{1,32}$/.test(sort)) {
        target.searchParams.set('sort', sort);
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `njavtv:genre:${slug}:p${page}:s=${sort}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: '動画一覧の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(target.toString(), opts);

          if (!result.ok) {
            const avSlug = resolve123avGenreSlug(slug);
            const avUrl = new URL(`https://123av.com/ja/genres/${encodeURIComponent(avSlug)}`);
            if (page > 1) avUrl.searchParams.set('page', String(page));
            const avSort = resolve123avSort(sort);
            if (avSort && /^[a-zA-Z0-9_-]{1,32}$/.test(avSort)) {
              avUrl.searchParams.set('sort', avSort);
            }
            const avRes = await fetchTargetPage(avUrl.toString(), {
              ...opts,
              allowedHosts: ['123av.com', 'www.123av.com'],
            });
            if (avRes.ok) {
              const parsedAv = parse123avListFromHtml(avRes.html, page);
              if (parsedAv.videos.length > 0) {
                const videos = await attachBase64Thumbnails(parsedAv.videos, 8, 'https://123av.com/');
                return {
                  ok: true,
                  payload: {
                    ok: true,
                    viaFlareSolverr: false,
                    viaFallback: true,
                    videos,
                    pagination: parsedAv.pagination,
                  },
                };
              }
            }

            const recombeeGenre = await browseMissavViaRecombee({
              mode: 'genre',
              slug,
              page,
              sort,
            });
            if (recombeeGenre.videos.length > 0) {
              const videos = await attachBase64Thumbnails(
                recombeeGenre.videos,
                8,
                'https://njavtv.com/',
              );
              return {
                ok: true,
                payload: {
                  ok: true,
                  viaFlareSolverr: false,
                  viaRecombee: true,
                  videos,
                  pagination: recombeeGenre.pagination,
                },
              };
            }

            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: target.toString(),
              },
            };
          }

          const parsed = parseVideosFromHtml(result.html, page);
          const videos = await attachBase64Thumbnails(parsed.videos, 8, 'https://njavtv.com/');
          return {
            ok: true,
            skipCache: videos.length === 0,
            payload: {
              ok: true,
              viaFlareSolverr: result.viaFlareSolverr,
              videos,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '動画一覧の取得に失敗しました',
      });
    }
  });

  app.get('/api/search', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const sort = String(req.query.sort ?? '').trim();
      const cdnMode = isCdnModeRequest(req);

      if (!q) {
        res.status(400).json({ ok: false, error: '検索キーワードを入力してください' });
        return;
      }

      const target = new URL(`https://njavtv.com/ja/search/${encodeURIComponent(q)}`);
      if (page > 1) target.searchParams.set('page', String(page));
      if (sort && /^[a-zA-Z0-9_-]{1,32}$/.test(sort)) {
        target.searchParams.set('sort', sort);
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `njavtv:search:q=${q}:p${page}:s=${sort}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: '検索に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const hasSolver = Boolean(opts.flareSolverrUrl?.trim() || process.env.FLARESOLVERR_URL?.trim());
          if (hasSolver) {
            const result = await fetchTargetPage(target.toString(), opts);
            if (result.ok) {
              const parsed = parseVideosFromHtml(result.html, page);
              const videos = await attachBase64Thumbnails(parsed.videos, 8, 'https://njavtv.com/');
              return {
                ok: true,
                payload: {
                  ok: true,
                  viaFlareSolverr: result.viaFlareSolverr,
                  videos,
                  pagination: parsed.pagination,
                },
              };
            }
          }

          const recombeeSearch = await browseMissavViaRecombee({
            mode: 'search',
            q,
            page,
            sort,
          });
          if (recombeeSearch.videos.length > 0) {
            const videos = await attachBase64Thumbnails(
              recombeeSearch.videos,
              8,
              'https://missav.ws/',
            );
            return {
              ok: true,
              payload: {
                ok: true,
                viaFlareSolverr: false,
                viaRecombee: true,
                videos,
                pagination: recombeeSearch.pagination,
              },
            };
          }

          const avSearchUrl = new URL('https://123av.com/ja/search');
          avSearchUrl.searchParams.set('keyword', q);
          if (page > 1) avSearchUrl.searchParams.set('page', String(page));
          const avRes = await fetchTargetPage(avSearchUrl.toString(), {
            ...opts,
            allowedHosts: ['123av.com', 'www.123av.com'],
          });
          if (avRes.ok) {
            const parsedAv = parse123avListFromHtml(avRes.html, page);
            if (parsedAv.videos.length > 0) {
              const videos = await attachBase64Thumbnails(parsedAv.videos, 8, 'https://123av.com/');
              return {
                ok: true,
                payload: {
                  ok: true,
                  viaFlareSolverr: false,
                  viaFallback: true,
                  videos,
                  pagination: parsedAv.pagination,
                },
              };
            }
          }

          const javggSearchUrl = new URL('https://javgg.net/');
          javggSearchUrl.searchParams.set('s', q);
          if (page > 1) {
            javggSearchUrl.pathname = `/page/${page}/`;
          }
          const javggRes = await fetchTargetPage(javggSearchUrl.toString(), {
            ...opts,
            allowedHosts: ['javgg.net', 'www.javgg.net'],
          });
          if (javggRes.ok) {
            const parsedJavgg = parseJavggListFromHtml(javggRes.html, page);
            const videos = await attachBase64Thumbnails(
              parsedJavgg.videos,
              8,
              'https://javgg.net/',
            );
            return {
              ok: true,
              payload: {
                ok: true,
                viaFlareSolverr: false,
                viaFallback: true,
                videos,
                pagination: parsedJavgg.pagination,
              },
            };
          }

          return {
            ok: true,
            skipCache: true,
            payload: {
              ok: true,
              viaFlareSolverr: false,
              videos: [],
              pagination: { currentPage: page, hasNext: false, hasPrev: page > 1 },
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '検索に失敗しました',
      });
    }
  });

  // 1. MissAV
  app.get('/api/sites/missav/browse', async (req: Request, res: Response) => {
    try {
      const mode = String(req.query.mode ?? 'genres').trim();
      const rawSlug = String(req.query.slug ?? '').trim();
      const q = String(req.query.q ?? '').trim();
      const sort = String(req.query.sort ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let targetUrl = `https://missav.ws/ja/genres?page=${page}`;
      if (mode === 'search' && q) {
        const u = new URL(`https://missav.ws/ja/search/${encodeURIComponent(q)}`);
        if (page > 1) u.searchParams.set('page', String(page));
        if (sort && /^[a-zA-Z0-9_-]{1,32}$/.test(sort)) u.searchParams.set('sort', sort);
        targetUrl = u.toString();
      } else if (mode === 'genre' && rawSlug) {
        const slug = sanitizeSlug(rawSlug);
        const u = new URL(`https://missav.ws/ja/genres/${encodeURIComponent(slug)}`);
        if (page > 1) u.searchParams.set('page', String(page));
        if (sort && /^[a-zA-Z0-9_-]{1,32}$/.test(sort)) u.searchParams.set('sort', sort);
        targetUrl = u.toString();
      } else {
        const u = new URL('https://missav.ws/ja/genres');
        u.searchParams.set('page', String(page));
        if (sort && /^[a-zA-Z0-9_-]{1,32}$/.test(sort)) u.searchParams.set('sort', sort);
        targetUrl = u.toString();
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `missav:m=${mode}:slug=${rawSlug}:q=${q}:s=${sort}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: mode === 'genres' ? 10 * 60 * 1000 : 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'MissAV の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const hasSolver = Boolean(opts.flareSolverrUrl?.trim() || process.env.FLARESOLVERR_URL?.trim());
          if (hasSolver) {
            const result = await fetchTargetPage(targetUrl, {
              ...opts,
              allowedHosts: [
                'missav.ws',
                'www.missav.ws',
                'missav.ai',
                'www.missav.ai',
                'missav.com',
                'www.missav.com',
              ],
            });
            if (result.ok) {
              const genres = parseGenresFromHtml(result.html, 'https://missav.ws');
              const parsed = parseVideosFromHtml(result.html, page, 'https://missav.ws');
              const videos = await attachBase64Thumbnails(parsed.videos, 8, 'https://missav.ws/');
              return {
                ok: true,
                skipCache: videos.length === 0 && !q,
                payload: {
                  ok: true,
                  viaFlareSolverr: result.viaFlareSolverr,
                  genres,
                  videos,
                  pagination: parsed.pagination,
                  targetUrl: result.finalUrl,
                },
              };
            }
          }

          const recombeeData = await browseMissavViaRecombee({
            mode,
            slug: rawSlug,
            q,
            page,
            sort,
          });
          const videos = await attachBase64Thumbnails(
            recombeeData.videos,
            8,
            'https://missav.ws/',
          );

          return {
            ok: true,
            skipCache: videos.length === 0 && !q,
            payload: {
              ok: true,
              viaFlareSolverr: false,
              viaRecombee: true,
              genres: recombeeData.genres,
              videos,
              pagination: recombeeData.pagination,
              targetUrl,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'MissAV の取得に失敗しました',
      });
    }
  });

  // 2. Twrank
  app.get('/api/sites/twrank/list', async (req: Request, res: Response) => {
    try {
      const period = String(req.query.period ?? 'daily').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let target: URL;
      if (period === 'new') {
        target = new URL('https://twrank.net/new');
      } else {
        target = new URL('https://twrank.net/');
        if (period === 'weekly' || period === 'monthly' || period === 'daily') {
          target.searchParams.set('period', period);
        }
      }
      if (page > 1) {
        target.searchParams.set('page', String(page));
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `twrank:period=${period}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'twrank.net の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(target.toString(), {
            ...opts,
            allowedHosts: ['twrank.net', 'www.twrank.net'],
          });

          if (!result.ok) {
            const isTwrank403 = !result.cloudflareBlocked && result.status === 403;
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: isTwrank403
                  ? 'twrank.net がアクセス制限 (HTTP 403) を返しています。海外サーバーIPが制限されているため、日本のプロキシ / FlareSolverr または接続設定からブラウザの Cookie を設定してお試しください。'
                  : result.error,
                targetUrl: target.toString(),
              },
            };
          }

          const parsed = parseTwrankListFromHtml(result.html, page);
          const videos = await attachBase64Thumbnails(parsed.videos, 8, 'https://twrank.net/');
          return {
            ok: true,
            skipCache: videos.length === 0,
            payload: {
              ok: true,
              videos,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'twrank.net の取得に失敗しました',
      });
    }
  });

  // 2.5 Stripchat (stripchat.app)
  app.get('/api/sites/stripchat/list', async (req: Request, res: Response) => {
    try {
      const category = String(req.query.category ?? 'girls').trim().toLowerCase() || 'girls';
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `stripchat:cat=${category}:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 90 * 1000,
          staleGraceMs: 5 * 60 * 1000,
          defaultError: 'stripchat.app の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const parsed = await browseStripchat({
            category,
            q,
            page,
            ua: opts.userAgent,
          });
          const videos = await attachBase64Thumbnails(
            parsed.videos,
            8,
            'https://stripchat.com/',
          );
          return {
            ok: true,
            skipCache: videos.length === 0 && !q,
            payload: {
              ok: true,
              videos,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'stripchat.app の取得に失敗しました',
      });
    }
  });

  // 3. Pornhub JP
  app.get('/api/sites/pornhub/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const sort = String(req.query.sort ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let target: URL;
      if (q) {
        target = new URL('https://jp.pornhub.com/video/search');
        target.searchParams.set('search', q);
        if (sort && /^[a-zA-Z]{1,10}$/.test(sort)) target.searchParams.set('o', sort);
        if (page > 1) target.searchParams.set('page', String(page));
      } else if (sort && /^[a-zA-Z]{1,10}$/.test(sort)) {
        target = new URL('https://jp.pornhub.com/video');
        target.searchParams.set('o', sort);
        if (page > 1) target.searchParams.set('page', String(page));
      } else {
        target = new URL(page > 1 ? 'https://jp.pornhub.com/video' : 'https://jp.pornhub.com/');
        if (page > 1) target.searchParams.set('page', String(page));
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `pornhub:q=${q}:s=${sort}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'Pornhub の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(target.toString(), {
            ...opts,
            allowedHosts: ['jp.pornhub.com', 'www.pornhub.com', 'pornhub.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: target.toString(),
              },
            };
          }

          const parsed = parsePornhubListFromHtml(result.html, page);
          const videos = await attachBase64Thumbnails(parsed.videos, 8, 'https://jp.pornhub.com/');
          return {
            ok: true,
            skipCache: videos.length === 0 && !q,
            payload: {
              ok: true,
              videos,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Pornhub の取得に失敗しました',
      });
    }
  });

  // 4. momon-ga (momon-ga.la)
  app.get('/api/sites/momon-ga/list', async (req: Request, res: Response) => {
    try {
      const category = String(req.query.category ?? 'latest').trim();
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let basePath = '/';
      if (category === 'fanzine') basePath = '/fanzine/';
      else if (category === 'magazine') basePath = '/magazine/';
      else if (category === 'trend') basePath = '/trend/';
      else if (category === 'popularity') basePath = '/popularity/';
      else if (category === 'rated') basePath = '/rated/';
      else if (category === 'chin') basePath = '/cartoonist/chin/';

      let targetUrl: string;
      if (q) {
        const u = new URL('https://momon-ga.la/');
        u.searchParams.set('s', q);
        if (page > 1) u.searchParams.set('paged', String(page));
        targetUrl = u.toString();
      } else {
        targetUrl =
          page > 1
            ? `https://momon-ga.la${basePath}page/${page}/`
            : `https://momon-ga.la${basePath}`;
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `momonga:la:list:cat=${category}:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'momon-ga の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(targetUrl, {
            ...opts,
            allowedHosts: [
              'momon-ga.la',
              'www.momon-ga.la',
              'momonga-km.com',
              'www.momonga-km.com',
              'momon-ga.com',
              'www.momon-ga.com',
            ],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl,
              },
            };
          }

          const parsed = parseMomongaListFromHtml(result.html, page);
          const items = await attachBase64Thumbnails(parsed.items, 8, 'https://momon-ga.la/');
          return {
            ok: true,
            skipCache: items.length === 0 && !q,
            payload: {
              ok: true,
              items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'momon-ga の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/momon-ga/detail', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '')
        .trim()
        .replace(
          /^http:\/\/((?:[a-z0-9-]+\.)*(?:momon-ga\.(?:la|com|me)|momonga-km\.com)(?:\/|$))/i,
          'https://$1',
        )
        .replace(/^http:\/\//i, 'https://');
      const cdnMode = isCdnModeRequest(req);
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: '漫画ページの URL を指定してください' });
        return;
      }

      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: [
          'momon-ga.la',
          'www.momon-ga.la',
          'momonga-km.com',
          'www.momonga-km.com',
          'momon-ga.com',
          'www.momon-ga.com',
        ],
        requireHttps: true,
      });

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `momonga:la:detail:${validated.toString()}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: '漫画ページの解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(validated.toString(), {
            ...opts,
            allowedHosts: [
              'momon-ga.la',
              'www.momon-ga.la',
              'momonga-km.com',
              'www.momonga-km.com',
              'momon-ga.com',
              'www.momon-ga.com',
            ],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: validated.toString(),
              },
            };
          }

          const detail = parseMomongaDetailFromHtml(result.html, result.finalUrl);
          const hostLc = validated.hostname.toLowerCase();
          const siteReferer =
            detail.referer ||
            (hostLc.includes('momonga-km.com')
              ? 'https://momonga-km.com/'
              : hostLc.includes('momon-ga.com')
                ? 'https://momon-ga.com/'
                : 'https://momon-ga.la/');
          const initialImages = cdnMode
            ? []
            : await fetchImagesAsBase64Batch(
                detail.pageUrls.slice(0, 18),
                siteReferer,
                8,
              );

          return {
            ok: true,
            skipCache: detail.pageUrls.length === 0,
            payload: {
              ok: true,
              manga: {
                ...detail,
                referer: siteReferer,
                initialImages,
              },
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '漫画ページの解析に失敗しました',
      });
    }
  });

  // 5. Pashalism
  app.get('/api/sites/pashalism/list', async (req: Request, res: Response) => {
    try {
      const category = String(req.query.category ?? '').trim();
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let targetUrl = 'https://pashalism.com/';
      if (q) {
        const u = new URL(
          page > 1 ? `https://pashalism.com/page/${page}/` : 'https://pashalism.com/',
        );
        u.searchParams.set('s', q);
        targetUrl = u.toString();
      } else if (category && /^[a-zA-Z0-9_/-]{1,80}$/.test(category)) {
        const cleanCat = category.replace(/^\/+|\/+$/g, '');
        targetUrl =
          page > 1
            ? `https://pashalism.com/category/${cleanCat}/page/${page}/`
            : `https://pashalism.com/category/${cleanCat}/`;
      } else if (page > 1) {
        targetUrl = `https://pashalism.com/page/${page}/`;
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `pashalism:list:cat=${category}:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'ぱしゃりずむの取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(targetUrl, {
            ...opts,
            allowedHosts: ['pashalism.com', 'www.pashalism.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl,
              },
            };
          }

          const parsed = parsePashalismListFromHtml(result.html, page);
          const items = await attachBase64Thumbnails(parsed.items, 8, 'https://pashalism.com/');
          return {
            ok: true,
            skipCache: items.length === 0 && !q,
            payload: {
              ok: true,
              items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ぱしゃりずむの取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/pashalism/detail', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      const cdnMode = isCdnModeRequest(req);
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: '記事 URL を指定してください' });
        return;
      }

      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['pashalism.com', 'www.pashalism.com'],
        requireHttps: true,
      });

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `pashalism:detail:${validated.toString()}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: '記事画像の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(validated.toString(), {
            ...opts,
            allowedHosts: ['pashalism.com', 'www.pashalism.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: validated.toString(),
              },
            };
          }

          const detail = parsePashalismDetailFromHtml(result.html, result.finalUrl);
          const initialImages = cdnMode
            ? []
            : await fetchImagesAsBase64Batch(
                detail.pageUrls.slice(0, 18),
                'https://pashalism.com/',
                8,
              );

          return {
            ok: true,
            skipCache: detail.pageUrls.length === 0,
            payload: {
              ok: true,
              manga: {
                ...detail,
                referer: 'https://pashalism.com/',
                initialImages,
              },
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '記事画像の解析に失敗しました',
      });
    }
  });

  // 6. Eropuru
  app.get('/api/sites/eropuru/list', async (req: Request, res: Response) => {
    try {
      const rawPath = String(req.query.path ?? '/').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.p ?? '1'), 10) || 1);
      const sort = String(req.query.s ?? '').trim();
      const cdnMode = isCdnModeRequest(req);

      const safePath = rawPath.startsWith('https://')
        ? rawPath
        : `https://www.eropuru.com${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`;
      const validated = await validateExternalUrl(safePath, {
        allowedHosts: ['www.eropuru.com', 'eropuru.com'],
        requireHttps: true,
      });
      if (page > 1) validated.searchParams.set('p', String(page));
      if (sort && /^[1-4]$/.test(sort)) validated.searchParams.set('s', sort);

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `eropuru:list:${validated.toString()}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'エロプルの取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(validated.toString(), {
            ...opts,
            allowedHosts: ['www.eropuru.com', 'eropuru.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: validated.toString(),
              },
            };
          }

          const parsed = parseEropuruPageFromHtml(result.html, result.finalUrl, page);
          const [collections, items] = await Promise.all([
            attachBase64Thumbnails(parsed.collections.slice(0, 36), 8, 'https://www.eropuru.com/'),
            attachBase64Thumbnails(parsed.items, 8, 'https://www.eropuru.com/'),
          ]);

          return {
            ok: true,
            skipCache: collections.length === 0 && items.length === 0,
            payload: {
              ok: true,
              pageTitle: parsed.pageTitle,
              currentPath: new URL(result.finalUrl).pathname,
              collections,
              items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'エロプルの取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/eropuru/detail', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      const cdnMode = isCdnModeRequest(req);
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: '作品ページ URL を指定してください' });
        return;
      }

      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['www.eropuru.com', 'eropuru.com'],
        requireHttps: true,
      });

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `eropuru:detail:${validated.toString()}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'エロプル画像の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(validated.toString(), {
            ...opts,
            allowedHosts: ['www.eropuru.com', 'eropuru.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: validated.toString(),
              },
            };
          }

          const detail = parseEropuruDetailFromHtml(result.html, result.finalUrl);
          const initialImages = cdnMode
            ? []
            : await fetchImagesAsBase64Batch(
                detail.pageUrls.slice(0, 18),
                'https://www.eropuru.com/',
                8,
              );

          return {
            ok: true,
            skipCache: detail.pageUrls.length === 0,
            payload: {
              ok: true,
              manga: {
                ...detail,
                referer: 'https://www.eropuru.com/',
                initialImages,
              },
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'エロプル画像の解析に失敗しました',
      });
    }
  });

  // 6.5 ポッカキット (https://www.po-kaki-to.com/) — Base64 images + stream video extraction
  app.get('/api/sites/pokakito/list', async (req: Request, res: Response) => {
    try {
      const category = String(req.query.category ?? '').trim();
      const tag = String(req.query.tag ?? '').trim();
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);

      let targetUrl = page > 1 ? `${POKAKITO_ORIGIN}/page/${page}` : `${POKAKITO_ORIGIN}/`;
      if (q) {
        const base = page > 1 ? `${POKAKITO_ORIGIN}/page/${page}` : `${POKAKITO_ORIGIN}/`;
        const u = new URL(base);
        u.searchParams.set('s', q);
        targetUrl = u.toString();
      } else if (tag) {
        const cleanTag = tag.replace(/^\/+|\/+$/g, '');
        targetUrl =
          page > 1
            ? `${POKAKITO_ORIGIN}/archives/tag/${encodeURIComponent(cleanTag)}/page/${page}`
            : `${POKAKITO_ORIGIN}/archives/tag/${encodeURIComponent(cleanTag)}/`;
      } else if (category === 'ero') {
        targetUrl =
          page > 1
            ? `${POKAKITO_ORIGIN}/archives/page/${page}`
            : `${POKAKITO_ORIGIN}/archives/`;
      } else if (category === 'guro') {
        targetUrl =
          page > 1
            ? `${POKAKITO_ORIGIN}/guro/page/${page}`
            : `${POKAKITO_ORIGIN}/guro/`;
      } else if (category === 'ranking') {
        targetUrl = `${POKAKITO_ORIGIN}/ranking-page`;
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `pokakito:list:c=${category}:t=${tag}:q=${q}:p${page}`,
          ttlMs: 4 * 60 * 1000,
          staleGraceMs: 25 * 60 * 1000,
          defaultError: 'ポッカキットの取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(targetUrl, {
            ...opts,
            allowedHosts: ['po-kaki-to.com', 'www.po-kaki-to.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error || 'ポッカキットの取得に失敗しました',
                targetUrl,
              },
            };
          }

          const parsed = parsePokakitoListFromHtml(result.html, result.finalUrl, page);
          const items = await attachBase64Thumbnails(parsed.items, 8, `${POKAKITO_ORIGIN}/`);

          return {
            ok: true,
            skipCache: items.length === 0 && !q,
            payload: {
              ok: true,
              items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ポッカキットの取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/pokakito/tags', async (req: Request, res: Response) => {
    await respondWithSiteCache(
      req,
      res,
      {
        cacheKey: 'pokakito:tags',
        ttlMs: 60 * 60 * 1000,
        staleGraceMs: 6 * 60 * 60 * 1000,
        defaultError: 'タグ一覧の取得に失敗しました',
      },
      async () => {
        const opts = readFetcherOptions(req);
        const result = await fetchTargetPage(`${POKAKITO_ORIGIN}/archives/taglist/`, {
          ...opts,
          allowedHosts: ['po-kaki-to.com', 'www.po-kaki-to.com'],
        });
        if (!result.ok) {
          return {
            ok: false,
            status: 200,
            payload: { ok: false, error: result.error, tags: [] },
          };
        }
        const tags = parsePokakitoTagsFromHtml(result.html);
        return {
          ok: true,
          skipCache: tags.length === 0,
          payload: { ok: true, tags },
        };
      },
    );
  });

  app.get('/api/sites/pokakito/detail', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: '記事 URL を指定してください' });
        return;
      }

      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['po-kaki-to.com', 'www.po-kaki-to.com'],
        requireHttps: true,
      });

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `pokakito:detail:${validated.toString()}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: '記事の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(validated.toString(), {
            ...opts,
            allowedHosts: ['po-kaki-to.com', 'www.po-kaki-to.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: validated.toString(),
              },
            };
          }

          const { detail, moviePhpUrls } = parsePokakitoDetailFromHtml(result.html, result.finalUrl);

          // Resolve movie.php fallback pages if needed to extract exact MP4/HLS streams
          if (moviePhpUrls.length > 0) {
            const seenUrls = new Set(detail.streams.map((s) => s.url.split('?')[0]));
            for (const mpUrl of moviePhpUrls.slice(0, 4)) {
              try {
                const mpRes = await fetchTargetPage(mpUrl, {
                  ...opts,
                  allowedHosts: ['po-kaki-to.com', 'www.po-kaki-to.com'],
                });
                if (mpRes.ok) {
                  const extra = parsePokakitoMoviePhpStreams(mpRes.html, mpRes.finalUrl);
                  for (const s of extra) {
                    const key = s.url.split('?')[0];
                    if (!seenUrls.has(key)) {
                      seenUrls.add(key);
                      detail.streams.push({
                        ...s,
                        label: `動画 ${detail.streams.length + 1} (${s.type.toUpperCase()})`,
                      });
                    }
                  }
                }
              } catch {
                // ignore failed fallback movie.php fetch
              }
            }
          }

          // Convert initial batch of article images (up to 24) + related thumbnails to Base64
          const [initialImages, relatedWithBase64] = await Promise.all([
            detail.imageUrls.length > 0
              ? fetchImagesAsBase64Batch(detail.imageUrls.slice(0, 24), `${POKAKITO_ORIGIN}/`, 8)
              : Promise.resolve([]),
            detail.related.length > 0
              ? attachBase64Thumbnails(detail.related, 6, `${POKAKITO_ORIGIN}/`)
              : Promise.resolve([]),
          ]);

          detail.images = initialImages.filter((img) => Boolean(img.base64));
          detail.related = relatedWithBase64;

          return {
            ok: true,
            skipCache: detail.imageUrls.length === 0 && detail.streams.length === 0,
            payload: {
              ok: true,
              article: detail,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '記事の解析に失敗しました',
      });
    }
  });

  // 7. Hitomi.la
  app.get('/api/sites/hitomi/list', async (req: Request, res: Response) => {
    const category = String(req.query.category ?? 'index').trim();
    const q = String(req.query.q ?? '').trim();
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
    const cdnMode = isCdnModeRequest(req);

    await respondWithSiteCache(
      req,
      res,
      {
        cacheKey: `hitomi:list:cat=${category}:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
        ttlMs: 5 * 60 * 1000,
        staleGraceMs: 30 * 60 * 1000,
        defaultError: 'Hitomi.la の取得に失敗しました',
      },
      async () => {
        const hitomiBinary = (
          targetUrl: string,
          headers: Record<string, string> = {},
          options: { timeoutSec?: number; maxBytes?: number } = {},
        ) =>
          bridgeFetchBinary(
            targetUrl,
            { 'User-Agent': DEFAULT_USER_AGENT, Accept: '*/*', ...headers },
            options,
          );

        const parsed = await browseHitomi({ category, q, page }, bridgeFetchText, hitomiBinary);
        const items = await attachBase64Thumbnails(parsed.items, 8, HITOMI_REFERER);
        return {
          ok: true,
          skipCache: items.length === 0 && !q,
          payload: {
            ok: true,
            items,
            pagination: parsed.pagination,
          },
        };
      },
    );
  });

  app.get('/api/sites/hitomi/detail', async (req: Request, res: Response) => {
    const rawUrl = String(req.query.url ?? req.query.id ?? '').trim();
    const cdnMode = isCdnModeRequest(req);
    if (!rawUrl) {
      res.status(400).json({ ok: false, error: '作品ID または URL を指定してください' });
      return;
    }

    await respondWithSiteCache(
      req,
      res,
      {
        cacheKey: `hitomi:detail:${rawUrl}${cdnMode ? ':cdn=1' : ''}`,
        ttlMs: 5 * 60 * 1000,
        staleGraceMs: 15 * 60 * 1000,
        defaultError: 'Hitomi.la 作品の解析に失敗しました',
      },
      async () => {
        const detail = await fetchHitomiDetail(rawUrl, bridgeFetchText);
        const initialImages = cdnMode
          ? []
          : await fetchImagesAsBase64Batch(
              detail.pageUrls.slice(0, 12),
              HITOMI_REFERER,
              8,
            );

        return {
          ok: true,
          skipCache: detail.pageUrls.length === 0,
          payload: {
            ok: true,
            manga: {
              ...detail,
              referer: HITOMI_REFERER,
              initialImages,
            },
          },
        };
      },
    );
  });

  // 8. NukiBooks
  app.get('/api/sites/nukibooks/list', async (req: Request, res: Response) => {
    try {
      const category = String(req.query.category ?? '').trim();
      const sortType = String(req.query.type ?? '').trim();
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let targetUrl = 'https://nukibooks.com/';
      if (q) {
        const u = new URL('https://nukibooks.com/articles/search');
        u.searchParams.set('keyword', q);
        if (page > 1) u.searchParams.set('page', String(page));
        targetUrl = u.toString();
      } else if (category === 'trend') {
        targetUrl = 'https://nukibooks.com/articles/trend';
      } else if (category === 'rank') {
        targetUrl = 'https://nukibooks.com/articles/rank';
      } else if (/^[124]$/.test(category)) {
        const u = new URL(`https://nukibooks.com/categories/${category}`);
        if (sortType === 'popular') u.searchParams.set('type', 'popular');
        if (page > 1) u.searchParams.set('page', String(page));
        targetUrl = u.toString();
      }

      const fetchNukibooksImagesWithWorker = async (
        urls: string[],
        workerBase: string,
        concurrency: number,
      ): Promise<Map<string, string>> => {
        const resultMap = new Map<string, string>();
        const cleanUrls = Array.from(new Set(urls.map((u) => u.trim()).filter(Boolean)));
        if (cleanUrls.length === 0) return resultMap;

        if (workerBase) {
          for (let i = 0; i < cleanUrls.length; i += 12) {
            const batch = cleanUrls.slice(i, i + 12);
            try {
              const workerRes = await fetch(`${workerBase}/api/cf/nukibooks/pages`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...buildWorkerForwardHeaders(req),
                },
                body: JSON.stringify({ urls: batch, referer: 'https://nukibooks.com/' }),
                signal: AbortSignal.timeout(15000),
              });
              const workerJson = (await workerRes.json()) as {
                ok?: boolean;
                images?: Array<{ url?: string; base64?: string }>;
              };
              if (workerRes.ok && workerJson?.ok && Array.isArray(workerJson.images)) {
                for (const img of workerJson.images) {
                  if (img.url && img.base64 && img.base64.startsWith('data:image/')) {
                    resultMap.set(img.url, img.base64);
                  }
                }
              }
            } catch {
              // Fall back to origin batch fetch below for missed images
            }
          }
        }

        const missing = cleanUrls.filter((u) => !resultMap.has(u));
        if (missing.length > 0) {
          const fallbackImages = await fetchImagesAsBase64Batch(
            missing,
            'https://nukibooks.com/',
            concurrency,
          );
          for (const img of fallbackImages) {
            if (img.url && img.base64) {
              resultMap.set(img.url, img.base64);
            }
          }
        }
        return resultMap;
      };

      const workerBase = resolveNukibooksWorkerBase();
      if (workerBase) {
        try {
          const workerParams = new URLSearchParams({ page: String(page) });
          if (category) workerParams.set('category', category);
          if (sortType) workerParams.set('type', sortType);
          if (q) workerParams.set('q', q);
          if (String(req.query.refresh ?? '') === '1') workerParams.set('refresh', '1');
          const workerRes = await fetch(
            `${workerBase}/api/cf/nukibooks/list?${workerParams.toString()}`,
            {
              method: 'GET',
              headers: buildWorkerForwardHeaders(req),
              signal: AbortSignal.timeout(15000),
            },
          );
          const workerJson = (await workerRes.json()) as Record<string, unknown>;
          if (workerRes.ok && workerJson?.ok === true && Array.isArray(workerJson.items)) {
            res.json(workerJson);
            return;
          }
        } catch {
          // Fall back to direct origin fetch if worker is unreachable or CF-blocked
        }
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `nukibooks:list:cat=${category}:t=${sortType}:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'NukiBooks の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(targetUrl, {
            ...opts,
            allowedHosts: ['nukibooks.com', 'www.nukibooks.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl,
              },
            };
          }

          const parsed = parseNukibooksListFromHtml(result.html, page);
          const thumbUrls = parsed.items.map((item) => item.thumbnail).filter(Boolean);
          const thumbMap = await fetchNukibooksImagesWithWorker(thumbUrls, workerBase, 10);
          const items = parsed.items.map((item) => ({
            ...item,
            thumbnail: item.thumbnail ? (thumbMap.get(item.thumbnail) ?? '') : '',
          }));

          return {
            ok: true,
            skipCache: items.length === 0 && !q,
            payload: {
              ok: true,
              items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'NukiBooks の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/nukibooks/detail', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      const rawId = String(req.query.id ?? '').trim();
      const cdnMode = isCdnModeRequest(req);
      const target = rawUrl || (/^\d+$/.test(rawId) ? `https://nukibooks.com/articles/${rawId}` : '');
      if (!target) {
        res.status(400).json({ ok: false, error: '作品ページ URL または ID を指定してください' });
        return;
      }

      const validated = await validateExternalUrl(target, {
        allowedHosts: ['nukibooks.com', 'www.nukibooks.com'],
        requireHttps: true,
      });

      const workerBase = resolveNukibooksWorkerBase();
      if (workerBase) {
        try {
          const workerParams = new URLSearchParams({ url: validated.toString() });
          if (rawId) workerParams.set('id', rawId);
          if (String(req.query.refresh ?? '') === '1') workerParams.set('refresh', '1');
          const workerRes = await fetch(
            `${workerBase}/api/cf/nukibooks/detail?${workerParams.toString()}`,
            {
              method: 'GET',
              headers: buildWorkerForwardHeaders(req),
              signal: AbortSignal.timeout(18000),
            },
          );
          const workerJson = (await workerRes.json()) as Record<string, unknown>;
          if (workerRes.ok && workerJson?.ok === true && workerJson.manga) {
            res.json(workerJson);
            return;
          }
        } catch {
          // Fall back to direct origin fetch if worker is unreachable or CF-blocked
        }
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `nukibooks:detail:${validated.toString()}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'NukiBooks 作品の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(validated.toString(), {
            ...opts,
            allowedHosts: ['nukibooks.com', 'www.nukibooks.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: validated.toString(),
              },
            };
          }

          const detail = parseNukibooksDetailFromHtml(result.html, result.finalUrl);
          let initialImages: Array<{ url: string; base64: string }> = [];
          if (!cdnMode) {
            const firstTargets = detail.pageUrls.slice(0, 18);
            const workerImages: Array<{ url: string; base64: string }> = [];
            if (workerBase) {
              for (let i = 0; i < firstTargets.length; i += 12) {
                const batch = firstTargets.slice(i, i + 12);
                try {
                  const wRes = await fetch(`${workerBase}/api/cf/nukibooks/pages`, {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      ...buildWorkerForwardHeaders(req),
                    },
                    body: JSON.stringify({ urls: batch, referer: 'https://nukibooks.com/' }),
                    signal: AbortSignal.timeout(15000),
                  });
                  const wJson = (await wRes.json()) as {
                    ok?: boolean;
                    images?: Array<{ url?: string; base64?: string }>;
                  };
                  if (wRes.ok && wJson?.ok && Array.isArray(wJson.images)) {
                    for (const img of wJson.images) {
                      if (img.url && img.base64) {
                        workerImages.push({ url: img.url, base64: img.base64 });
                      }
                    }
                  }
                } catch {
                  // Ignore and fallback below
                }
              }
            }
            const gotSet = new Set(workerImages.map((img) => img.url));
            const missed = firstTargets.filter((u) => !gotSet.has(u));
            const fallbackImgs =
              missed.length > 0
                ? await fetchImagesAsBase64Batch(missed, 'https://nukibooks.com/', 8)
                : [];
            initialImages = [...workerImages, ...fallbackImgs];
          }

          return {
            ok: true,
            skipCache: detail.pageUrls.length === 0,
            payload: {
              ok: true,
              manga: {
                ...detail,
                referer: 'https://nukibooks.com/',
                initialImages,
              },
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'NukiBooks 作品の解析に失敗しました',
      });
    }
  });

  // 8b. MangaRaw (https://mangaraw.co.uk/)
  app.get('/api/sites/mangaraw/list', async (req: Request, res: Response) => {
    const sort = String(req.query.sort ?? 'latest').trim();
    const genre = String(req.query.genre ?? '').trim();
    const q = String(req.query.q ?? '').trim();
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
    const includeGenres = String(req.query.includeGenres ?? '') === '1';

    await respondWithSiteCache(
      req,
      res,
      {
        cacheKey: `mangaraw:list:s=${sort}:g=${genre}:q=${q}:p${page}:inc=${includeGenres ? '1' : '0'}`,
        ttlMs: 5 * 60 * 1000,
        staleGraceMs: 30 * 60 * 1000,
        defaultError: 'MangaRaw の取得に失敗しました',
      },
      async () => {
        const result = await browseMangaraw({ sort, genre, q, page });
        let genres;
        if (includeGenres) {
          genres = await fetchMangarawGenres().catch(() => undefined);
        }

        const items = await attachBase64Thumbnails(result.items, 8, 'https://mangaraw.co.uk/');

        return {
          ok: true,
          skipCache: items.length === 0 && !q,
          payload: {
            ok: true,
            items,
            pagination: result.pagination,
            ...(genres ? { genres } : {}),
          },
        };
      },
    );
  });

  app.get('/api/sites/mangaraw/manga', async (req: Request, res: Response) => {
    const id = String(req.query.id ?? '').trim();
    if (!id) {
      res.status(400).json({ ok: false, error: '作品IDを指定してください' });
      return;
    }

    await respondWithSiteCache(
      req,
      res,
      {
        cacheKey: `mangaraw:manga:${id}:b64`,
        ttlMs: 10 * 60 * 1000,
        staleGraceMs: 60 * 60 * 1000,
        defaultError: 'MangaRaw 作品情報の取得に失敗しました',
      },
      async () => {
        const manga = await fetchMangarawMangaInfo(id);
        if (manga.thumbnail) {
          const b64 = await fetchImageAsBase64(manga.thumbnail, 'https://mangaraw.co.uk/');
          if (b64) manga.thumbnail = b64;
        }
        return { ok: true, payload: { ok: true, manga } };
      },
    );
  });

  app.get('/api/sites/mangaraw/detail', async (req: Request, res: Response) => {
    const rawId = String(req.query.id ?? req.query.chapterId ?? '').trim();
    const rawUrl = String(req.query.url ?? '').trim();
    const cdnMode = isCdnModeRequest(req);
    let chapterId = rawId;
    if (!chapterId && rawUrl) {
      const m = rawUrl.match(/\/chapter\/(\d+)/);
      if (m) chapterId = m[1];
    }
    if (!chapterId) {
      res.status(400).json({ ok: false, error: 'チャプターIDを指定してください' });
      return;
    }

    await respondWithSiteCache(
      req,
      res,
      {
        cacheKey: `mangaraw:chapter:${chapterId}${cdnMode ? ':cdn=1' : ''}`,
        ttlMs: 20 * 60 * 1000,
        staleGraceMs: 2 * 60 * 60 * 1000,
        defaultError: 'MangaRaw チャプターの解析に失敗しました',
      },
      async () => {
        const manga = await fetchMangarawChapterDetail(chapterId, {
          skipInitialImages: cdnMode,
        });
        return {
          ok: true,
          skipCache: manga.pageUrls.length === 0,
          payload: { ok: true, manga },
        };
      },
    );
  });

  // 9. XVideos
  app.get('/api/sites/xvideos/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let targetUrl = page > 1 ? `https://www.xvideos.com/new/${page}` : 'https://www.xvideos.com/';
      if (q) {
        const u = new URL('https://www.xvideos.com/');
        u.searchParams.set('k', q);
        if (page > 1) u.searchParams.set('p', String(page - 1));
        targetUrl = u.toString();
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `xvideos:list:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'XVideos の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(targetUrl, {
            ...opts,
            allowedHosts: ['www.xvideos.com', 'xvideos.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl,
              },
            };
          }

          const parsed = parseXvideosListFromHtml(result.html, page);
          const videos = await attachBase64Thumbnails(parsed.videos, 8, 'https://www.xvideos.com/');
          return {
            ok: true,
            skipCache: videos.length === 0 && !q,
            payload: {
              ok: true,
              videos,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'XVideos の取得に失敗しました',
      });
    }
  });

  // 10. Jable.tv
  app.get('/api/sites/jable/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let targetUrl =
        page > 1
          ? `https://jable.tv/latest-updates/${page}/?lang=jp`
          : 'https://jable.tv/latest-updates/?lang=jp';
      if (q) {
        targetUrl =
          page > 1
            ? `https://jable.tv/search/${encodeURIComponent(q)}/${page}/?lang=jp`
            : `https://jable.tv/search/${encodeURIComponent(q)}/?lang=jp`;
      }

      const opts = readFetcherOptions(req);
      const hasSolver = Boolean(opts.flareSolverrUrl?.trim() || process.env.FLARESOLVERR_URL?.trim());
      const hasDirectCreds = hasSolver || Boolean(opts.cookie?.trim());

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `jable:list:q=${q}:p${page}:cred=${hasDirectCreds ? '1' : '0'}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'Jable.tv の取得に失敗しました',
        },
        async () => {
          if (hasDirectCreds) {
            const result = await fetchTargetPage(targetUrl, {
              ...opts,
              allowedHosts: ['jable.tv', 'www.jable.tv'],
            });
            if (result.ok) {
              const parsed = parseJableListFromHtml(result.html, page);
              const videos = await attachBase64Thumbnails(parsed.videos, 8, 'https://jable.tv/');
              return {
                ok: true,
                skipCache: videos.length === 0 && !q,
                payload: {
                  ok: true,
                  viaFlareSolverr: result.viaFlareSolverr,
                  videos,
                  pagination: parsed.pagination,
                },
              };
            }
          }

          const rssRes = await bridgeFetchBinary('https://jable.tv/rss/', {
            'User-Agent': opts.userAgent?.trim() || DEFAULT_USER_AGENT,
            Accept: 'application/rss+xml,application/xml,text/xml,*/*',
          });
          if (rssRes.ok) {
            const parsedRss = parseJableRssFromXml(rssRes.buffer.toString('utf8'), page);
            const filtered = q
              ? parsedRss.videos.filter(
                  (v) =>
                    v.title.toLowerCase().includes(q.toLowerCase()) ||
                    v.code.toLowerCase().includes(q.toLowerCase()),
                )
              : parsedRss.videos;
            const videos = await attachBase64Thumbnails(filtered, 8, 'https://jable.tv/');
            return {
              ok: true,
              skipCache: videos.length === 0 && !q,
              payload: {
                ok: true,
                viaFlareSolverr: false,
                viaRssFallback: true,
                videos,
                pagination: parsedRss.pagination,
              },
            };
          }

          return {
            ok: false,
            status: 200,
            payload: {
              ok: false,
              cloudflareBlocked: true,
              error: 'jable.tv の取得に失敗しました',
              targetUrl,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Jable.tv の取得に失敗しました',
      });
    }
  });

  // 11. jp.xsz-av.com
  app.get('/api/sites/xszav/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let targetUrl =
        page > 1 ? `https://jp.xsz-av.com/page/${page}/` : 'https://jp.xsz-av.com/';
      if (q) {
        const u = new URL(
          page > 1 ? `https://jp.xsz-av.com/page/${page}/` : 'https://jp.xsz-av.com/',
        );
        u.searchParams.set('s', q);
        targetUrl = u.toString();
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `xszav:list:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'XSZ-AV の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const directRes = await fetchTargetPage(targetUrl, {
            ...opts,
            allowedHosts: ['jp.xsz-av.com', 'xsz-av.com', 'www.xsz-av.com'],
          });

          if (directRes.ok) {
            const parsed = parseXszavListFromHtml(directRes.html, page);
            if (parsed.videos.length > 0) {
              const videos = await attachBase64Thumbnails(parsed.videos, 8, 'https://jp.xsz-av.com/');
              return {
                ok: true,
                payload: {
                  ok: true,
                  viaFlareSolverr: directRes.viaFlareSolverr,
                  videos,
                  pagination: parsed.pagination,
                },
              };
            }
          }

          const fallbackUrl = q
            ? `https://123av.com/ja/search?keyword=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ''}`
            : `https://123av.com/ja/uncensored${page > 1 ? `?page=${page}` : ''}`;
          const avRes = await fetchTargetPage(fallbackUrl, {
            ...opts,
            allowedHosts: ['123av.com', 'www.123av.com'],
          });
          if (avRes.ok) {
            const parsedAv = parse123avListFromHtml(avRes.html, page);
            const videos = await attachBase64Thumbnails(parsedAv.videos, 8, 'https://123av.com/');
            return {
              ok: true,
              skipCache: videos.length === 0 && !q,
              payload: {
                ok: true,
                viaFallback: true,
                videos,
                pagination: parsedAv.pagination,
              },
            };
          }

          return {
            ok: false,
            status: 200,
            payload: {
              ok: false,
              cloudflareBlocked: directRes.cloudflareBlocked,
              error: directRes.error || 'jp.xsz-av.com の取得に失敗しました',
              targetUrl,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'XSZ-AV の取得に失敗しました',
      });
    }
  });

  // 12. エチケン (https://www.h-ken.net/txt/)
  app.get('/api/sites/hken/list', async (req: Request, res: Response) => {
    try {
      const mode = String(req.query.mode ?? 'new').trim();
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `hken:list:m=${mode}:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'エチケンの取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);

          let result;
          if (q) {
            const form = new URLSearchParams({
              searchTitle: q,
              searchStart: String(page),
              searchMatchTitle: 'and',
            });
            result = await fetchHkenPage('https://www.h-ken.net/txt/search/', {
              ...opts,
              method: 'POST',
              body: form.toString(),
            });
          } else {
            let targetUrl = 'https://www.h-ken.net/txt/';
            if (mode === 'ranking') targetUrl = 'https://www.h-ken.net/txt/ranking/';
            else if (mode === 'yesterday') targetUrl = 'https://www.h-ken.net/txt/ranking/score/yesterday/';
            result = await fetchHkenPage(targetUrl, opts);
          }

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                error: result.error || 'エチケンの取得に失敗しました',
                targetUrl: result.finalUrl,
              },
            };
          }

          const parsed = parseHkenListFromHtml(result.html, page);
          const items = await attachBase64Thumbnails(parsed.items, 8, 'https://www.h-ken.net/');
          return {
            ok: true,
            skipCache: items.length === 0 && !q,
            payload: {
              ok: true,
              items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'エチケンの取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/hken/detail', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      const rawId = String(req.query.id ?? '').trim();
      const cdnMode = isCdnModeRequest(req);
      const target =
        rawUrl ||
        (/^\d+$/.test(rawId) ? `https://www.h-ken.net/txt/contents/${rawId}/` : '');
      if (!target) {
        res.status(400).json({ ok: false, error: '作品 URL または ID を指定してください' });
        return;
      }

      const validated = await validateExternalUrl(target, {
        allowedHosts: ['www.h-ken.net', 'h-ken.net'],
        requireHttps: true,
      });

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `hken:detail:${validated.toString()}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'エチケン作品の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const firstPage = await fetchHkenPage(validated.toString(), opts);
          if (!firstPage.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                error: firstPage.error || '小説ページの取得に失敗しました',
                targetUrl: validated.toString(),
              },
            };
          }

          const parsed = parseHkenDetailPageFromHtml(firstPage.html, firstPage.finalUrl);
          const allBlocks = [...parsed.blocks];
          const maxPagesToFetch = Math.min(parsed.maxPage, 8);
          for (let p = 2; p <= maxPagesToFetch; p++) {
            const nextUrl = `https://www.h-ken.net/txt/contents/${parsed.id}/page_${p}/`;
            const nextPage = await fetchHkenPage(nextUrl, opts);
            if (!nextPage.ok) break;
            const nextParsed = parseHkenDetailPageFromHtml(nextPage.html, nextUrl);
            allBlocks.push(...nextParsed.blocks);
          }

          if (!cdnMode) {
            const imgUrls = allBlocks
              .filter((b) => b.type === 'image' && b.url)
              .map((b) => b.url!);
            if (imgUrls.length > 0) {
              const b64List = await fetchImagesAsBase64Batch(imgUrls, 'https://www.h-ken.net/', 6);
              const map = new Map(b64List.map((r) => [r.url, r.base64]));
              for (const blk of allBlocks) {
                if (blk.type === 'image' && blk.url) {
                  const b64 = map.get(blk.url);
                  if (b64) blk.base64 = b64;
                }
              }
            }
          }

          return {
            ok: true,
            skipCache: allBlocks.length === 0,
            payload: {
              ok: true,
              novel: {
                id: parsed.id,
                site: 'hken' as const,
                title: parsed.title,
                author: parsed.author,
                category: parsed.category,
                url: parsed.url,
                tags: parsed.tags,
                blocks: allBlocks,
              },
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'エチケン作品の解析に失敗しました',
      });
    }
  });

  // 14. みんなのエッチ体験 (https://min-h.com/)
  app.get('/api/sites/minh/list', async (req: Request, res: Response) => {
    try {
      const category = String(req.query.category ?? '').trim();
      const q = String(req.query.q ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const cdnMode = isCdnModeRequest(req);

      let targetUrl = page > 1 ? `https://min-h.com/page/${page}/` : 'https://min-h.com/';
      if (q) {
        const u = new URL(page > 1 ? `https://min-h.com/page/${page}/` : 'https://min-h.com/');
        u.searchParams.set('s', q);
        targetUrl = u.toString();
      } else if (category && /^[a-zA-Z0-9_/-]{1,80}$/.test(category)) {
        const cleanCat = category.replace(/^\/+|\/+$/g, '');
        targetUrl =
          page > 1
            ? `https://min-h.com/category/${cleanCat}/page/${page}/`
            : `https://min-h.com/category/${cleanCat}/`;
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `minh:list:c=${category}:q=${q}:p${page}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'min-h.com の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(targetUrl, {
            ...opts,
            allowedHosts: ['min-h.com', 'www.min-h.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl,
              },
            };
          }

          const parsed = parseMinhListFromHtml(result.html, page);
          const items = await attachBase64Thumbnails(parsed.items, 8, 'https://min-h.com/');

          return {
            ok: true,
            skipCache: items.length === 0 && !q,
            payload: {
              ok: true,
              items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'min-h.com の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/minh/detail', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      const cdnMode = isCdnModeRequest(req);
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: '記事 URL を指定してください' });
        return;
      }
      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['min-h.com', 'www.min-h.com'],
        requireHttps: true,
      });

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `minh:detail:${validated.toString()}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: '記事の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(req);
          const result = await fetchTargetPage(validated.toString(), {
            ...opts,
            allowedHosts: ['min-h.com', 'www.min-h.com'],
          });

          if (!result.ok) {
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: result.error,
                targetUrl: validated.toString(),
              },
            };
          }

          const detail = parseMinhDetailFromHtml(result.html, result.finalUrl);
          if (!cdnMode) {
            const imgUrls = detail.blocks
              .filter((b) => b.type === 'image' && b.url)
              .map((b) => b.url!);
            if (imgUrls.length > 0) {
              const b64List = await fetchImagesAsBase64Batch(imgUrls, 'https://min-h.com/', 6);
              const map = new Map(b64List.map((r) => [r.url, r.base64]));
              for (const blk of detail.blocks) {
                if (blk.type === 'image' && blk.url) {
                  const b64 = map.get(blk.url);
                  if (b64) blk.base64 = b64;
                }
              }
            }
          }

          return {
            ok: true,
            skipCache: detail.blocks.length === 0,
            payload: {
              ok: true,
              novel: detail,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '記事の解析に失敗しました',
      });
    }
  });

  const nodeExtraDeps: ExtraSiteDeps = {
    defaultUserAgent: DEFAULT_USER_AGENT,
    fetchBinary: bridgeFetchBinary,
    fetchTargetPage,
    attachBase64Thumbnails,
    fetchImageAsBase64,
    fetchImagesAsBase64Batch,
  };

  // 15. ASMR.one (音声・ASMR)
  app.get('/api/sites/asmr/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const order = String(req.query.order ?? 'dl_count').trim();
      const sort = String(req.query.sort ?? 'desc').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `asmr:list:q=${q}:o=${order}:s=${sort}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'ASMR.one の取得に失敗しました',
        },
        async () => {
          const data = await fetchAsmrList(nodeExtraDeps, { q, order, sort, page, ua });
          return {
            ok: data.ok,
            skipCache: !data.ok || (data.works.length === 0 && !q),
            payload: data,
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ASMR.one の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/asmr/detail', async (req: Request, res: Response) => {
    try {
      const workId = Number.parseInt(String(req.query.id ?? ''), 10);
      if (!Number.isFinite(workId) || workId <= 0) {
        res.status(400).json({ ok: false, error: '有効な作品 ID を指定してください' });
        return;
      }
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `asmr:detail:${workId}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'ASMR 作品詳細の取得に失敗しました',
        },
        async () => {
          const data = await fetchAsmrDetail(nodeExtraDeps, workId, ua);
          return {
            ok: data.ok,
            skipCache: !data.ok,
            payload: data,
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ASMR 作品詳細の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/asmr/audio-base64', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      const start = Math.max(0, Number.parseInt(String(req.query.start ?? '0'), 10) || 0);
      const chunkSizeRaw = Number.parseInt(String(req.query.chunkSize ?? '0'), 10);
      const chunkSize =
        Number.isFinite(chunkSizeRaw) && chunkSizeRaw > 0 ? chunkSizeRaw : 1536 * 1024;
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: '音声 URL を指定してください' });
        return;
      }
      const validated = await validateExternalUrl(rawUrl, { requireHttps: true });
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
      const chunk = await fetchAudioBase64Chunk(validated.toString(), {
        start,
        chunkSize,
        referer: 'https://asmr.one/',
        userAgent: ua,
      });
      res.status(chunk.ok ? 200 : 502).json(chunk);
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '音声のBase64変換に失敗しました',
      });
    }
  });

  // 16. Eporner
  app.get('/api/sites/eporner/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const order = String(req.query.order ?? 'top-weekly').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `eporner:list:q=${q}:o=${order}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'Eporner の取得に失敗しました',
        },
        async () => {
          const data = await fetchEpornerList(nodeExtraDeps, { q, order, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Eporner の取得に失敗しました',
      });
    }
  });

  // 17. xHamster
  app.get('/api/sites/xhamster/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const cat = String(req.query.cat ?? 'newest').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const opts = readFetcherOptions(req);

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `xhamster:list:c=${cat}:q=${q}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'xHamster の取得に失敗しました',
        },
        async () => {
          const data = await fetchXhamsterList(nodeExtraDeps, { q, cat, page, ...opts });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'xHamster の取得に失敗しました',
      });
    }
  });

  // 18. Rule34Video (アダルトアニメ・3Dアニメ)
  app.get('/api/sites/rule34video/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const sort = String(req.query.sort ?? 'latest').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const opts = readFetcherOptions(req);

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `r34v:list:s=${sort}:q=${q}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'Rule34Video の取得に失敗しました',
        },
        async () => {
          const data = await fetchRule34VideoList(nodeExtraDeps, { q, sort, page, ...opts });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Rule34Video の取得に失敗しました',
      });
    }
  });

  // 19. Twidouga
  app.get('/api/sites/twidouga/list', async (req: Request, res: Response) => {
    try {
      const period = String(req.query.period ?? 'daily').trim();
      const opts = readFetcherOptions(req);

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `twidouga:list:period=${period}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'Twidouga の取得に失敗しました',
        },
        async () => {
          const data = await fetchTwidougaList(nodeExtraDeps, { period, ...opts });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Twidouga の取得に失敗しました',
      });
    }
  });

  // 20. RedGIFs
  app.get('/api/sites/redgifs/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const order = String(req.query.order ?? 'trending').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `redgifs:list:o=${order}:q=${q}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'RedGIFs の取得に失敗しました',
        },
        async () => {
          const data = await fetchRedgifsList(nodeExtraDeps, { q, order, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'RedGIFs の取得に失敗しました',
      });
    }
  });

  // 21. Booru (Xbooru & Yande.re)
  app.get('/api/sites/booru/list', async (req: Request, res: Response) => {
    try {
      const source = String(req.query.source ?? 'xbooru').trim().toLowerCase();
      const tags = String(req.query.tags ?? '').trim();
      const rating = String(req.query.rating ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `booru:list:src=${source}:r=${rating}:t=${tags}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'イラスト一覧の取得に失敗しました',
        },
        async () => {
          const data = await fetchBooruList(nodeExtraDeps, { source, tags, rating, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'イラスト一覧の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/booru/image', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      const source = String(req.query.source ?? 'xbooru').trim().toLowerCase();
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: '画像 URL を指定してください' });
        return;
      }
      const validated = await validateExternalUrl(rawUrl, {
        requireHttps: true,
        allowedHosts: ['xbooru.com', 'img.xbooru.com', 'yande.re', 'files.yande.re', 'assets.yande.re'],
      });
      const referer =
        source === 'yandere' || validated.hostname.includes('yande.re')
          ? 'https://yande.re/'
          : 'https://xbooru.com/';
      const base64 = await fetchImageAsBase64(validated.toString(), referer, 12 * 1024 * 1024);
      if (!base64) {
        res.status(502).json({ ok: false, error: '画像のBase64取得に失敗しました' });
        return;
      }
      res.json({ ok: true, base64 });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '画像の取得に失敗しました',
      });
    }
  });

  // 22. nhentai
  app.get('/api/sites/nhentai/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const sort = String(req.query.sort ?? 'date').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `nhentai:list:s=${sort}:q=${q}:p=${page}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'nhentai の取得に失敗しました',
        },
        async () => {
          const data = await fetchNhentaiList(nodeExtraDeps, { q, sort, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'nhentai の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/nhentai/detail', async (req: Request, res: Response) => {
    try {
      const idOrUrl = String(req.query.id ?? req.query.url ?? '').trim();
      const cdnMode = isCdnModeRequest(req);
      if (!idOrUrl) {
        res.status(400).json({ ok: false, error: '作品 ID または URL を指定してください' });
        return;
      }
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `nhentai:detail:${idOrUrl}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 30 * 60 * 1000,
          staleGraceMs: 4 * 60 * 60 * 1000,
          defaultError: 'nhentai 作品の取得に失敗しました',
        },
        async () => {
          const data = await fetchNhentaiDetail(nodeExtraDeps, idOrUrl, { cdnMode, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'nhentai 作品の取得に失敗しました',
      });
    }
  });

  // 23. E-Hentai
  app.get('/api/sites/ehentai/list', async (req: Request, res: Response) => {
    try {
      const q = String(req.query.q ?? '').trim();
      const cat = String(req.query.cat ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const opts = readFetcherOptions(req);

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `ehentai:list:c=${cat}:q=${q}:p=${page}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'E-Hentai の取得に失敗しました',
        },
        async () => {
          const data = await fetchEhentaiList(nodeExtraDeps, { q, cat, page, ...opts });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'E-Hentai の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/ehentai/detail', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: 'ギャラリー URL を指定してください' });
        return;
      }
      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['e-hentai.org'],
        requireHttps: true,
      });
      const opts = readFetcherOptions(req);
      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `ehentai:detail:${validated.toString()}`,
          ttlMs: 30 * 60 * 1000,
          staleGraceMs: 4 * 60 * 60 * 1000,
          defaultError: 'E-Hentai ギャラリーの取得に失敗しました',
        },
        async () => {
          const data = await fetchEhentaiDetail(nodeExtraDeps, validated.toString(), opts);
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'E-Hentai ギャラリーの取得に失敗しました',
      });
    }
  });

  // 24. 長編R18小説 (Pixiv小説 & カクヨム)
  app.get('/api/sites/longnovel/list', async (req: Request, res: Response) => {
    try {
      const source = String(req.query.source ?? 'pixiv').trim().toLowerCase();
      const q = String(req.query.q ?? '').trim();
      const mode = String(req.query.mode ?? 'r18').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `longnovel:list:src=${source}:m=${mode}:q=${q}:p=${page}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: '長編小説一覧の取得に失敗しました',
        },
        async () => {
          const data = await fetchLongNovelList(nodeExtraDeps, { source, q, mode, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '長編小説一覧の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/longnovel/detail', async (req: Request, res: Response) => {
    try {
      const source = String(req.query.source ?? 'pixiv').trim().toLowerCase();
      const id = String(req.query.id ?? '').trim();
      const chapterId = String(req.query.chapterId ?? '').trim() || undefined;
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      if (!id) {
        res.status(400).json({ ok: false, error: '作品 ID を指定してください' });
        return;
      }

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `longnovel:detail:src=${source}:id=${id}:ch=${chapterId ?? ''}`,
          ttlMs: 30 * 60 * 1000,
          staleGraceMs: 4 * 60 * 60 * 1000,
          defaultError: '長編小説本文の取得に失敗しました',
        },
        async () => {
          const data = await fetchLongNovelDetail(nodeExtraDeps, { source, id, chapterId, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '長編小説本文の取得に失敗しました',
      });
    }
  });

  // 25. Pixiv R-18 イラスト・漫画 (Base64)
  app.get('/api/sites/pixiv/list', async (req: Request, res: Response) => {
    try {
      const mode = String(req.query.mode ?? 'pickup').trim().toLowerCase();
      const q = String(req.query.q ?? '').trim();
      const order = String(req.query.order ?? 'date_d').trim();
      const restrict = String(req.query.restrict ?? 'r18').trim();
      const type = String(req.query.type ?? 'all').trim();
      const rankMode = String(req.query.rankMode ?? 'daily_r18').trim();
      const userId = String(req.query.userId ?? '').trim();
      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
      const rawCookie = (req.header('x-pixiv-cookie') || process.env.PIXIV_PHPSESSID || '')
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 1024);
      const cookieKey = rawCookie ? crypto.createHash('sha256').update(rawCookie).digest('hex').slice(0, 12) : '0';

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `pixiv:list:m=${mode}:q=${q}:o=${order}:r=${restrict}:t=${type}:rm=${rankMode}:u=${userId}:p=${page}:ck=${cookieKey}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'Pixiv R-18 の取得に失敗しました',
        },
        async () => {
          const data = await fetchPixivList(nodeExtraDeps, {
            mode,
            q,
            order,
            restrict,
            type,
            rankMode,
            userId,
            page,
            ua,
            cookie: rawCookie,
          });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Pixiv R-18 の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/pixiv/detail', async (req: Request, res: Response) => {
    try {
      const id = String(req.query.id ?? '').trim();
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
      if (!id) {
        res.status(400).json({ ok: false, error: 'Pixiv 作品 ID または URL を指定してください' });
        return;
      }
      const rawCookie = (req.header('x-pixiv-cookie') || process.env.PIXIV_PHPSESSID || '')
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 1024);
      const cookieKey = rawCookie ? crypto.createHash('sha256').update(rawCookie).digest('hex').slice(0, 12) : '0';

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `pixiv:detail:id=${id}:ck=${cookieKey}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'Pixiv 作品詳細の取得に失敗しました',
        },
        async () => {
          const data = await fetchPixivDetail(nodeExtraDeps, {
            idOrUrl: id,
            ua,
            cookie: rawCookie,
          });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Pixiv 作品詳細の取得に失敗しました',
      });
    }
  });

  app.get('/api/sites/pixiv/image', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url ?? '').trim();
      const illustId = String(req.query.id ?? '').trim();
      if (!rawUrl) {
        res.status(400).json({ ok: false, error: '画像 URL を指定してください' });
        return;
      }
      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['i.pximg.net', 's.pximg.net'],
        requireHttps: true,
      });
      const referer =
        /^\d{3,15}$/.test(illustId)
          ? `https://www.pixiv.net/artworks/${illustId}`
          : 'https://www.pixiv.net/';
      const base64 = await fetchImageAsBase64(validated.toString(), referer, 12 * 1024 * 1024);
      if (!base64) {
        res.status(502).json({ ok: false, error: 'Pixiv 画像のBase64変換に失敗しました' });
        return;
      }
      res.json({ ok: true, base64 });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Pixiv 画像のBase64変換に失敗しました',
      });
    }
  });

  // Batch Base64 converter for remaining manga pages
  app.post('/api/manga/pages', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { urls?: unknown; referer?: unknown };
      const rawUrls = Array.isArray(body.urls) ? body.urls : [];
      let referer = 'https://momon-ga.la/';
      if (typeof body.referer === 'string' && body.referer.trim()) {
        const normalizedRef = body.referer
          .trim()
          .replace(
            /^http:\/\/((?:[a-z0-9-]+\.)*(?:momon-ga\.(?:la|com|me)|momonga-km\.com)(?:\/|$))/i,
            'https://$1',
          );
        const validRef = await validateExternalUrl(normalizedRef, { requireHttps: true });
        referer = `${validRef.origin}/`;
      }

      const safeUrls: string[] = [];
      for (const item of rawUrls.slice(0, 20)) {
        if (typeof item !== 'string' || !item.trim()) continue;
        const rawPageUrl = item.trim();
        const normalizedPageUrl =
          referer.includes('momonga-km.com') ||
          referer.includes('momon-ga.') ||
          referer.includes('po-kaki-to.com') ||
          /(?:momonga-km\.com|momon-ga\.(?:la|com|me)|(?:doujin-assets|pics)\.dmm\.co\.jp|po-kaki-to\.com)/i.test(
            rawPageUrl,
          )
            ? rawPageUrl.replace(/^http:\/\//i, 'https://')
            : rawPageUrl;
        const validated = await validateExternalUrl(normalizedPageUrl, { requireHttps: true });
        safeUrls.push(validated.toString());
      }

      if (referer.includes('e-hentai.org') || safeUrls.some((u) => u.includes('e-hentai.org/s/'))) {
        const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
        const resolved = await Promise.all(
          safeUrls.map(async (sUrl) => {
            if (sUrl.includes('e-hentai.org/s/')) {
              const imgUrl = await resolveEhentaiReaderPageToImageUrl(nodeExtraDeps, sUrl, ua);
              const base64 = imgUrl
                ? await fetchImageAsBase64(imgUrl, sUrl, 8 * 1024 * 1024)
                : '';
              return { url: sUrl, base64 };
            }
            const base64 = await fetchImageAsBase64(sUrl, referer, 8 * 1024 * 1024);
            return { url: sUrl, base64 };
          }),
        );
        res.json({ ok: true, images: resolved.filter((item) => Boolean(item.base64)) });
        return;
      }

      const workerBase = resolveNukibooksWorkerBase();
      if (workerBase && referer.includes('nukibooks.com')) {
        try {
          const workerRes = await fetch(`${workerBase}/api/cf/nukibooks/pages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...buildWorkerForwardHeaders(req),
            },
            body: JSON.stringify({ urls: safeUrls, referer }),
            signal: AbortSignal.timeout(25000),
          });
          const workerJson = (await workerRes.json()) as {
            ok?: boolean;
            images?: Array<{ url: string; base64: string }>;
          };
          if (workerRes.ok && workerJson?.ok && Array.isArray(workerJson.images)) {
            res.json({ ok: true, images: workerJson.images });
            return;
          }
        } catch {
          // Fall back to direct batch fetch if worker is unreachable
        }
      }

      const images = await fetchImagesAsBase64Batch(safeUrls, referer, 8);
      res.json({ ok: true, images });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '漫画画像のBase64変換に失敗しました',
      });
    }
  });

  app.get('/api/video', async (req: Request, res: Response) => {
    try {
      const site = String(req.query.site ?? '').trim().toLowerCase();
      const rawSlug = String(req.query.slug ?? '').trim();
      const rawUrl = String(req.query.url ?? '').trim();

      let targetUrl = '';
      if (rawUrl) {
        const validated = await validateExternalUrl(rawUrl, {
          requireHttps: true,
        });
        targetUrl = validated.toString();
      } else if (rawSlug) {
        if (site === 'stripchat') {
          if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(rawSlug)) {
            res.status(400).json({ ok: false, error: '有効なモデル名を指定してください' });
            return;
          }
          targetUrl = `https://stripchat.com/${encodeURIComponent(rawSlug)}`;
        } else if (site === 'twidouga') {
          targetUrl = 'https://www.twidouga.net/';
        } else if (site === 'eporner') {
          const slug = sanitizeSlug(rawSlug);
          targetUrl = `https://www.eporner.com/embed/${encodeURIComponent(slug)}/`;
        } else if (site === 'xhamster') {
          targetUrl = rawSlug.startsWith('https://')
            ? (
                await validateExternalUrl(rawSlug, {
                  allowedHosts: ['jp.xhamster.com', 'xhamster.com', 'www.xhamster.com'],
                  requireHttps: true,
                })
              ).toString()
            : `https://jp.xhamster.com/videos/${encodeURIComponent(sanitizeSlug(rawSlug))}`;
        } else if (site === 'rule34video') {
          targetUrl = rawSlug.startsWith('https://')
            ? (
                await validateExternalUrl(rawSlug, {
                  allowedHosts: ['rule34video.com', 'www.rule34video.com'],
                  requireHttps: true,
                })
              ).toString()
            : `https://rule34video.com/video/${encodeURIComponent(sanitizeSlug(rawSlug))}/`;
        } else {
          const slug = sanitizeSlug(rawSlug);
          if (site === 'missav') {
            targetUrl = `https://missav.ws/ja/${encodeURIComponent(slug)}`;
          } else if (site === 'jable') {
            targetUrl = `https://jable.tv/videos/${encodeURIComponent(slug)}/`;
          } else if (site === 'xvideos') {
            targetUrl = `https://www.xvideos.com/video.${encodeURIComponent(slug)}/video`;
          } else if (site === 'twrank') {
            targetUrl = `https://twrank.net/videos/${encodeURIComponent(slug)}`;
          } else if (site === 'pornhub') {
            targetUrl = `https://jp.pornhub.com/view_video.php?viewkey=${encodeURIComponent(slug)}`;
          } else {
            targetUrl = `https://njavtv.com/ja/${encodeURIComponent(slug)}`;
          }
        }
      } else {
        res.status(400).json({ ok: false, error: 'slug または url を指定してください' });
        return;
      }

      const cdnMode = isCdnModeRequest(req);
      const opts = readFetcherOptions(req);
      const hasSolver = Boolean(opts.flareSolverrUrl?.trim() || process.env.FLARESOLVERR_URL?.trim());
      const hasCookie = Boolean(opts.cookie?.trim());
      const credSuffix = hasCookie
        ? `:c=${crypto
            .createHash('sha256')
            .update(`${opts.cookie ?? ''}|${opts.userAgent ?? ''}`)
            .digest('hex')
            .slice(0, 12)}`
        : '';

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `video:site=${site}:url=${targetUrl}:${rawSlug.slice(0, 64)}${credSuffix}${cdnMode ? ':cdn=1' : ''}`,
          ttlMs: 3 * 60 * 1000,
          staleGraceMs: 15 * 60 * 1000,
          defaultError: '動画ページの解析に失敗しました',
        },
        async () => {
          const isStripchatTarget = site === 'stripchat' || targetUrl.includes('stripchat.');
          if (isStripchatTarget) {
            const detail = await fetchStripchatDetail({
              slug: rawSlug || undefined,
              url: targetUrl,
              ua: opts.userAgent,
            });
            if (detail.poster) {
              const posterB64 = await fetchImageAsBase64(detail.poster, 'https://stripchat.com/');
              if (posterB64) detail.poster = posterB64;
            }
            return {
              ok: true,
              skipCache: detail.streams.length === 0,
              payload: {
                ok: true,
                viaFlareSolverr: false,
                video: detail,
              },
            };
          }

          const isEpornerTarget = site === 'eporner' || targetUrl.includes('eporner.com');
          if (isEpornerTarget) {
            const eRes = await fetchEpornerDetail(nodeExtraDeps, targetUrl || rawSlug, opts);
            if (!eRes.ok || !eRes.video) {
              return {
                ok: false,
                status: 200,
                payload: {
                  ok: false,
                  error: eRes.error || 'Eporner 動画の取得に失敗しました',
                  targetUrl,
                },
              };
            }
            return {
              ok: true,
              skipCache: eRes.video.streams.length === 0,
              payload: {
                ok: true,
                viaFlareSolverr: false,
                video: eRes.video,
              },
            };
          }

          const isTwidougaTarget =
            site === 'twidouga' ||
            targetUrl.includes('twidouga.net') ||
            (targetUrl.includes('video.twimg.com') && site !== 'twrank');
          if (isTwidougaTarget) {
            const rawInput =
              rawSlug && (rawSlug.startsWith('{') || rawSlug.startsWith('%7B'))
                ? rawSlug
                : targetUrl || rawSlug;
            const detail = await buildTwidougaVideoDetail(nodeExtraDeps, rawInput);
            if (detail.streams[0]?.url) {
              await validateExternalUrl(detail.streams[0].url, { requireHttps: true });
            }
            return {
              ok: true,
              skipCache: detail.streams.length === 0,
              payload: {
                ok: true,
                viaFlareSolverr: false,
                video: detail,
              },
            };
          }

          const isMissavTarget = site === 'missav' || targetUrl.includes('missav.');
          const isNjavTarget = site === 'njavtv' || targetUrl.includes('njavtv.');
          const isJableTarget = site === 'jable' || targetUrl.includes('jable.tv');
          const isXszavTarget = site === 'xszav' || targetUrl.includes('xsz-av.com');

          const result =
            (isMissavTarget || isJableTarget) && !hasSolver && !hasCookie
              ? {
                  ok: false,
                  status: 403,
                  html: '',
                  finalUrl: targetUrl,
                  cloudflareBlocked: true,
                  viaFlareSolverr: false,
                  error: `${new URL(targetUrl).hostname} blocked`,
                }
              : await fetchTargetPage(targetUrl, opts);

          if (!result.ok) {
            if (isMissavTarget || isNjavTarget || isJableTarget || isXszavTarget) {
              const slugCandidate = rawSlug || targetUrl.split('/').filter(Boolean).pop() || '';
              const code = extractVideoCode(slugCandidate);

              const njavMirrorUrl = `https://njavtv.com/ja/${encodeURIComponent(code.toLowerCase())}`;
              const [meta, avRes, njavMirrorRes, javggRes] = await Promise.all([
                lookupMissavMetaViaRecombee(slugCandidate),
                resolveStreamsVia123av(slugCandidate, bridgeFetchText),
                isMissavTarget ? fetchTargetPage(njavMirrorUrl, opts) : Promise.resolve(null),
                resolveStreamsViaJavgg(slugCandidate, bridgeFetchText),
              ]);

              const mergedStreams: ExtractedStream[] = [];
              for (const s of avRes.streams) {
                if (!mergedStreams.some((existing) => existing.url === s.url)) {
                  mergedStreams.push(s);
                }
              }
              let mirrorDetail: ExtractedVideoDetail | null = null;
              if (njavMirrorRes && njavMirrorRes.ok) {
                mirrorDetail = extractStreamsFromHtml(njavMirrorRes.html, njavMirrorRes.finalUrl);
                for (const s of mirrorDetail.streams) {
                  if (!mergedStreams.some((existing) => existing.url === s.url)) {
                    mergedStreams.push(s);
                  }
                }
              }
              for (const s of javggRes.streams) {
                if (!mergedStreams.some((existing) => existing.url === s.url)) {
                  mergedStreams.push(s);
                }
              }

              if (mergedStreams.length > 0) {
                const avDetail = avRes.detailFrom123av;
                let poster =
                  meta?.poster ||
                  avDetail.poster ||
                  mirrorDetail?.poster ||
                  javggRes.detailFromJavgg.poster ||
                  '';
                if (poster) {
                  const posterRef = poster.includes('123av.')
                    ? 'https://123av.com/'
                    : 'https://missav.ws/';
                  const posterB64 = await fetchImageAsBase64(poster, posterRef);
                  if (posterB64) poster = posterB64;
                }
                return {
                  ok: true,
                  payload: {
                    ok: true,
                    viaFlareSolverr: false,
                    viaFallback: true,
                    video: {
                      slug: slugCandidate || code.toLowerCase(),
                      code,
                      title:
                        meta?.title ||
                        avDetail.title ||
                        mirrorDetail?.title ||
                        javggRes.detailFromJavgg.title ||
                        code,
                      poster,
                      duration: meta?.duration || avDetail.duration || mirrorDetail?.duration || '',
                      releaseDate:
                        meta?.releaseDate || avDetail.releaseDate || mirrorDetail?.releaseDate || '',
                      actresses:
                        (meta?.actresses?.length
                          ? meta.actresses
                          : avDetail.actresses?.length
                            ? avDetail.actresses
                            : mirrorDetail?.actresses) ?? [],
                      genres:
                        (meta?.genres?.length
                          ? meta.genres
                          : avDetail.genres?.length
                            ? avDetail.genres
                            : mirrorDetail?.genres?.length
                              ? mirrorDetail.genres
                              : javggRes.detailFromJavgg.genres) ?? [],
                      maker: meta?.maker || avDetail.maker || mirrorDetail?.maker || '',
                      description: avDetail.description || mirrorDetail?.description || '',
                      sourceUrl: targetUrl,
                      streams: mergedStreams,
                    },
                  },
                };
              }
            }

            const isTwrank503 = targetUrl.includes('twrank.net') && result.status === 503;
            const isTwrank403 =
              targetUrl.includes('twrank.net') && !result.cloudflareBlocked && result.status === 403;
            return {
              ok: false,
              status: 200,
              payload: {
                ok: false,
                cloudflareBlocked: result.cloudflareBlocked,
                error: isTwrank503
                  ? 'twrank.net 側が一時的なアクセス制限 (HTTP 503) を返しています。10秒ほどおいて再度お試しください。'
                  : isTwrank403
                    ? 'twrank.net がアクセス制限 (HTTP 403) を返しています。海外サーバーIPが制限されているため、日本のプロキシ / FlareSolverr または接続設定からブラウザの Cookie を設定してお試しください。'
                    : result.error,
                targetUrl,
              },
            };
          }

          const finalHost = new URL(result.finalUrl).hostname.toLowerCase();
          let detail;
          let imgReferer = 'https://njavtv.com/';
          if (finalHost.includes('123av.')) {
            detail = await parse123avDetailFromHtml(result.html, result.finalUrl, bridgeFetchText);
            imgReferer = 'https://123av.com/';
          } else if (finalHost.includes('xvideos.com')) {
            detail = parseXvideosDetailFromHtml(result.html, result.finalUrl);
            imgReferer = 'https://www.xvideos.com/';
          } else if (finalHost.includes('jable.tv')) {
            detail = parseJableDetailFromHtml(result.html, result.finalUrl);
            imgReferer = 'https://jable.tv/';
          } else if (finalHost.includes('xsz-av.com')) {
            detail = parseXszavDetailFromHtml(result.html, result.finalUrl);
            imgReferer = 'https://jp.xsz-av.com/';
          } else if (finalHost.includes('twrank.net')) {
            detail = parseTwrankDetailFromHtml(result.html, result.finalUrl);
            imgReferer = 'https://twrank.net/';
          } else if (finalHost.includes('pornhub.com')) {
            detail = await resolvePornhubDetailWithFallback(
              targetUrl,
              result.html,
              result.finalUrl,
              opts,
              result.setCookie,
            );
            imgReferer = 'https://jp.pornhub.com/';
          } else if (finalHost.includes('po-kaki-to.com')) {
            const parsedPk = parsePokakitoDetailFromHtml(result.html, result.finalUrl);
            detail = {
              slug: parsedPk.detail.id,
              code: parsedPk.detail.id.toUpperCase(),
              title: parsedPk.detail.title,
              poster: parsedPk.detail.imageUrls[0] || '',
              duration: '',
              releaseDate: parsedPk.detail.date ?? '',
              actresses: [],
              genres: parsedPk.detail.categories.map((c) => ({
                slug: c,
                name: c,
                url: `${POKAKITO_ORIGIN}/`,
              })),
              maker: 'po-kaki-to.com',
              description: parsedPk.detail.bodyParagraphs.join(' ').slice(0, 240),
              sourceUrl: result.finalUrl,
              streams: parsedPk.detail.streams,
            };
            imgReferer = `${POKAKITO_ORIGIN}/`;
          } else if (finalHost.includes('xhamster.com')) {
            detail = parseXhamsterDetailFromHtml(result.html, result.finalUrl);
            imgReferer = 'https://jp.xhamster.com/';
          } else if (finalHost.includes('rule34video.com')) {
            detail = parseRule34VideoDetailFromHtml(result.html, result.finalUrl);
            imgReferer = 'https://rule34video.com/';
          } else {
            detail = extractStreamsFromHtml(result.html, result.finalUrl);
            if (finalHost.includes('missav')) imgReferer = 'https://missav.ws/';
          }

          if (detail.poster) {
            const posterB64 = await fetchImageAsBase64(detail.poster, imgReferer);
            if (posterB64) detail.poster = posterB64;
          }
          return {
            ok: true,
            skipCache: detail.streams.length === 0,
            payload: {
              ok: true,
              viaFlareSolverr: result.viaFlareSolverr,
              video: detail,
            },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '動画ページの解析に失敗しました',
      });
    }
  });

  // HLS (.m3u8 & segment) CORS + Referer + Cloudflare CDN Proxy
  const handleHlsOrMediaProxy = async (req: Request, res: Response) => {
    try {
      const targetRaw = String(req.query.url ?? '').trim();
      const refRaw = String(req.query.ref ?? '').trim();
      if (!targetRaw) {
        res.status(400).send('Missing url parameter');
        return;
      }

      const validatedRef = refRaw
        ? (await validateExternalUrl(refRaw)).origin + '/'
        : undefined;
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
      const reqHeaders: Record<string, string> = {
        'User-Agent': ua,
        Accept: '*/*',
      };
      applyStreamHostHeaders(reqHeaders, targetRaw, validatedRef);
      const rangeHeader = req.header('range');
      if (rangeHeader) {
        reqHeaders.Range = rangeHeader;
      }

      const etag = rangeHeader ? undefined : buildWeakEtag(`media:${targetRaw}`);
      if (etag && !targetRaw.toLowerCase().includes('.m3u8') && matchesIfNoneMatch(req, etag)) {
        setPublicCdnHeaders(res, {
          maxAge: 86400,
          sMaxAge: 604800,
          immutable: true,
          etag,
          exposeHeaders: 'Content-Length, Content-Type, Content-Range, ETag, CF-Cache-Status',
        });
        res.status(304).end();
        return;
      }

      const validatedTarget = await validateExternalUrl(targetRaw, { requireHttps: false });
      const normalizedTarget = validatedTarget.toString();
      const targetPathnameLower = validatedTarget.pathname.toLowerCase();

      if (
        !targetPathnameLower.includes('.m3u8') &&
        (/\.mp4$/i.test(targetPathnameLower) || Boolean(rangeHeader))
      ) {
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const upstreamRes = await fetch(normalizedTarget, {
          headers: reqHeaders,
          redirect: 'follow',
          signal: controller.signal,
        });
        if (!upstreamRes.ok || !upstreamRes.body) {
          res.status(upstreamRes.status || 502).send(`Upstream error: HTTP ${upstreamRes.status}`);
          return;
        }
        const upCt = upstreamRes.headers.get('content-type') || 'video/mp4';
        const upLen = upstreamRes.headers.get('content-length');
        const upRange = upstreamRes.headers.get('content-range');
        const upAcceptRanges = upstreamRes.headers.get('accept-ranges') || 'bytes';
        res.setHeader('Content-Type', upCt);
        if (upLen) res.setHeader('Content-Length', upLen);
        if (upRange) res.setHeader('Content-Range', upRange);
        res.setHeader('Accept-Ranges', upAcceptRanges);
        setPublicCdnHeaders(res, {
          maxAge: 86400,
          sMaxAge: 604800,
          immutable: !rangeHeader,
          etag,
          exposeHeaders: 'Content-Length, Content-Type, Content-Range, Accept-Ranges, ETag, CF-Cache-Status',
        });
        res.status(upstreamRes.status === 206 ? 206 : 200);
        const nodeStream = Readable.fromWeb(
          upstreamRes.body as Parameters<typeof Readable.fromWeb>[0],
        );
        nodeStream.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
        return;
      }

      const upstream = await bridgeFetchBinary(normalizedTarget, reqHeaders, {
        timeoutSec: 20,
        maxBytes: 20 * 1024 * 1024,
      });

      if (!upstream.ok) {
        res.status(upstream.status || 502).send(`Upstream error: HTTP ${upstream.status}`);
        return;
      }

      const contentType = upstream.contentType.toLowerCase();
      const lowerUrl = upstream.finalUrl.toLowerCase();
      const bodyPrefix = upstream.buffer.subarray(0, 16).toString('utf8');
      const looksLikeM3u8 =
        contentType.includes('mpegurl') ||
        contentType.includes('m3u') ||
        lowerUrl.includes('.m3u8') ||
        bodyPrefix.startsWith('#EXTM3U');

      if (looksLikeM3u8) {
        const text = upstream.buffer.toString('utf8');
        if (text.length > 5 * 1024 * 1024) {
          res.status(413).send('Playlist too large');
          return;
        }
        const rewritten = rewriteM3u8Manifest(text, upstream.finalUrl, validatedRef);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader(
          'Access-Control-Expose-Headers',
          'Content-Length, Content-Type, Content-Range',
        );
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-cache');
        res.setHeader('CDN-Cache-Control', 'no-store');
        res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
        res.send(rewritten);
        return;
      }

      const strippedPng = stripDisguisedPngHeader(upstream.buffer);
      const buffer = strippedPng.buffer;
      if (
        strippedPng.stripped ||
        ((lowerUrl.includes('.jpeg') ||
          lowerUrl.includes('.jpg') ||
          lowerUrl.includes('.png') ||
          contentType.startsWith('image/')) &&
          buffer.length > 0 &&
          buffer[0] === 0x47)
      ) {
        res.setHeader('Content-Type', 'video/mp2t');
      } else if (contentType) {
        res.setHeader('Content-Type', contentType);
      } else {
        res.setHeader('Content-Type', 'application/octet-stream');
      }

      if (upstream.contentRange) {
        res.setHeader('Content-Range', upstream.contentRange);
      }
      if (upstream.acceptRanges) {
        res.setHeader('Accept-Ranges', upstream.acceptRanges);
      }
      setPublicCdnHeaders(res, {
        maxAge: 86400,
        sMaxAge: 604800,
        immutable: !rangeHeader,
        etag,
        exposeHeaders: 'Content-Length, Content-Type, Content-Range, ETag, CF-Cache-Status',
      });
      res.status(upstream.status === 206 ? 206 : 200).send(buffer);
    } catch (err) {
      res.status(400).send(err instanceof Error ? err.message : 'HLS proxy error');
    }
  };

  app.get('/api/hls-proxy', handleHlsOrMediaProxy);
  app.get('/api/cdn/media/:filename', handleHlsOrMediaProxy);

  // On-demand MP4 -> HLS (.m3u8 + .ts segments) streaming endpoint
  app.get('/api/mp4-hls/playlist.m3u8', async (req: Request, res: Response) => {
    try {
      const targetRaw = String(req.query.url ?? '').trim();
      const refRaw = String(req.query.ref ?? '').trim();
      if (!targetRaw) {
        res.status(400).send('Missing url parameter');
        return;
      }

      const validated = await validateExternalUrl(targetRaw);
      const validatedRef = refRaw
        ? `${(await validateExternalUrl(refRaw)).origin}/`
        : undefined;

      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
      const reqHeaders: Record<string, string> = {
        'User-Agent': ua,
        Accept: '*/*',
      };
      const customCookie = req.header('x-custom-cookie');
      if (customCookie) {
        reqHeaders.Cookie = customCookie;
      }
      applyStreamHostHeaders(reqHeaders, validated.toString(), validatedRef);

      const { playlistText } = await ensureMp4HlsPlaylist({
        url: validated.toString(),
        referer: validatedRef,
        headers: reqHeaders,
      });

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Type');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache');
      res.send(playlistText);
    } catch (err) {
      res
        .status(502)
        .send(err instanceof Error ? err.message : 'MP4 to HLS conversion error');
    }
  });

  app.get('/api/mp4-hls/seg/:jobKey/:segFile', (req: Request, res: Response) => {
    const jobKey = String(req.params.jobKey ?? '').trim();
    const segFile = String(req.params.segFile ?? '').trim();
    const segPath = resolveMp4HlsSegmentPath(jobKey, segFile);
    if (!segPath || !fs.existsSync(segPath)) {
      res.status(404).send('Segment not found');
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const stream = fs.createReadStream(segPath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(404).send('Segment read error');
      else if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  });

  // Stripchat progressive fragmented MP4 live stream for native HTML5 <video>
  app.get('/api/cdn/stripchat-live/:streamName.mp4', async (req: Request, res: Response) => {
    let aborted = false;
    req.on('close', () => {
      aborted = true;
    });
    res.on('close', () => {
      aborted = true;
    });

    try {
      const streamName = String(req.params.streamName ?? '').trim();
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(streamName)) {
        res.status(400).send('Invalid stream name');
        return;
      }
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;
      await streamStripchatLiveMp4({
        streamName,
        ua,
        res,
        isAborted: () => aborted || res.writableEnded,
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(400).send(err instanceof Error ? err.message : 'Stripchat live stream error');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Inspect HLS master playlist variants for quality-selectable downloads
  app.get('/api/hls-variants', async (req: Request, res: Response) => {
    try {
      const targetRaw = String(req.query.url ?? '').trim();
      const refRaw = String(req.query.ref ?? '').trim();
      if (!targetRaw) {
        res.status(400).json({ ok: false, error: 'URLが指定されていません' });
        return;
      }

      const validated = await validateExternalUrl(targetRaw);
      const validatedRef = refRaw
        ? (await validateExternalUrl(refRaw)).origin + '/'
        : undefined;
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      await respondWithSiteCache(
        req,
        res,
        {
          cacheKey: `hls-variants:${validated.toString()}:${validatedRef ?? ''}`,
          ttlMs: 2 * 60 * 1000,
          staleGraceMs: 5 * 60 * 1000,
          defaultError: 'バリアント取得エラー',
        },
        async () => {
          const variantHeaders: Record<string, string> = { 'User-Agent': ua };
          applyStreamHostHeaders(variantHeaders, validated.toString(), validatedRef);
          const upstream = await bridgeFetchBinary(validated.toString(), variantHeaders, {
            timeoutSec: 12,
            maxBytes: 2 * 1024 * 1024,
          });

          if (!upstream.ok) {
            return { ok: false, status: 200, payload: { ok: false, variants: [] } };
          }

          const text = upstream.buffer.toString('utf8');
          const variants = parseHlsMasterVariants(text, upstream.finalUrl);
          return {
            ok: true,
            skipCache: variants.length === 0,
            payload: { ok: true, variants },
          };
        },
      );
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'バリアント取得エラー',
      });
    }
  });

  // Pure-JS Streaming HLS -> MP4 / TS download
  app.get('/api/download', async (req: Request, res: Response) => {
    let aborted = false;
    res.on('close', () => {
      aborted = true;
    });

    try {
      const targetRaw = String(req.query.url ?? '').trim();
      const refRaw = String(req.query.ref ?? '').trim();
      const formatParam = String(req.query.format ?? 'mp4').toLowerCase();
      const format: 'mp4' | 'ts' = formatParam === 'ts' ? 'ts' : 'mp4';
      const rawName = String(req.query.filename ?? 'video');

      if (!targetRaw) {
        res.status(400).send('Missing url parameter');
        return;
      }

      const validatedRef = refRaw
        ? (await validateExternalUrl(refRaw)).origin + '/'
        : undefined;
      const names = sanitizeDownloadFilename(rawName, format);
      const ua = req.header('x-custom-ua') || DEFAULT_USER_AGENT;

      res.setHeader('Content-Type', format === 'ts' ? 'video/mp2t' : 'video/mp4');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${names.ascii}"; filename*=UTF-8''${encodeURIComponent(names.utf8)}`,
      );
      res.setHeader('Cache-Control', 'no-store');

      await streamHlsDownload({
        m3u8Url: targetRaw,
        explicitReferer: validatedRef,
        format,
        userAgent: ua,
        res,
        isAborted: () => aborted || res.writableEnded,
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(400).send(err instanceof Error ? err.message : 'Download error');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Server-backed background download queue & MP4 file serving
  app.get('/api/download-jobs', (_req: Request, res: Response) => {
    res.json({ ok: true, jobs: listDownloadJobs() });
  });

  app.post('/api/download-jobs', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        m3u8Url?: unknown;
        slug?: unknown;
        site?: unknown;
        pageUrl?: unknown;
        title?: unknown;
        code?: unknown;
        qualityLabel?: unknown;
        filenameBase?: unknown;
      };

      const rawSite = typeof body.site === 'string' ? body.site.trim() : undefined;
      const site = rawSite === 'missav' || rawSite === 'njavtv' ? rawSite : undefined;

      const result = await createDownloadJob({
        m3u8Url: typeof body.m3u8Url === 'string' ? body.m3u8Url : undefined,
        slug: typeof body.slug === 'string' ? body.slug : undefined,
        site,
        pageUrl: typeof body.pageUrl === 'string' ? body.pageUrl : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        code: typeof body.code === 'string' ? body.code : undefined,
        qualityLabel: typeof body.qualityLabel === 'string' ? body.qualityLabel : undefined,
        filenameBase: typeof body.filenameBase === 'string' ? body.filenameBase : undefined,
        fetchOpts: readFetcherOptions(req),
      });

      res.json({ ok: true, added: result.added, job: result.job });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ダウンロードキューへの追加に失敗しました',
      });
    }
  });

  app.delete('/api/download-jobs/:id', async (req: Request, res: Response) => {
    const ok = await cancelOrDeleteDownloadJob(String(req.params.id ?? ''));
    res.json({ ok });
  });

  app.delete('/api/download-jobs', async (_req: Request, res: Response) => {
    await clearFinishedDownloadJobs();
    res.json({ ok: true });
  });

  const handleDownloadJobFile = (req: Request, res: Response) => {
    const jobId = String(req.params.id ?? '');
    const fileInfo = getCompletedJobFile(jobId);
    if (!fileInfo) {
      res.status(404).type('text/plain; charset=utf-8').send('Download file expired or not found');
      return;
    }

    const totalSize = fileInfo.sizeBytes;
    if (totalSize <= 0) {
      res.status(404).type('text/plain; charset=utf-8').send('Download file is empty');
      return;
    }

    const etag = buildWeakEtag(`job:${jobId}:${totalSize}`);
    const names = sanitizeDownloadFilename(fileInfo.filename, 'mp4');
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${names.ascii}"; filename*=UTF-8''${encodeURIComponent(names.utf8)}`,
    );
    res.setHeader('Accept-Ranges', 'bytes');
    setPublicCdnHeaders(res, {
      maxAge: 3600,
      sMaxAge: 86400,
      immutable: false,
      etag,
      exposeHeaders:
        'Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag, CF-Cache-Status',
    });

    const rangeHeader = req.header('range');
    if (!rangeHeader && matchesIfNoneMatch(req, etag)) {
      res.status(304).end();
      return;
    }

    let start = 0;
    let end = totalSize - 1;
    let isPartial = false;

    if (rangeHeader) {
      const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
      if (match) {
        const startStr = match[1];
        const endStr = match[2];
        if (startStr !== '') {
          start = Number.parseInt(startStr, 10);
          end =
            endStr !== ''
              ? Math.min(Number.parseInt(endStr, 10), totalSize - 1)
              : totalSize - 1;
        } else if (endStr !== '') {
          const suffix = Number.parseInt(endStr, 10);
          start = Math.max(0, totalSize - suffix);
          end = totalSize - 1;
        }
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= totalSize ||
          start > end
        ) {
          res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
          return;
        }
        isPartial = true;
      }
    }

    const chunkSize = end - start + 1;
    res.setHeader('Content-Length', String(chunkSize));
    if (isPartial) {
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    } else {
      res.status(200);
    }

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(fileInfo.filePath, { start, end });
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(500).end();
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
    res.on('close', () => {
      stream.destroy();
    });
    stream.pipe(res);
  };

  app.get('/api/download-jobs/:id/file', handleDownloadJobFile);
  app.get('/api/download-jobs/:id/:filename', handleDownloadJobFile);

  // Public Cloudflare-CDN cacheable image & manga page proxy
  const handleCdnImageProxy = async (req: Request, res: Response) => {
    try {
      const targetRaw = String(req.query.url ?? '').trim();
      const refRaw = String(req.query.ref ?? '').trim();
      if (!targetRaw) {
        res.status(400).send('Missing url');
        return;
      }

      const validated = await validateExternalUrl(targetRaw, { requireHttps: false });
      const normalizedUrl = validated.toString();

      let explicitReferer: string | undefined;
      if (refRaw) {
        const validatedRef = await validateExternalUrl(refRaw, { requireHttps: false });
        explicitReferer = `${validatedRef.origin}/`;
      }

      const forceRefresh =
        String(req.query.refresh ?? '') === '1' || Number(req.query.r ?? 0) > 0;
      const etag = buildWeakEtag(`img:${normalizedUrl}|${explicitReferer ?? ''}`);
      if (!forceRefresh && matchesIfNoneMatch(req, etag)) {
        setPublicCdnHeaders(res, {
          maxAge: 86400,
          sMaxAge: 604800,
          immutable: true,
          etag,
        });
        res.status(304).end();
        return;
      }

      const existing = imageBinaryCache.get(normalizedUrl);
      if (!forceRefresh && existing?.fresh) {
        res.setHeader('Content-Type', existing.value.contentType);
        setPublicCdnHeaders(res, {
          maxAge: 86400,
          sMaxAge: 604800,
          immutable: true,
          etag,
        });
        res.setHeader('X-StreamLens-Cache', 'HIT');
        res.send(existing.value.buffer);
        return;
      }

      let referer = explicitReferer || 'https://njavtv.com/';
      const h = validated.hostname.toLowerCase();
      if (!explicitReferer) {
        if (
          h.includes('momonga-km.com') ||
          h.includes('doujin-assets.dmm.co.jp') ||
          h.includes('pics.dmm.co.jp')
        )
          referer = 'https://momonga-km.com/';
        else if (h.includes('momon-ga.la') || h.includes('momon-ga.me'))
          referer = 'https://momon-ga.la/';
        else if (h.includes('momon-ga')) referer = 'https://momon-ga.com/';
        else if (h.includes('gold-usergeneratedcontent.net') || h.includes('hitomi.la'))
          referer = 'https://hitomi.la/';
        else if (h.includes('nhentai.net')) referer = 'https://nhentai.net/';
        else if (h.includes('e-hentai.org') || h.includes('ehgt.org') || h.includes('hath.network'))
          referer = 'https://e-hentai.org/';
        else if (h.includes('pximg.net') || h.includes('pixiv.net'))
          referer = 'https://www.pixiv.net/';
        else if (h.includes('xbooru.com')) referer = 'https://xbooru.com/';
        else if (h.includes('yande.re')) referer = 'https://yande.re/';
        else if (h.includes('pashalism')) referer = 'https://pashalism.com/';
        else if (h.includes('eropuru')) referer = 'https://www.eropuru.com/';
        else if (h.includes('nukibooks')) referer = 'https://nukibooks.com/';
        else if (h.includes('xvideos')) referer = 'https://www.xvideos.com/';
        else if (h.includes('jable')) referer = 'https://jable.tv/';
        else if (h.includes('xsz-av')) referer = 'https://jp.xsz-av.com/';
        else if (h.includes('h-ken.net')) referer = 'https://www.h-ken.net/';
        else if (h.includes('min-h.com')) referer = 'https://min-h.com/';
        else if (h.includes('phncdn') || h.includes('pornhub'))
          referer = 'https://jp.pornhub.com/';
        else if (h.includes('twimg') || h.includes('twrank')) referer = 'https://twrank.net/';
        else if (h.includes('missav')) referer = 'https://missav.ws/';
        else if (h.includes('mangaraw') || h.includes('mangarw') || h.includes('mangabuzz'))
          referer = 'https://mangaraw.co.uk/';
        else if (h.includes('doppiocdn.') || h.includes('stripchat.') || h.includes('strpst.com'))
          referer = 'https://stripchat.com/';
        else if (h.includes('po-kaki-to.com')) referer = 'https://www.po-kaki-to.com/';
      }

      type ProxyFetchResult =
        | { ok: true; value: { contentType: string; buffer: Buffer } }
        | { ok: false; errorStatus: number; errorMsg: string };

      const entry = await imageBinaryCache.coalesce<ProxyFetchResult>(normalizedUrl, async () => {
        let fetchTargetUrl = normalizedUrl;
        let fetchReferer = referer;
        const cfSession = getCfSessionForHost(h);
        const activeCookie = cfSession?.cookie || '';
        const ua = cfSession?.userAgent || DEFAULT_USER_AGENT;

        if ((h === 'e-hentai.org' || h.endsWith('.e-hentai.org')) && validated.pathname.startsWith('/s/')) {
          const resolvedImgUrl = await resolveEhentaiReaderPageToImageUrl(
            nodeExtraDeps,
            normalizedUrl,
            ua,
          );
          if (!resolvedImgUrl) {
            return { ok: false, errorStatus: 502, errorMsg: 'E-Hentai image resolution failed' };
          }
          const validatedImg = await validateExternalUrl(resolvedImgUrl, { requireHttps: false });
          fetchTargetUrl = validatedImg.toString();
          fetchReferer = normalizedUrl;
        }

        const buildProxyHeaders = (ck: string): Record<string, string> => {
          const hdrs: Record<string, string> = {
            'User-Agent': ua,
            Referer: fetchReferer,
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          };
          if (ck) hdrs.Cookie = ck;
          return hdrs;
        };

        const upstream = await bridgeFetchBinary(
          fetchTargetUrl,
          buildProxyHeaders(activeCookie),
          { timeoutSec: 12, maxBytes: 8 * 1024 * 1024 },
        );

        if (!upstream.ok) {
          return { ok: false, errorStatus: upstream.status || 502, errorMsg: 'Image fetch failed' };
        }

        const rawCt = (upstream.contentType || '').split(';')[0]?.trim().toLowerCase() || '';
        const sniffed = detectImageMimeFromBytes(upstream.buffer);
        const resolvedCt = rawCt.startsWith('image/')
          ? rawCt
          : sniffed || (!rawCt || rawCt === 'application/octet-stream' ? '' : rawCt);

        if (!resolvedCt || !resolvedCt.startsWith('image/')) {
          return { ok: false, errorStatus: 415, errorMsg: 'Unsupported content type' };
        }

        const val = { contentType: resolvedCt, buffer: upstream.buffer };
        imageBinaryCache.set(
          normalizedUrl,
          val,
          15 * 60 * 1000,
          60 * 60 * 1000,
          val.buffer.byteLength + 128,
        );
        return { ok: true, value: val };
      });

      if (!entry.ok) {
        if (existing) {
          res.setHeader('Content-Type', existing.value.contentType);
          setPublicCdnHeaders(res, { maxAge: 300, sMaxAge: 300, immutable: false, etag });
          res.setHeader('X-StreamLens-Cache', 'STALE');
          res.send(existing.value.buffer);
          return;
        }
        res.status(entry.errorStatus).send(entry.errorMsg);
        return;
      }

      res.setHeader('Content-Type', entry.value.contentType);
      setPublicCdnHeaders(res, {
        maxAge: 86400,
        sMaxAge: 604800,
        immutable: !forceRefresh,
        etag,
      });
      res.setHeader('X-StreamLens-Cache', 'MISS');
      res.send(entry.value.buffer);
    } catch {
      res.status(400).send('Invalid image URL');
    }
  };

  app.get('/api/image-proxy', handleCdnImageProxy);
  app.get('/api/cdn/image.:ext', handleCdnImageProxy);
  app.get('/api/cdn/manga/:filename', handleCdnImageProxy);

  // =========================================================================
  // おかず共有 (Okazu Share: 画像 / 漫画 / 文章 / 動画・1年保存・コメント・専用検索)
  // =========================================================================
  app.post('/api/okazu/upload/begin', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        fileName?: unknown;
        mimeType?: unknown;
        fileSize?: unknown;
      };
      const result = await beginOkazuUpload({
        fileName: body.fileName,
        mimeType: body.mimeType,
        fileSize: body.fileSize,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'アップロード開始に失敗しました',
      });
    }
  });

  app.post('/api/okazu/upload/chunk', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        uploadId?: unknown;
        index?: unknown;
        dataBase64?: unknown;
      };
      const result = await appendOkazuUploadChunk({
        uploadId: body.uploadId,
        index: body.index,
        dataBase64: body.dataBase64,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'チャンク送信に失敗しました',
      });
    }
  });

  app.post('/api/okazu/upload/complete', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { uploadId?: unknown };
      const file = await completeOkazuUpload({ uploadId: body.uploadId });
      res.json({ ok: true, file });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'アップロード完了処理に失敗しました',
      });
    }
  });

  app.post('/api/okazu/upload/abort', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { uploadId?: unknown };
      await abortOkazuUpload({ uploadId: body.uploadId });
      res.json({ ok: true });
    } catch {
      res.json({ ok: true });
    }
  });

  app.get('/api/okazu/posts', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const category = typeof req.query.category === 'string' ? req.query.category : '';
      const sort = typeof req.query.sort === 'string' ? req.query.sort : '';
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 18;
      const result = await listOkazuPostsFromStore({ q, category, sort, page, limit });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : '投稿一覧の取得に失敗しました',
      });
    }
  });

  app.post('/api/okazu/posts', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        category?: unknown;
        title?: unknown;
        body?: unknown;
        fileIds?: unknown;
        attested?: unknown;
      };
      const post = await createOkazuPostInStore({
        category: body.category,
        title: body.title,
        body: body.body,
        fileIds: body.fileIds,
        attested: body.attested,
      });
      res.status(201).json({ ok: true, post });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '投稿の作成に失敗しました',
      });
    }
  });

  app.get('/api/okazu/posts/:id', async (req: Request, res: Response) => {
    try {
      const post = await getOkazuPostFromStore(req.params.id);
      if (!post) {
        res.status(404).json({ ok: false, error: '投稿が見つからないか保存期限を過ぎています' });
        return;
      }
      res.json({ ok: true, post });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '投稿の取得に失敗しました',
      });
    }
  });

  app.post('/api/okazu/posts/:id/comments', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { author?: unknown; body?: unknown };
      const result = await addOkazuCommentInStore({
        postId: req.params.id,
        author: body.author,
        body: body.body,
      });
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'コメントの投稿に失敗しました',
      });
    }
  });

  app.get('/api/okazu/files/:id', async (req: Request, res: Response) => {
    try {
      const fileInfo = await getOkazuFileForServing(req.params.id);
      if (!fileInfo) {
        res.status(404).json({ ok: false, error: 'ファイルが見つからないか保存期限を過ぎています' });
        return;
      }

      if (req.query.format === 'base64') {
        const buf = await fs.promises.readFile(fileInfo.filePath);
        res.json({
          ok: true,
          mimeType: fileInfo.mimeType,
          fileName: fileInfo.fileName,
          dataUrl: `data:${fileInfo.mimeType};base64,${buf.toString('base64')}`,
        });
        return;
      }

      const total = fileInfo.sizeBytes;
      const encodedName = encodeURIComponent(fileInfo.fileName);
      const isDownload = req.query.download === '1' || req.query.download === 'true';
      const asciiFallback =
        fileInfo.fileName
          .replace(/[^\x20-\x7e]/g, '_')
          .replace(/["\\;]/g, '_')
          .trim() || 'file';
      res.setHeader('Content-Type', fileInfo.mimeType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader(
        'Content-Disposition',
        `${isDownload ? 'attachment' : 'inline'}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
      );

      const rangeHeader = req.headers.range;
      if (rangeHeader && total > 0) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (!m) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        let start = m[1] ? Number.parseInt(m[1], 10) : 0;
        let end = m[2] ? Number.parseInt(m[2], 10) : total - 1;
        if (!m[1] && m[2]) {
          const suffix = Number.parseInt(m[2], 10);
          start = Math.max(0, total - suffix);
          end = total - 1;
        }
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          end >= total ||
          start > end
        ) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        fs.createReadStream(fileInfo.filePath, { start, end }).pipe(res);
        return;
      }

      res.setHeader('Content-Length', String(total));
      fs.createReadStream(fileInfo.filePath).pipe(res);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ファイルの配信に失敗しました',
      });
    }
  });

  // =========================================================================
  // 匿名文セ (Anonymous Roleplay Rooms & 1-on-1 Real-Time Matching)
  // =========================================================================
  app.get('/api/bunse/rooms', async (req: Request, res: Response) => {
    try {
      const category = typeof req.query.category === 'string' ? req.query.category : '';
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const data = await listBunseRoomsFromStore({ category, q });
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ルーム一覧の取得に失敗しました',
      });
    }
  });

  app.post('/api/bunse/rooms', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await createBunseRoomInStore({
        participantId: body.participantId,
        nickname: body.nickname,
        role: body.role,
        title: body.title,
        category: body.category,
        intro: body.intro,
        maxParticipants: body.maxParticipants,
        passcode: body.passcode,
      });
      void broadcastCurrentLobbyState();
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ルームの作成に失敗しました',
      });
    }
  });

  app.get('/api/bunse/rooms/:id', async (req: Request, res: Response) => {
    try {
      const participantId = typeof req.query.participantId === 'string' ? req.query.participantId : '';
      const detail = await getBunseRoomDetailFromStore({
        roomId: req.params.id,
        participantId,
      });
      res.json({ ok: true, ...detail });
    } catch (err) {
      res.status(404).json({
        ok: false,
        error: err instanceof Error ? err.message : 'ルームが見つかりません',
      });
    }
  });

  app.post('/api/bunse/rooms/:id/join', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await joinBunseRoomInStore({
        roomId: req.params.id,
        participantId: body.participantId,
        nickname: body.nickname,
        role: body.role,
        passcode: body.passcode,
      });
      if (result.newlyJoined) {
        notifyBunseRoomUpdate(result.room.id, result.room, false, result.systemMessage);
        void broadcastCurrentLobbyState();
      }
      res.json({ ok: true, room: result.room, messages: result.messages, joined: result.joined });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '入室に失敗しました',
      });
    }
  });

  app.post('/api/bunse/rooms/:id/leave', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await leaveBunseRoomInStore({
        roomId: req.params.id,
        participantId: body.participantId,
      });
      notifyBunseRoomUpdate(req.params.id, result.room, result.deleted, result.systemMessage);
      void broadcastCurrentLobbyState();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '退室処理に失敗しました',
      });
    }
  });

  app.post('/api/bunse/rooms/:id/messages', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await postBunseMessageInStore({
        roomId: req.params.id,
        participantId: body.participantId,
        kind: body.kind,
        body: body.body,
        clientMsgId: body.clientMsgId,
      });
      if (!result.deduplicated) {
        notifyBunseRoomMessage(req.params.id, result.message, result.room);
        if (!result.room.isMatchedPair) {
          void broadcastCurrentLobbyState();
        }
      }
      res.status(result.deduplicated ? 200 : 201).json({
        ok: true,
        message: result.message,
        room: result.room,
        deduplicated: result.deduplicated,
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '送信に失敗しました',
      });
    }
  });

  app.post('/api/bunse/match/join', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await joinBunseMatchQueueInStore({
        participantId: body.participantId,
        nickname: body.nickname,
        role: body.role,
        desiredRole: body.desiredRole,
        tags: body.tags,
        intro: body.intro,
      });
      if (result.status === 'matched' && result.room && typeof body.participantId === 'string') {
        const targets = [body.participantId.trim()];
        if (result.peerParticipantId) targets.push(result.peerParticipantId);
        notifyBunseMatchFound(targets, result.room);
      }
      void broadcastCurrentLobbyState();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'マッチング開始に失敗しました',
      });
    }
  });

  app.post('/api/bunse/match/leave', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await leaveBunseMatchQueueInStore({
        participantId: body.participantId,
      });
      void broadcastCurrentLobbyState();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'マッチング解除に失敗しました',
      });
    }
  });

  app.get('/api/bunse/match/status', async (req: Request, res: Response) => {
    try {
      const participantId = typeof req.query.participantId === 'string' ? req.query.participantId : '';
      const result = await getBunseMatchStatusFromStore({ participantId });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'マッチング状態の取得に失敗しました',
      });
    }
  });

  return app;
}
