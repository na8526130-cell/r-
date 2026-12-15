import crypto from 'node:crypto';
import type { ExtractedStream, ExtractedVideoDetail } from '../types.ts';
import {
  extractStreamsFromHtml,
  parseGenresFromHtml,
  parseVideosFromHtml,
} from '../server/extractor.ts';
import {
  attachBase64Thumbnails,
  bridgeFetchBinary,
  DEFAULT_USER_AGENT,
  fetchAudioBase64Chunk,
  fetchHkenPage,
  fetchImageAsBase64,
  fetchImagesAsBase64Batch,
  fetchTargetPage,
  getCfSessionForHost,
  getScriptProperty,
  isQuotaCooldownActive,
  isUrlFetchQuotaError,
} from './gas_fetcher.ts';
import {
  parseRule34VideoDetailFromHtml,
  parseXhamsterDetailFromHtml,
} from '../server/extra_sites_resolver.ts';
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
} from '../server/extra_sites_service.ts';
import type { FetchPageOptions } from './gas_fetcher.ts';
import { GasScriptCache } from './gas_cache.ts';
import { sanitizeSlug, validateExternalUrl } from './gas_security.ts';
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
} from '../server/site_parsers.ts';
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
} from '../server/missav_resolver.ts';
import {
  browseHitomi,
  fetchHitomiDetail,
  HITOMI_REFERER,
} from '../server/hitomi_resolver.ts';
import {
  browseMangaraw,
  fetchMangarawChapterDetail,
  fetchMangarawGenres,
  fetchMangarawMangaInfo,
} from '../server/mangaraw_resolver.ts';
import {
  browseStripchat,
  fetchStripchatDetail,
  isStripchatOrDoppioUrl,
  preprocessStripchatM3u8,
} from '../server/stripchat_resolver.ts';
import {
  parsePokakitoDetailFromHtml,
  parsePokakitoListFromHtml,
  parsePokakitoMoviePhpStreams,
  parsePokakitoTagsFromHtml,
  POKAKITO_ORIGIN,
} from '../server/pokakito_resolver.ts';
import {
  gasAbortOkazuUpload,
  gasAddOkazuComment,
  gasAppendOkazuUploadChunk,
  gasBeginOkazuUpload,
  gasCompleteOkazuUpload,
  gasCreateOkazuPost,
  gasGetOkazuFileDataUrl,
  gasGetOkazuPost,
  gasListOkazuPosts,
} from './okazu_gas_store.ts';
import {
  gasCreateBunseRoom,
  gasGetBunseMatchStatus,
  gasGetBunseRoomDetail,
  gasJoinBunseMatchQueue,
  gasJoinBunseRoom,
  gasLeaveBunseMatchQueue,
  gasLeaveBunseRoom,
  gasListBunseRooms,
  gasPostBunseMessage,
  gasSetBunseTyping,
} from './bunse_gas_store.ts';

const DEFAULT_PASSWORD_HASH =
  'pbkdf2$10000$0f7087c41865c3fd0a1f2cc71db094c8$e36f11398ad5e3153e16e6e6d0485cf3c4c37a93f7d612c64afe8a992058a02a';

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS_PER_WINDOW = 12;

const siteResponseCache = new GasScriptCache<Record<string, unknown>>('site_v1');
const loginAttemptCache = new GasScriptCache<number[]>('login_rl_v1');
const hlsManifestCache = new GasScriptCache<{
  contentType: string;
  bodyText: string;
}>('hls_m3u8_v1');

interface ParsedHlsVariant {
  label: string;
  resolution: string;
  bandwidth: number;
  url: string;
}

function parseHlsMasterVariants(manifestText: string, baseUrl: string): ParsedHlsVariant[] {
  const normalizedManifest = preprocessStripchatM3u8(manifestText, baseUrl);
  const lines = normalizedManifest.split(/\r?\n/);
  const variants: ParsedHlsVariant[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const resMatch = line.match(/RESOLUTION=(\d+x\d+)/i);
    const bandwidth = bwMatch ? Number.parseInt(bwMatch[1], 10) : 0;
    const resolution = resMatch ? resMatch[1] : '';

    let nextUri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate || candidate.startsWith('#')) continue;
      nextUri = candidate;
      break;
    }

    if (!nextUri) continue;
    try {
      const absUrl = new URL(nextUri, baseUrl).toString();
      const height = resolution.includes('x') ? `${resolution.split('x')[1]}p` : '';
      const label = height
        ? `${height} (${resolution})`
        : bandwidth > 0
          ? `${Math.round(bandwidth / 1000)} kbps`
          : 'Stream';
      variants.push({ label, resolution, bandwidth, url: absUrl });
    } catch {
      // Ignore malformed URI
    }
  }

  return variants.sort((a, b) => b.bandwidth - a.bandwidth);
}

interface GasScriptProperties {
  getProperty(key: string): string | null;
  setProperty(key: string, value: string): void;
}

function getScriptProps(): GasScriptProperties | null {
  try {
    const g = globalThis as unknown as {
      PropertiesService?: { getScriptProperties?: () => GasScriptProperties };
    };
    return g.PropertiesService?.getScriptProperties?.() ?? null;
  } catch {
    return null;
  }
}

let cachedSessionSecret = '';

function getSessionSecret(): string {
  if (cachedSessionSecret) return cachedSessionSecret;
  const props = getScriptProps();
  const stored = (props?.getProperty('SESSION_SECRET') || '').trim();
  if (stored) {
    cachedSessionSecret = stored;
    return stored;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    props?.setProperty('SESSION_SECRET', generated);
  } catch {
    // ignore read-only property context
  }
  cachedSessionSecret = generated;
  return generated;
}

function getActivePasswordHash(): string {
  const props = getScriptProps();
  const stored = (props?.getProperty('APP_PASSWORD_HASH') || '').trim();
  return stored || DEFAULT_PASSWORD_HASH;
}

function getRateLimitKey(reqIp?: string): string {
  if (reqIp && reqIp !== 'unknown') return reqIp;
  try {
    const g = globalThis as unknown as {
      Session?: { getTemporaryActiveUserKey?: () => string };
    };
    const key = g.Session?.getTemporaryActiveUserKey?.();
    if (key) return `gas:${key}`;
  } catch {
    // ignore
  }
  return 'gas_default_user';
}

function isRateLimited(ipKey: string): boolean {
  const now = Date.now();
  const existing = loginAttemptCache.get(ipKey)?.value ?? [];
  const recent = existing.filter((ts) => now - ts < LOGIN_WINDOW_MS);
  if (recent.length > 0) {
    loginAttemptCache.set(ipKey, recent, LOGIN_WINDOW_MS, LOGIN_WINDOW_MS);
  } else {
    loginAttemptCache.delete(ipKey);
  }
  return recent.length >= MAX_LOGIN_ATTEMPTS_PER_WINDOW;
}

function recordFailedLogin(ipKey: string): void {
  const now = Date.now();
  const existing = loginAttemptCache.get(ipKey)?.value ?? [];
  const recent = existing.filter((ts) => now - ts < LOGIN_WINDOW_MS);
  recent.push(now);
  loginAttemptCache.set(ipKey, recent, LOGIN_WINDOW_MS, LOGIN_WINDOW_MS);
}

function verifyPasswordHash(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number.parseInt(parts[1], 10);
  const saltHex = parts[2];
  const expectedHex = parts[3];
  if (!Number.isFinite(iterations) || iterations < 1000 || !saltHex || !expectedHex) {
    return false;
  }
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
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAuthToken(token: string): boolean {
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return false;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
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

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return typeof v === 'string' ? v : String(v ?? '');
    }
  }
  return '';
}

function extractToken(headers?: Record<string, string>): string {
  const auth = getHeaderCaseInsensitive(headers, 'authorization');
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

function readFetcherOptions(headers?: Record<string, string>): FetchPageOptions {
  const flareSolverrUrl = getHeaderCaseInsensitive(headers, 'x-flaresolverr-url') || undefined;
  const cookie = getHeaderCaseInsensitive(headers, 'x-custom-cookie') || undefined;
  const userAgent = getHeaderCaseInsensitive(headers, 'x-custom-ua') || undefined;
  return { flareSolverrUrl, cookie, userAgent };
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
  const props = getScriptProps();
  const raw = (props?.getProperty('NUKIBOOKS_WORKER_URL') || '').trim();
  return normalizeCdnBaseUrl(raw || DEFAULT_NUKIBOOKS_WORKER_URL);
}

function buildWorkerForwardHeaders(reqHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  const solver = getHeaderCaseInsensitive(reqHeaders, 'x-flaresolverr-url');
  const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua');
  const cookie = getHeaderCaseInsensitive(reqHeaders, 'x-custom-cookie');
  if (solver && solver.trim()) headers['x-flaresolverr-url'] = solver.trim();
  if (ua && ua.trim()) headers['x-custom-ua'] = ua.trim();
  if (cookie && cookie.trim()) headers['x-custom-cookie'] = cookie.trim();
  return headers;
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
    } else if (targetHost.includes('phncdn') || targetHost.includes('pornhub')) {
      headers.Referer = 'https://jp.pornhub.com/';
      headers.Origin = 'https://jp.pornhub.com';
    } else if (targetHost.includes('twimg') || targetHost.includes('twrank')) {
      headers.Referer = 'https://twrank.net/';
      headers.Origin = 'https://twrank.net';
    } else if (
      targetHost.includes('doppiocdn.') ||
      targetHost.includes('stripchat.') ||
      targetHost.includes('strpst.com')
    ) {
      headers.Referer = 'https://stripchat.com/';
      headers.Origin = 'https://stripchat.com';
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

  if ((needsGetMedia || resolvedStreams.length === 0) && !isQuotaCooldownActive()) {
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
      const extHint = isAttributeUri
        ? ''
        : lower.includes('.m3u8')
          ? '&ext=.m3u8'
          : '&ext=.ts';
      return `/api/hls-proxy?url=${encodeURIComponent(abs)}${extHint}${refSuffix}`;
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

export interface GasApiRequest {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: unknown;
  ip?: string;
}

export interface GasApiResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  json?: unknown;
}

function makeJsonResponse(status: number, payload: unknown): GasApiResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    bodyText: JSON.stringify(payload),
    json: payload,
  };
}

type CachedOutcome =
  | { ok: true; payload: Record<string, unknown>; skipCache?: boolean }
  | { ok: false; status?: number; payload: Record<string, unknown> };

async function respondWithSiteCache(
  query: URLSearchParams,
  opts: {
    cacheKey: string;
    ttlMs: number;
    staleGraceMs?: number;
    errorStatus?: number;
    defaultError?: string;
  },
  loader: () => Promise<CachedOutcome>,
): Promise<GasApiResponse> {
  const forceRefresh = (query.get('refresh') ?? '') === '1';
  const existing = siteResponseCache.get(opts.cacheKey);

  if (!forceRefresh && existing?.fresh) {
    return makeJsonResponse(200, {
      ...existing.value,
      cached: true,
      cachedAt: existing.cachedAt,
    });
  }

  try {
    const outcome = await siteResponseCache.coalesce(opts.cacheKey, loader);
    if (outcome.ok) {
      if (!outcome.skipCache) {
        siteResponseCache.set(
          opts.cacheKey,
          outcome.payload,
          opts.ttlMs,
          opts.staleGraceMs ?? 6 * 60 * 60 * 1000,
        );
      }
      return makeJsonResponse(200, {
        ...outcome.payload,
        cached: false,
      });
    }

    if (existing) {
      return makeJsonResponse(200, {
        ...existing.value,
        cached: true,
        stale: true,
        cachedAt: existing.cachedAt,
      });
    }

    return makeJsonResponse(outcome.status ?? 200, outcome.payload);
  } catch (err) {
    if (existing) {
      return makeJsonResponse(200, {
        ...existing.value,
        cached: true,
        stale: true,
        cachedAt: existing.cachedAt,
      });
    }
    return makeJsonResponse(opts.errorStatus ?? 400, {
      ok: false,
      error: err instanceof Error ? err.message : (opts.defaultError ?? '取得に失敗しました'),
    });
  }
}

export async function gasApiDispatch(req: GasApiRequest): Promise<GasApiResponse> {
  const method = String(req.method || 'GET').toUpperCase();
  const rawPath = String(req.path || '/api/health').trim();
  const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const qIndex = normalizedPath.indexOf('?');
  const pathname = qIndex >= 0 ? normalizedPath.slice(0, qIndex) : normalizedPath;
  const query = new URLSearchParams(qIndex >= 0 ? normalizedPath.slice(qIndex + 1) : '');
  const reqHeaders = req.headers ?? {};

  let parsedBody: Record<string, unknown> = {};
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      parsedBody = JSON.parse(req.body) as Record<string, unknown>;
    } catch {
      parsedBody = {};
    }
  } else if (req.body && typeof req.body === 'object') {
    parsedBody = req.body as Record<string, unknown>;
  }

  // Health
  if (method === 'GET' && pathname === '/api/health') {
    const props = getScriptProps();
    return makeJsonResponse(200, {
      ok: true,
      hasServerFlareSolverr: Boolean((props?.getProperty('FLARESOLVERR_URL') || '').trim()),
      nukibooksWorkerUrl: resolveNukibooksWorkerBase(),
    });
  }

  // Auth login
  if (method === 'POST' && pathname === '/api/auth/login') {
    const ipKey = getRateLimitKey(req.ip);
    if (isRateLimited(ipKey)) {
      return makeJsonResponse(429, {
        ok: false,
        error: '試行回数が上限に達しました。しばらくしてからお試しください。',
      });
    }
    const password = typeof parsedBody.password === 'string' ? parsedBody.password : '';
    if (!password || !verifyPasswordHash(password, getActivePasswordHash())) {
      recordFailedLogin(ipKey);
      return makeJsonResponse(401, { ok: false, error: 'パスワードが正しくありません。' });
    }
    const token = issueAuthToken();
    return makeJsonResponse(200, { ok: true, token });
  }

  // Auth verify
  if (method === 'GET' && pathname === '/api/auth/verify') {
    const token = extractToken(reqHeaders);
    const valid = Boolean(token && verifyAuthToken(token));
    if (!valid) {
      return makeJsonResponse(401, { ok: false });
    }
    return makeJsonResponse(200, { ok: true });
  }

  // Bearer token protection for all /api routes except allowed public paths
  if (
    pathname.startsWith('/api/') &&
    pathname !== '/api/health' &&
    !pathname.startsWith('/api/auth/') &&
    pathname !== '/api/hls-proxy' &&
    pathname !== '/api/image-proxy'
  ) {
    const token = extractToken(reqHeaders);
    if (!token || !verifyAuthToken(token)) {
      return makeJsonResponse(401, { ok: false, error: '認証が必要です' });
    }
  }

  // njavtv genres
  if (method === 'GET' && pathname === '/api/genres') {
    return respondWithSiteCache(
      query,
      {
        cacheKey: 'njavtv:genres',
        ttlMs: 2 * 60 * 60 * 1000,
        staleGraceMs: 6 * 60 * 60 * 1000,
        defaultError: 'ジャンルの取得に失敗しました',
      },
      async () => {
        const opts = readFetcherOptions(reqHeaders);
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
  }

  // njavtv genre list
  if (method === 'GET' && pathname.startsWith('/api/genres/')) {
    try {
      const rawSlugEncoded = pathname.slice('/api/genres/'.length);
      let rawSlug = rawSlugEncoded;
      try {
        rawSlug = decodeURIComponent(rawSlugEncoded);
      } catch {
        // keep raw
      }
      const slug = sanitizeSlug(rawSlug);
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const sort = (query.get('sort') ?? '').trim();

      const target = new URL(`https://njavtv.com/ja/genres/${encodeURIComponent(slug)}`);
      if (page > 1) target.searchParams.set('page', String(page));
      if (sort && /^[a-zA-Z0-9_-]{1,32}$/.test(sort)) {
        target.searchParams.set('sort', sort);
      }

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `njavtv:genre:${slug}:p${page}:s=${sort}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: '動画一覧の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
                const videosWithBase64 = await attachBase64Thumbnails(
                  parsedAv.videos,
                  8,
                  'https://123av.com/',
                );
                return {
                  ok: true,
                  payload: {
                    ok: true,
                    viaFlareSolverr: false,
                    viaFallback: true,
                    videos: videosWithBase64,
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
              const videosWithBase64 = await attachBase64Thumbnails(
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
                  videos: videosWithBase64,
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
          const videosWithBase64 = await attachBase64Thumbnails(
            parsed.videos,
            8,
            'https://njavtv.com/',
          );
          return {
            ok: true,
            skipCache: videosWithBase64.length === 0,
            payload: {
              ok: true,
              viaFlareSolverr: result.viaFlareSolverr,
              videos: videosWithBase64,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '動画一覧の取得に失敗しました',
      });
    }
  }

  // njavtv search
  if (method === 'GET' && pathname === '/api/search') {
    try {
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const sort = (query.get('sort') ?? '').trim();

      if (!q) {
        return makeJsonResponse(400, { ok: false, error: '検索キーワードを入力してください' });
      }

      const target = new URL(`https://njavtv.com/ja/search/${encodeURIComponent(q)}`);
      if (page > 1) target.searchParams.set('page', String(page));
      if (sort && /^[a-zA-Z0-9_-]{1,32}$/.test(sort)) {
        target.searchParams.set('sort', sort);
      }

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `njavtv:search:q=${q}:p${page}:s=${sort}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: '検索に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
          const propSolver = (getScriptProps()?.getProperty('FLARESOLVERR_URL') || '').trim();
          const hasSolver = Boolean(opts.flareSolverrUrl?.trim() || propSolver);
          if (hasSolver) {
            const result = await fetchTargetPage(target.toString(), opts);
            if (result.ok) {
              const parsed = parseVideosFromHtml(result.html, page);
              const videosWithBase64 = await attachBase64Thumbnails(
                parsed.videos,
                8,
                'https://njavtv.com/',
              );
              return {
                ok: true,
                payload: {
                  ok: true,
                  viaFlareSolverr: result.viaFlareSolverr,
                  videos: videosWithBase64,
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
            const videosWithBase64 = await attachBase64Thumbnails(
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
                videos: videosWithBase64,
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
              const videosWithBase64 = await attachBase64Thumbnails(
                parsedAv.videos,
                8,
                'https://123av.com/',
              );
              return {
                ok: true,
                payload: {
                  ok: true,
                  viaFlareSolverr: false,
                  viaFallback: true,
                  videos: videosWithBase64,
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
            const videosWithBase64 = await attachBase64Thumbnails(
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
                videos: videosWithBase64,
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '検索に失敗しました',
      });
    }
  }

  // 1. MissAV
  if (method === 'GET' && pathname === '/api/sites/missav/browse') {
    try {
      const mode = (query.get('mode') ?? 'genres').trim();
      const rawSlug = (query.get('slug') ?? '').trim();
      const q = (query.get('q') ?? '').trim();
      const sort = (query.get('sort') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `missav:m=${mode}:slug=${rawSlug}:q=${q}:s=${sort}:p${page}`,
          ttlMs: mode === 'genres' ? 2 * 60 * 60 * 1000 : 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'MissAV の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
          const propSolver = (getScriptProps()?.getProperty('FLARESOLVERR_URL') || '').trim();
          const hasSolver = Boolean(opts.flareSolverrUrl?.trim() || propSolver);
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
              const videosWithBase64 = await attachBase64Thumbnails(
                parsed.videos,
                8,
                'https://missav.ws/',
              );
              return {
                ok: true,
                skipCache: videosWithBase64.length === 0 && !q,
                payload: {
                  ok: true,
                  viaFlareSolverr: result.viaFlareSolverr,
                  genres,
                  videos: videosWithBase64,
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
          const videosWithBase64 = await attachBase64Thumbnails(
            recombeeData.videos,
            8,
            'https://missav.ws/',
          );

          return {
            ok: true,
            skipCache: videosWithBase64.length === 0 && !q,
            payload: {
              ok: true,
              viaFlareSolverr: false,
              viaRecombee: true,
              genres: recombeeData.genres,
              videos: videosWithBase64,
              pagination: recombeeData.pagination,
              targetUrl,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'MissAV の取得に失敗しました',
      });
    }
  }

  // 2. Twrank
  if (method === 'GET' && pathname === '/api/sites/twrank/list') {
    try {
      const period = (query.get('period') ?? 'daily').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `twrank:period=${period}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'twrank.net の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const videosWithBase64 = await attachBase64Thumbnails(
            parsed.videos,
            8,
            'https://twrank.net/',
          );
          return {
            ok: true,
            skipCache: videosWithBase64.length === 0,
            payload: {
              ok: true,
              videos: videosWithBase64,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'twrank.net の取得に失敗しました',
      });
    }
  }

  // 2.5 Stripchat (stripchat.app)
  if (method === 'GET' && pathname === '/api/sites/stripchat/list') {
    try {
      const category = (query.get('category') ?? 'girls').trim().toLowerCase() || 'girls';
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `stripchat:cat=${category}:q=${q}:p${page}`,
          ttlMs: 90 * 1000,
          staleGraceMs: 5 * 60 * 1000,
          defaultError: 'stripchat.app の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'stripchat.app の取得に失敗しました',
      });
    }
  }

  // 3. Pornhub JP
  if (method === 'GET' && pathname === '/api/sites/pornhub/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const sort = (query.get('sort') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `pornhub:q=${q}:s=${sort}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'Pornhub の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const videosWithBase64 = await attachBase64Thumbnails(
            parsed.videos,
            8,
            'https://jp.pornhub.com/',
          );
          return {
            ok: true,
            skipCache: videosWithBase64.length === 0 && !q,
            payload: {
              ok: true,
              videos: videosWithBase64,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Pornhub の取得に失敗しました',
      });
    }
  }

  // 4. momon-ga (momon-ga.la)
  if (method === 'GET' && pathname === '/api/sites/momon-ga/list') {
    try {
      const category = (query.get('category') ?? 'latest').trim();
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `momonga:la:list:cat=${category}:q=${q}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'momon-ga の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const itemsWithBase64 = await attachBase64Thumbnails(
            parsed.items,
            8,
            'https://momon-ga.la/',
          );
          return {
            ok: true,
            skipCache: itemsWithBase64.length === 0 && !q,
            payload: {
              ok: true,
              items: itemsWithBase64,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'momon-ga の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/momon-ga/detail') {
    try {
      const rawUrl = (query.get('url') ?? '')
        .trim()
        .replace(
          /^http:\/\/((?:[a-z0-9-]+\.)*(?:momon-ga\.(?:la|com|me)|momonga-km\.com)(?:\/|$))/i,
          'https://$1',
        )
        .replace(/^http:\/\//i, 'https://');
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: '漫画ページの URL を指定してください' });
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

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `momonga:la:detail:${validated.toString()}`,
          ttlMs: 60 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: '漫画ページの解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const initialImages = await fetchImagesAsBase64Batch(
            detail.pageUrls.slice(0, 10),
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '漫画ページの解析に失敗しました',
      });
    }
  }

  // 5. Pashalism
  if (method === 'GET' && pathname === '/api/sites/pashalism/list') {
    try {
      const category = (query.get('category') ?? '').trim();
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `pashalism:list:cat=${category}:q=${q}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'ぱしゃりずむの取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const itemsWithBase64 = await attachBase64Thumbnails(
            parsed.items,
            8,
            'https://pashalism.com/',
          );
          return {
            ok: true,
            skipCache: itemsWithBase64.length === 0 && !q,
            payload: {
              ok: true,
              items: itemsWithBase64,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'ぱしゃりずむの取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/pashalism/detail') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: '記事 URL を指定してください' });
      }

      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['pashalism.com', 'www.pashalism.com'],
        requireHttps: true,
      });

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `pashalism:detail:${validated.toString()}`,
          ttlMs: 60 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: '記事画像の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const initialImages = await fetchImagesAsBase64Batch(
            detail.pageUrls.slice(0, 10),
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '記事画像の解析に失敗しました',
      });
    }
  }

  // 6. Eropuru
  if (method === 'GET' && pathname === '/api/sites/eropuru/list') {
    try {
      const rawPathParam = (query.get('path') ?? '/').trim();
      const page = Math.max(1, Number.parseInt(query.get('p') ?? '1', 10) || 1);
      const sort = (query.get('s') ?? '').trim();

      const safePath = rawPathParam.startsWith('https://')
        ? rawPathParam
        : `https://www.eropuru.com${rawPathParam.startsWith('/') ? rawPathParam : `/${rawPathParam}`}`;
      const validated = await validateExternalUrl(safePath, {
        allowedHosts: ['www.eropuru.com', 'eropuru.com'],
        requireHttps: true,
      });
      if (page > 1) validated.searchParams.set('p', String(page));
      if (sort && /^[1-4]$/.test(sort)) validated.searchParams.set('s', sort);

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `eropuru:list:${validated.toString()}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'エロプルの取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const [collectionsWithB64, itemsWithB64] = await Promise.all([
            attachBase64Thumbnails(parsed.collections.slice(0, 18), 8, 'https://www.eropuru.com/'),
            attachBase64Thumbnails(parsed.items, 8, 'https://www.eropuru.com/'),
          ]);

          return {
            ok: true,
            skipCache: collectionsWithB64.length === 0 && itemsWithB64.length === 0,
            payload: {
              ok: true,
              pageTitle: parsed.pageTitle,
              currentPath: new URL(result.finalUrl).pathname,
              collections: collectionsWithB64,
              items: itemsWithB64,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'エロプルの取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/eropuru/detail') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: '作品ページ URL を指定してください' });
      }

      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['www.eropuru.com', 'eropuru.com'],
        requireHttps: true,
      });

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `eropuru:detail:${validated.toString()}`,
          ttlMs: 60 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'エロプル画像の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const initialImages = await fetchImagesAsBase64Batch(
            detail.pageUrls.slice(0, 10),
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'エロプル画像の解析に失敗しました',
      });
    }
  }

  // 6.5 ポッカキット (https://www.po-kaki-to.com/) — Base64 images + stream video extraction
  if (method === 'GET' && pathname === '/api/sites/pokakito/list') {
    try {
      const category = (query.get('category') ?? '').trim();
      const tag = (query.get('tag') ?? '').trim();
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `pokakito:list:c=${category}:t=${tag}:q=${q}:p${page}`,
          ttlMs: 4 * 60 * 1000,
          staleGraceMs: 25 * 60 * 1000,
          defaultError: 'ポッカキットの取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'ポッカキットの取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/pokakito/tags') {
    return respondWithSiteCache(
      query,
      {
        cacheKey: 'pokakito:tags',
        ttlMs: 60 * 60 * 1000,
        staleGraceMs: 6 * 60 * 60 * 1000,
        defaultError: 'タグ一覧の取得に失敗しました',
      },
      async () => {
        const opts = readFetcherOptions(reqHeaders);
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
  }

  if (method === 'GET' && pathname === '/api/sites/pokakito/detail') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: '記事 URL を指定してください' });
      }

      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['po-kaki-to.com', 'www.po-kaki-to.com'],
        requireHttps: true,
      });

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `pokakito:detail:${validated.toString()}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: '記事の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '記事の解析に失敗しました',
      });
    }
  }

  // 7. Hitomi.la
  if (method === 'GET' && pathname === '/api/sites/hitomi/list') {
    const category = (query.get('category') ?? 'index').trim();
    const q = (query.get('q') ?? '').trim();
    const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

    return respondWithSiteCache(
      query,
      {
        cacheKey: `hitomi:list:cat=${category}:q=${q}:p${page}`,
        ttlMs: 20 * 60 * 1000,
        staleGraceMs: 6 * 60 * 60 * 1000,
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
        const itemsWithBase64 = await attachBase64Thumbnails(parsed.items, 8, HITOMI_REFERER);
        return {
          ok: true,
          skipCache: itemsWithBase64.length === 0 && !q,
          payload: {
            ok: true,
            items: itemsWithBase64,
            pagination: parsed.pagination,
          },
        };
      },
    );
  }

  if (method === 'GET' && pathname === '/api/sites/hitomi/detail') {
    const rawUrl = (query.get('url') ?? query.get('id') ?? '').trim();
    if (!rawUrl) {
      return makeJsonResponse(400, { ok: false, error: '作品ID または URL を指定してください' });
    }

    return respondWithSiteCache(
      query,
      {
        cacheKey: `hitomi:detail:${rawUrl}`,
        ttlMs: 10 * 60 * 1000,
        staleGraceMs: 30 * 60 * 1000,
        defaultError: 'Hitomi.la 作品の解析に失敗しました',
      },
      async () => {
        const detail = await fetchHitomiDetail(rawUrl, bridgeFetchText);
        const initialImages = await fetchImagesAsBase64Batch(
          detail.pageUrls.slice(0, 10),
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
  }

  // 8. NukiBooks
  if (method === 'GET' && pathname === '/api/sites/nukibooks/list') {
    try {
      const category = (query.get('category') ?? '').trim();
      const sortType = (query.get('type') ?? '').trim();
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      const workerBase = resolveNukibooksWorkerBase();
      if (workerBase && !isQuotaCooldownActive()) {
        try {
          const workerParams = new URLSearchParams({ page: String(page) });
          if (category) workerParams.set('category', category);
          if (sortType) workerParams.set('type', sortType);
          if (q) workerParams.set('q', q);
          if ((query.get('refresh') ?? '') === '1') workerParams.set('refresh', '1');
          const workerRes = await fetch(
            `${workerBase}/api/cf/nukibooks/list?${workerParams.toString()}`,
            {
              method: 'GET',
              headers: buildWorkerForwardHeaders(reqHeaders),
            },
          );
          const workerJson = (await workerRes.json()) as Record<string, unknown>;
          if (workerRes.ok && workerJson?.ok === true && Array.isArray(workerJson.items)) {
            return makeJsonResponse(200, workerJson);
          }
        } catch {
          // Fall back to direct origin fetch if worker is unreachable or CF-blocked
        }
      }

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `nukibooks:list:cat=${category}:t=${sortType}:q=${q}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'NukiBooks の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const thumbMap = new Map<string, string>();
          if (workerBase && !isQuotaCooldownActive()) {
            const cleanThumbUrls = Array.from(
              new Set(parsed.items.map((item) => item.thumbnail).filter(Boolean)),
            );
            for (let i = 0; i < cleanThumbUrls.length; i += 12) {
              const batch = cleanThumbUrls.slice(i, i + 12);
              try {
                const wRes = await fetch(`${workerBase}/api/cf/nukibooks/pages`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    ...buildWorkerForwardHeaders(reqHeaders),
                  },
                  body: JSON.stringify({ urls: batch, referer: 'https://nukibooks.com/' }),
                });
                const wJson = (await wRes.json()) as {
                  ok?: boolean;
                  images?: Array<{ url?: string; base64?: string }>;
                };
                if (wRes.ok && wJson?.ok && Array.isArray(wJson.images)) {
                  for (const img of wJson.images) {
                    if (img.url && img.base64 && img.base64.startsWith('data:image/')) {
                      thumbMap.set(img.url, img.base64);
                    }
                  }
                }
              } catch {
                // Fall back to origin thumbnails below
              }
            }
          }

          const remainingItems = parsed.items.filter((it) => it.thumbnail && !thumbMap.has(it.thumbnail));
          const originConverted = remainingItems.length > 0
            ? await attachBase64Thumbnails(remainingItems, 10, 'https://nukibooks.com/')
            : [];
          const originMap = new Map<string, string>();
          for (let i = 0; i < remainingItems.length; i++) {
            const convertedThumb = originConverted[i]?.thumbnail || '';
            if (convertedThumb.startsWith('data:image/')) {
              originMap.set(remainingItems[i].thumbnail, convertedThumb);
            }
          }

          const itemsWithBase64 = parsed.items.map((item) => ({
            ...item,
            thumbnail: item.thumbnail
              ? thumbMap.get(item.thumbnail) ?? originMap.get(item.thumbnail) ?? item.thumbnail
              : '',
          }));

          return {
            ok: true,
            skipCache: itemsWithBase64.length === 0 && !q,
            payload: {
              ok: true,
              items: itemsWithBase64,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'NukiBooks の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/nukibooks/detail') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      const rawId = (query.get('id') ?? '').trim();
      const target =
        rawUrl || (/^\d+$/.test(rawId) ? `https://nukibooks.com/articles/${rawId}` : '');
      if (!target) {
        return makeJsonResponse(400, {
          ok: false,
          error: '作品ページ URL または ID を指定してください',
        });
      }

      const validated = await validateExternalUrl(target, {
        allowedHosts: ['nukibooks.com', 'www.nukibooks.com'],
        requireHttps: true,
      });

      const workerBase = resolveNukibooksWorkerBase();
      if (workerBase && !isQuotaCooldownActive()) {
        try {
          const workerParams = new URLSearchParams({ url: validated.toString() });
          if (rawId) workerParams.set('id', rawId);
          if ((query.get('refresh') ?? '') === '1') workerParams.set('refresh', '1');
          const workerRes = await fetch(
            `${workerBase}/api/cf/nukibooks/detail?${workerParams.toString()}`,
            {
              method: 'GET',
              headers: buildWorkerForwardHeaders(reqHeaders),
            },
          );
          const workerJson = (await workerRes.json()) as Record<string, unknown>;
          if (workerRes.ok && workerJson?.ok === true && workerJson.manga) {
            return makeJsonResponse(200, workerJson);
          }
        } catch {
          // Fall back to direct origin fetch if worker is unreachable or CF-blocked
        }
      }

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `nukibooks:detail:${validated.toString()}`,
          ttlMs: 60 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'NukiBooks 作品の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const firstTargets = detail.pageUrls.slice(0, 10);
          const workerImages: Array<{ url: string; base64: string }> = [];
          if (workerBase && !isQuotaCooldownActive()) {
            try {
              const wRes = await fetch(`${workerBase}/api/cf/nukibooks/pages`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...buildWorkerForwardHeaders(reqHeaders),
                },
                body: JSON.stringify({ urls: firstTargets, referer: 'https://nukibooks.com/' }),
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
          const gotSet = new Set(workerImages.map((img) => img.url));
          const missed = firstTargets.filter((u) => !gotSet.has(u));
          const fallbackImgs =
            missed.length > 0
              ? await fetchImagesAsBase64Batch(missed, 'https://nukibooks.com/', 8)
              : [];
          const initialImages = [...workerImages, ...fallbackImgs];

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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'NukiBooks 作品の解析に失敗しました',
      });
    }
  }

  // 8b. MangaRaw
  if (method === 'GET' && pathname === '/api/sites/mangaraw/list') {
    const sort = (query.get('sort') ?? 'latest').trim();
    const genre = (query.get('genre') ?? '').trim();
    const q = (query.get('q') ?? '').trim();
    const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
    const includeGenres = (query.get('includeGenres') ?? '') === '1';

    return respondWithSiteCache(
      query,
      {
        cacheKey: `mangaraw:list:s=${sort}:g=${genre}:q=${q}:p${page}:inc=${includeGenres ? '1' : '0'}`,
        ttlMs: 20 * 60 * 1000,
        staleGraceMs: 6 * 60 * 60 * 1000,
        defaultError: 'MangaRaw の取得に失敗しました',
      },
      async () => {
        const result = await browseMangaraw({ sort, genre, q, page });
        let genres;
        if (includeGenres) {
          try {
            genres = await fetchMangarawGenres();
          } catch {
            genres = undefined;
          }
        }

        return {
          ok: true,
          skipCache: result.items.length === 0 && !q,
          payload: {
            ok: true,
            items: result.items,
            pagination: result.pagination,
            ...(genres ? { genres } : {}),
          },
        };
      },
    );
  }

  if (method === 'GET' && pathname === '/api/sites/mangaraw/manga') {
    const id = (query.get('id') ?? '').trim();
    if (!id) {
      return makeJsonResponse(400, { ok: false, error: '作品IDを指定してください' });
    }

    return respondWithSiteCache(
      query,
      {
        cacheKey: `mangaraw:manga:${id}`,
        ttlMs: 30 * 60 * 1000,
        staleGraceMs: 6 * 60 * 60 * 1000,
        defaultError: 'MangaRaw 作品情報の取得に失敗しました',
      },
      async () => {
        const manga = await fetchMangarawMangaInfo(id);
        return { ok: true, payload: { ok: true, manga } };
      },
    );
  }

  if (method === 'GET' && pathname === '/api/sites/mangaraw/detail') {
    const rawId = (query.get('id') ?? query.get('chapterId') ?? '').trim();
    const rawUrl = (query.get('url') ?? '').trim();
    let chapterId = rawId;
    if (!chapterId && rawUrl) {
      const m = rawUrl.match(/\/chapter\/(\d+)/);
      if (m) chapterId = m[1];
    }
    if (!chapterId) {
      return makeJsonResponse(400, { ok: false, error: 'チャプターIDを指定してください' });
    }

    return respondWithSiteCache(
      query,
      {
        cacheKey: `mangaraw:chapter:${chapterId}`,
        ttlMs: 60 * 60 * 1000,
        staleGraceMs: 6 * 60 * 60 * 1000,
        defaultError: 'MangaRaw チャプターの解析に失敗しました',
      },
      async () => {
        const manga = await fetchMangarawChapterDetail(chapterId);
        return {
          ok: true,
          skipCache: manga.pageUrls.length === 0,
          payload: { ok: true, manga },
        };
      },
    );
  }

  // 9. XVideos
  if (method === 'GET' && pathname === '/api/sites/xvideos/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

      let targetUrl = page > 1 ? `https://www.xvideos.com/new/${page}` : 'https://www.xvideos.com/';
      if (q) {
        const u = new URL('https://www.xvideos.com/');
        u.searchParams.set('k', q);
        if (page > 1) u.searchParams.set('p', String(page - 1));
        targetUrl = u.toString();
      }

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `xvideos:list:q=${q}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'XVideos の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const videosWithB64 = await attachBase64Thumbnails(
            parsed.videos,
            8,
            'https://www.xvideos.com/',
          );
          return {
            ok: true,
            skipCache: videosWithB64.length === 0 && !q,
            payload: {
              ok: true,
              videos: videosWithB64,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'XVideos の取得に失敗しました',
      });
    }
  }

  // 10. Jable.tv
  if (method === 'GET' && pathname === '/api/sites/jable/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      const opts = readFetcherOptions(reqHeaders);
      const propSolver = (getScriptProps()?.getProperty('FLARESOLVERR_URL') || '').trim();
      const hasSolver = Boolean(opts.flareSolverrUrl?.trim() || propSolver);
      const hasDirectCreds = hasSolver || Boolean(opts.cookie?.trim());

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `jable:list:q=${q}:p${page}:cred=${hasDirectCreds ? '1' : '0'}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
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
              const videosWithB64 = await attachBase64Thumbnails(parsed.videos, 8, 'https://jable.tv/');
              return {
                ok: true,
                skipCache: videosWithB64.length === 0 && !q,
                payload: {
                  ok: true,
                  viaFlareSolverr: result.viaFlareSolverr,
                  videos: videosWithB64,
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
            const videosWithB64 = await attachBase64Thumbnails(filtered, 8, 'https://jable.tv/');
            return {
              ok: true,
              skipCache: videosWithB64.length === 0 && !q,
              payload: {
                ok: true,
                viaFlareSolverr: false,
                viaRssFallback: true,
                videos: videosWithB64,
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Jable.tv の取得に失敗しました',
      });
    }
  }

  // 11. jp.xsz-av.com
  if (method === 'GET' && pathname === '/api/sites/xszav/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

      let targetUrl =
        page > 1 ? `https://jp.xsz-av.com/page/${page}/` : 'https://jp.xsz-av.com/';
      if (q) {
        const u = new URL(
          page > 1 ? `https://jp.xsz-av.com/page/${page}/` : 'https://jp.xsz-av.com/',
        );
        u.searchParams.set('s', q);
        targetUrl = u.toString();
      }

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `xszav:list:q=${q}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'XSZ-AV の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
          const directRes = await fetchTargetPage(targetUrl, {
            ...opts,
            allowedHosts: ['jp.xsz-av.com', 'xsz-av.com', 'www.xsz-av.com'],
          });

          if (directRes.ok) {
            const parsed = parseXszavListFromHtml(directRes.html, page);
            if (parsed.videos.length > 0) {
              const videosWithB64 = await attachBase64Thumbnails(
                parsed.videos,
                8,
                'https://jp.xsz-av.com/',
              );
              return {
                ok: true,
                payload: {
                  ok: true,
                  viaFlareSolverr: directRes.viaFlareSolverr,
                  videos: videosWithB64,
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
            const videosWithB64 = await attachBase64Thumbnails(
              parsedAv.videos,
              8,
              'https://123av.com/',
            );
            return {
              ok: true,
              skipCache: videosWithB64.length === 0 && !q,
              payload: {
                ok: true,
                viaFallback: true,
                videos: videosWithB64,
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'XSZ-AV の取得に失敗しました',
      });
    }
  }

  // 12. エチケン
  if (method === 'GET' && pathname === '/api/sites/hken/list') {
    try {
      const mode = (query.get('mode') ?? 'new').trim();
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `hken:list:m=${mode}:q=${q}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'エチケンの取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);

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
          const itemsWithB64 = await attachBase64Thumbnails(
            parsed.items.map((item) => ({ ...item, thumbnail: item.thumbnail || '' })),
            8,
            'https://www.h-ken.net/',
          );
          for (let i = 0; i < parsed.items.length; i++) {
            if (parsed.items[i].thumbnail && itemsWithB64[i]?.thumbnail) {
              parsed.items[i].thumbnail = itemsWithB64[i].thumbnail;
            }
          }
          return {
            ok: true,
            skipCache: parsed.items.length === 0 && !q,
            payload: {
              ok: true,
              items: parsed.items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'エチケンの取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/hken/detail') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      const rawId = (query.get('id') ?? '').trim();
      const target =
        rawUrl ||
        (/^\d+$/.test(rawId) ? `https://www.h-ken.net/txt/contents/${rawId}/` : '');
      if (!target) {
        return makeJsonResponse(400, { ok: false, error: '作品 URL または ID を指定してください' });
      }

      const validated = await validateExternalUrl(target, {
        allowedHosts: ['www.h-ken.net', 'h-ken.net'],
        requireHttps: true,
      });

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `hken:detail:${validated.toString()}`,
          ttlMs: 60 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'エチケン作品の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'エチケン作品の解析に失敗しました',
      });
    }
  }

  // 14. みんなのエッチ体験
  if (method === 'GET' && pathname === '/api/sites/minh/list') {
    try {
      const category = (query.get('category') ?? '').trim();
      const q = (query.get('q') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);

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

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `minh:list:c=${category}:q=${q}:p${page}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: 'min-h.com の取得に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
          const itemsWithB64 = await attachBase64Thumbnails(
            parsed.items.map((item) => ({ ...item, thumbnail: item.thumbnail || '' })),
            8,
            'https://min-h.com/',
          );
          for (let i = 0; i < parsed.items.length; i++) {
            if (parsed.items[i].thumbnail && itemsWithB64[i]?.thumbnail) {
              parsed.items[i].thumbnail = itemsWithB64[i].thumbnail;
            }
          }

          return {
            ok: true,
            skipCache: parsed.items.length === 0 && !q,
            payload: {
              ok: true,
              items: parsed.items,
              pagination: parsed.pagination,
            },
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'min-h.com の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/minh/detail') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: '記事 URL を指定してください' });
      }
      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['min-h.com', 'www.min-h.com'],
        requireHttps: true,
      });

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `minh:detail:${validated.toString()}`,
          ttlMs: 60 * 60 * 1000,
          staleGraceMs: 6 * 60 * 60 * 1000,
          defaultError: '記事の解析に失敗しました',
        },
        async () => {
          const opts = readFetcherOptions(reqHeaders);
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '記事の解析に失敗しました',
      });
    }
  }

  const gasExtraDeps: ExtraSiteDeps = {
    defaultUserAgent: DEFAULT_USER_AGENT,
    fetchBinary: bridgeFetchBinary,
    fetchTargetPage,
    attachBase64Thumbnails,
    fetchImageAsBase64,
    fetchImagesAsBase64Batch,
  };

  // 15. ASMR.one (音声・ASMR)
  if (method === 'GET' && pathname === '/api/sites/asmr/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const order = (query.get('order') ?? 'dl_count').trim();
      const sort = (query.get('sort') ?? 'desc').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `asmr:list:q=${q}:o=${order}:s=${sort}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'ASMR.one の取得に失敗しました',
        },
        async () => {
          const data = await fetchAsmrList(gasExtraDeps, { q, order, sort, page, ua });
          return {
            ok: data.ok,
            skipCache: !data.ok || (data.works.length === 0 && !q),
            payload: data,
          };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'ASMR.one の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/asmr/detail') {
    try {
      const workId = Number.parseInt(query.get('id') ?? '', 10);
      if (!Number.isFinite(workId) || workId <= 0) {
        return makeJsonResponse(400, { ok: false, error: '有効な作品 ID を指定してください' });
      }
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `asmr:detail:${workId}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'ASMR 作品詳細の取得に失敗しました',
        },
        async () => {
          const data = await fetchAsmrDetail(gasExtraDeps, workId, ua);
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'ASMR 作品詳細の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/asmr/audio-base64') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      const start = Math.max(0, Number.parseInt(query.get('start') ?? '0', 10) || 0);
      const chunkSizeRaw = Number.parseInt(query.get('chunkSize') ?? '0', 10);
      const chunkSize =
        Number.isFinite(chunkSizeRaw) && chunkSizeRaw > 0 ? chunkSizeRaw : 1536 * 1024;
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: '音声 URL を指定してください' });
      }
      const validated = await validateExternalUrl(rawUrl, { requireHttps: true });
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;
      const chunk = await fetchAudioBase64Chunk(validated.toString(), {
        start,
        chunkSize,
        referer: 'https://asmr.one/',
        userAgent: ua,
      });
      return makeJsonResponse(chunk.ok ? 200 : 502, chunk);
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '音声のBase64変換に失敗しました',
      });
    }
  }

  // 16. Eporner
  if (method === 'GET' && pathname === '/api/sites/eporner/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const order = (query.get('order') ?? 'top-weekly').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `eporner:list:q=${q}:o=${order}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'Eporner の取得に失敗しました',
        },
        async () => {
          const data = await fetchEpornerList(gasExtraDeps, { q, order, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Eporner の取得に失敗しました',
      });
    }
  }

  // 17. xHamster
  if (method === 'GET' && pathname === '/api/sites/xhamster/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const cat = (query.get('cat') ?? 'newest').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const opts = readFetcherOptions(reqHeaders);

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `xhamster:list:c=${cat}:q=${q}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'xHamster の取得に失敗しました',
        },
        async () => {
          const data = await fetchXhamsterList(gasExtraDeps, { q, cat, page, ...opts });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'xHamster の取得に失敗しました',
      });
    }
  }

  // 18. Rule34Video
  if (method === 'GET' && pathname === '/api/sites/rule34video/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const sort = (query.get('sort') ?? 'latest').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const opts = readFetcherOptions(reqHeaders);

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `r34v:list:s=${sort}:q=${q}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'Rule34Video の取得に失敗しました',
        },
        async () => {
          const data = await fetchRule34VideoList(gasExtraDeps, { q, sort, page, ...opts });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Rule34Video の取得に失敗しました',
      });
    }
  }

  // 19. Twidouga
  if (method === 'GET' && pathname === '/api/sites/twidouga/list') {
    try {
      const period = (query.get('period') ?? 'daily').trim();
      const opts = readFetcherOptions(reqHeaders);

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `twidouga:list:period=${period}`,
          ttlMs: 5 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
          defaultError: 'Twidouga の取得に失敗しました',
        },
        async () => {
          const data = await fetchTwidougaList(gasExtraDeps, { period, ...opts });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Twidouga の取得に失敗しました',
      });
    }
  }

  // 20. RedGIFs
  if (method === 'GET' && pathname === '/api/sites/redgifs/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const order = (query.get('order') ?? 'trending').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `redgifs:list:o=${order}:q=${q}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'RedGIFs の取得に失敗しました',
        },
        async () => {
          const data = await fetchRedgifsList(gasExtraDeps, { q, order, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'RedGIFs の取得に失敗しました',
      });
    }
  }

  // 21. Booru (Xbooru & Yande.re)
  if (method === 'GET' && pathname === '/api/sites/booru/list') {
    try {
      const source = (query.get('source') ?? 'xbooru').trim().toLowerCase();
      const tags = (query.get('tags') ?? '').trim();
      const rating = (query.get('rating') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `booru:list:src=${source}:r=${rating}:t=${tags}:p=${page}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'イラスト一覧の取得に失敗しました',
        },
        async () => {
          const data = await fetchBooruList(gasExtraDeps, { source, tags, rating, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'イラスト一覧の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/booru/image') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      const source = (query.get('source') ?? 'xbooru').trim().toLowerCase();
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: '画像 URL を指定してください' });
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
        return makeJsonResponse(502, { ok: false, error: '画像のBase64取得に失敗しました' });
      }
      return makeJsonResponse(200, { ok: true, base64 });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '画像の取得に失敗しました',
      });
    }
  }

  // 22. nhentai
  if (method === 'GET' && pathname === '/api/sites/nhentai/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const sort = (query.get('sort') ?? 'date').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `nhentai:list:s=${sort}:q=${q}:p=${page}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'nhentai の取得に失敗しました',
        },
        async () => {
          const data = await fetchNhentaiList(gasExtraDeps, { q, sort, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'nhentai の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/nhentai/detail') {
    try {
      const idOrUrl = (query.get('id') ?? query.get('url') ?? '').trim();
      if (!idOrUrl) {
        return makeJsonResponse(400, { ok: false, error: '作品 ID または URL を指定してください' });
      }
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `nhentai:detail:${idOrUrl}`,
          ttlMs: 30 * 60 * 1000,
          staleGraceMs: 4 * 60 * 60 * 1000,
          defaultError: 'nhentai 作品の取得に失敗しました',
        },
        async () => {
          const data = await fetchNhentaiDetail(gasExtraDeps, idOrUrl, { ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'nhentai 作品の取得に失敗しました',
      });
    }
  }

  // 23. E-Hentai
  if (method === 'GET' && pathname === '/api/sites/ehentai/list') {
    try {
      const q = (query.get('q') ?? '').trim();
      const cat = (query.get('cat') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const opts = readFetcherOptions(reqHeaders);

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `ehentai:list:c=${cat}:q=${q}:p=${page}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'E-Hentai の取得に失敗しました',
        },
        async () => {
          const data = await fetchEhentaiList(gasExtraDeps, { q, cat, page, ...opts });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'E-Hentai の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/ehentai/detail') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: 'ギャラリー URL を指定してください' });
      }
      const validated = await validateExternalUrl(rawUrl, {
        allowedHosts: ['e-hentai.org'],
        requireHttps: true,
      });
      const opts = readFetcherOptions(reqHeaders);

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `ehentai:detail:${validated.toString()}`,
          ttlMs: 30 * 60 * 1000,
          staleGraceMs: 4 * 60 * 60 * 1000,
          defaultError: 'E-Hentai ギャラリーの取得に失敗しました',
        },
        async () => {
          const data = await fetchEhentaiDetail(gasExtraDeps, validated.toString(), opts);
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'E-Hentai ギャラリーの取得に失敗しました',
      });
    }
  }

  // 24. 長編R18小説 (Pixiv小説 & カクヨム)
  if (method === 'GET' && pathname === '/api/sites/longnovel/list') {
    try {
      const source = (query.get('source') ?? 'pixiv').trim().toLowerCase();
      const q = (query.get('q') ?? '').trim();
      const mode = (query.get('mode') ?? 'r18').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `longnovel:list:src=${source}:m=${mode}:q=${q}:p=${page}`,
          ttlMs: 15 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: '長編小説一覧の取得に失敗しました',
        },
        async () => {
          const data = await fetchLongNovelList(gasExtraDeps, { source, q, mode, page, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '長編小説一覧の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/longnovel/detail') {
    try {
      const source = (query.get('source') ?? 'pixiv').trim().toLowerCase();
      const id = (query.get('id') ?? '').trim();
      const chapterId = (query.get('chapterId') ?? '').trim() || undefined;
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      if (!id) {
        return makeJsonResponse(400, { ok: false, error: '作品 ID を指定してください' });
      }

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `longnovel:detail:src=${source}:id=${id}:ch=${chapterId ?? ''}`,
          ttlMs: 30 * 60 * 1000,
          staleGraceMs: 4 * 60 * 60 * 1000,
          defaultError: '長編小説本文の取得に失敗しました',
        },
        async () => {
          const data = await fetchLongNovelDetail(gasExtraDeps, { source, id, chapterId, ua });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '長編小説本文の取得に失敗しました',
      });
    }
  }

  // 25. Pixiv R-18 イラスト・漫画 (Base64)
  if (method === 'GET' && pathname === '/api/sites/pixiv/list') {
    try {
      const mode = (query.get('mode') ?? 'pickup').trim().toLowerCase();
      const q = (query.get('q') ?? '').trim();
      const order = (query.get('order') ?? 'date_d').trim();
      const restrict = (query.get('restrict') ?? 'r18').trim();
      const type = (query.get('type') ?? 'all').trim();
      const rankMode = (query.get('rankMode') ?? 'daily_r18').trim();
      const userId = (query.get('userId') ?? '').trim();
      const page = Math.max(1, Number.parseInt(query.get('page') ?? '1', 10) || 1);
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;
      const rawCookie = (
        getHeaderCaseInsensitive(reqHeaders, 'x-pixiv-cookie') ||
        getScriptProperty('PIXIV_PHPSESSID') ||
        ''
      )
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 1024);
      const cookieKey = rawCookie ? crypto.createHash('sha256').update(rawCookie).digest('hex').slice(0, 12) : '0';

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `pixiv:list:m=${mode}:q=${q}:o=${order}:r=${restrict}:t=${type}:rm=${rankMode}:u=${userId}:p=${page}:ck=${cookieKey}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 60 * 60 * 1000,
          defaultError: 'Pixiv R-18 の取得に失敗しました',
        },
        async () => {
          const data = await fetchPixivList(gasExtraDeps, {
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Pixiv R-18 の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/pixiv/detail') {
    try {
      const id = (query.get('id') ?? '').trim();
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;
      if (!id) {
        return makeJsonResponse(400, {
          ok: false,
          error: 'Pixiv 作品 ID または URL を指定してください',
        });
      }
      const rawCookie = (
        getHeaderCaseInsensitive(reqHeaders, 'x-pixiv-cookie') ||
        getScriptProperty('PIXIV_PHPSESSID') ||
        ''
      )
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 1024);
      const cookieKey = rawCookie ? crypto.createHash('sha256').update(rawCookie).digest('hex').slice(0, 12) : '0';

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `pixiv:detail:id=${id}:ck=${cookieKey}`,
          ttlMs: 20 * 60 * 1000,
          staleGraceMs: 2 * 60 * 60 * 1000,
          defaultError: 'Pixiv 作品詳細の取得に失敗しました',
        },
        async () => {
          const data = await fetchPixivDetail(gasExtraDeps, {
            idOrUrl: id,
            ua,
            cookie: rawCookie,
          });
          return { ok: data.ok, skipCache: !data.ok, payload: data };
        },
      );
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Pixiv 作品詳細の取得に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/sites/pixiv/image') {
    try {
      const rawUrl = (query.get('url') ?? '').trim();
      const illustId = (query.get('id') ?? '').trim();
      if (!rawUrl) {
        return makeJsonResponse(400, { ok: false, error: '画像 URL を指定してください' });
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
        return makeJsonResponse(502, {
          ok: false,
          error: 'Pixiv 画像のBase64変換に失敗しました',
        });
      }
      return makeJsonResponse(200, { ok: true, base64 });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'Pixiv 画像のBase64変換に失敗しました',
      });
    }
  }

  // Batch Base64 converter for remaining manga pages
  if (method === 'POST' && pathname === '/api/manga/pages') {
    try {
      const rawUrls = Array.isArray(parsedBody.urls) ? parsedBody.urls : [];
      let referer = 'https://momon-ga.la/';
      if (typeof parsedBody.referer === 'string' && parsedBody.referer.trim()) {
        const normalizedRef = parsedBody.referer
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
        const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;
        const resolved = await Promise.all(
          safeUrls.map(async (sUrl) => {
            if (sUrl.includes('e-hentai.org/s/')) {
              const imgUrl = await resolveEhentaiReaderPageToImageUrl(gasExtraDeps, sUrl, ua);
              const base64 = imgUrl
                ? await fetchImageAsBase64(imgUrl, sUrl, 8 * 1024 * 1024)
                : '';
              return { url: sUrl, base64 };
            }
            const base64 = await fetchImageAsBase64(sUrl, referer, 8 * 1024 * 1024);
            return { url: sUrl, base64 };
          }),
        );
        return makeJsonResponse(200, {
          ok: true,
          images: resolved.filter((item) => Boolean(item.base64)),
        });
      }

      const workerBase = resolveNukibooksWorkerBase();
      if (workerBase && referer.includes('nukibooks.com') && !isQuotaCooldownActive()) {
        try {
          const workerRes = await fetch(`${workerBase}/api/cf/nukibooks/pages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...buildWorkerForwardHeaders(reqHeaders),
            },
            body: JSON.stringify({ urls: safeUrls, referer }),
          });
          const workerJson = (await workerRes.json()) as {
            ok?: boolean;
            images?: Array<{ url: string; base64: string }>;
          };
          if (workerRes.ok && workerJson?.ok && Array.isArray(workerJson.images)) {
            return makeJsonResponse(200, { ok: true, images: workerJson.images });
          }
        } catch {
          // Fall back to direct batch fetch if worker is unreachable
        }
      }

      const images = await fetchImagesAsBase64Batch(safeUrls, referer, 8);
      return makeJsonResponse(200, { ok: true, images });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '漫画画像のBase64変換に失敗しました',
      });
    }
  }

  // Video extraction
  if (method === 'GET' && pathname === '/api/video') {
    try {
      const site = (query.get('site') ?? '').trim().toLowerCase();
      const rawSlug = (query.get('slug') ?? '').trim();
      const rawUrl = (query.get('url') ?? '').trim();

      let targetUrl = '';
      if (rawUrl) {
        const validated = await validateExternalUrl(rawUrl, {
          requireHttps: true,
        });
        targetUrl = validated.toString();
      } else if (rawSlug) {
        if (site === 'stripchat') {
          if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(rawSlug)) {
            return makeJsonResponse(400, { ok: false, error: '有効なモデル名を指定してください' });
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
        return makeJsonResponse(400, { ok: false, error: 'slug または url を指定してください' });
      }

      const opts = readFetcherOptions(reqHeaders);
      const propSolver = (getScriptProps()?.getProperty('FLARESOLVERR_URL') || '').trim();
      const hasSolver = Boolean(opts.flareSolverrUrl?.trim() || propSolver);
      const hasCookie = Boolean(opts.cookie?.trim());
      const credSuffix = hasCookie
        ? `:c=${crypto
            .createHash('sha256')
            .update(`${opts.cookie ?? ''}|${opts.userAgent ?? ''}`)
            .digest('hex')
            .slice(0, 12)}`
        : '';
      const isStripchatTarget = site === 'stripchat' || targetUrl.includes('stripchat.');

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `video:site=${site}:url=${targetUrl}:${rawSlug.slice(0, 64)}${credSuffix}`,
          ttlMs: isStripchatTarget ? 3 * 60 * 1000 : 15 * 60 * 1000,
          staleGraceMs: isStripchatTarget ? 15 * 60 * 1000 : 4 * 60 * 60 * 1000,
          defaultError: '動画ページの解析に失敗しました',
        },
        async () => {
          if (isStripchatTarget) {
            const detail = await fetchStripchatDetail({
              slug: rawSlug || undefined,
              url: targetUrl,
              ua: opts.userAgent,
            });
            detail.streams = detail.streams.filter(
              (s) => !s.url.startsWith('/api/cdn/stripchat-live/'),
            );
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
            const eRes = await fetchEpornerDetail(gasExtraDeps, targetUrl || rawSlug, opts);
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
            const detail = await buildTwidougaVideoDetail(gasExtraDeps, rawInput);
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
            if (
              !isUrlFetchQuotaError(result.error || '') &&
              !isQuotaCooldownActive() &&
              (isMissavTarget || isNjavTarget || isJableTarget || isXszavTarget)
            ) {
              const slugCandidate = rawSlug || targetUrl.split('/').filter(Boolean).pop() || '';
              const code = extractVideoCode(slugCandidate);

              const [meta, avRes] = await Promise.all([
                lookupMissavMetaViaRecombee(slugCandidate),
                resolveStreamsVia123av(slugCandidate, bridgeFetchText),
              ]);

              const mergedStreams: ExtractedStream[] = [];
              for (const s of avRes.streams) {
                if (!mergedStreams.some((existing) => existing.url === s.url)) {
                  mergedStreams.push(s);
                }
              }
              let mirrorDetail: ExtractedVideoDetail | null = null;
              if (mergedStreams.length === 0 && isMissavTarget && !isQuotaCooldownActive()) {
                const njavMirrorUrl = `https://njavtv.com/ja/${encodeURIComponent(code.toLowerCase())}`;
                const njavMirrorRes = await fetchTargetPage(njavMirrorUrl, opts);
                if (njavMirrorRes && njavMirrorRes.ok) {
                  mirrorDetail = extractStreamsFromHtml(njavMirrorRes.html, njavMirrorRes.finalUrl);
                  for (const s of mirrorDetail.streams) {
                    if (!mergedStreams.some((existing) => existing.url === s.url)) {
                      mergedStreams.push(s);
                    }
                  }
                }
              }

              let javggRes: Awaited<ReturnType<typeof resolveStreamsViaJavgg>> = {
                streams: [],
                detailFromJavgg: {},
              };
              if (mergedStreams.length === 0 && !isQuotaCooldownActive()) {
                javggRes = await resolveStreamsViaJavgg(slugCandidate, bridgeFetchText);
                for (const s of javggRes.streams) {
                  if (!mergedStreams.some((existing) => existing.url === s.url)) {
                    mergedStreams.push(s);
                  }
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
                      duration:
                        meta?.duration || avDetail.duration || mirrorDetail?.duration || '',
                      releaseDate:
                        meta?.releaseDate ||
                        avDetail.releaseDate ||
                        mirrorDetail?.releaseDate ||
                        '',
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
            if (parsedPk.moviePhpUrls.length > 0) {
              const seenUrls = new Set(parsedPk.detail.streams.map((s) => s.url.split('?')[0]));
              for (const mpUrl of parsedPk.moviePhpUrls.slice(0, 4)) {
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
                        parsedPk.detail.streams.push({
                          ...s,
                          label: `動画 ${parsedPk.detail.streams.length + 1} (${s.type.toUpperCase()})`,
                        });
                      }
                    }
                  }
                } catch {
                  // ignore failed fallback movie.php fetch
                }
              }
            }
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '動画ページの解析に失敗しました',
      });
    }
  }

  // HLS master variants
  if (method === 'GET' && pathname === '/api/hls-variants') {
    try {
      const targetRaw = (query.get('url') ?? '').trim();
      const refRaw = (query.get('ref') ?? '').trim();
      if (!targetRaw) {
        return makeJsonResponse(400, { ok: false, error: 'URLが指定されていません' });
      }

      const validated = await validateExternalUrl(targetRaw);
      const validatedRef = refRaw
        ? (await validateExternalUrl(refRaw)).origin + '/'
        : undefined;
      const ua = getHeaderCaseInsensitive(reqHeaders, 'x-custom-ua') || DEFAULT_USER_AGENT;

      return await respondWithSiteCache(
        query,
        {
          cacheKey: `hls-variants:${validated.toString()}:${validatedRef ?? ''}`,
          ttlMs: 10 * 60 * 1000,
          staleGraceMs: 30 * 60 * 1000,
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
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'バリアント取得エラー',
      });
    }
  }

  // Image proxy fallback (JSON base64 dataUrl)
  if (method === 'GET' && pathname === '/api/image-proxy') {
    const targetUrl = (query.get('url') ?? '').trim();
    if (!targetUrl) {
      return makeJsonResponse(400, { ok: false, error: 'Missing url parameter' });
    }
    const imgRes = await gasProxyImageBase64(targetUrl);
    if (!imgRes.ok) {
      return makeJsonResponse(400, { ok: false, error: imgRes.error || 'Image fetch failed' });
    }
    return makeJsonResponse(200, { ok: true, dataUrl: imgRes.dataUrl });
  }

  // おかず共有 (Okazu Share)
  if (method === 'POST' && pathname === '/api/okazu/upload/begin') {
    try {
      const result = gasBeginOkazuUpload({
        fileName: parsedBody.fileName,
        mimeType: parsedBody.mimeType,
        fileSize: parsedBody.fileSize,
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'アップロード開始に失敗しました',
      });
    }
  }

  if (method === 'POST' && pathname === '/api/okazu/upload/chunk') {
    try {
      const result = gasAppendOkazuUploadChunk({
        uploadId: parsedBody.uploadId,
        index: parsedBody.index,
        dataBase64: parsedBody.dataBase64,
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'チャンク送信に失敗しました',
      });
    }
  }

  if (method === 'POST' && pathname === '/api/okazu/upload/complete') {
    try {
      const file = gasCompleteOkazuUpload({ uploadId: parsedBody.uploadId });
      return makeJsonResponse(200, { ok: true, file });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'アップロード完了処理に失敗しました',
      });
    }
  }

  if (method === 'POST' && pathname === '/api/okazu/upload/abort') {
    gasAbortOkazuUpload({ uploadId: parsedBody.uploadId });
    return makeJsonResponse(200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/okazu/posts') {
    try {
      const result = gasListOkazuPosts({
        q: query.get('q') ?? '',
        category: query.get('category') ?? '',
        sort: query.get('sort') ?? '',
        page: Number(query.get('page')) || 1,
        limit: Number(query.get('limit')) || 18,
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(500, {
        ok: false,
        error: err instanceof Error ? err.message : '投稿一覧の取得に失敗しました',
      });
    }
  }

  if (method === 'POST' && pathname === '/api/okazu/posts') {
    try {
      const post = gasCreateOkazuPost({
        category: parsedBody.category,
        title: parsedBody.title,
        body: parsedBody.body,
        fileIds: parsedBody.fileIds,
        attested: parsedBody.attested,
      });
      return makeJsonResponse(201, { ok: true, post });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '投稿の作成に失敗しました',
      });
    }
  }

  const okazuCommentMatch = /^\/api\/okazu\/posts\/([^/]+)\/comments$/.exec(pathname);
  if (method === 'POST' && okazuCommentMatch) {
    try {
      const result = gasAddOkazuComment({
        postId: decodeURIComponent(okazuCommentMatch[1]),
        author: parsedBody.author,
        body: parsedBody.body,
      });
      return makeJsonResponse(201, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'コメントの投稿に失敗しました',
      });
    }
  }

  const okazuPostMatch = /^\/api\/okazu\/posts\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && okazuPostMatch) {
    const post = gasGetOkazuPost(decodeURIComponent(okazuPostMatch[1]));
    if (!post) {
      return makeJsonResponse(404, {
        ok: false,
        error: '投稿が見つからないか保存期限を過ぎています',
      });
    }
    return makeJsonResponse(200, { ok: true, post });
  }

  const okazuFileMatch = /^\/api\/okazu\/files\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && okazuFileMatch) {
    const fileRes = gasGetOkazuFileDataUrl(decodeURIComponent(okazuFileMatch[1]));
    if (!fileRes.ok) {
      return makeJsonResponse(404, {
        ok: false,
        error: fileRes.error || 'ファイルが見つかりません',
      });
    }
    return makeJsonResponse(200, fileRes);
  }

  // 匿名文セ (Anonymous Roleplay Rooms & 1-on-1 Matching)
  if (method === 'GET' && pathname === '/api/bunse/rooms') {
    try {
      const result = gasListBunseRooms({
        category: query.get('category') ?? '',
        q: query.get('q') ?? '',
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(500, {
        ok: false,
        error: err instanceof Error ? err.message : 'ルーム一覧の取得に失敗しました',
      });
    }
  }

  if (method === 'POST' && pathname === '/api/bunse/rooms') {
    try {
      const result = gasCreateBunseRoom({
        participantId: parsedBody.participantId,
        nickname: parsedBody.nickname,
        role: parsedBody.role,
        title: parsedBody.title,
        category: parsedBody.category,
        intro: parsedBody.intro,
        maxParticipants: parsedBody.maxParticipants,
        passcode: parsedBody.passcode,
      });
      return makeJsonResponse(201, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'ルームの作成に失敗しました',
      });
    }
  }

  if (method === 'POST' && pathname === '/api/bunse/match/join') {
    try {
      const result = gasJoinBunseMatchQueue({
        participantId: parsedBody.participantId,
        nickname: parsedBody.nickname,
        role: parsedBody.role,
        desiredRole: parsedBody.desiredRole,
        tags: parsedBody.tags,
        intro: parsedBody.intro,
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'マッチング開始に失敗しました',
      });
    }
  }

  if (method === 'POST' && pathname === '/api/bunse/match/leave') {
    try {
      const result = gasLeaveBunseMatchQueue({
        participantId: parsedBody.participantId,
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'マッチング解除に失敗しました',
      });
    }
  }

  if (method === 'GET' && pathname === '/api/bunse/match/status') {
    try {
      const result = gasGetBunseMatchStatus({
        participantId: query.get('participantId') ?? '',
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : 'マッチング状態の取得に失敗しました',
      });
    }
  }

  const bunseJoinMatch = /^\/api\/bunse\/rooms\/([^/]+)\/join$/.exec(pathname);
  if (method === 'POST' && bunseJoinMatch) {
    try {
      const result = gasJoinBunseRoom({
        roomId: decodeURIComponent(bunseJoinMatch[1]),
        participantId: parsedBody.participantId,
        nickname: parsedBody.nickname,
        role: parsedBody.role,
        passcode: parsedBody.passcode,
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '入室に失敗しました',
      });
    }
  }

  const bunseLeaveMatch = /^\/api\/bunse\/rooms\/([^/]+)\/leave$/.exec(pathname);
  if (method === 'POST' && bunseLeaveMatch) {
    try {
      const result = gasLeaveBunseRoom({
        roomId: decodeURIComponent(bunseLeaveMatch[1]),
        participantId: parsedBody.participantId,
      });
      return makeJsonResponse(200, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '退室に失敗しました',
      });
    }
  }

  const bunseMsgMatch = /^\/api\/bunse\/rooms\/([^/]+)\/messages$/.exec(pathname);
  if (method === 'POST' && bunseMsgMatch) {
    try {
      const result = gasPostBunseMessage({
        roomId: decodeURIComponent(bunseMsgMatch[1]),
        participantId: parsedBody.participantId,
        kind: parsedBody.kind,
        body: parsedBody.body,
        clientMsgId: parsedBody.clientMsgId,
      });
      return makeJsonResponse(201, { ok: true, ...result });
    } catch (err) {
      return makeJsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : '送信に失敗しました',
      });
    }
  }

  const bunseTypingMatch = /^\/api\/bunse\/rooms\/([^/]+)\/typing$/.exec(pathname);
  if (method === 'POST' && bunseTypingMatch) {
    gasSetBunseTyping({
      roomId: decodeURIComponent(bunseTypingMatch[1]),
      participantId: parsedBody.participantId,
      nickname: parsedBody.nickname,
      isTyping: parsedBody.isTyping,
    });
    return makeJsonResponse(200, { ok: true });
  }

  const bunseRoomMatch = /^\/api\/bunse\/rooms\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && bunseRoomMatch) {
    try {
      const detail = gasGetBunseRoomDetail({
        roomId: decodeURIComponent(bunseRoomMatch[1]),
        participantId: query.get('participantId') ?? '',
      });
      return makeJsonResponse(200, { ok: true, ...detail });
    } catch (err) {
      return makeJsonResponse(404, {
        ok: false,
        error: err instanceof Error ? err.message : 'ルームが見つかりません',
      });
    }
  }

  return makeJsonResponse(404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
}

function inferImageReferer(hostname: string): string {
  const h = hostname.toLowerCase();
  if (
    h.includes('momonga-km.com') ||
    h.includes('doujin-assets.dmm.co.jp') ||
    h.includes('pics.dmm.co.jp')
  ) {
    return 'https://momonga-km.com/';
  }
  if (h.includes('momon-ga.la') || h.includes('momon-ga.me')) return 'https://momon-ga.la/';
  if (h.includes('momon-ga')) return 'https://momon-ga.com/';
  if (h.includes('gold-usergeneratedcontent.net') || h.includes('hitomi.la')) return 'https://hitomi.la/';
  if (h.includes('nhentai.net')) return 'https://nhentai.net/';
  if (h.includes('e-hentai.org') || h.includes('ehgt.org') || h.includes('hath.network')) {
    return 'https://e-hentai.org/';
  }
  if (h.includes('pximg.net') || h.includes('pixiv.net')) return 'https://www.pixiv.net/';
  if (h.includes('xbooru.com')) return 'https://xbooru.com/';
  if (h.includes('yande.re')) return 'https://yande.re/';
  if (h.includes('pashalism')) return 'https://pashalism.com/';
  if (h.includes('eropuru')) return 'https://www.eropuru.com/';
  if (h.includes('nukibooks')) return 'https://nukibooks.com/';
  if (h.includes('xvideos')) return 'https://www.xvideos.com/';
  if (h.includes('jable')) return 'https://jable.tv/';
  if (h.includes('xsz-av')) return 'https://jp.xsz-av.com/';
  if (h.includes('h-ken.net')) return 'https://www.h-ken.net/';
  if (h.includes('min-h.com')) return 'https://min-h.com/';
  if (h.includes('phncdn') || h.includes('pornhub')) return 'https://jp.pornhub.com/';
  if (h.includes('twimg') || h.includes('twrank')) return 'https://twrank.net/';
  if (h.includes('doppiocdn.') || h.includes('stripchat.') || h.includes('strpst.com')) {
    return 'https://stripchat.com/';
  }
  if (h.includes('missav')) return 'https://missav.ws/';
  if (h.includes('po-kaki-to.com')) return 'https://www.po-kaki-to.com/';
  if (h.includes('mangaraw') || h.includes('mangarw') || h.includes('mangabuzz')) {
    return 'https://mangaraw.co.uk/';
  }
  return 'https://njavtv.com/';
}

export async function gasProxyImageBase64(imageUrl: string): Promise<{
  ok: boolean;
  dataUrl: string;
  error?: string;
}> {
  try {
    const raw = String(imageUrl || '').trim();
    if (!raw) {
      return { ok: false, dataUrl: '', error: 'Missing url' };
    }
    if (raw.startsWith('data:image/')) {
      return { ok: true, dataUrl: raw };
    }

    const validated = await validateExternalUrl(raw, { requireHttps: false });
    const referer = inferImageReferer(validated.hostname);

    const dataUrl = await fetchImageAsBase64(validated.toString(), referer, 8 * 1024 * 1024);
    if (!dataUrl) {
      return { ok: false, dataUrl: '', error: 'Image fetch failed' };
    }
    return { ok: true, dataUrl };
  } catch (err) {
    return {
      ok: false,
      dataUrl: '',
      error: err instanceof Error ? err.message : 'Invalid image URL',
    };
  }
}

export async function gasProxyImagesBatch(imageUrls: string[]): Promise<{
  ok: boolean;
  results: Record<string, string>;
}> {
  const results: Record<string, string> = {};
  if (!Array.isArray(imageUrls) || imageUrls.length === 0) {
    return { ok: true, results };
  }

  const uniqueUrls = Array.from(
    new Set(
      imageUrls
        .map((u) => (typeof u === 'string' ? u.trim() : ''))
        .filter((u) => u.length > 0),
    ),
  ).slice(0, 12);

  const groupedByReferer = new Map<string, Array<{ raw: string; normalized: string }>>();
  for (const raw of uniqueUrls) {
    if (raw.startsWith('data:image/')) {
      results[raw] = raw;
      continue;
    }
    try {
      const validated = await validateExternalUrl(raw, { requireHttps: false });
      const referer = inferImageReferer(validated.hostname);
      const list = groupedByReferer.get(referer) ?? [];
      list.push({ raw, normalized: validated.toString() });
      groupedByReferer.set(referer, list);
    } catch {
      results[raw] = '';
    }
  }

  for (const [referer, entries] of groupedByReferer.entries()) {
    const batch = await fetchImagesAsBase64Batch(
      entries.map((e) => e.normalized),
      referer,
      entries.length,
      3_200_000,
    );
    const byNorm = new Map(batch.map((item) => [item.url, item.base64]));
    for (const entry of entries) {
      results[entry.raw] = byNorm.get(entry.normalized) ?? '';
    }
  }

  return { ok: true, results };
}

export interface GasHlsProxyRequest {
  url: string;
  ref?: string;
  ua?: string;
  range?: string;
}

export interface GasHlsProxyResponse {
  ok: boolean;
  status: number;
  contentType: string;
  contentRange?: string;
  acceptRanges?: string;
  isM3u8: boolean;
  bodyText?: string;
  bodyBase64?: string;
  error?: string;
}

export async function gasHlsProxy(req: GasHlsProxyRequest): Promise<GasHlsProxyResponse> {
  try {
    const targetRaw = String(req?.url ?? '').trim();
    const refRaw = String(req?.ref ?? '').trim();
    if (!targetRaw) {
      return {
        ok: false,
        status: 400,
        contentType: 'text/plain',
        isM3u8: false,
        error: 'Missing url parameter',
      };
    }

    await validateExternalUrl(targetRaw);
    const validatedRef = refRaw ? (await validateExternalUrl(refRaw)).origin + '/' : undefined;
    const ua = String(req?.ua ?? '').trim() || DEFAULT_USER_AGENT;
    const rangeVal = req?.range && String(req.range).trim() ? String(req.range).trim() : '';
    const isLikelyManifest =
      !rangeVal && targetRaw.toLowerCase().includes('.m3u8') && !isStripchatOrDoppioUrl(targetRaw);
    const manifestCacheKey = isLikelyManifest ? `${targetRaw}|${validatedRef ?? ''}` : '';
    if (manifestCacheKey) {
      const cachedManifest = hlsManifestCache.get(manifestCacheKey);
      if (cachedManifest?.fresh) {
        return {
          ok: true,
          status: 200,
          contentType: cachedManifest.value.contentType,
          isM3u8: true,
          bodyText: cachedManifest.value.bodyText,
        };
      }
    }

    const reqHeaders: Record<string, string> = {
      'User-Agent': ua,
      Accept: '*/*',
    };
    applyStreamHostHeaders(reqHeaders, targetRaw, validatedRef);
    if (rangeVal) {
      reqHeaders.Range = rangeVal;
    }

    const upstream = await bridgeFetchBinary(targetRaw, reqHeaders, {
      timeoutSec: 20,
      maxBytes: 20 * 1024 * 1024,
      asBase64: true,
    });

    if (!upstream.ok) {
      return {
        ok: false,
        status: upstream.status || 502,
        contentType: 'text/plain',
        isM3u8: false,
        error: upstream.error || `Upstream error: HTTP ${upstream.status}`,
      };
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
        return {
          ok: false,
          status: 413,
          contentType: 'text/plain',
          isM3u8: true,
          error: 'Playlist too large',
        };
      }
      const rewritten = rewriteM3u8Manifest(text, upstream.finalUrl, validatedRef);
      const m3u8Type = 'application/vnd.apple.mpegurl; charset=utf-8';
      if (!rangeVal) {
        hlsManifestCache.set(
          `${targetRaw}|${validatedRef ?? ''}`,
          { contentType: m3u8Type, bodyText: rewritten },
          120 * 1000,
          300 * 1000,
        );
      }
      return {
        ok: true,
        status: 200,
        contentType: m3u8Type,
        isM3u8: true,
        bodyText: rewritten,
      };
    }

    const hasPngPrefix =
      upstream.buffer.length >= 4 &&
      upstream.buffer[0] === 0x89 &&
      upstream.buffer[1] === 0x50 &&
      upstream.buffer[2] === 0x4e &&
      upstream.buffer[3] === 0x47;

    if (!hasPngPrefix && typeof upstream.base64 === 'string' && upstream.base64.length > 0) {
      let fastType = contentType || 'application/octet-stream';
      if (
        (lowerUrl.includes('.jpeg') ||
          lowerUrl.includes('.jpg') ||
          lowerUrl.includes('.png') ||
          contentType.startsWith('image/')) &&
        upstream.buffer.length > 0 &&
        upstream.buffer[0] === 0x47
      ) {
        fastType = 'video/mp2t';
      }
      return {
        ok: true,
        status: upstream.status === 206 ? 206 : 200,
        contentType: fastType,
        contentRange: upstream.contentRange || undefined,
        acceptRanges: upstream.acceptRanges || undefined,
        isM3u8: false,
        bodyBase64: upstream.base64,
      };
    }

    const strippedPng = stripDisguisedPngHeader(upstream.buffer);
    const buffer = strippedPng.buffer;
    let outType = 'application/octet-stream';
    if (
      strippedPng.stripped ||
      ((lowerUrl.includes('.jpeg') ||
        lowerUrl.includes('.jpg') ||
        lowerUrl.includes('.png') ||
        contentType.startsWith('image/')) &&
        buffer.length > 0 &&
        buffer[0] === 0x47)
    ) {
      outType = 'video/mp2t';
    } else if (contentType) {
      outType = contentType;
    }

    return {
      ok: true,
      status: upstream.status === 206 ? 206 : 200,
      contentType: outType,
      contentRange: upstream.contentRange || undefined,
      acceptRanges: upstream.acceptRanges || undefined,
      isM3u8: false,
      bodyBase64: buffer.toString('base64'),
    };
  } catch (err) {
    return {
      ok: false,
      status: 400,
      contentType: 'text/plain',
      isM3u8: false,
      error: err instanceof Error ? err.message : 'HLS proxy error',
    };
  }
}

export async function gasFetchBinaryBase64(req: GasHlsProxyRequest): Promise<GasHlsProxyResponse> {
  return gasHlsProxy(req);
}

export async function doGet(e?: {
  parameter?: Record<string, string>;
  queryString?: string;
}): Promise<unknown> {
  const g = globalThis as unknown as {
    HtmlService?: {
      createHtmlOutputFromFile(filename: string): {
        setTitle(title: string): any;
      };
      XFrameOptionsMode?: { ALLOWALL: unknown };
    };
    ContentService?: {
      createTextOutput(content: string): {
        setMimeType(mime: unknown): unknown;
      };
      MimeType?: { JSON: unknown };
    };
  };

  if (e?.parameter?.api === '1' && e.parameter.path && g.ContentService) {
    const apiHeaders: Record<string, string> = {};
    if (typeof e.parameter.token === 'string' && e.parameter.token.trim()) {
      apiHeaders.Authorization = `Bearer ${e.parameter.token.trim()}`;
    }
    const resp = await gasApiDispatch({
      method: 'GET',
      path: e.parameter.path,
      headers: apiHeaders,
    });
    const out = g.ContentService.createTextOutput(resp.bodyText);
    return g.ContentService.MimeType?.JSON ? out.setMimeType(g.ContentService.MimeType.JSON) : out;
  }

  if (g.HtmlService) {
    const output = g.HtmlService.createHtmlOutputFromFile('Index')
      .setTitle('中学・学習サイト — 5教科 要点まとめ・一問一答・確認テスト')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1.0');
    if (g.HtmlService.XFrameOptionsMode?.ALLOWALL && typeof output.setXFrameOptionsMode === 'function') {
      output.setXFrameOptionsMode(g.HtmlService.XFrameOptionsMode.ALLOWALL);
    }
    return output;
  }
  return '';
}

export async function doPost(e?: {
  postData?: { contents?: string };
}): Promise<unknown> {
  const g = globalThis as unknown as {
    ContentService?: {
      createTextOutput(content: string): {
        setMimeType(mime: unknown): unknown;
      };
      MimeType?: { JSON: unknown };
    };
  };

  let payload: GasApiRequest = { method: 'POST', path: '/api/health' };
  if (e?.postData?.contents) {
    try {
      payload = JSON.parse(e.postData.contents) as GasApiRequest;
    } catch {
      payload = { method: 'POST', path: '/api/health' };
    }
  }
  const resp = await gasApiDispatch(payload);
  if (g.ContentService) {
    const out = g.ContentService.createTextOutput(resp.bodyText);
    return g.ContentService.MimeType?.JSON ? out.setMimeType(g.ContentService.MimeType.JSON) : out;
  }
  return resp;
}
